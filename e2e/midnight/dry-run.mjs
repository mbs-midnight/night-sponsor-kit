// node dry-run.mjs: with the proof server at PROOF_SERVER_URL, (A) build a
// DUST-only transaction (an empty transaction whose only part is the DUST fee
// spend), sign and prove it, never submit; (B) prove the same empty transaction
// without balancing; (C) prove a transaction with one shielded output (zero
// value, to this wallet), which needs a real proof and no DUST, to exercise the
// wallet -> proof server path on its own.
// Prints outcomes and error messages only.
import * as ledger from '@midnightntwrk/ledger-v9';
import { WalletTransaction, isInsufficientDustForFeeError } from '@midnightntwrk/wallet-sdk';
import { readEnv } from './env.mjs';
import { PREVIEW, openWallet } from './wallet.mjs';

const env = readEnv();
const t0 = Date.now();
const w = await openWallet(env.MIDNIGHT_PREVIEW_SEED);
await w.synced(900_000);
const st = await w.state();
const pv = st.activeProtocolVersion ?? st.protocolVersion?.dust;
const d = await w.dust();
console.log(JSON.stringify({ syncedInS: Math.round((Date.now() - t0) / 1000), protocolVersion: String(pv), dustCoins: d.dustCoins.length, proofServer: PREVIEW.proofServer }));
const fresh = () => WalletTransaction.adopt('Unproven', ledger.Transaction.fromParts(PREVIEW.networkId), pv);

const out = {};
try {
  const recipe = await w.wallet.balanceUnprovenTransaction(fresh(), { ttl: new Date(Date.now() + 3_600_000), tokenKindsToBalance: ['dust'] });
  const signed = await w.wallet.signRecipe(recipe, (x) => w.keystore.signDataAsync(x));
  const f = await w.wallet.finalizeRecipe(signed);
  out.A = { outcome: 'built and proved (unexpected with no DUST)', bytes: f.serialize?.().length };
} catch (e) {
  out.A = { outcome: 'refused', insufficientDust: isInsufficientDustForFeeError(e), error: String(e?.message ?? e).slice(0, 300), cause: String(e?.cause?.message ?? e?.cause ?? '').slice(0, 200) };
}
try {
  const t1 = performance.now();
  const f = await w.wallet.finalizeRecipe({ type: 'UNPROVEN_TRANSACTION', protocolVersion: pv, transaction: fresh() });
  out.B = { outcome: 'proved (not submitted)', ms: Math.round(performance.now() - t1), type: f?.constructor?.name ?? typeof f };
} catch (e) {
  out.B = { outcome: 'failed', error: String(e?.message ?? e).slice(0, 300), cause: String(e?.cause?.message ?? e?.cause ?? '').slice(0, 300) };
}
try {
  const t = ledger.shieldedToken().raw ?? ledger.sampleRawTokenType();
  const coin = ledger.createShieldedCoinInfo(t, 0n);
  const output = ledger.ZswapOutput.new(coin, 0, w.coinPublicKey, w.encryptionPublicKey);
  const offer = ledger.ZswapOffer.fromOutput(output, t, 0n);
  const tx = WalletTransaction.adopt('Unproven', ledger.Transaction.fromParts(PREVIEW.networkId, offer), pv);
  const t1 = performance.now();
  const f = await w.wallet.finalizeRecipe({ type: 'UNPROVEN_TRANSACTION', protocolVersion: pv, transaction: tx });
  out.C = { outcome: 'proved (not submitted)', ms: Math.round(performance.now() - t1), type: f?.constructor?.name ?? typeof f };
} catch (e) {
  out.C = { outcome: 'failed', error: String(e?.message ?? e).slice(0, 300), cause: String(e?.cause?.message ?? e?.cause ?? '').slice(0, 300) };
}
console.log(JSON.stringify(out, null, 1));
await w.stop();
process.exit(0);
