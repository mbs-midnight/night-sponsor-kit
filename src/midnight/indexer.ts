// The Midnight indexer (GraphQL). INDEXER_URL overrides the network default;
// INDEXER_AUTH_HEADER ("Name: value", e.g. "dmtr-api-key: …" for Demeter) is
// sent on every request, and on the subscription's WebSocket upgrade, and never
// printed. A key is never put in a URL: the kit refuses an indexer URL that
// carries one.
import WebSocket from 'ws';
import { RemoteError, addSecret, hostOf, redact, requestJson, type Fetcher } from '../http.js';
import { UsageError, type NetworkConfig } from '../networks.js';

export interface IndexerConfig {
  url: string;
  headers: Record<string, string>;
  /** Where the per-UTXO subscription is opened (see perUtxoGenerations); it sends `headers` on the upgrade. */
  wsUrl: string | undefined;
}

/**
 * Refuses an indexer URL that carries a key: user info, a query string, or a first host label
 * that looks like a Demeter key (midnightgraphql1…, midnightrpc1…). Keys go in INDEXER_AUTH_HEADER.
 * The URL itself is not printed; any key-like part is registered as a secret first, as a backstop.
 */
export function refuseKeyInUrl(name: string, value: string): void {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new UsageError(`${name} is not a URL`);
  }
  const label = u.hostname.split('.')[0];
  const keyLabel = /^midnight(graphql|rpc)1/i.test(label);
  if (keyLabel) addSecret(label);
  if (u.username) addSecret(u.username);
  if (u.password) addSecret(u.password);
  for (const v of u.searchParams.values()) addSecret(v);
  if (u.search) addSecret(u.search.slice(1));
  if (keyLabel || u.username || u.password || u.search) {
    throw new UsageError(`${name} must not carry a key (in the host name, the user info or the query string). Put the key in INDEXER_AUTH_HEADER, e.g. "dmtr-api-key: <key>", and use the plain endpoint URL.`);
  }
}

export function indexerConfig(net: NetworkConfig, env: NodeJS.ProcessEnv): IndexerConfig {
  if (env.INDEXER_URL?.trim()) refuseKeyInUrl('INDEXER_URL', env.INDEXER_URL.trim());
  if (env.INDEXER_WS_URL?.trim()) refuseKeyInUrl('INDEXER_WS_URL', env.INDEXER_WS_URL.trim());
  const url = (env.INDEXER_URL?.trim() || net.indexerUrl).replace(/\/+$/, '');
  const raw = env.INDEXER_AUTH_HEADER?.trim();
  const headers: Record<string, string> = {};
  if (raw) {
    const m = /^([A-Za-z0-9-_]+)\s*:\s*(.+)$/.exec(raw);
    if (!m) throw new UsageError('INDEXER_AUTH_HEADER must look like "Name: value", for example "dmtr-api-key: <your Demeter Midnight GraphQL key>"');
    headers[m[1]] = m[2].trim();
    addSecret(m[2].trim());
  }
  if (!raw && net.indexerNeedsAuth && !env.INDEXER_URL) {
    throw new UsageError(`the ${net.key} Midnight indexer is on Demeter: set INDEXER_AUTH_HEADER="dmtr-api-key: <a Midnight GraphQL key for ${net.key}>" in your environment (never as an argument, never in a URL), or add --cardano-only.`);
  }
  // The subscription goes to INDEXER_WS_URL, or <INDEXER_URL>/ws; the `ws` package sends the header on the upgrade.
  const wsUrl = (env.INDEXER_WS_URL?.trim() || `${url.replace(/^http/, 'ws')}/ws`).replace(/\/+$/, '');
  return { url, headers, wsUrl };
}

export interface IndexerClient {
  query<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
  /** The per-UTXO generation outputs for a DUST address, or why they are not available. */
  perUtxo(dustAddress: string, ownerPayload: string): Promise<PerUtxoResult>;
}

