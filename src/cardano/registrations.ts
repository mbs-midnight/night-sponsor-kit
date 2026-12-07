// Cardano reads for check: live registrations at the mapping validator, their
// history for one stake key, and the cNIGHT the key holds. Koios, keyless.
// Ported from check-dust-registration.mjs in midnightntwrk/servicedesk
// (Apache-2.0); see NOTICE.
import type { KoiosClient } from './koios.js';
import type { NetworkConfig } from '../networks.js';

/** The registration datum: Constr0[ Constr0[ bytes28 stake key hash ], bytes dust key ]. */
export const DATUM_PREFIX = 'd8799fd8799f581c';

export function parseDatum(bytes: string | undefined): { credential: string; dust: string | undefined } | undefined {
  if (!bytes?.startsWith(DATUM_PREFIX)) return undefined;
  const credential = bytes.slice(DATUM_PREFIX.length, DATUM_PREFIX.length + 56);
  let rest = bytes.slice(DATUM_PREFIX.length + 56);
  if (rest.startsWith('ff')) rest = rest.slice(2);
  const head = parseInt(rest.slice(0, 2), 16);
  let dust: string | undefined;
  if (head === 0x58) dust = rest.slice(4, 4 + 2 * parseInt(rest.slice(2, 4), 16));
  else if (head >= 0x40 && head < 0x58) dust = rest.slice(2, 2 + 2 * (head - 0x40));
  return { credential, dust };
}

export interface Registration {
  tx: string;
  ix: number;
  /** Block time, Unix seconds. */
  time: number;
  dust: string | undefined;
}

interface KoiosUtxo {
  tx_hash: string;
  tx_index: number;
  block_time: number;
  address?: string;
  value?: string;
  inline_datum?: { bytes?: string } | null;
  asset_list?: { policy_id: string; asset_name: string | null; quantity: string }[] | null;
}

/** Live registrations at the validator whose datum matches a Koios "like" pattern (* is %2A). */
async function registrationsLike(koios: KoiosClient, net: NetworkConfig, pattern: string): Promise<(Registration & { credential: string })[]> {
  const filter = `${encodeURIComponent('inline_datum->>bytes')}=like.${pattern}`;
  const rows = await koios.post<KoiosUtxo[]>(`/address_utxos?${filter}`, { _addresses: [net.mappingValidator], _extended: true });
  return rows
    .map((u) => ({ u, d: parseDatum(u.inline_datum?.bytes ?? undefined) }))
    .filter((x): x is { u: KoiosUtxo; d: NonNullable<ReturnType<typeof parseDatum>> } => Boolean(x.d))
    .map(({ u, d }) => ({ tx: u.tx_hash, ix: u.tx_index, time: u.block_time, credential: d.credential, dust: d.dust }))
    .sort((a, b) => a.time - b.time);
}

export async function liveRegistrations(koios: KoiosClient, net: NetworkConfig, credential: string): Promise<Registration[]> {
  return (await registrationsLike(koios, net, `${DATUM_PREFIX}${credential}%2A`))
    .filter((r) => r.credential === credential)
    .map(({ credential: _c, ...r }) => r);
}

/** Stake credentials (other than `credential`) with a live registration to this DUST key. */
export async function credentialsForDust(koios: KoiosClient, net: NetworkConfig, dust: string, credential: string): Promise<string[]> {
  const rows = await registrationsLike(koios, net, `%2A${dust}%2A`);
  return [...new Set(rows.filter((r) => r.dust === dust && r.credential !== credential).map((r) => r.credential))];
}

export interface HistoryEvent {
  type: 'registered' | 'removed';
  ref: string;
  tx: string;
  time: number;
  dust: string | undefined;
}

export const HISTORY_TXS = 100;

/** Registrations made and removed in the stake key's newest transactions, oldest first. */
export async function registrationHistory(koios: KoiosClient, net: NetworkConfig, stake: string, credential: string): Promise<{ events: HistoryEvent[]; read: number }> {
  const newest = await koios.get<{ tx_hash: string }[]>(`/account_txs?_stake_address=${stake}&order=block_height.desc&limit=${HISTORY_TXS}`);
  type Candidate = Omit<HistoryEvent, 'dust'>;
  const candidates: Candidate[] = [];
  for (let i = 0; i < newest.length; i += 50) {
    const info = await koios.post<{ tx_hash: string; tx_timestamp: number; inputs?: { tx_hash: string; tx_index: number; payment_addr?: { bech32?: string } }[]; outputs: { tx_index: number; payment_addr?: { bech32?: string } }[] }[]>('/tx_info', {
      _tx_hashes: newest.slice(i, i + 50).map((t) => t.tx_hash),
      _inputs: true, _assets: false, _withdrawals: false, _certs: false, _scripts: false, _bytecode: false, _metadata: false, _governance: false,
    });
    for (const t of info) {
      for (const o of t.outputs) if (o.payment_addr?.bech32 === net.mappingValidator) candidates.push({ type: 'registered', ref: `${t.tx_hash}#${o.tx_index}`, tx: t.tx_hash, time: t.tx_timestamp });
      for (const o of t.inputs ?? []) if (o.payment_addr?.bech32 === net.mappingValidator) candidates.push({ type: 'removed', ref: `${o.tx_hash}#${o.tx_index}`, tx: t.tx_hash, time: t.tx_timestamp });
    }
  }
  const datums = new Map<string, ReturnType<typeof parseDatum>>();
  const refs = [...new Set(candidates.map((c) => c.ref))];
  for (let i = 0; i < refs.length; i += 50) {
    for (const u of await koios.post<KoiosUtxo[]>('/utxo_info', { _utxo_refs: refs.slice(i, i + 50), _extended: true })) {
      datums.set(`${u.tx_hash}#${u.tx_index}`, parseDatum(u.inline_datum?.bytes ?? undefined));
    }
  }
  const events = candidates
    .filter((c) => datums.get(c.ref)?.credential === credential)
    .map((c) => ({ ...c, dust: datums.get(c.ref)?.dust }))
    // A transaction that replaces a registration removes the old one before the new one counts.
    .sort((a, b) => a.time - b.time || (a.type === 'removed' ? -1 : 1));
  return { events, read: newest.length };
}

export interface CnightUtxo {
  ref: string;
  address: string;
  /** Block time, Unix seconds. */
  time: number;
  /** cNIGHT under the network's asset name, in STAR. */
  star: bigint;
  /** Tokens under the cNIGHT policy with another asset name (not counted by Midnight). */
  otherNameStar: bigint;
}

/** Every UTXO at addresses with these stake keys that carries a token under the cNIGHT policy. */
export async function cnightUtxos(koios: KoiosClient, net: NetworkConfig, stakes: string[]): Promise<CnightUtxo[]> {
  const rows = await koios.post<KoiosUtxo[]>('/account_utxos', { _stake_addresses: stakes, _extended: true });
  const out: CnightUtxo[] = [];
  for (const u of rows) {
    let star = 0n;
    let other = 0n;
    for (const a of u.asset_list ?? []) {
      if (a.policy_id !== net.cnightPolicy) continue;
      if ((a.asset_name ?? '') === net.cnightAssetName) star += BigInt(a.quantity);
      else other += BigInt(a.quantity);
    }
    if (star || other) out.push({ ref: `${u.tx_hash}#${u.tx_index}`, address: u.address ?? '', time: u.block_time, star, otherNameStar: other });
  }
  return out.sort((a, b) => a.time - b.time || a.ref.localeCompare(b.ref));
}
