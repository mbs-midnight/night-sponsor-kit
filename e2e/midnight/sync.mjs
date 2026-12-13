// node sync.mjs: opens the throwaway wallet from .env.preview, waits for it to
// sync with Preview, and prints counts and the derived DUST address only.
import { MidnightBech32m } from '@midnightntwrk/wallet-sdk';
import { readEnv } from './env.mjs';
import { openWallet, sleep } from './wallet.mjs';

const env = readEnv();
const t0 = Date.now();
const w = await openWallet(env.MIDNIGHT_PREVIEW_SEED);
let st;
for (;;) {
  st = await w.state();
  const p = (x) => x?.progress ?? x?.state?.progress;
  const dp = st?.dust?.progress, up = st?.unshielded?.progress, sp = st?.shielded?.progress;
  const line = (n, x) => `${n} connected=${x?.isConnected} applied=${x?.appliedIndex ?? x?.appliedId} highest=${x?.highestRelevantWalletIndex ?? x?.highestTransactionId ?? x?.highestIndex}`;
  console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s  ${line('dust', dp)} | ${line('unshielded', up)} | ${line('shielded', sp)} | synced=${st?.isSynced}`);
  if (st?.isSynced) break;
  if (Date.now() - t0 > 900_000) { console.log('not synced within 15 min'); break; }
  await sleep(10_000);
}
const d = await w.dust();
const dustAddr = MidnightBech32m.encode('preview', st.dust.address).asString();
console.log(JSON.stringify({ syncedInS: Math.round((Date.now() - t0) / 1000), nightUtxos: d.nightUtxos.length, dustCoins: d.dustCoins.length, dustBalance: String(d.balance), walletDustAddressMatchesEnv: dustAddr === env.DUST_ADDRESS }));
await w.stop();
process.exit(0);
