// demo: run the kit's own `check --json` on each live example wallet and write the site's live.json.
// Reads Koios and the Midnight indexer only: never builds, signs or submits.
//
//   tsx demo/scripts/refresh.ts [--previous <live.json>] [--out <live.json>] [--env-file <file>] [--left <file>]
//
// --previous: the live.json now on the demo-data branch. A wallet whose check fails keeps its previous card,
// and each wallet keeps its last card from its own stage. --env-file is passed to each check run
// (INDEXER_AUTH_HEADER for Demeter); its values are also scanned for in the output. --left: write the
// ids of wallets that have just left their stage, one a line (the workflow opens an issue for them).
// Exit: 0 written; 1 written, but at least one check failed (the old card is kept); 3 a leak: nothing written.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cardFromCheck, leaks, type Card, type Stage } from './card.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface WalletState {
  card: Card | null;
  /** Why this run has no fresh card (the previous one is kept). */
  error?: string;
  /** The last card that was at its stage, kept across runs. */
  lastInStage?: Card;
  /** Not set up yet: no stake address configured. */
  pending?: string;
}

export interface Live {
  format: 1;
  network: string;
  /** When this run finished, Unix seconds. */
  generatedAt: number;
  /** At least one check failed in this run. */
  refreshFailed: boolean;
  wallets: Record<string, WalletState>;
}

export interface WalletConfig { id: string; stage: Stage; stake: string | null; todo?: string }

/** Merge one run's results with the previous live.json. Pure: the tests drive it. */
export function merge(config: WalletConfig[], results: Record<string, Card | { error: string }>, previous: Live | undefined, now: number, network: string): Live {
  const wallets: Record<string, WalletState> = {};
  let failed = false;
  for (const w of config) {
    const prev = previous?.wallets[w.id];
    if (!w.stake) {
      wallets[w.id] = { card: null, pending: w.todo ?? 'not set up yet' };
      continue;
    }
    const r = results[w.id];
    if (!r || 'error' in r) {
      failed = true;
      wallets[w.id] = { card: prev?.card ?? null, error: r && 'error' in r ? r.error : 'not checked', ...(prev?.lastInStage ? { lastInStage: prev.lastInStage } : {}) };
      continue;
    }
    const lastInStage = r.inStage ? r : prev?.lastInStage;
    wallets[w.id] = { card: r, ...(lastInStage ? { lastInStage } : {}) };
  }
  return { format: 1, network, generatedAt: now, refreshFailed: failed, wallets };
}

/** Wallets that were at their stage last run and are not now: the workflow opens an issue for them. */
export function leftStage(previous: Live | undefined, next: Live): string[] {
  return Object.entries(next.wallets)
    .filter(([id, s]) => s.card && !s.card.inStage && previous?.wallets[id]?.card?.inStage)
    .map(([id]) => id);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function envValues(file: string | undefined): string[] {
  if (!file || !existsSync(file)) return [];
  // Each value, and for a header ("name: value") the part after the colon too, so a bare key is caught.
  return readFileSync(file, 'utf8').split('\n').flatMap((l) => {
    const v = l.replace(/^[^=]*=/, '').trim();
    return [v, v.replace(/^[^:]*:\s*/, '')];
  }).filter((v) => v.length >= 8);
}

async function main(): Promise<number> {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'demo/wallets.json'), 'utf8')) as { network: string; wallets: WalletConfig[] };
  // Stake addresses stay out of the repository: from DEMO_WALLET_STAKES (the workflow's secret) or demo/wallets.local.json.
  const localFile = join(ROOT, 'demo/wallets.local.json');
  const stakes = JSON.parse(process.env.DEMO_WALLET_STAKES || (existsSync(localFile) ? readFileSync(localFile, 'utf8') : '{}')) as Record<string, string>;
  for (const w of cfg.wallets) w.stake = stakes[w.id] ?? w.stake ?? null;
  const out = resolve(arg('--out') ?? join(ROOT, 'demo/site/data/live.json'));
  const prevPath = arg('--previous');
  const envFile = arg('--env-file');
  const secrets = [...envValues(envFile), ...Object.values(stakes)];
  const previous = prevPath && existsSync(prevPath) ? (JSON.parse(readFileSync(prevPath, 'utf8')) as Live) : undefined;
  const tmp = mkdtempSync(join(tmpdir(), 'nsk-demo-'));
  const results: Record<string, Card | { error: string }> = {};
  try {
    for (const w of cfg.wallets) {
      if (!w.stake) continue;
      const file = join(tmp, `${w.id}.json`);
      const node = [...(envFile ? [`--env-file=${envFile}`] : []), '--import', 'tsx', join(ROOT, 'src/cli.ts'), 'check', w.stake, '--network', cfg.network, '--json', file];
      const r = spawnSync(process.execPath, node, { cwd: ROOT, encoding: 'utf8', timeout: 180_000 });
      // check exits 0 for READY and 2 for every other verdict; 1 means it could not run.
      if ((r.status === 0 || r.status === 2) && existsSync(file)) {
        results[w.id] = cardFromCheck(JSON.parse(readFileSync(file, 'utf8')), w.stage);
      } else {
        // Only the exit code: check's own output names the address.
        results[w.id] = { error: `check could not run (exit ${r.status ?? r.signal})` };
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const live = merge(cfg.wallets, results, previous, Math.floor(Date.now() / 1000), cfg.network);
  const text = `${JSON.stringify(live, null, 2)}\n`;
  const found = leaks(text, secrets);
  if (found.length) {
    console.error(`refusing to write: the output contains ${[...new Set(found)].join(', ')}`);
    return 3;
  }
  writeFileSync(out, text);
  const left = leftStage(previous, live);
  const leftFile = arg('--left');
  if (leftFile) writeFileSync(resolve(leftFile), left.length ? `${left.join('\n')}\n` : '');
  for (const [id, s] of Object.entries(live.wallets)) console.log(`${id}: ${s.pending ? 'not set up yet' : s.error ? `FAILED (${s.error}); kept the previous card` : `${s.card!.verdict}${s.card!.inStage ? '' : ' (not at its stage)'}`}`);
  return live.refreshFailed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
}
