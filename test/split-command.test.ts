import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { baseAddressOf, stakeAddressOf } from '../src/cardano/address.js';
import { fromHex, toHex } from '../src/cardano/cbor.js';
import { NETWORKS } from '../src/networks.js';
import { BEFORE_ACTIVE_WARNING, runSplit, type SplitCliOptions } from '../src/commands/split.js';
import type { SplitFacts } from '../src/split/facts.js';
import { net, newKey, splitFixture, totalStar } from './split-helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function planJson(network: string, n: number, nightStar: bigint): string {
  const base = nightStar / BigInt(n);
  const extra = Number(nightStar % BigInt(n));
  const sizes = Array.from({ length: n }, (_, i) => (i < extra ? base + 1n : base).toString());
  return JSON.stringify({
    format: 1,
    network,
    estimator: { sizedBy: 'peak size' },
    layout: { utxoCount: { value: n }, utxoSizesStar: { value: sizes }, nightToHold: { value: nightStar.toString() } },
    ready: { readyBy: 'cap', shareDustPerUtxo: { value: 0.1 } },
  });
}

function run(address: string, opts: SplitCliOptions, facts?: SplitFacts, env: NodeJS.ProcessEnv = {}, existing: string[] = []) {
  const written = new Map<string, string>();
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, string> = { 'plan.json': planJson('preview', 10, facts ? totalStar(facts) : 1_000_000n), 'mainnet-plan.json': planJson('mainnet', 10, 1_000_000n) };
  return runSplit(address, opts, {
    fetcher: async () => { throw new Error('no network in tests'); },
    env,
    now: () => new Date((facts?.now ?? 1_800_000_000) * 1000),
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    writeFile: (p, t) => written.set(p.split('/').pop()!, t),
    fileExists: (p) => existing.includes(p.split('/').pop()!),
    readFile: (p) => {
      const name = p.split('/').pop()!;
      if (!(name in files)) throw new Error('ENOENT');
      return files[name];
    },
    gather: facts ? async () => facts : undefined,
  }).then((code) => ({ code, written, out: out.join('\n'), err: err.join('\n') }));
}

