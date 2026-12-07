import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPlan } from '../src/commands/plan.js';
import { redact } from '../src/http.js';
import { captureDeps, fixture, replayFetcher } from './helpers.js';

const OUT = resolve('plan.json');

describe('plan command', () => {
  it('writes plan.json and exits 0', async () => {
    const d = captureDeps();
    const code = await runPlan('https://night-fee-estimator.vercel.app/?tx=call_light:300', { network: 'mainnet' }, d);
    expect(d.err).toEqual([]);
    expect(code).toBe(0);
    const plan = JSON.parse(d.files.get(OUT) ?? '{}');
    expect(plan.layout.utxoCount.value).toBe(10);
    expect(plan.network).toBe('mainnet');
    expect(d.out.join('\n')).toMatch(/Wrote .*plan\.json/);
  });

  it('takes the network from NETWORK when --network is not given', async () => {
    const d = captureDeps({ env: { NETWORK: 'preview' } });
    expect(await runPlan('tx=call_light:300', {}, d)).toBe(0);
    expect(JSON.parse(d.files.get(OUT) ?? '{}').network).toBe('preview');
  });

  it('does not replace an existing file without --force', async () => {
    const d = captureDeps();
    d.files.set(OUT, 'old');
    expect(await runPlan('tx=call_light:300', {}, d)).toBe(1);
    expect(d.err.join()).toMatch(/exists\. Pass --force/);
    expect(d.files.get(OUT)).toBe('old');
    expect(await runPlan('tx=call_light:300', { force: true }, d)).toBe(0);
  });

  it('exits 2 with a PLAN FINDING when one split cannot carry the UTXOs', async () => {
    const d = captureDeps();
    expect(await runPlan('tx=call_light:2000&utxoCountPerWallet=200', {}, d)).toBe(2);
    expect(d.err.join()).toMatch(/^PLAN FINDING: .*v0\.2/);
    expect(d.files.size).toBe(0);
  });

  it('exits 2 when the estimator cannot size the inputs', async () => {
    const d = captureDeps();
    expect(await runPlan('tx=nope:1', {}, d)).toBe(2);
    expect(d.err.join()).toMatch(/unknown transaction type/);
  });

  it('exits 1 on bad arguments', async () => {
    const d = captureDeps();
    expect(await runPlan('tx=call_light:300', { network: 'stagenet' }, d)).toBe(1);
    expect(await runPlan('tx=call_light:300', { start: 'next tuesday' }, d)).toBe(1);
    expect(d.err.every((l) => l.startsWith('could not run: '))).toBe(true);
  });

  it('uses ESTIMATOR_URL as the base for a bare query', async () => {
    const rec = fixture('estimator/daily-burn.json');
    const fetcher = replayFetcher({ 'https://estimator.example.org/api/estimate?tx=call_light:300': { status: 200, body: rec.body } });
    const d = captureDeps({ fetcher, env: { ESTIMATOR_URL: 'https://estimator.example.org' } });
    expect(await runPlan('tx=call_light:300', {}, d)).toBe(0);
    expect(fetcher.calls[0]).toBe('https://estimator.example.org/api/estimate?tx=call_light:300');
  });

  it('never prints KOIOS_TOKEN, even in an error', async () => {
    const token = 'koios-secret-token-1234';
    const fetcher = async (url: string): Promise<Response> => {
      if (url.includes('koios')) throw new Error(`refused bearer ${token}`);
      return replayFetcher()(url);
    };
    const d = captureDeps({ fetcher, env: { KOIOS_TOKEN: token } });
    expect(await runPlan('tx=call_light:300', {}, d)).toBe(1);
    // Errors go through redact() when printed by the real deps; the message itself is already clean.
    expect(d.err.join('\n')).not.toContain(token);
    expect(redact(`x ${token} y`)).toBe('x <redacted> y');
  });
});
