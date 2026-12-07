// Replace who a recorded fact is about with placeholders, consistently: the
// same input always maps to the same output, so a credential still matches the
// stake address and the base address it appears in, a transaction hash still
// matches its references, and a DUST key still matches its DUST address.
// Amounts, times, counts and the validator's own address are kept.
import { createHash } from 'node:crypto';
import { bech32Decode, bech32Encode, hex } from '../src/cardano/address.js';

const SALT = 'night-sponsor-kit fixture v1';
const KEEP = new Set<string>();

/** Strings that must stay as they are (the mapping validator, policies). */
export function keep(...values: string[]): void {
  for (const v of values) KEEP.add(v.toLowerCase());
}

function mapHex(h: string): string {
  if (KEEP.has(h.toLowerCase())) return h;
  const out = createHash('sha256').update(`${SALT}:${h.toLowerCase()}`).digest('hex');
  let s = out;
  while (s.length < h.length) s += createHash('sha256').update(`${SALT}:${s}`).digest('hex');
  return s.slice(0, h.length);
}

/** Map the credentials inside a Cardano address, keeping its header (type and network). */
function mapAddressBytes(bytes: Uint8Array): Uint8Array {
  const header = bytes[0];
  const body = hex(bytes.slice(1));
  const parts = body.length === 112 ? [body.slice(0, 56), body.slice(56)] : [body];
  return Uint8Array.from(Buffer.from(header.toString(16).padStart(2, '0') + parts.map(mapHex).join(''), 'hex'));
}

function mapString(s: string): string {
  if (KEEP.has(s.toLowerCase())) return s;
  // txhash#index
  const ref = /^([0-9a-f]{64})#(\d+)$/.exec(s);
  if (ref) return `${mapHex(ref[1])}#${ref[2]}`;
  if (/^[0-9a-f]+$/.test(s) && s.length >= 40 && s.length % 2 === 0) return mapHex(s);
  const d = /^(addr|addr_test|stake|stake_test|mn_dust[a-z_]*)1[02-9ac-hj-np-z]+$/.test(s) ? bech32Decode(s) : undefined;
  if (d) {
    const bytes = d.hrp.startsWith('mn_dust') ? Uint8Array.from(Buffer.from(mapHex(hex(d.bytes)), 'hex')) : mapAddressBytes(d.bytes);
    return bech32Encode(d.hrp, bytes, d.encoding);
  }
  return s;
}

/** A deep copy of `value` with every identifier mapped. */
export function sanitize<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return mapString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && typeof v !== 'bigint') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