describe('split command', () => {
  const facts = splitFixture('with-ada-only-inputs');

  it('writes the unsigned transaction, the envelope and the summaries, and nothing is signed', async () => {
    const r = await run(facts.stake, { network: 'preview', plan: 'plan.json' }, facts);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect([...r.written.keys()].sort()).toEqual(['split.cbor.hex', 'split.summary.json', 'split.summary.txt', 'split.tx.json']);
    const hex = r.written.get('split.cbor.hex')!.trim();
    expect(JSON.parse(r.written.get('split.tx.json')!).cborHex).toBe(hex);
    expect(toHex(fromHex(hex))).toBe(hex);
    const summary = JSON.parse(r.written.get('split.summary.json')!) as { txId: string; outputs: unknown[]; signers: string[] };
    expect(summary.outputs).toHaveLength(11);
    expect(r.written.get('split.summary.txt')).toContain(summary.txId);
    expect(r.out).toContain('Nothing was signed or submitted.');
  });

  it('honors --out and --ttl-hours', async () => {
    const r = await run(facts.stake, { network: 'preview', plan: 'plan.json', out: 'mine', ttlHours: '2' }, facts);
    expect(r.code).toBe(0);
    const s = JSON.parse(r.written.get('mine.summary.json')!) as { ttl: { slot: number } };
    expect(s.ttl.slot).toBe(facts.params.tipSlot + 7200);
  });

  it('refuses a --to with a foreign payment key and the right stake key (exit 2, nothing written)', async () => {
    const to = baseAddressOf(net, newKey().hash, facts.credential);
    const r = await run(facts.stake, { network: 'preview', plan: 'plan.json', to }, facts);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/SPLIT REFUSED: --to's payment key is not one of the keys that sign this split's inputs/);
    expect(r.written.size).toBe(0);
  });

  it('refuses before Midnight applies the registration; --allow-before-active builds with a warning', async () => {
    const notYet: SplitFacts = { ...facts, midnight: { status: { ...facts.midnight!.status, registered: false } } };
    const r = await run(facts.stake, { network: 'preview', plan: 'plan.json' }, notYet);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/Midnight has not picked up/);
    const forced = await run(facts.stake, { network: 'preview', plan: 'plan.json', allowBeforeActive: true }, { ...notYet, midnight: undefined });
    expect(forced.code).toBe(0);
    expect(forced.err).toContain(BEFORE_ACTIVE_WARNING);
    expect(forced.written.get('split.summary.txt')).toMatch(/WARNING: built with --allow-before-active/);
  });

  it('--allow-before-active: the preprod result, not yet mainnet, and no "unmeasured" left', async () => {
    const notYet: SplitFacts = { ...facts, midnight: { status: { ...facts.midnight!.status, registered: false } } };
    const refused = await run(facts.stake, { network: 'preview', plan: 'plan.json' }, notYet);
    expect(refused.err).toMatch(/You don't need to wait: add --allow-before-active to split now/);
    expect(refused.err).toMatch(/measured on preprod \(key A, 2026-12-17: .*all 10 UTXOs counted from the split's block\); not yet measured on mainnet/);
    const forced = await run(facts.stake, { network: 'preview', plan: 'plan.json', allowBeforeActive: true }, { ...notYet, midnight: undefined });
    const summary = forced.written.get('split.summary.txt') ?? '';
    expect(BEFORE_ACTIVE_WARNING).toMatch(/measured on preprod \(key A, 2026-12-17.*not yet measured on mainnet/);
    expect(summary).toMatch(/the registration is in a block, and it is the key's only one.*not yet measured on mainnet/);
    for (const t of [BEFORE_ACTIVE_WARNING, summary, refused.err]) expect(t).not.toMatch(/unmeasured|undocumented|may never count/);
  });

  it('--allow-before-active still refuses a key with no registration on chain, or with two', async () => {
    const none = await run(facts.stake, { network: 'preview', plan: 'plan.json', allowBeforeActive: true }, { ...facts, live: [], midnight: undefined });
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/no live registration on Cardano/);
    expect(none.written.size).toBe(0);
    const two = await run(facts.stake, { network: 'preview', plan: 'plan.json', allowBeforeActive: true }, { ...facts, live: [facts.live[0], { ...facts.live[0], ix: 1 }], midnight: undefined });
    expect(two.code).toBe(2);
    expect(two.err).toMatch(/2 live registrations/);
    expect(two.written.size).toBe(0);
  });

  it('usage errors: no plan, a plan for another network, a bad TTL, existing files, a mainnet indexer without credentials', async () => {
    expect((await run(facts.stake, { network: 'preview' }, facts)).err).toMatch(/--plan <plan.json> is required/);
    expect((await run(facts.stake, { network: 'preview', plan: 'mainnet-plan.json' }, facts)).err).toMatch(/the plan is for mainnet, and this address is on preview/);
    expect((await run(facts.stake, { network: 'preview', plan: 'plan.json', ttlHours: 'soon' }, facts)).err).toMatch(/--ttl-hours must be/);
    const exists = await run(facts.stake, { network: 'preview', plan: 'plan.json' }, facts, {}, ['split.tx.json']);
    expect(exists.code).toBe(1);
    expect(exists.err).toMatch(/exist\(s\). Pass --force/);
    const k = newKey();
    const r = await run(stakeAddressOf(NETWORKS.mainnet, k.hash), { plan: 'mainnet-plan.json' });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/set INDEXER_AUTH_HEADER/);
  });

  it('shows --allow-before-active in --help, measured on preprod and not on mainnet', () => {
    const help = execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'src', 'cli.ts'), 'split', '--help'], { encoding: 'utf8', cwd: ROOT });
    expect(help).toContain('--to <address>');
    expect(help.replace(/\s+/g, ' ')).toMatch(/--allow-before-active split once the registration is in a Cardano block, without asking Midnight whether it has applied it \(measured on preprod; not yet on mainnet\)/);
  });
});
