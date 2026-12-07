// npm run record:check — record check fixtures on Cardano and Midnight Preview
// (Koios and the public Preview indexer; no credentials).
//
// It surveys the live registrations at the Preview mapping validator, looks
// for a real stake key in each state check reports, gathers that key's facts,
// sanitizes them (scripts/sanitize.ts) and writes test/fixtures/check/<name>.json.
// A state no live key shows today is derived from a recorded fixture by one
// stated change, and the file says so ("kind": "derived").
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stakeAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { parseDatum } from '../src/cardano/registrations.js';
import { gatherFacts, toJson, type CheckFacts, type PlanSummary } from '../src/check/facts.js';
import { report, type Verdict } from '../src/check/report.js';
import { indexerClient, indexerConfig } from '../src/midnight/indexer.js';
import { NETWORKS } from '../src/networks.js';
import { keep, sanitize } from './sanitize.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'check');
const net = NETWORKS.preview;
const fetcher = (u: string, i?: RequestInit): Promise<Response> => fetch(u, i);
const koios = koiosClient(fetcher, net, {});
const indexer = indexerClient(fetcher, net, indexerConfig(net, {}));
const otherKoios = { preprod: koiosClient(fetcher, NETWORKS.preprod, {}) };
const now = Math.floor(Date.now() / 1000);
keep(net.mappingValidator, net.cnightPolicy, NETWORKS.preprod.mappingValidator);

interface Fixture {
  name: string;
  kind: 'recorded' | 'derived';
  note: string;
  recordedAt?: string;
  from?: string;
  expect: { verdict: Verdict; code: 0 | 2 };
  facts: CheckFacts;
}

const fixtures = new Map<string, Fixture>();

