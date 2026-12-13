// npx tsx e2e/fixture-from-check.ts <check --json file> <name> "<note>"
// Turns a check --json result from the Preview end-to-end into a sanitized
// recorded fixture in test/fixtures/check/, the same way record:check does.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromJson, toJson, type CheckFacts } from '../src/check/facts.js';
import { report, type Verdict } from '../src/check/report.js';
import { NETWORKS } from '../src/networks.js';
import { cnightNonce } from '../src/midnight/dust.js';
import { keep, sanitize } from '../scripts/sanitize.js';

const [file, name, note] = process.argv.slice(2);
const out = fromJson<{ verdict: Verdict; code: 0 | 2; facts: CheckFacts }>(readFileSync(file, 'utf8'));
for (const n of Object.values(NETWORKS)) keep(n.mappingValidator, n.cnightPolicy, n.cnightAssetName);
const facts = sanitize(out.facts);
// backingNight is a hash of the Cardano txid#index (cnightNonce): recompute it from the sanitized
// reference so the fixture keeps the pairing; an output whose UTXO the facts don't hold is just mapped.
const byNonce = new Map<string, string>();
const orig = [...out.facts.utxos, ...(out.facts.shared?.utxos ?? [])];
const mapped = [...facts.utxos, ...(facts.shared?.utxos ?? [])];
orig.forEach((u, i) => byNonce.set(cnightNonce(u.ref), mapped[i].ref));
let repaired = 0;
facts.midnight?.perUtxo?.outputs.forEach((o, i) => {
  const was = out.facts.midnight!.perUtxo!.outputs[i].backingNight;
  const ref = was ? byNonce.get(was) : undefined;
  if (ref) { o.backingNight = cnightNonce(ref); repaired++; }
});
const r = report(facts);
if (r.verdict !== out.verdict || r.code !== out.code) throw new Error(`sanitized facts give ${r.verdict}, the run gave ${out.verdict}`);
const fixture = { name, kind: 'recorded', note, recordedAt: new Date(Number(out.facts.now) * 1000).toISOString(), expect: { verdict: out.verdict, code: out.code }, facts };
writeFileSync(join('test', 'fixtures', 'check', `${name}.json`), `${toJson(fixture)}\n`);
console.log(`${name} → ${r.verdict}${repaired ? ` (${repaired} backingNight recomputed from sanitized references)` : ''}`);
