// Units and exact decimal conversion. Every on-chain amount is a bigint in its
// smallest unit: lovelace (ADA), STAR (NIGHT), SPECK (DUST).

export const LOVELACE_PER_ADA = 1_000_000n;
export const STAR_PER_NIGHT = 1_000_000n;
export const SPECK_PER_DUST = 1_000_000_000_000_000n;

/**
 * A decimal amount (number or string) in base units with `decimals` places.
 * `round: 'ceil'` rounds any excess precision up; `'exact'` refuses it.
 */
export function toBaseUnits(amount: number | string, decimals: number, round: 'ceil' | 'exact' = 'exact'): bigint {
  const s = typeof amount === 'number' ? numberToPlain(amount) : amount.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a non-negative decimal: ${String(amount)}`);
  const [whole, frac = ''] = s.split('.');
  const kept = frac.slice(0, decimals).padEnd(decimals, '0');
  const excess = frac.slice(decimals);
  let units = BigInt(whole + kept);
  if (/[1-9]/.test(excess)) {
    if (round === 'exact') throw new Error(`${String(amount)} has more than ${decimals} decimal places`);
    units += 1n;
  }
  return units;
}

function numberToPlain(n: number): string {
  if (!Number.isFinite(n) || n < 0) throw new Error(`not a non-negative finite number: ${n}`);
  const s = String(n);
  if (!/e/i.test(s)) return s;
  if (Number.isInteger(n)) return BigInt(n).toString();
  // Small numbers in exponent form: toFixed(20) is exact enough for the magnitudes used here.
  return n.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
}

/** Base units back to a decimal string, trailing zeros trimmed. */
export function fromBaseUnits(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export const ada = (lovelace: bigint): string => `${fromBaseUnits(lovelace, 6)} ADA`;
export const night = (star: bigint): string => `${fromBaseUnits(star, 6)} NIGHT`;

/** DUST for display, rounded to `places` decimals. */
export function dust(value: number, places = 4): string {
  return `${+value.toFixed(places)} DUST`;
}

/** Hours for display: "4.4 h" below two days, else "6.9 days". */
export function duration(hours: number): string {
  return hours < 48 ? `${+hours.toFixed(1)} h` : `${+(hours / 24).toFixed(1)} days`;
}

/** An ISO-8601 UTC timestamp without milliseconds. */
export const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