function save(f: Fixture): void {
  const r = report(f.facts);
  if (r.verdict !== f.expect.verdict || r.code !== f.expect.code) {
    console.log(`  ! ${f.name}: expected ${f.expect.verdict}, report() says ${r.verdict}; not written`);
    return;
  }
  fixtures.set(f.name, f);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${f.name}.json`), `${toJson(f)}\n`);
  console.log(`  ${f.kind.padEnd(8)} ${f.name} → ${r.verdict}`);
}

async function facts(credential: string, opts: { cardanoOnly?: boolean; expectDust?: string; plan?: PlanSummary } = {}): Promise<CheckFacts> {
  return gatherFacts({ net: 'preview', credential, now, koios, otherKoios, indexer: opts.cardanoOnly ? undefined : indexer, cardanoOnly: Boolean(opts.cardanoOnly), expectDust: opts.expectDust, plan: opts.plan });
}

function recorded(name: string, note: string, f: CheckFacts, verdict: Verdict, code: 0 | 2 = 2): void {
  save({ name, kind: 'recorded', note, recordedAt: new Date(now * 1000).toISOString(), expect: { verdict, code }, facts: sanitize(f) });
}

function derived(name: string, from: string, note: string, change: (f: CheckFacts) => void, verdict: Verdict, code: 0 | 2 = 2): void {
  const base = fixtures.get(from);
  if (!base) {
    console.log(`  ! ${name}: no ${from} fixture to derive from`);
    return;
  }
  const f = structuredClone(base.facts);
  change(f);
  save({ name, kind: 'derived', from, note, expect: { verdict, code }, facts: f });
}

// ---- Survey ----------------------------------------------------------------
console.log('Surveying the Preview mapping validator…');
const regs: { credential: string; time: number; dust?: string }[] = [];
for (let off = 0; ; off += 500) {
  const rows = await koios.post<{ block_time: number; inline_datum?: { bytes?: string } }[]>(`/address_utxos?offset=${off}&limit=500`, { _addresses: [net.mappingValidator], _extended: true });
  for (const r of rows) {
    const d = parseDatum(r.inline_datum?.bytes ?? undefined);
    if (d) regs.push({ credential: d.credential, time: r.block_time, dust: d.dust });
  }
  if (rows.length < 500) break;
}
const byCred = new Map<string, number>();
for (const r of regs) byCred.set(r.credential, (byCred.get(r.credential) ?? 0) + 1);
const singles = regs.filter((r) => byCred.get(r.credential) === 1);
const dups = [...byCred].filter(([, n]) => n > 1).map(([c]) => c);
console.log(`${regs.length} live registrations, ${byCred.size} keys, ${dups.length} with duplicates`);

// Classify single-registration keys cheaply: Midnight status (10 per query) and cNIGHT UTXOs (Koios, 50 per call).
interface Cand { credential: string; stake: string; time: number; registered: boolean; utxos: { time: number; star: bigint }[]; following: boolean }
const sample = singles.sort((a, b) => b.time - a.time).slice(0, 400);
const cands: Cand[] = [];
for (let i = 0; i < sample.length; i += 50) {
  const part = sample.slice(i, i + 50);
  const stakes = part.map((r) => stakeAddressOf(net, r.credential));
  const rows = await koios.post<{ stake_address: string; block_time: number; asset_list?: { policy_id: string; asset_name: string | null; quantity: string }[] }[]>('/account_utxos', { _stake_addresses: stakes, _extended: true });
  const statuses = new Map<string, boolean>();
  for (let j = 0; j < stakes.length; j += 10) {
    const d = await indexer.query<{ dustGenerationStatus: { cardanoRewardAddress: string; registered: boolean }[] }>('query($a:[CardanoRewardAddress!]!){ dustGenerationStatus(cardanoRewardAddresses:$a){ cardanoRewardAddress registered } }', { a: stakes.slice(j, j + 10) });
    for (const s of d.dustGenerationStatus) statuses.set(s.cardanoRewardAddress, s.registered);
  }
  part.forEach((r, j) => {
    const utxos = rows
      .filter((u) => u.stake_address === stakes[j])
      .map((u) => ({ time: u.block_time, star: (u.asset_list ?? []).filter((a) => a.policy_id === net.cnightPolicy && (a.asset_name ?? '') === '').reduce((n, a) => n + BigInt(a.quantity), 0n) }))
      .filter((u) => u.star > 0n);
    cands.push({ credential: r.credential, stake: stakes[j], time: r.time, registered: statuses.get(stakes[j]) ?? false, utxos, following: true });
  });
}
const pick = (pred: (c: Cand) => boolean): Cand | undefined => cands.find(pred);
const H = 3600;
const found = {
  splitNext: pick((c) => c.registered && c.utxos.length === 1 && c.utxos[0].star >= 1_000_000n),
  multi: pick((c) => c.registered && c.utxos.length >= 3 && c.utxos.every((u) => u.time >= c.time) && now - Math.max(...c.utxos.map((u) => u.time)) > 8 * 24 * H),
  ramping: pick((c) => c.registered && c.utxos.length >= 2 && c.utxos.every((u) => u.time >= c.time && now - u.time > net.waitHours * H && now - u.time < 6 * 24 * H)),
  recentNight: pick((c) => c.registered && c.utxos.some((u) => now - u.time < net.waitHours * H)),
  noNight: pick((c) => c.utxos.length === 0 && now - c.time > 24 * H),
  notPickedUp: pick((c) => !c.registered && c.utxos.length > 0 && now - c.time > 24 * H),
  fresh: pick((c) => now - c.time < net.waitHours * H),
  beforeReg: pick((c) => c.registered && c.utxos.length >= 2 && c.utxos.some((u) => u.time < c.time)),
};
console.log(Object.entries(found).map(([k, v]) => `${k}: ${v ? 'found' : '—'}`).join(', '));

// ---- Recorded ----------------------------------------------------------------
console.log('Recording…');
if (dups[0]) recorded('registration-duplicates', 'A stake key with two or more live registrations on Preview.', await facts(dups[0]), 'REGISTRATION FINDING');
if (found.splitNext) {
  const f = await facts(found.splitNext.credential);
  recorded('split-next', 'Registered once and active; the DApp consolidated the cNIGHT into one UTXO, so the split is next.', f, 'SPLIT next');
  recorded('registration-ok-cardano-only', 'The same kind of key with --cardano-only.', await facts(found.splitNext.credential, { cardanoOnly: true }), 'REGISTRATION ok', 0);
  const other = found.multi ?? found.ramping;
  const otherDust = other ? regs.find((r) => r.credential === other.credential)?.dust : undefined;
  if (otherDust) recorded('dust-address-finding', 'Recorded with --dust set to another key\'s DUST address.', await facts(found.splitNext.credential, { expectDust: otherDust }), 'DUST ADDRESS FINDING');
}
if (found.multi) recorded('ready-cap', 'Several cNIGHT UTXOs created after the registration and held for over a week: every UTXO at cap. No --plan, so READY is full cap.', await facts(found.multi.credential), 'READY', 0);
if (found.ramping) recorded('ramping-cap', 'cNIGHT UTXOs counted and generating, under a week old: not yet at cap.', await facts(found.ramping.credential), 'RAMPING');
if (found.recentNight) {
  const f = await facts(found.recentNight.credential);
  recorded('wait-recent-night', 'cNIGHT received within the 2.5 h Preview wait.', f, report(sanitize(f)).verdict === 'SPLIT next' ? 'SPLIT next' : 'WAIT FINDING');
}
if (found.noNight) recorded('night-no-cnight', 'Registered once, holds no cNIGHT.', await facts(found.noNight.credential), 'NIGHT FINDING');
if (found.notPickedUp) recorded('escalate-not-picked-up', 'One registration over 24 hours old that Midnight does not report as registered.', await facts(found.notPickedUp.credential), 'ESCALATE FINDING');
if (found.fresh) recorded('wait-fresh', 'A registration made within the 2.5 h Preview wait.', await facts(found.fresh.credential), 'WAIT FINDING');
if (found.beforeReg) recorded('night-before-registration', 'Some cNIGHT UTXOs predate the registration and never count.', await facts(found.beforeReg.credential), 'NIGHT FINDING');

// A cNIGHT holder that never registered.
const holders = await koios.get<{ stake_address: string | null; quantity: string }[]>(`/policy_asset_addresses?_asset_policy=${net.cnightPolicy}&limit=200`);
const registeredStakes = new Set(regs.map((r) => stakeAddressOf(net, r.credential)));
const unreg = holders.find((h) => h.stake_address && !registeredStakes.has(h.stake_address));
if (unreg?.stake_address) {
  const { bech32Decode, hex } = await import('../src/cardano/address.js');
  const cred = hex(bech32Decode(unreg.stake_address)!.bytes.slice(1));
  recorded('registration-none', 'A Preview stake key holding cNIGHT with no registration.', await facts(cred), 'REGISTRATION FINDING');
}
// A key registered on Preprod only, checked on Preview.
const pre = await otherKoios.preprod.post<{ inline_datum?: { bytes?: string } }[]>('/address_utxos?limit=50', { _addresses: [NETWORKS.preprod.mappingValidator], _extended: true });
for (const r of pre) {
  const d = parseDatum(r.inline_datum?.bytes ?? undefined);
  if (d && !byCred.has(d.credential)) {
    recorded('registration-other-network', 'A key registered on Preprod, checked on Preview.', await facts(d.credential), 'REGISTRATION FINDING');
    break;
  }
}

// ---- Derived ------------------------------------------------------------------
console.log('Deriving the states no live key shows today…');
const reg0 = (f: CheckFacts) => f.live[0];
const asOf = (h: number) => (f: CheckFacts) => {
  f.now = reg0(f).time + h * H;
  f.midnight!.status = { ...f.midnight!.status, registered: false, utxoTxHash: null, utxoOutputIndex: null };
};
if (!fixtures.has('wait-fresh')) derived('wait-fresh', 'split-next', 'now = 1 h after the registration, and Midnight not registered yet', asOf(1), 'WAIT FINDING');
derived('wait-later-than-usual', 'split-next', 'now = 13 h after the registration, Midnight not registered', asOf(13), 'WAIT FINDING');
if (!fixtures.has('escalate-not-picked-up')) derived('escalate-not-picked-up', 'split-next', 'now = 25 h after the registration, Midnight not registered', asOf(25), 'ESCALATE FINDING');
derived('wait-following-older', 'split-next', 'now = 1 h after the registration; Midnight follows another registration UTXO', (f) => {
  f.now = reg0(f).time + H;
  f.midnight!.status = { ...f.midnight!.status, utxoTxHash: 'ab'.repeat(32), utxoOutputIndex: 0 };
}, 'WAIT FINDING');
derived('escalate-dust-mismatch', 'split-next', 'the registration datum names another DUST key than Midnight reports', (f) => {
  reg0(f).dust = `ff${reg0(f).dust!.slice(2)}`;
}, 'ESCALATE FINDING');
derived('registration-removed', 'split-next', 'no live registration; history ends with its removal an hour after it was made', (f) => {
  const r = reg0(f);
  f.history!.events.push({ type: 'removed', ref: `${r.tx}#${r.ix}`, tx: 'cd'.repeat(32), time: r.time + H, dust: r.dust });
  f.live = [];
  f.midnight!.status = { ...f.midnight!.status, registered: false };
}, 'REGISTRATION FINDING');
if (!fixtures.has('night-no-cnight')) derived('night-no-cnight', 'split-next', 'no cNIGHT UTXOs', (f) => { f.utxos = []; }, 'NIGHT FINDING');
derived('night-other-asset-name', 'split-next', 'the only token under the policy has another asset name', (f) => {
  f.utxos = f.utxos.map((u) => ({ ...u, otherNameStar: u.star, star: 0n }));
}, 'NIGHT FINDING');

