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
