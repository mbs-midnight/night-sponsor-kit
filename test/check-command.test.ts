import { describe, expect, it } from 'vitest';
import { runCheck, type CheckDeps } from '../src/commands/check.js';
import { captureDeps, type Captured } from './helpers.js';

const MAINNET = 'stake1uxv0zkpvpw48r72pxl3fuwmr8ype3yme45adk4jhthynejq5k9nk5';
const TESTNET = 'stake_test1uq4hpm9qnaxpq8kgf8u8famp3pq5awph5982g7j6e2qtdqqnnwpdj';

/** Deps whose network must never be called: these cases all stop before any request. */
function offline(env: NodeJS.ProcessEnv = {}, files: Record<string, string> = {}): Captured & CheckDeps {
  const d = captureDeps({
    env,
    fetcher: async (url) => {
      throw new Error(`unexpected request to ${url}`);
    },
  });
  return { ...d, readFile: (p: string) => {
    const hit = Object.entries(files).find(([k]) => p.endsWith(k));
    if (!hit) throw new Error(`ENOENT ${p}`);
    return hit[1];
  } };
}

describe('check: address findings stop before any request', () => {
  const cases: [string, string[], RegExp][] = [
    ['an enterprise address', ['addr1w9e7ft4rrdd4rkdseguxr9hudfxyytm5ckh2qy0yhz7lfeg9lvhq7'], /^ADDRESS FINDING: this is an enterprise address/],
    ['a Midnight address', ['mn_addr1ykuv8pkm79dqr98kn8arz7fg2fjrmjuf58cfzq6pxf2560mjdmxs5aw45s'], /^ADDRESS FINDING: this is a Midnight address/],
    ['a mistyped address', [`${MAINNET.slice(0, -1)}q`], /^ADDRESS FINDING: the checksum is wrong/],
    ['a mainnet key with --network preview', [MAINNET, 'preview'], /^ADDRESS FINDING: this is a Mainnet address, not preview/],
    ['a testnet key with --network mainnet', [TESTNET, 'mainnet'], /^ADDRESS FINDING: this is a testnet address/],
  ];
  for (const [name, [addr, network], want] of cases) {
    it(name, async () => {
      const d = offline();
      expect(await runCheck(addr, { network }, d)).toBe(2);
      expect(d.out.some((l) => want.test(l))).toBe(true);
    });
  }

  it('a --dust address for another network', async () => {
    const d = offline();
    const code = await runCheck(TESTNET, { network: 'preview', dust: 'mn_dust1ww2znd5hr8naxeakujwfw4mtt2fh7adrace88tefa0gev8f87qwpclxj768' }, d);
    expect(code).toBe(2);
    expect(d.out.at(-1)).toMatch(/^ADDRESS FINDING: the --dust address is for mainnet, not preview/);
  });
});

describe('check: usage errors exit 1', () => {
  it('a testnet key needs --network', async () => {
    const d = offline();
    expect(await runCheck(TESTNET, {}, d)).toBe(1);
    expect(d.err[0]).toMatch(/add --network preprod or --network preview/);
  });

  it('takes the network from NETWORK', async () => {
    const d = offline({ NETWORK: 'preprod' });
    // Preprod's indexer is on Demeter: with no header it stops before any request.
    expect(await runCheck(TESTNET, {}, d)).toBe(1);
    expect(d.err[0]).toMatch(/INDEXER_AUTH_HEADER/);
  });

  it('mainnet without INDEXER_AUTH_HEADER stops before any request, and says --cardano-only works', async () => {
    const d = offline();
    expect(await runCheck(MAINNET, {}, d)).toBe(1);
    expect(d.err[0]).toMatch(/INDEXER_AUTH_HEADER="dmtr-api-key: <a Midnight GraphQL key for mainnet>".*--cardano-only/);
  });

  it('refuses a plan for another network, or a file that is not a plan', async () => {
    const plan = JSON.stringify({ format: 1, network: 'mainnet', layout: { utxoCount: { value: 2 }, utxoSizesStar: { value: ['1', '1'] }, nightToHold: { value: '2' } }, ready: { readyBy: 'cap', shareDustPerUtxo: { value: 1 } }, estimator: { sizedBy: 'peak size' } });
    const d = offline({}, { 'plan.json': plan, 'other.json': '{"hello":1}' });
    expect(await runCheck(TESTNET, { network: 'preview', plan: 'plan.json', cardanoOnly: true }, d)).toBe(1);
    expect(d.err[0]).toMatch(/the plan is for mainnet, and this address is on preview/);
    expect(await runCheck(TESTNET, { network: 'preview', plan: 'other.json', cardanoOnly: true }, d)).toBe(1);
    expect(d.err[1]).toMatch(/not a night-sponsor-kit plan/);
  });

  it('never prints the indexer header value, even when the indexer refuses it', async () => {
    const secret = 'midnightgraphql1mainnetSecret999';
    const d = captureDeps({
      env: { INDEXER_AUTH_HEADER: `dmtr-api-key: ${secret}` },
      fetcher: async (url) => {
        if (url.includes('midnight-graphql-m1.dmtr.host')) return new Response('', { status: 401 });
        return new Response('[]', { status: 200 });
      },
    });
    const code = await runCheck(MAINNET, {}, { ...d, readFile: () => '' });
    expect(code).toBe(1);
    expect([...d.out, ...d.err].join('\n')).not.toContain(secret);
    expect(d.err.join()).toMatch(/refused the credentials \(HTTP 401\): is INDEXER_AUTH_HEADER a Midnight GraphQL key for mainnet/);
  });
});
