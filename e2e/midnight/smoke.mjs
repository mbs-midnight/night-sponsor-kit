// node smoke.mjs [out.json]: proves the submit path before the concurrency test. Syncs, lists the DUST
// coins, builds one DUST-only transaction (an empty transaction whose only part is the DUST fee), signs,
// proves (PROOF_SERVER_URL), submits, and lists the coins again. Prints outcomes, ids and values only.
import { writeFileSync } from 'node:fs';
import * as ledger from '@midnightntwrk/ledger-v9';
import { WalletTransaction } from '@midnightntwrk/wallet-sdk';
import { listCoins } from './coins.mjs';
import { readEnv } from './env.mjs';
import { PREVIEW, openWallet, sleep } from './wallet.mjs';

const env = readEnv();
const t0 = Date.now();
const w = await openWallet(env.MIDNIGHT_PREVIEW_SEED);
await w.synced(900_000);
const st = await w.state();
const pv = st.activeProtocolVersion ?? st.protocolVersion?.dust;
const out = { syncedInS: Math.round((Date.now() - t0) / 1000), proofServer: PREVIEW.proofServer, before: await listCoins(w) };
try {
  const tx = WalletTransaction.adopt('Unproven', ledger.Transaction.fromParts(PREVIEW.networkId), pv);
  const t1 = performance.now();
  const recipe = await w.wallet.balanceUnprovenTransaction(tx, { ttl: new Date(Date.now() + 3_600_000), tokenKindsToBalance: ['dust'] });
  const signed = await w.wallet.signRecipe(recipe, (x) => w.keystore.signDataAsync(x));
  const finalized = await w.wallet.finalizeRecipe(signed);
  const proveMs = Math.round(performance.now() - t1);
  const t2 = performance.now();
  const id = await w.submit(finalized);
  out.submit = { outcome: 'submitted', id, proveMs, submitMs: Math.round(performance.now() - t2) };
} catch (e) {
  out.submit = { outcome: 'failed', error: String(e?.message ?? e).slice(0, 400), cause: String(e?.cause?.message ?? e?.cause ?? '').slice(0, 300) };
}
await sleep(30_000);
out.after = await listCoins(w);
console.log(JSON.stringify(out, null, 1));
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(out, null, 1));
await w.stop();
process.exit(0);
