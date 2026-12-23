// demo: build the committed fixtures once, from the kit's own outputs (which stay git-ignored under e2e/out):
//   site/data/sign-{register,split,repair}.json  the review screen: a summary.json, in plain fields
//   site/data/replay-ten.json                     the ten-at-once run on Preview (docs/e2e-preview.md)
// Only counts, amounts and times are kept: no addresses, transaction ids or keys, and no CBOR.
//
//   tsx demo/scripts/fixtures.ts --register <register.summary.json> --split <split.summary.json>
//                                --repair <deregister.summary.json> --ten <7b-concurrency-clean.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NETWORKS, type NetworkKey } from '../../src/networks.js';
import { leaks, toHour } from './card.js';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../site/data');

interface Asset { policy: string; name: string; quantity: string }
interface Io { lovelace: string; assets?: Asset[] }
interface Summary {
  kind: string; network: NetworkKey; createdAt: string; fee: string; ttl: { time: string };
  inputs: Io[]; outputs: Io[]; signers: string[]; credential: string; invariants: string[];
  authPolicy?: string; registrations?: { status: string; lovelace: string }[];
}

export interface SignFixture {
  format: 1;
  kind: 'register' | 'split' | 'repair';
  network: string;
  builtAt: string;
  feeLovelace: string;
  validHours: number;
  signers: { payment: number; stake: boolean };
  /** cNIGHT spent and where it goes back, in STAR. */
  nightIn: string;
  nightOut: string[];
  /** register: the deposit the registration locks; repair: the deposits returned. */
  depositLovelace?: string;
  returnedLovelace?: string;
  removed?: number;
  /** Tokens other than cNIGHT that come back, by count of kinds. */
  otherTokens: number;
  /** The kit's own checks, as it wrote them: engineer details only. */
  checks: string[];
}

export function signFixture(s: Summary, kind: SignFixture['kind']): SignFixture {
  const net = NETWORKS[s.network];
  const isNight = (a: Asset) => a.policy === net.cnightPolicy && a.name === net.cnightAssetName;
  const night = (io: Io) => (io.assets ?? []).filter(isNight).reduce((t, a) => t + BigInt(a.quantity), 0n);
  const others = new Set(s.inputs.flatMap((i) => (i.assets ?? []).filter((a) => !isNight(a)).map((a) => `${a.policy}.${a.name}`)));
  const lock = s.authPolicy ? s.outputs.find((o) => (o.assets ?? []).some((a) => a.policy === s.authPolicy)) : undefined;
  const removed = s.registrations?.filter((r) => r.status === 'REMOVED') ?? [];
  return {
    format: 1,
    kind,
    network: s.network,
    // To the hour, like every wallet time on the site.
    builtAt: new Date(toHour(Date.parse(s.createdAt) / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
    feeLovelace: s.fee,
    validHours: Math.round((Date.parse(s.ttl.time) - Date.parse(s.createdAt)) / 3_600_000),
    signers: { payment: s.signers.filter((k) => k !== s.credential).length, stake: s.signers.includes(s.credential) },
    nightIn: s.inputs.reduce((t, i) => t + night(i), 0n).toString(),
    nightOut: s.outputs.map(night).filter((n) => n > 0n).map(String),
    ...(kind === 'register' && lock ? { depositLovelace: lock.lovelace } : {}),
    ...(kind === 'repair' ? { removed: removed.length, returnedLovelace: removed.reduce((t, r) => t + BigInt(r.lovelace), 0n).toString() } : {}),
    otherTokens: others.size,
    checks: s.invariants,
  };
}

interface TenRun {
  start: { at: string; coins: { dust: number; ratePerHour: number }[] };
  builds: { k: number; outcome: string; ms: number; coinTaken?: string[]; kind?: string }[];
  submitAllMs: number;
  includedIn: { height: number; timestamp: number }[];
}

export function tenFixture(r: TenRun) {
  const heights = [...new Set(r.includedIn.map((b) => b.height))];
  return {
    format: 1,
    recorded: true,
    network: 'preview',
    startedAt: r.start.at,
    parts: r.start.coins.length,
    dustEach: Math.min(...r.start.coins.map((c) => c.dust)),
    ratePerHour: r.start.coins[0].ratePerHour,
    // Which part (1-based, by output index) each build took, in order; the refused one takes none.
    builds: r.builds.map((b) => ({ k: b.k, ms: b.ms, part: b.coinTaken?.[0] ? Number(b.coinTaken[0].split('#')[1]) + 1 : null, refused: b.outcome !== 'built and held', why: b.kind ?? null })),
    submitAllMs: r.submitAllMs,
    blocks: heights,
    blockTime: new Date(r.includedIn[0].timestamp).toISOString(),
  };
}

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  if (i < 0) throw new Error(`missing ${name}`);
  return process.argv[i + 1];
}

function write(name: string, data: unknown): void {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const found = leaks(text);
  if (found.length) throw new Error(`${name}: refusing to write, it contains ${found.join(', ')}`);
  writeFileSync(join(OUT, name), text);
  console.log(`wrote ${name}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
  write('sign-register.json', signFixture(read(arg('--register')), 'register'));
  write('sign-split.json', signFixture(read(arg('--split')), 'split'));
  write('sign-repair.json', signFixture(read(arg('--repair')), 'repair'));
  write('replay-ten.json', tenFixture(read(arg('--ten'))));
}
