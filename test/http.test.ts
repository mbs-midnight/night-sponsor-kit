import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY, RemoteError, requestJson, retryAfterSeconds, type RetryPolicy } from '../src/http.js';

const NOW = Date.parse('2026-12-21T18:00:00Z');
function policy(): RetryPolicy & { slept: number[] } {
  const slept: number[] = [];
  return { ...DEFAULT_RETRY, now: () => NOW, sleep: async (ms) => { slept.push(ms); }, slept };
}
function answers(...rs: (() => Response)[]): { fetcher: (u: string) => Promise<Response>; calls: () => number } {
  let i = 0;
  return { fetcher: async () => rs[Math.min(i++, rs.length - 1)](), calls: () => i };
}
const limited = (retryAfter?: string) => () => new Response('', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });
const ok = () => new Response('{"ok":true}', { status: 200 });

describe('Retry-After', () => {
  it('reads delta-seconds and HTTP dates, and nothing else', () => {
    expect(retryAfterSeconds('7', NOW)).toBe(7);
    expect(retryAfterSeconds('Mon, 21 Dec 2026 18:00:30 GMT', NOW)).toBe(30);
    expect(retryAfterSeconds('Mon, 21 Dec 2026 17:00:00 GMT', NOW)).toBe(0);
    expect(retryAfterSeconds(null, NOW)).toBeUndefined();
    expect(retryAfterSeconds('soon', NOW)).toBeUndefined();
  });
});

describe('requestJson and HTTP 429', () => {
  it('waits Retry-After, then retries, and returns the answer', async () => {
    const p = policy();
    const a = answers(limited('3'), limited('Mon, 21 Dec 2026 18:00:05 GMT'), ok);
    const r = await requestJson<{ ok: boolean }>(a.fetcher, 'https://idx.example/graphql', undefined, p);
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(p.slept).toEqual([3000, 5000]);
    expect(a.calls()).toBe(3);
  });

  it('waits 2 s when there is no Retry-After', async () => {
    const p = policy();
    await requestJson(answers(limited(), ok).fetcher, 'https://idx.example/graphql', undefined, p);
    expect(p.slept).toEqual([2000]);
  });

  it('fails at once when asked to wait longer than 60 s, and after 3 retries otherwise', async () => {
    const p = policy();
    await expect(requestJson(answers(limited('600')).fetcher, 'https://idx.example/graphql', undefined, p)).rejects.toThrow(/limiting requests \(HTTP 429\) and asks to wait 600 s/);
    expect(p.slept).toEqual([]);
    const q = policy();
    const a = answers(limited('1'));
    const e = await requestJson(a.fetcher, 'https://idx.example/graphql', undefined, q).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RemoteError);
    expect((e as Error).message).toMatch(/idx\.example is limiting requests \(HTTP 429\), still after 3 retries/);
    expect(q.slept).toEqual([1000, 1000, 1000]);
    expect(a.calls()).toBe(4);
  });

  it('keeps the status of an error with an empty body (Demeter\'s 401), and does not retry it', async () => {
    const p = policy();
    const a = answers(() => new Response('', { status: 401 }));
    expect(await requestJson(a.fetcher, 'https://idx.example/graphql', undefined, p)).toEqual({ status: 401, body: {} });
    expect(a.calls()).toBe(1);
    expect(p.slept).toEqual([]);
  });
});
