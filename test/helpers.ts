// Replays recorded answers (test/fixtures, refreshed with `npm run record`).
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Fetcher } from '../src/http.js';
import type { Estimate } from '../src/estimator/client.js';
import { cardanoParams, koiosClient, type CardanoParams } from '../src/cardano/koios.js';
import { NETWORKS, type NetworkKey } from '../src/networks.js';
import type { Deps } from '../src/commands/plan.js';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

export interface Recorded<T = unknown> {
  url: string;
  method: string;
  status: number;
  body: T;
}

export function fixture<T = unknown>(path: string): Recorded<T> {
  return JSON.parse(readFileSync(join(FIXTURES, path), 'utf8')) as Recorded<T>;
}

export const estimateFixture = (name: string): Estimate => fixture<Estimate>(`estimator/${name}.json`).body;

/** Every recorded GET, by URL. */
function recordedGets(): Map<string, Recorded> {
  const map = new Map<string, Recorded>();
  for (const dir of ['estimator', 'koios']) {
    for (const f of readdirSync(join(FIXTURES, dir))) {
      const rec = fixture(`${dir}/${f}`);
      if (rec.method === 'GET') map.set(rec.url, rec);
    }
  }
  return map;
}

const respond = (rec: { status: number; body: unknown }): Response =>
  new Response(JSON.stringify(rec.body), { status: rec.status, headers: { 'Content-Type': 'application/json' } });

/** A fetcher that answers from the fixtures, plus any overrides; anything else is a test failure. */
export function replayFetcher(overrides: Record<string, { status: number; body: unknown }> = {}): Fetcher & { calls: string[] } {
  const gets = recordedGets();
  const calls: string[] = [];
  const f = async (url: string): Promise<Response> => {
    calls.push(url);
    const hit = overrides[url] ?? gets.get(url);
    if (!hit) throw new Error(`no recorded answer for ${url}`);
    return respond(hit);
  };
  return Object.assign(f, { calls });
}

export async function recordedParams(key: NetworkKey): Promise<CardanoParams> {
  return cardanoParams(koiosClient(replayFetcher(), NETWORKS[key], {}));
}

export interface Captured extends Deps {
  out: string[];
  err: string[];
  files: Map<string, string>;
}

export function captureDeps(over: Partial<Deps> = {}): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, string>();
  return {
    out,
    err,
    files,
    fetcher: replayFetcher(),
    env: {},
    now: () => new Date('2026-12-06T16:00:00Z'),
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    writeFile: (p, t) => void files.set(p, t),
    fileExists: (p) => files.has(p),
    ...over,
  };
}
