// npm run record:split — record split fixtures on Cardano and Midnight Preview
// (Koios and the public Preview indexer; no credentials).
//
// Finds real stake keys that are registered once and active on Midnight, reads
// what split reads (gatherSplitFacts), sanitizes it (scripts/sanitize.ts) and
// writes test/fixtures/split/<name>.json. Tests build and check the split from
// these facts offline.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stakeAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { allRegistrations } from '../src/cardano/registrations.js';
import { starOf } from '../src/cardano/split-tx.js';
import { toJson } from '../src/check/facts.js';
import { indexerClient, indexerConfig } from '../src/midnight/indexer.js';
import { NETWORKS } from '../src/networks.js';
import { gatherSplitFacts, stakeUtxos, type SplitFacts } from '../src/split/facts.js';
import { keep, sanitize } from './sanitize.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'split');
const net = NETWORKS.preview;
const fetcher = (u: string, i?: RequestInit): Promise<Response> => fetch(u, i);
const koios = koiosClient(fetcher, net, {});
const indexer = indexerClient(fetcher, net, indexerConfig(net, {}));
const now = Math.floor(Date.now() / 1000);
keep(net.mappingValidator, net.cnightPolicy);

function save(name: string, note: string, f: SplitFacts): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${name}.json`), `${toJson({ name, kind: 'recorded', note, recordedAt: new Date(now * 1000).toISOString(), facts: sanitize(f) })}\n`);
  console.log(`  recorded ${name}`);
}

console.log('Surveying the Preview mapping validator…');
const regs = await allRegistrations(koios, net);
const count = new Map<string, number>();
for (const r of regs) count.set(r.credential, (count.get(r.credential) ?? 0) + 1);
const singles = regs.filter((r) => count.get(r.credential) === 1).sort((a, b) => b.time - a.time).slice(0, 400);

const want = {
  'with-ada-only-inputs': (u: Awaited<ReturnType<typeof stakeUtxos>>) => [1, 2, 3].includes(u.filter((x) => starOf(net, x) > 0n).length) && u.filter((x) => !x.assets.length).length >= 2,
  'many-cnight-utxos': (u: Awaited<ReturnType<typeof stakeUtxos>>) => u.filter((x) => starOf(net, x) > 0n).length >= 20,
  'too-little-ada': (u: Awaited<ReturnType<typeof stakeUtxos>>) => u.length === 1 && starOf(net, u[0]) > 0n && u[0].lovelace < 8_000_000n,
};
const done = new Set<string>();
for (const r of singles) {
  if (done.size === Object.keys(want).length) break;
  const stake = stakeAddressOf(net, r.credential);
  const utxos = await stakeUtxos(koios, stake);
  const match = Object.entries(want).find(([name, pred]) => !done.has(name) && pred(utxos));
  if (!match) continue;
  const f = await gatherSplitFacts({ net: 'preview', credential: r.credential, now, koios, indexer });
  if (!f.midnight?.status.registered) continue;
  done.add(match[0]);
  const notes: Record<string, string> = {
    'with-ada-only-inputs': 'Registered once and active; cNIGHT in one to three UTXOs, with ADA-only UTXOs beside them.',
    'many-cnight-utxos': 'Registered once and active; cNIGHT already in many UTXOs.',
    'too-little-ada': 'Registered once and active; one cNIGHT UTXO and too little ADA for ten outputs.',
  };
  save(match[0], notes[match[0]], f);
}
console.log(`${done.size} split fixtures written to test/fixtures/split/.`);
