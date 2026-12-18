// Bech32 (Cardano addresses) and Bech32m (Midnight addresses), and the stake
// credential in a Cardano address. Ported from check-dust-registration.mjs in
// midnightntwrk/servicedesk (Apache-2.0); see NOTICE.
import type { NetworkConfig, NetworkKey } from '../networks.js';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32 = 1;
const BECH32M = 0x2bc830a3;

function polymod(values: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= G[i];
  }
  return chk;
}
const hrpExpand = (hrp: string): number[] => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: number[], from: number, to: number, pad: boolean): number[] | undefined {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad && bits) out.push((acc << (to - bits)) & max);
  else if (!pad && (bits >= from || ((acc << (to - bits)) & max))) return undefined;
  return out;
}

export type Encoding = 'bech32' | 'bech32m';

export interface Decoded {
  hrp: string;
  bytes: Uint8Array;
  encoding: Encoding;
}

/** Decode a Bech32 or Bech32m string; undefined for anything malformed. No length limit (Cardano addresses exceed 90). */
export function bech32Decode(addr: string): Decoded | undefined {
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return undefined;
  const s = addr.toLowerCase();
  const sep = s.lastIndexOf('1');
  if (sep < 1 || s.length - sep < 7) return undefined;
  const hrp = s.slice(0, sep);
  const data = [...s.slice(sep + 1)].map((c) => CHARSET.indexOf(c));
  if (data.includes(-1)) return undefined;
  const chk = polymod([...hrpExpand(hrp), ...data]);
  const encoding: Encoding | undefined = chk === BECH32 ? 'bech32' : chk === BECH32M ? 'bech32m' : undefined;
  if (!encoding) return undefined;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  if (!bytes) return undefined;
  return { hrp, bytes: Uint8Array.from(bytes), encoding };
}

export function bech32Encode(hrp: string, bytes: Uint8Array, encoding: Encoding = 'bech32'): string {
  const data = convertBits([...bytes], 8, 5, true) ?? [];
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ (encoding === 'bech32m' ? BECH32M : BECH32);
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...chk].map((d) => CHARSET[d]).join('')}`;
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** The reward (stake) address for a key stake credential. */
export function stakeAddressOf(net: NetworkConfig, credential: string): string {
  return bech32Encode(net.stakeHrp, Buffer.from(`${net.cardanoNetworkId === 1 ? 'e1' : 'e0'}${credential}`, 'hex'));
}

/** The Midnight DUST address (Bech32m) for a DUST key payload. */
export function dustAddressOf(net: NetworkConfig, payload: string): string {
  return bech32Encode(net.dustHrp, Buffer.from(payload, 'hex'), 'bech32m');
}

export type StakeKey = { mainnet: boolean; credential: string; error?: undefined } | { error: string };

/** The key stake credential in a stake address or a base address, or why there is none. */
export function stakeKeyOf(addr: string): StakeKey {
  if (/\s/.test(addr)) return { error: 'the address contains whitespace' };
  if (/^(mn_|midnight)/i.test(addr)) return { error: "this is a Midnight address; give the Cardano wallet's stake address (stake1…) or its address (addr1q…)" };
  if (/^(Ae2|DdzFF)/.test(addr)) return { error: 'this is a Byron address, which has no stake key, so it cannot register for DUST' };
  const d = bech32Decode(addr);
  if (!d || d.encoding !== 'bech32') return { error: 'the checksum is wrong or it is not a Cardano address, so it was mistyped or cut short' };
  const header = d.bytes[0];
  const type = header >> 4;
  const netId = header & 0x0f;
  const mainnet = netId === 1;
  if (netId > 1) return { error: `the network id ${netId} in this address is not Mainnet or a testnet` };
  const expectHrp = (kind: string): string => `${kind}${mainnet ? '' : '_test'}`;
  if (type === 0x0e || type === 0x0f) {
    if (d.hrp !== expectHrp('stake') || d.bytes.length !== 29) return { error: 'this stake address is malformed' };
    if (type === 0x0f) return { error: 'this stake address is a script, and a DUST registration names a key-based stake key' };
    return { mainnet, credential: hex(d.bytes.slice(1)) };
  }
  if (type <= 3) {
    if (d.hrp !== expectHrp('addr') || d.bytes.length !== 57) return { error: 'this address is malformed' };
    if (type >= 2) return { error: "this address's stake part is a script, and a DUST registration names a key-based stake key" };
    return { mainnet, credential: hex(d.bytes.slice(29)) };
  }
  if (type === 6 || type === 7) return { error: "this is an enterprise address, which has no stake key; give the wallet's stake address (stake1…) or an address starting addr1q" };
  return { error: "this kind of address carries no stake key; give the wallet's stake address (stake1…)" };
}

/** A DUST address's payload for the network, or why it is not one. */
export function dustPayloadOf(addr: string, net: NetworkConfig): { payload: string; error?: undefined } | { error: string } {
  if (/^mn_addr|^mn_shield/i.test(addr)) return { error: `the --dust address is not a DUST address; the wallet's DUST address starts with ${net.dustHrp}1` };
  const d = bech32Decode(addr);
  if (!d || d.encoding !== 'bech32m') return { error: 'the --dust address checksum is wrong, so it was mistyped or cut short' };
  if (d.hrp !== net.dustHrp) return { error: `the --dust address is for ${d.hrp.replace(/^mn_dust_?/, '') || 'mainnet'}, not ${net.key}` };
  return { payload: hex(d.bytes) };
}

