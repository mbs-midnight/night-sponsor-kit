// node concurrency.mjs <clean|actual|auto|wait-clean> [out.json]: SPEC open question 1 on Preview, for cNIGHT.
// Does each cNIGHT UTXO back its own DUST coin, so N UTXOs give N transactions in flight?
//
// 1. Sync and list every DUST coin, named by its Cardano cNIGHT UTXO (coins.mjs).
// 2. clean:  start only if exactly 10 coins hold value and all 10 come from the split; else exit 3.
//    actual: N = every coin with value (used when an extra coin still held value at 04:10Z).
//    auto:   wait in the same session, checking every 30 s, for the clean case until FALLBACK_AT
//            (default 2026-12-13T04:10:00Z); then run actual, and record why.
//    wait-clean: wait the same way for the clean case, never fall back; give up (exit 3) at GIVE_UP_AT
//            (default 2026-12-13T06:15:00Z).
// 3. Build DUST-only transactions one by one, holding each (built, signed, proved, not submitted),
//    until a build is refused: expect N built and build N+1 refused for insufficient DUST.
// 4. Submit all N together; confirm each in a block via the indexer.
// Prints coin values, outcomes and transaction ids only.
import { writeFileSync } from 'node:fs';
import * as ledger from '@midnightntwrk/ledger-v9';
import { WalletTransaction } from '@midnightntwrk/wallet-sdk';
import { listCoins } from './coins.mjs';
import { classify, inner } from './refusal.mjs';
import { readEnv } from './env.mjs';
import { PREVIEW, gql, openWallet, sleep, until } from './wallet.mjs';

const mode = process.argv[2];
if (!['clean', 'actual', 'auto', 'wait-clean'].includes(mode)) { console.error('usage: node concurrency.mjs <clean|actual|auto|wait-clean> [out.json]'); process.exit(2); }
const FALLBACK_AT = new Date(process.env.FALLBACK_AT ?? '2026-12-13T04:10:00Z');
const SPLIT = '23a43ba30c615baa24fc7536186fdf3eecdec0aea8e38c8ba392823a7894e3eb';
const save = (o) => { if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(o, null, 1)); };

const env = readEnv();
const t0 = Date.now();
const w = await openWallet(env.MIDNIGHT_PREVIEW_SEED);
await w.synced(900_000);
const st = await w.state();
const pv = st.activeProtocolVersion ?? st.protocolVersion?.dust;
const out = { mode, syncedInS: Math.round((Date.now() - t0) / 1000), proofServer: PREVIEW.proofServer, waited: [] };
const look = async () => {
  const l = await listCoins(w);
  const valued = l.coins.filter((c) => c.dust > 0);
  const fromSplit = valued.filter((c) => c.cardano.startsWith(`${SPLIT}#`));
  return { l, valued, clean: valued.length === 10 && fromSplit.length === 10, pre: { at: l.at, coinsWithValue: valued.length, fromSplit: fromSplit.length, others: valued.filter((c) => !fromSplit.includes(c)).map((c) => ({ cardano: c.cardano, dust: c.dust, dtime: c.dtime })) } };
};
let v = await look();
if (mode === 'auto') {
  // The fallback is only for an extra coin still holding value: it never runs before all 10 split coins are there.
  const GIVE_UP = new Date(FALLBACK_AT.getTime() + 2 * 3_600_000);
  while (!v.clean && (new Date() < FALLBACK_AT || v.pre.fromSplit < 10)) {
    if (new Date() >= GIVE_UP) { out.outcome = `not started: by ${GIVE_UP.toISOString()} only ${v.pre.fromSplit} split coin(s) held value`; console.log(out.outcome); out.start = v.l; save(out); await w.stop(); process.exit(3); }
    out.waited.push(v.pre);
    console.log(`waiting for the clean case: ${JSON.stringify(v.pre)}`);
    await sleep(30_000);
    v = await look();
  }
  out.case = v.clean ? 'clean: exactly 10 coins with value, all from the split' : `actual: at ${FALLBACK_AT.toISOString()} ${v.pre.others.length} other coin(s) still held value (${v.pre.others.map((c) => `${c.cardano} ${c.dust} DUST`).join('; ')}), so N = the actual count`;
  console.log(`case: ${out.case}`);
}
if (mode === 'wait-clean') {
  const GIVE_UP = new Date(process.env.GIVE_UP_AT ?? '2026-12-13T06:15:00Z');
  while (!v.clean) {
    if (new Date() >= GIVE_UP) { out.outcome = `not started: by ${GIVE_UP.toISOString()} the clean case (exactly 10 coins with value, all from the split) did not hold: ${JSON.stringify(v.pre)}`; console.log(out.outcome); out.start = v.l; save(out); await w.stop(); process.exit(3); }
    out.waited.push(v.pre);
    console.log(`waiting for the clean case: ${JSON.stringify(v.pre)}`);
    await sleep(30_000);
    v = await look();
  }
  out.case = 'clean: exactly 10 coins with value, all from the split';
  console.log(`case: ${out.case}`);
}
out.start = v.l;
out.precondition = v.pre;
const valued = v.valued;
console.log(JSON.stringify(out.start, null, 1));
if (mode === 'clean' && !v.clean) {
  out.outcome = 'not started: the clean case needs exactly 10 coins with value, all from the split';
  console.log(out.outcome, JSON.stringify(out.precondition));
  save(out); await w.stop(); process.exit(3);
}
const N = valued.length;
out.N = N;

