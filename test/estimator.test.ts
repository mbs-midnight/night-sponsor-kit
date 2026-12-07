import { describe, expect, it } from 'vitest';
import { EstimateRefused, fetchEstimate, resolveEstimatorUrl } from '../src/estimator/client.js';
import { RemoteError } from '../src/http.js';
import { UsageError } from '../src/networks.js';
import { fixture, replayFetcher } from './helpers.js';

const API = 'https://night-fee-estimator.vercel.app/api/estimate';

describe('resolveEstimatorUrl', () => {
  it('turns the page link into the API URL with the same query', () => {
    expect(resolveEstimatorUrl('https://night-fee-estimator.vercel.app/?tx=call_light:300&peakTxPerHour=50'))
      .toBe(`${API}?tx=call_light:300&peakTxPerHour=50`);
  });

  it('keeps an API URL as it is', () => {
    expect(resolveEstimatorUrl(`${API}?tx=call_light:300`)).toBe(`${API}?tx=call_light:300`);
  });

  it('accepts a bare query against the default or a given base', () => {
    expect(resolveEstimatorUrl('tx=call_light:300')).toBe(`${API}?tx=call_light:300`);
    expect(resolveEstimatorUrl('?tx=call_light:300', 'https://estimator.example.org')).toBe('https://estimator.example.org/api/estimate?tx=call_light:300');
  });

  it('accepts any base URL, including one under a path or an index.html page', () => {
    expect(resolveEstimatorUrl('https://example.org/tools/estimator/index.html?tx=deploy:1')).toBe('https://example.org/tools/estimator/api/estimate?tx=deploy:1');
    expect(resolveEstimatorUrl('http://localhost:5173/?tx=deploy:1')).toBe('http://localhost:5173/api/estimate?tx=deploy:1');
  });

  it('refuses plain http to a remote host, a URL with no workload, and non-URLs', () => {
    expect(() => resolveEstimatorUrl('http://night-fee-estimator.vercel.app/?tx=a:1')).toThrow(UsageError);
    expect(() => resolveEstimatorUrl('https://night-fee-estimator.vercel.app/')).toThrow(/no tx= parameter/);
    expect(() => resolveEstimatorUrl('plan.json')).toThrow(UsageError);
  });
});

describe('fetchEstimate', () => {
  it('reads a version 2 answer', async () => {
    const e = await fetchEstimate(replayFetcher(), `${API}?tx=call_light:300`);
    expect(e.ok).toBe(true);
    expect(e.wallets.utxoCount).toBeGreaterThan(0);
  });

  it('refuses another API version', async () => {
    const rec = fixture<Record<string, unknown>>('estimator/daily-burn.json');
    const f = replayFetcher({ [rec.url]: { status: 200, body: { ...rec.body, apiVersion: '3' } } });
    await expect(fetchEstimate(f, rec.url)).rejects.toThrow(RemoteError);
    await expect(fetchEstimate(f, rec.url)).rejects.toThrow(/API version 3; this kit reads version 2/);
  });

  it('passes on the estimator\'s own reasons when it cannot size the inputs', async () => {
    const unknown = fixture('estimator/unknown-type.json');
    await expect(fetchEstimate(replayFetcher(), unknown.url)).rejects.toThrow(EstimateRefused);
    await expect(fetchEstimate(replayFetcher(), unknown.url)).rejects.toThrow(/unknown transaction type/);
    const err = fixture('estimator/estimate-error.json');
    await expect(fetchEstimate(replayFetcher(), err.url)).rejects.toThrow(/peak day has more transactions/);
  });

  it('reports an answer that is not JSON as a remote error', async () => {
    const f = async (): Promise<Response> => new Response('<html>502</html>', { status: 502 });
    await expect(fetchEstimate(f, `${API}?tx=a:1`)).rejects.toThrow(/HTTP 502 with something that is not JSON/);
  });
});