/**
 * Why a DUST key payload cannot go in a registration, or undefined. The payload is
 * the ledger's SCALE-compact encoding of the DUST public key: a length byte whose
 * low two bits are 11 and whose upper six give the count of key bytes minus 4,
 * then the key, little-endian, with leading zero bytes trimmed. About 0.8 % of
 * wallets have a key shorter than 32 bytes, so 32- and 31-byte payloads are
 * genuine. The validator and the Midnight node take at most 33 bytes
 * (register-design.md §10, decision 5).
 */
export function dustKeyIssue(payload: string): string | undefined {
  if (!/^(?:[0-9a-f]{2})+$/.test(payload)) return 'the DUST key is not hex';
  const n = payload.length / 2;
  if (n > 33) return `the DUST key is ${n} bytes; a registration carries at most 33`;
  const b = parseInt(payload.slice(0, 2), 16);
  if ((b & 3) !== 3) return `the DUST key's first byte (0x${payload.slice(0, 2)}) is not the length byte a DUST address carries`;
  const says = (b >> 2) + 4;
  if (says !== n - 1) return `the DUST key's length byte says ${says} key bytes follow, but ${n - 1} do`;
  return undefined;
}

/** The network a decoded stake key belongs to, given the user's --network (testnets share id 0). */
export function networkForKey(key: { mainnet: boolean }, given: string | undefined): { net?: NetworkKey; error?: string; usage?: string } {
  const g = given?.toLowerCase();
  if (key.mainnet) {
    if (g && g !== 'mainnet') return { error: `this is a Mainnet address, not ${g}. Leave out --network.` };
    return { net: 'mainnet' };
  }
  if (g === 'mainnet') return { error: 'this is a testnet address. Use --network preprod or --network preview.' };
  if (!g) return { usage: 'a testnet address works on Preprod and Preview: add --network preprod or --network preview' };
  if (g !== 'preprod' && g !== 'preview') return { usage: `--network is mainnet, preprod or preview, not "${given}"` };
  return { net: g };
}


export type AddressParts =
  | { kind: 'base-key'; networkId: number; payment: string; stake: string; error?: undefined }
  | { kind: 'other'; error: string };

/**
 * The payment and stake key hashes of a base address whose two parts are both
 * keys (header type 0), or why the address is not one.
 */
export function baseKeyParts(addr: string): AddressParts {
  const d = bech32Decode(addr);
  if (!d || d.encoding !== 'bech32' || !/^addr(_test)?$/.test(d.hrp)) return { kind: 'other', error: 'not a Cardano payment address' };
  const type = d.bytes[0] >> 4;
  const networkId = d.bytes[0] & 0x0f;
  if ((d.hrp === 'addr') !== (networkId === 1)) return { kind: 'other', error: 'its prefix and network id disagree' };
  if (type === 6) return { kind: 'other', error: 'an enterprise address (no stake key)' };
  if (type === 7) return { kind: 'other', error: 'a script enterprise address' };
  if (type === 4 || type === 5) return { kind: 'other', error: 'a pointer address' };
  if (type === 1 || type === 3) return { kind: 'other', error: 'its payment part is a script, not a key' };
  if (type === 2) return { kind: 'other', error: 'its stake part is a script, not a key' };
  if (type !== 0 || d.bytes.length !== 57) return { kind: 'other', error: 'not a base address' };
  return { kind: 'base-key', networkId, payment: hex(d.bytes.slice(1, 29)), stake: hex(d.bytes.slice(29, 57)) };
}

/** The stake key hash of a base address whose payment part is a script (header type 1), else undefined. */
export function scriptPaymentStakeOf(addr: string): string | undefined {
  const d = bech32Decode(addr);
  if (!d || d.encoding !== 'bech32' || !/^addr(_test)?$/.test(d.hrp) || d.bytes.length !== 57 || d.bytes[0] >> 4 !== 1) return undefined;
  return hex(d.bytes.slice(29, 57));
}

/** A base address (key payment, key stake) from its parts. */
export function baseAddressOf(net: NetworkConfig, payment: string, stake: string): string {
  return bech32Encode(net.addrHrp, Buffer.from(`0${net.cardanoNetworkId}${payment}${stake}`, 'hex'));
}
