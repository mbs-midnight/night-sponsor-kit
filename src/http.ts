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

/** GET or POST, parse JSON, keep the status. Throws RemoteError when the answer isn't JSON. */
export async function requestJson<T>(fetcher: Fetcher, url: string, init?: RequestInit): Promise<JsonAnswer<T>> {
  let r: Response;
  try {
    r = await fetcher(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new RemoteError(`${hostOf(url)} could not be reached: ${e instanceof Error ? e.message : String(e)}`);
  }
  const text = await r.text();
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
