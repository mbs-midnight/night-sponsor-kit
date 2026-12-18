// The Plutus parts register needs beyond CSL: the script data hash computed
// from the witness set's own redeemer bytes (as the ledger does, Conway), and
// the script fee from exact execution prices.
import { blake2b } from '@noble/hashes/blake2.js';
import { CborError, concat, decodeAll, encodeHead, slice } from './cbor.js';
import type { PlutusParams, Ratio } from './koios.js';
import type { ExUnits } from './ogmios.js';

const intItem = (n: number): Uint8Array => (n >= 0 ? encodeHead(0, n) : encodeHead(1, -1 - n));

/** The language views for PlutusV3 alone: {2: [cost, …]} (definite list, canonical integers). */
export function languageViewsV3(costs: readonly number[]): Uint8Array {
  return concat(Uint8Array.of(0xa1, 0x02), encodeHead(4, costs.length), ...costs.map(intItem));
}

/** The raw bytes of witness-set entry `key`, or undefined. */
export function witnessEntry(witnessSet: Uint8Array, key: number): Uint8Array | undefined {
  const root = decodeAll(witnessSet);
  if (root.major !== 5) throw new CborError('the witness set is not a CBOR map');
  for (let i = 0; i < root.children.length; i += 2) {
    const k = root.children[i];
    if (k.major === 0 && k.arg === BigInt(key)) return slice(witnessSet, root.children[i + 1]);
  }
  return undefined;
}

/**
 * blake2b-256(redeemers ‖ datums ‖ language views), with the redeemers exactly as
 * the witness set carries them. Register has no witness datums, so that part is
 * empty (the ledger omits it).
 */
export function scriptDataHash(witnessSet: Uint8Array, costModelV3: readonly number[]): string {
  const redeemers = witnessEntry(witnessSet, 5);
  if (!redeemers) throw new CborError('the witness set has no redeemers');
  if (witnessEntry(witnessSet, 4)) throw new CborError('the witness set carries datums, which register never uses');
  return Buffer.from(blake2b(concat(redeemers, languageViewsV3(costModelV3)), { dkLen: 32 })).toString('hex');
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** ⌈priceMem × mem + priceStep × steps⌉, in lovelace. */
export function scriptFee(units: ExUnits, p: Pick<PlutusParams, 'priceMem' | 'priceStep'>): bigint {
  const { priceMem: m, priceStep: s }: { priceMem: Ratio; priceStep: Ratio } = p;
  return ceilDiv(m.num * units.mem * s.den + s.num * units.steps * m.den, m.den * s.den);
}