const PLAN_FOR = (f: CheckFacts, readyBy: 'share' | 'cap', shareDust = 0.5): PlanSummary => {
  const sizes = f.utxos.map((u) => u.star);
  return { network: 'preview', utxoCount: sizes.length, sizesStar: sizes, nightStar: sizes.reduce((a, b) => a + b, 0n), readyBy, sizedBy: readyBy === 'share' ? 'daily burn' : 'peak size', shareDust };
};
derived('split-next-with-plan', 'ready-cap', 'with a plan for twice as many UTXOs', (f) => {
  const p = PLAN_FOR(f, 'cap');
  const half = p.sizesStar.flatMap((s) => [s / 2n, s - s / 2n]);
  f.plan = { ...p, utxoCount: half.length, sizesStar: half };
}, 'SPLIT next');
derived('ready-share-with-plan', 'ready-cap', 'with a plan sized by daily burn (READY at the share)', (f) => { f.plan = PLAN_FOR(f, 'share'); }, 'READY', 0);
derived('ready-cap-aggregate', 'ready-cap', 'per-UTXO subscription unavailable; the indexer totals are used', (f) => {
  delete f.midnight!.perUtxo;
  f.midnight!.perUtxoError = 'the subscription needs a WebSocket URL that takes no header; set INDEXER_WS_URL to use it with this indexer';
}, 'READY', 0);
const youngOutputs = (ageS: number) => (f: CheckFacts) => {
  f.utxos = f.utxos.map((u) => ({ ...u, time: f.now - ageS - net.waitHours * H }));
  for (const o of f.midnight!.perUtxo?.outputs ?? []) { o.ctime = f.now - ageS; o.initialValue = 0n; }
};
if (!fixtures.has('ramping-cap')) derived('ramping-cap', 'ready-cap', 'outputs created a day ago (READY at cap, a week)', youngOutputs(24 * H), 'RAMPING');
derived('ramping-share-with-plan', 'ready-cap', 'outputs created 1 minute ago; plan sized by daily burn with a 0.5 DUST share', (f) => { youngOutputs(60)(f); f.plan = PLAN_FOR(f, 'share'); }, 'RAMPING');
derived('wait-split-recent', 'ready-cap', 'the cNIGHT UTXOs arrived 1 h ago and Midnight counts none yet', (f) => {
  f.utxos = f.utxos.map((u) => ({ ...u, time: f.now - H }));
  f.live[0].time = f.now - 10 * H;
  f.midnight!.perUtxo = { outputs: [], atBlock: f.midnight!.perUtxo?.atBlock ?? 0 };
  for (const r of f.midnight!.registrations) r.nightBalance = 0n;
}, 'WAIT FINDING');
derived('night-uncounted-old', 'ready-cap', 'Midnight counts none of cNIGHT held for over 24 hours', (f) => {
  f.midnight!.perUtxo = { outputs: [], atBlock: f.midnight!.perUtxo?.atBlock ?? 0 };
  for (const r of f.midnight!.registrations) r.nightBalance = 0n;
}, 'NIGHT FINDING');
if (!fixtures.has('night-before-registration')) derived('night-before-registration', 'ready-cap', 'one cNIGHT UTXO is older than the registration', (f) => { f.utxos[0].time = f.live[0].time - H; }, 'NIGHT FINDING');
derived('night-duplicate-window', 'ready-cap', 'a second registration was live for an hour around one UTXO\'s creation', (f) => {
  const t = f.utxos[0].time;
  f.history!.events.push({ type: 'registered', ref: `${'ee'.repeat(32)}#0`, tx: 'ee'.repeat(32), time: t - 60, dust: f.live[0].dust }, { type: 'removed', ref: `${'ee'.repeat(32)}#0`, tx: 'ef'.repeat(32), time: t + 3540, dust: f.live[0].dust });
  f.history!.events.sort((a, b) => a.time - b.time);
}, 'NIGHT FINDING');

console.log(`\n${fixtures.size} fixtures written to test/fixtures/check/.`);