export function indexerClient(fetcher: Fetcher, net: NetworkConfig, cfg: IndexerConfig, ws: WebSocketFactory = defaultWebSocket): IndexerClient {
  const query = async <T>(q: string, variables?: Record<string, unknown>): Promise<T> => {
    const { status, body } = await requestJson<{ data?: T; errors?: { message: string }[] }>(fetcher, cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...cfg.headers },
      body: JSON.stringify({ query: q, variables }),
    });
    if (status === 401 || status === 403) throw new RemoteError(`the ${net.key} indexer (${hostOf(cfg.url)}) refused the credentials (HTTP ${status}): is INDEXER_AUTH_HEADER a Midnight GraphQL key for ${net.key}? Demeter keys work on one network only.`);
    if (status !== 200) throw new RemoteError(`the ${net.key} indexer (${hostOf(cfg.url)}) answered HTTP ${status}`);
    if (body.errors?.length) throw new RemoteError(`the ${net.key} indexer answered: ${body.errors[0].message}`);
    if (!body.data) throw new RemoteError(`the ${net.key} indexer answered with no data`);
    return body.data;
  };
  return {
    query,
    perUtxo: async (dustAddress, ownerPayload) => {
      // One retry before the caller falls back to the totals: a subscription can close early once and
      // succeed the next time (seen on Demeter mainnet). A refused upgrade (bad key) is not retried.
      const first = await perUtxoGenerations(query, cfg.wsUrl, dustAddress, ownerPayload, ws, cfg.headers);
      if (first.error === undefined || /refused the WebSocket upgrade \(HTTP 40[13]\)/.test(first.error)) return first;
      const second = await perUtxoGenerations(query, cfg.wsUrl, dustAddress, ownerPayload, ws, cfg.headers);
      return second.error === undefined ? second : { error: `${second.error} (tried twice; the first attempt: ${first.error})` };
    },
  };
}

// ---- Aggregate queries ----------------------------------------------------

export interface DustStatus {
  registered: boolean;
  dustAddress: string | null;
  nightBalance: bigint;
  generationRate: bigint;
  currentCapacity: bigint;
  maxCapacity: bigint;
  utxoTxHash: string | null;
  utxoOutputIndex: number | null;
}

export interface DustRegistration {
  dustAddress: string;
  valid: boolean;
  nightBalance: bigint;
  generationRate: bigint;
  currentCapacity: bigint;
  maxCapacity: bigint;
  utxoTxHash: string | null;
  utxoOutputIndex: number | null;
}

type Wire<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };
const big = (s: string | null | undefined): bigint => (s && /^\d+$/.test(s) ? BigInt(s) : 0n);
const reviveStatus = (s: Wire<DustStatus>): DustStatus => ({ ...s, nightBalance: big(s.nightBalance), generationRate: big(s.generationRate), currentCapacity: big(s.currentCapacity), maxCapacity: big(s.maxCapacity) });
const reviveReg = (r: Wire<DustRegistration>): DustRegistration => ({ ...r, nightBalance: big(r.nightBalance), generationRate: big(r.generationRate), currentCapacity: big(r.currentCapacity), maxCapacity: big(r.maxCapacity) });

const FIELDS = 'registered dustAddress nightBalance generationRate currentCapacity maxCapacity utxoTxHash utxoOutputIndex';
const REG_FIELDS = 'dustAddress valid nightBalance generationRate maxCapacity currentCapacity utxoTxHash utxoOutputIndex';

/** Midnight's view of one stake key: the newest generating UTXO's status, and every registration with totals. */
export async function dustState(ix: IndexerClient, stake: string): Promise<{ status: DustStatus; registrations: DustRegistration[] }> {
  const data = await ix.query<{ dustGenerationStatus: Wire<DustStatus>[]; dustGenerations: { registrations: Wire<DustRegistration>[] }[] }>(
    `query($a: [CardanoRewardAddress!]!) { dustGenerationStatus(cardanoRewardAddresses: $a) { ${FIELDS} } dustGenerations(cardanoRewardAddresses: $a) { registrations { ${REG_FIELDS} } } }`,
    { a: [stake] },
  );
  const status = data.dustGenerationStatus[0];
  if (!status) throw new RemoteError('the indexer returned no dustGenerationStatus for the stake address');
  return { status: reviveStatus(status), registrations: (data.dustGenerations[0]?.registrations ?? []).map(reviveReg) };
}

