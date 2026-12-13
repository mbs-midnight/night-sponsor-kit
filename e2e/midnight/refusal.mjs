// Classifies why the wallet refused to build a transaction. The SDK rejects with an Effect FiberFailure;
// the typed error is in its Cause (Fail -> error). Coin selection that finds no usable DUST coin throws
// InsufficientFundsError('dust') ("Insufficient Funds: could not balance dust", wallet-sdk-capabilities
// balancer/Balancer.js). With zero free coins holding value, that means no coin was free; with some free,
// they could not cover the fee.
import { isInsufficientDustForFeeError } from '@midnightntwrk/wallet-sdk';

export function inner(e) {
  const key = e && typeof e === 'object' ? Object.getOwnPropertySymbols(e).find((k) => String(k).includes('FiberFailure/Cause')) : undefined;
  let c = key ? e[key] : undefined;
  for (let i = 0; c && c._tag && c._tag !== 'Fail' && i < 10; i++) c = c.left ?? c.cause;
  return c?._tag === 'Fail' ? c.error : e;
}

export const INSUFFICIENT_DUST = 'Insufficient Funds: could not balance dust';

export function classify(e, freeCoinsWithValue) {
  const i = inner(e);
  const text = `${e?.message ?? e} ${i?.message ?? ''} ${e?.cause?.message ?? e?.cause ?? ''}`;
  const noDust = (i?.constructor?.name === 'InsufficientFundsError' && i?.tokenType === 'dust') || String(i?.message ?? e?.message) === INSUFFICIENT_DUST;
  if (noDust) return freeCoinsWithValue === 0 ? 'no free coin' : `fee: no coin could pay although ${freeCoinsWithValue} coin(s) with value were free`;
  if (isInsufficientDustForFeeError(i) || /fee/i.test(text)) return 'fee';
  if (/prov|proof|zkir|6301|ECONNREFUSED|fetch failed/i.test(text)) return 'prover';
  if (/sync|not synced|stale|behind/i.test(text)) return 'sync';
  return 'other';
}
