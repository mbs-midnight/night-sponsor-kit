import { blake2b } from '@noble/hashes/blake2.js';


// DUST generation parameters (ledger DustParameters). Mainnet, Preprod and
// Preview printed the same values on 2026-09-30 (docs guides/manage-dust).
// Governance can change them; the estimator reads the live values, and check
// says which ones it used.

/** nightDustRatio: the DUST cap per STAR, in SPECK (5 DUST per NIGHT). */
export const CAP_SPECK_PER_STAR = 5_000_000_000n;
/** generationDecayRate: SPECK generated per STAR per second. */
export const RATE_SPECK_PER_STAR_PER_S = 8_267n;
export const DUST_PARAMS_SOURCE = 'ledger DustParameters (nightDustRatio 5000000000, generationDecayRate 8267; docs guides/manage-dust, read 2026-09-30)';

/** DUST a generation output holds at `now`: linear from its initial value to its cap, ignoring fees paid. */
export function generatedNow(valueStar: bigint, initialSpeck: bigint, ctime: number, now: number): bigint {
  const cap = valueStar * CAP_SPECK_PER_STAR;
  const elapsed = BigInt(Math.max(0, Math.floor(now - ctime)));
  const v = initialSpeck + valueStar * RATE_SPECK_PER_STAR_PER_S * elapsed;
  return v > cap ? cap : v;
}

/** Seconds until a UTXO of `valueStar` holding `nowSpeck` reaches `targetSpeck`. */
export function secondsTo(targetSpeck: bigint, nowSpeck: bigint, valueStar: bigint): number {
  if (nowSpeck >= targetSpeck || valueStar === 0n) return 0;
  const rate = valueStar * RATE_SPECK_PER_STAR_PER_S;
  return Number((targetSpeck - nowSpeck + rate - 1n) / rate);
}

/**
 * The initial nonce Midnight gives the DUST generation backed by the cNIGHT UTXO `txid#index`:
 * blake2b-256("asset_create" ‖ txid ‖ index as u16 big-endian). The indexer returns it as backingNight,
 * so it pairs each generation output with its Cardano UTXO exactly.
 *
 * Source: midnightntwrk/midnight-node, tag node-2.1.101 (the node Preview ran on 2026-12-12):
 *   pallets/cnight-observation/src/lib.rs, handle_create (line 791) and handle_spend, which hash
 *     [b"asset_create", utxo_tx_hash, utxo_tx_index.to_be_bytes()] with T::Hashing (BlakeTwo256);
 *   primitives/cnight-observation/src/lib.rs, line 333: `utxo_tx_index: u16`.
 * Unchanged on main at a405bb394 (2026-11-30). Checked against the Preview indexer on 2026-12-12 for
 * two UTXOs (test/check-report.test.ts, docs/e2e-preview.md). If a node release changes it, check falls
 * back to pairing by amount, and says so, only when backingNight is missing, so re-check this on upgrades.
 */
export function cnightNonce(ref: string): string {
  const [tx, ixText] = ref.split('#');
  const ix = Number(ixText);
  if (!/^[0-9a-f]{64}$/i.test(tx) || !Number.isInteger(ix) || ix < 0 || ix > 0xffff) throw new Error(`not a UTXO reference: ${ref}`);
  const input = new Uint8Array([...new TextEncoder().encode('asset_create'), ...Buffer.from(tx, 'hex'), ix >> 8, ix & 0xff]);
  return Buffer.from(blake2b(input, { dkLen: 32 })).toString('hex');
}