/** Of these stake addresses, those Midnight counts as registered to `dustAddress`. The indexer takes at most ten per query. */
export async function registeredTo(ix: IndexerClient, stakes: string[], dustAddress: string): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < stakes.length; i += 10) {
    const data = await ix.query<{ dustGenerationStatus: { cardanoRewardAddress: string; registered: boolean; dustAddress: string | null }[] }>(
      'query($a: [CardanoRewardAddress!]!) { dustGenerationStatus(cardanoRewardAddresses: $a) { cardanoRewardAddress registered dustAddress } }',
      { a: stakes.slice(i, i + 10) },
    );
    for (const s of data.dustGenerationStatus) if (s.registered && s.dustAddress === dustAddress) out.push(s.cardanoRewardAddress);
  }
  return out;
}

/** Which of the DUST queries this indexer serves; the kit skips what is missing and says so. */
export async function probeSchema(ix: IndexerClient): Promise<{ status: boolean; generations: boolean; subscription: boolean }> {
  const data = await ix.query<{ q: { fields: { name: string }[] } | null; s: { fields: { name: string; args: { name: string }[] }[] } | null }>(
    '{ q: __type(name: "Query") { fields { name } } s: __type(name: "Subscription") { fields { name args { name } } } }',
  );
  const q = new Set((data.q?.fields ?? []).map((f) => f.name));
  const sub = (data.s?.fields ?? []).find((f) => f.name === 'dustGenerations');
  const args = new Set((sub?.args ?? []).map((a) => a.name));
  return {
    status: q.has('dustGenerationStatus'),
    generations: q.has('dustGenerations'),
    subscription: ['dustAddress', 'blockHash', 'dtimeCutoffHeight'].every((a) => args.has(a)),
  };
}

// ---- Per-UTXO subscription --------------------------------------------------

/** One DUST generation output: one per NIGHT UTXO Midnight counts for the DUST address. */
export interface GenerationOutput {
  /** NIGHT backing it, in STAR. */
  value: bigint;
  /** DUST at creation, in SPECK. */
  initialValue: bigint;
  /** Creation time, Unix seconds. */
  ctime: number;
  /** Set once the backing NIGHT is spent; the output then decays. */
  dtime: number | null;
  /** The backing NIGHT's initial nonce, hex. For cNIGHT the node sets it from the Cardano UTXO (see cnightNonce). */
  backingNight?: string;
}

export type PerUtxoResult = { outputs: GenerationOutput[]; atBlock: number; error?: undefined } | { error: string };

export interface MinimalWebSocket {
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}
export type WebSocketFactory = (url: string, protocol: string, headers: Record<string, string>) => MinimalWebSocket;

/**
 * The `ws` package, which can send headers on the upgrade (Node's built-in WebSocket cannot).
 * A refused upgrade (401, 403, 429…) reaches onerror as "HTTP <status>".
 */
export const wsWebSocket: WebSocketFactory = (url, protocol, headers) => {
  const s = new WebSocket(url, protocol, { headers, handshakeTimeout: 30_000 });
  const m: MinimalWebSocket = {
    onopen: null, onmessage: null, onerror: null, onclose: null,
    send: (d) => s.send(d),
    close: () => s.close(),
  };
  let refused = false;
  s.on('open', () => m.onopen?.());
  s.on('message', (d) => m.onmessage?.({ data: String(d) }));
  s.on('unexpected-response', (_req, res) => {
    refused = true;
    m.onerror?.({ message: `the indexer refused the WebSocket upgrade (HTTP ${res.statusCode})` });
    s.terminate();
  });
  s.on('error', (e) => { if (!refused) m.onerror?.(e); });
  s.on('close', () => m.onclose?.());
  return m;
};
const defaultWebSocket: WebSocketFactory = wsWebSocket;

const SUBSCRIPTION_TIMEOUT_MS = 45_000;

/**
 * The indexer's dustGenerations subscription (graphql-transport-ws), as a
 * snapshot at the tip: the DUST address's generation outputs, then their
 * dtime updates, then a progress event, then complete. Any failure returns
 * { error } and the caller falls back to the aggregate queries.
 */