const dustOnly = async () => {
  const tx = WalletTransaction.adopt('Unproven', ledger.Transaction.fromParts(PREVIEW.networkId), pv);
  const recipe = await w.wallet.balanceUnprovenTransaction(tx, { ttl: new Date(Date.now() + 3_600_000), tokenKindsToBalance: ['dust'] });
  const signed = await w.wallet.signRecipe(recipe, (x) => w.keystore.signDataAsync(x));
  return w.wallet.finalizeRecipe(signed);
};

out.builds = [];
const held = [];
for (let k = 1; k <= N + 1; k++) {
  const before = await listCoins(w);
  const t1 = performance.now();
  let step;
  try {
    held.push(await dustOnly());
    step = { k, outcome: 'built and held' };
  } catch (e) {
    const free = before.coins.filter((c) => c.dust > 0).length;
    step = { k, outcome: 'refused', freeCoinsWithValueBefore: free, innerError: { name: inner(e)?.constructor?.name ?? null, message: String(inner(e)?.message ?? ''), tokenType: inner(e)?.tokenType ?? null }, kind: classify(e, free), error: String(e?.message ?? e), cause: e?.cause ? String(e.cause?.message ?? e.cause) : null, errorName: e?.constructor?.name ?? null };
  }
  step.ms = Math.round(performance.now() - t1);
  const after = await listCoins(w);
  const left = new Set(after.coins.filter((c) => c.dust > 0).map((c) => c.cardano));
  step.coinTaken = before.coins.filter((c) => c.dust > 0 && !left.has(c.cardano)).map((c) => c.cardano);
  step.availableWithValueAfter = left.size;
  out.builds.push(step);
  console.log(`build ${k}: ${step.outcome}${step.error ? ` (${step.error.slice(0, 120)})` : ''}; took ${step.coinTaken.join(', ') || 'no coin'}; ${left.size} available with value after; ${step.ms} ms`);
  if (step.outcome === 'refused') break;
}
out.inFlightHeld = held.length;

const t2 = Date.now();
out.submitted = await Promise.all(held.map((f) => w.submit(f).catch((e) => `ERR ${String(e?.message ?? e).slice(0, 200)}`)));
out.submitAllMs = Date.now() - t2;
console.log('submitted', JSON.stringify(out.submitted));
const ok = out.submitted.filter((x) => !x.startsWith('ERR'));
try {
  out.includedIn = await until('all included', async () => {
    const d = await gql(`{ ${ok.map((id, i) => `t${i}: transactions(offset:{identifier:"${id}"}) { __typename ... on RegularTransaction { hash block { height timestamp } } }`).join(' ')} }`);
    const rows = Object.values(d).map((x) => x?.[0]);
    return rows.every((r) => r?.block) ? rows.map((r) => ({ hash: r.hash, height: r.block.height, timestamp: r.block.timestamp })) : undefined;
  }, 600_000, 3000);
} catch (e) { out.includedIn = `not all included: ${String(e?.message ?? e).slice(0, 200)}`; }
out.submitToAllIncludedS = (Date.now() - t2) / 1000;
out.end = await listCoins(w);
out.outcome = `${held.length} built and held at once from ${N} coins; build ${held.length + 1} ${out.builds.at(-1)?.outcome === 'refused' ? 'refused' : 'not refused'}; ${ok.length} submitted; ${Array.isArray(out.includedIn) ? `all ${out.includedIn.length} in blocks` : out.includedIn}`;
console.log(out.outcome);

// Pass only if: the N held builds each took exactly one coin, all different; build N+1 was refused
// because no coin was free (insufficient DUST, zero free coins with value); all N landed. Anything else fails.
const heldSteps = out.builds.filter((b) => b.outcome === 'built and held');
const last = out.builds.at(-1);
const coins = heldSteps.map((b) => b.coinTaken);
const distinct = new Set(coins.flat());
const checks = {
  [`${N} builds held`]: heldSteps.length === N && out.builds.slice(0, N).every((b) => b.outcome === 'built and held'),
  'each held build took exactly one coin': coins.every((c) => c.length === 1),
  'every held build took a different coin': distinct.size === coins.length,
  [`build ${N + 1} refused because no coin was free`]: out.builds.length === N + 1 && last.outcome === 'refused' && last.kind === 'no free coin',
  [`all ${N} submitted and in blocks`]: ok.length === N && Array.isArray(out.includedIn) && out.includedIn.length === N,
};
const firstRefusal = out.builds.find((b) => b.outcome === 'refused');
out.verdict = {
  pass: Object.values(checks).every(Boolean),
  checks,
  coinsTaken: heldSteps.map((b) => ({ build: b.k, coin: b.coinTaken })),
  refusal: firstRefusal ? { build: firstRefusal.k, kind: firstRefusal.kind, freeCoinsWithValueBefore: firstRefusal.freeCoinsWithValueBefore, errorName: firstRefusal.errorName, error: firstRefusal.error, cause: firstRefusal.cause } : 'no build was refused',
};
out.verdict.summary = out.verdict.pass
  ? `PASS: ${N} coins, ${N} transactions held at once, each on its own coin; build ${N + 1} refused because no coin was free; all ${N} landed.`
  : `FAIL: ${Object.entries(checks).filter(([, v]) => !v).map(([k]) => k).join('; ')}${firstRefusal && firstRefusal.kind !== 'no free coin' ? ` (refusal at build ${firstRefusal.k}: ${firstRefusal.kind})` : ''}.`;
console.log(JSON.stringify(out.verdict, null, 1));
save(out);
await w.stop();
process.exit(0);
