// npm run survey:duplicates -- [mainnet|preview|preprod]
// Counts stake keys with two or more live registrations at the network's
// mapping validator, and how many of those keys hold cNIGHT. Koios only,
// read-only. Prints counts, never addresses or keys.
import { stakeAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { parseDatum } from '../src/cardano/registrations.js';
import { validatorHash } from '../src/cardano/sizing.js';
import { networkOf } from '../src/networks.js';

const net = networkOf(process.argv[2] ?? 'mainnet');
let requests = 0;
const koios = koiosClient((u, i) => { requests++; return fetch(u, i); }, net, {});
const authPolicy = validatorHash(net);

interface Row { tx_hash: string; tx_index: number; block_time: number; inline_datum?: { bytes?: string } | null; asset_list?: { policy_id: string; asset_name: string | null; quantity: string }[] | null }
interface Reg { credential: string; dust: string | undefined; time: number; auth: boolean }

const regs: Reg[] = [];
// address_info returns the whole UTXO set in one answer; address_utxos pages
// time out on the mainnet validator. The count is cross-checked below.
const [info] = await koios.post<{ utxo_set: Row[] }[]>('/address_info', { _addresses: [net.mappingValidator] });
const set = info?.utxo_set ?? [];
const utxos = set.length;
let unparsed = 0;
for (const r of set) {
  const d = parseDatum(r.inline_datum?.bytes ?? undefined);
  if (!d) { unparsed++; continue; }
  const auth = (r.asset_list ?? []).some((a) => a.policy_id === authPolicy && BigInt(a.quantity) > 0n);
  regs.push({ credential: d.credential, dust: d.dust, time: r.block_time, auth });
}
// Cross-check: count the validator's UTXOs by payment credential, 1000 per page.
let crossCount = 0;
for (let off = 0; ; off += 1000) {
  requests++;
  const r = await fetch(`${koios.base}/credential_utxos?offset=${off}&limit=1000&select=tx_hash`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ _payment_credentials: [authPolicy] }), signal: AbortSignal.timeout(300_000) });
  const rows = (await r.json()) as unknown[];
  crossCount += rows.length;
  if (rows.length < 1000) break;
}
const now = Math.floor(Date.now() / 1000);
const withAuth = regs.filter((r) => r.auth);
const byKey = new Map<string, Reg[]>();
for (const r of withAuth) byKey.set(r.credential, [...(byKey.get(r.credential) ?? []), r]);
const dupKeys = [...byKey].filter(([, rs]) => rs.length > 1);
const hist = new Map<number, number>();
for (const [, rs] of dupKeys) hist.set(rs.length, (hist.get(rs.length) ?? 0) + 1);
const sameDust = dupKeys.filter(([, rs]) => new Set(rs.map((r) => r.dust)).size === 1).length;
// When a key became duplicated: the time of its second live registration.
const dupSince = (rs: Reg[]): number => rs.map((r) => r.time).sort((a, b) => a - b)[1];
const within = (days: number): number => dupKeys.filter(([, rs]) => now - dupSince(rs) < days * 86400).length;
const byMonth = new Map<string, number>();
for (const [, rs] of dupKeys) { const m = new Date(dupSince(rs) * 1000).toISOString().slice(0, 7); byMonth.set(m, (byMonth.get(m) ?? 0) + 1); }

// cNIGHT held by duplicated keys (asset name counted by Midnight only).
const stakes = dupKeys.map(([c]) => stakeAddressOf(net, c));
const holding = new Map<string, bigint>();
for (let i = 0; i < stakes.length; i += 50) {
  const rows = await koios.post<{ stake_address: string; policy_id: string; asset_name: string | null; quantity: string }[]>(`/account_assets?policy_id=eq.${net.cnightPolicy}`, { _stake_addresses: stakes.slice(i, i + 50) });
  for (const a of rows) if ((a.asset_name ?? '') === net.cnightAssetName) holding.set(a.stake_address, (holding.get(a.stake_address) ?? 0n) + BigInt(a.quantity));
}
const holders = [...holding.values()].filter((q) => q > 0n);
const totalStar = holders.reduce((a, b) => a + b, 0n);
const [tip] = await koios.get<{ block_no: number; block_time: number; epoch_no: number }[]>('/tip');

console.log(JSON.stringify({
  network: net.key,
  at: new Date(now * 1000).toISOString(),
  tip: tip ? { block: tip.block_no, epoch: tip.epoch_no, time: new Date(tip.block_time * 1000).toISOString() } : null,
  validatorUtxos: utxos,
  validatorUtxosByCredential: crossCount,
  unparsedDatum: unparsed,
  parsedWithoutAuthToken: regs.length - withAuth.length,
  liveRegistrations: withAuth.length,
  stakeKeys: byKey.size,
  keysWith2Plus: dupKeys.length,
  sharePct: byKey.size ? Number(((100 * dupKeys.length) / byKey.size).toFixed(2)) : 0,
  registrationsOnDupKeys: dupKeys.reduce((n, [, rs]) => n + rs.length, 0),
  countHistogram: Object.fromEntries([...hist].sort((a, b) => a[0] - b[0])),
  dupKeysAllSameDust: sameDust,
  dupKeysDuplicatedWithin: { d7: within(7), d30: within(30), d90: within(90) },
  dupKeysDuplicatedByMonth: Object.fromEntries([...byMonth].sort()),
  dupKeysHoldingCnight: holders.length,
  cnightOnDupKeysNight: (Number(totalStar) / 1e6).toFixed(0),
  requests,
}, null, 2));