export async function perUtxoGenerations(
  query: IndexerClient['query'],
  wsUrl: string | undefined,
  dustAddress: string,
  ownerPayload: string,
  ws: WebSocketFactory,
  headers: Record<string, string> = {},
): Promise<PerUtxoResult> {
  const r = await subscribeGenerations(query, wsUrl, dustAddress, ownerPayload, ws, headers);
  // Backstop: no error text leaves here with a secret in it (a URL, a server message).
  return r.error === undefined ? r : { error: redact(r.error) };
}

async function subscribeGenerations(
  query: IndexerClient['query'],
  wsUrl: string | undefined,
  dustAddress: string,
  ownerPayload: string,
  ws: WebSocketFactory,
  headers: Record<string, string>,
): Promise<PerUtxoResult> {
  if (!wsUrl) return { error: 'no WebSocket URL for the subscription; set INDEXER_WS_URL' };
  let tip: { height: number; hash: string };
  try {
    tip = (await query<{ block: { height: number; hash: string } }>('{ block { height hash } }')).block;
  } catch (e) {
    return { error: `could not read the tip: ${e instanceof Error ? e.message : String(e)}` };
  }
  return new Promise<PerUtxoResult>((resolve) => {
    const outputs = new Map<number, GenerationOutput>();
    const dtimes = new Map<number, number>();
    let socket: MinimalWebSocket;
    let settled = false;
    const finish = (r: PerUtxoResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: `no complete answer within ${SUBSCRIPTION_TIMEOUT_MS / 1000} s` }), SUBSCRIPTION_TIMEOUT_MS);
    try {
      socket = ws(wsUrl, 'graphql-transport-ws', headers);
    } catch (e) {
      clearTimeout(timer);
      resolve({ error: `could not open ${hostOf(wsUrl)}: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    socket.onopen = () => socket.send(JSON.stringify({ type: 'connection_init' }));
    socket.onerror = (e) => finish({ error: `WebSocket error: ${(e as { message?: string })?.message ?? 'unknown'}` });
    socket.onclose = () => finish({ error: 'the indexer closed the subscription before it completed' });
    socket.onmessage = (e) => {
      let m: { type: string; payload?: { data?: { dustGenerations?: Record<string, unknown> }; errors?: { message: string }[] } | { message: string }[] };
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (m.type === 'connection_ack') {
        socket.send(JSON.stringify({
          id: '1',
          type: 'subscribe',
          payload: {
            query: `subscription($d: DustAddress!, $b: HexEncoded!, $c: Int!) { dustGenerations(dustAddress: $d, blockHash: $b, dtimeCutoffHeight: $c) {
              __typename
              ... on DustGenerationsItem { generationMtIndex owner value initialValue ctime backingNight }
              ... on DustGenerationDtimeUpdateItem { generationMtIndex owner newDtime }
              ... on DustGenerationsProgress { highestIndex } } }`,
            variables: { d: dustAddress, b: tip.hash, c: 0 },
          },
        }));
      } else if (m.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }));
      } else if (m.type === 'next') {
        const p = m.payload as { data?: { dustGenerations?: Record<string, unknown> }; errors?: { message: string }[] };
        if (p.errors?.length) return finish({ error: p.errors[0].message });
        const g = p.data?.dustGenerations;
        if (!g) return;
        if (g.__typename === 'DustGenerationsItem' && g.owner === ownerPayload) {
          outputs.set(Number(g.generationMtIndex), { value: big(String(g.value)), initialValue: big(String(g.initialValue)), ctime: Number(g.ctime), dtime: null, ...(typeof g.backingNight === 'string' ? { backingNight: g.backingNight.toLowerCase() } : {}) });
        } else if (g.__typename === 'DustGenerationDtimeUpdateItem' && g.owner === ownerPayload) {
          dtimes.set(Number(g.generationMtIndex), Number(g.newDtime));
        }
      } else if (m.type === 'error') {
        const errs = m.payload as { message: string }[] | undefined;
        finish({ error: errs?.[0]?.message ?? 'subscription error' });
      } else if (m.type === 'complete') {
        for (const [i, d] of dtimes) {
          const o = outputs.get(i);
          if (o) o.dtime = d;
        }
        finish({ outputs: [...outputs.values()].sort((a, b) => a.ctime - b.ctime), atBlock: tip.height });
      }
    };
  });
}
