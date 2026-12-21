// HTTP with an injectable fetch, so tests replay recorded answers. Secrets
// registered with `addSecret` are removed from every message this module makes.

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 60_000;
const secrets = new Set<string>();

/** Register a value (a token, a header value) that must never be printed. */
export function addSecret(value: string | undefined): void {
  if (value && value.length >= 4) secrets.add(value);
}

export function redact(text: unknown): string {
  let s = String(text);
  for (const v of secrets) s = s.split(v).join('<redacted>');
  return s;
}

/** A failed remote read: exit 1, "could not run". */
export class RemoteError extends Error {
  constructor(message: string) {
    super(redact(message));
  }
}

export interface JsonAnswer<T> {
  status: number;
  body: T;
}

/** How long to honor a 429's Retry-After, and how often to retry. */
export interface RetryPolicy {
  /** Retries after a 429 (default 3). */
  maxRetries: number;
  /** The longest Retry-After the kit waits for, in seconds (default 60); a longer one fails at once. */
  maxWaitSeconds: number;
  /** The wait when a 429 has no usable Retry-After, in seconds (default 2). */
  defaultWaitSeconds: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxRetries: 3,
  maxWaitSeconds: 60,
  defaultWaitSeconds: 2,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

/** Seconds to wait from a Retry-After header: delta-seconds or an HTTP date; undefined when absent or unreadable. */
export function retryAfterSeconds(header: string | null, now: number): number | undefined {
  if (header === null || header.trim() === '') return undefined;
  const v = header.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * GET or POST, parse JSON, keep the status. Throws RemoteError when the answer isn't JSON.
 * A 429 is retried after its Retry-After (at most `maxRetries` times, each wait at most
 * `maxWaitSeconds`); when the limit persists it throws RemoteError saying so.
 */
export async function requestJson<T>(fetcher: Fetcher, url: string, init?: RequestInit, retry: RetryPolicy = DEFAULT_RETRY): Promise<JsonAnswer<T>> {
  let r: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      r = await fetcher(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new RemoteError(`${hostOf(url)} could not be reached: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (r.status !== 429) break;
    await r.text().catch(() => '');
    const wait = retryAfterSeconds(r.headers.get('retry-after'), retry.now()) ?? retry.defaultWaitSeconds;
    if (wait > retry.maxWaitSeconds) {
      throw new RemoteError(`${hostOf(url)} is limiting requests (HTTP 429) and asks to wait ${wait} s, longer than the kit waits (${retry.maxWaitSeconds} s); try again later`);
    }
    if (attempt >= retry.maxRetries) {
      throw new RemoteError(`${hostOf(url)} is limiting requests (HTTP 429), still after ${retry.maxRetries} retries; try again later`);
    }
    await retry.sleep(wait * 1000);
  }
  const text = await r.text();
  // An error with an empty body (Demeter's 401, for one) keeps its status for the caller to explain.
  if (!r.ok && text.trim() === '') return { status: r.status, body: {} as T };
  try {
    return { status: r.status, body: JSON.parse(text) as T };
  } catch {
    throw new RemoteError(`${hostOf(url)} answered HTTP ${r.status} with something that is not JSON: ${text.slice(0, 200)}`);
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
