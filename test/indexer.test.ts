import { describe, expect, it } from 'vitest';
import { addSecret, redact } from '../src/http.js';
import { indexerClient, indexerConfig, perUtxoGenerations, wsWebSocket, type MinimalWebSocket, type WebSocketFactory } from '../src/midnight/indexer.js';
import { generatedNow, secondsTo } from '../src/midnight/dust.js';
import { NETWORKS, UsageError } from '../src/networks.js';

describe('indexerConfig', () => {
  it('Preview needs no header and gets a WebSocket URL', () => {
    const c = indexerConfig(NETWORKS.preview, {});
    expect(c.url).toBe('https://indexer.preview.midnight.network/api/v4/graphql');
    expect(c.wsUrl).toBe('wss://indexer.preview.midnight.network/api/v4/graphql/ws');
    expect(c.headers).toEqual({});
  });

  it('Mainnet and Preprod default to Demeter and need INDEXER_AUTH_HEADER, which is sent and never printed', () => {
    expect(() => indexerConfig(NETWORKS.mainnet, {})).toThrow(UsageError);
    expect(() => indexerConfig(NETWORKS.preprod, {})).toThrow(/is on Demeter: set INDEXER_AUTH_HEADER="dmtr-api-key: <a Midnight GraphQL key for preprod>"/);
    const c = indexerConfig(NETWORKS.mainnet, { INDEXER_AUTH_HEADER: 'dmtr-api-key: midnightgraphql1mainnetSecret123' });
    expect(c.url).toBe('https://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql');
    expect(c.headers).toEqual({ 'dmtr-api-key': 'midnightgraphql1mainnetSecret123' });
    // The subscription goes to the same host and sends the header on the upgrade (no key in the URL).
    expect(c.wsUrl).toBe('wss://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws');
    expect(redact('header midnightgraphql1mainnetSecret123 leaked')).toBe('header <redacted> leaked');
    const p = indexerConfig(NETWORKS.preprod, { INDEXER_AUTH_HEADER: 'dmtr-api-key: k1' });
    expect(p.url).toBe('https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql');
    expect(p.wsUrl).toBe('wss://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws');
  });

  it('refuses an indexer URL that carries a key, without printing it', () => {
    const header = { INDEXER_AUTH_HEADER: 'dmtr-api-key: k1' };
    const cases: [string, string, string][] = [
      ['INDEXER_URL', 'https://midnightgraphql1hostlabelsecret.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql', 'midnightgraphql1hostlabelsecret'],
      ['INDEXER_WS_URL', 'wss://midnightgraphql1wssecret.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws', 'midnightgraphql1wssecret'],
      ['INDEXER_URL', 'https://user:passwordsecret@indexer.example.org/graphql', 'passwordsecret'],
      ['INDEXER_URL', 'https://indexer.example.org/graphql?project_id=querysecret', 'querysecret'],
    ];
    for (const [name, value, secret] of cases) {
      let message = '';
      try { indexerConfig(NETWORKS.preprod, { ...header, [name]: value }); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(new RegExp(`${name} must not carry a key`));
      expect(message).not.toContain(secret);
      expect(redact(`leak ${secret}`)).toBe('leak <redacted>');
    }
    expect(indexerConfig(NETWORKS.preprod, { ...header, INDEXER_URL: 'https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql' }).url).toBe('https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql');
  });

  it('refuses a header that is not "Name: value", and takes INDEXER_URL and INDEXER_WS_URL', () => {
    expect(() => indexerConfig(NETWORKS.mainnet, { INDEXER_AUTH_HEADER: 'justatoken' })).toThrow(/Name: value/);
    const c = indexerConfig(NETWORKS.mainnet, { INDEXER_URL: 'https://indexer.example.org/graphql/', INDEXER_WS_URL: 'wss://indexer.example.org/ws' });
    expect(c.url).toBe('https://indexer.example.org/graphql');
    expect(c.wsUrl).toBe('wss://indexer.example.org/ws');
  });
});

/** A WebSocket that plays a scripted server. */
function scripted(serverMessages: (sent: Record<string, unknown>) => unknown[] | 'close'): WebSocketFactory & { sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  const f = (): MinimalWebSocket => {
    const ws: MinimalWebSocket = {
      onopen: null, onmessage: null, onerror: null, onclose: null,
      send: (data) => {
        const msg = JSON.parse(data) as Record<string, unknown>;
        sent.push(msg);
        const reply = serverMessages(msg);
        queueMicrotask(() => {
          if (reply === 'close') return ws.onclose?.();
          for (const m of reply) ws.onmessage?.({ data: JSON.stringify(m) });
        });
      },
      close: () => {},
    };
    queueMicrotask(() => ws.onopen?.());
    return ws;
  };
  return Object.assign(f, { sent });
}

const OWNER = '73'.repeat(33);
const tipQuery = async <T>(): Promise<T> => ({ block: { height: 430397, hash: 'd3'.repeat(32) } }) as T;
const next = (g: Record<string, unknown>) => ({ id: '1', type: 'next', payload: { data: { dustGenerations: g } } });

describe('perUtxoGenerations', () => {
  it('collects this owner\'s outputs, applies dtime updates, and stops at complete (the shape the Preview indexer sends)', async () => {
    const ws = scripted((m) => {
      if (m.type === 'connection_init') return [{ type: 'connection_ack' }];
      if (m.type === 'subscribe') return [
        next({ __typename: 'DustGenerationDtimeUpdateItem', generationMtIndex: 281, owner: OWNER, newDtime: 1795000000 }),
        next({ __typename: 'DustGenerationsItem', generationMtIndex: 281, owner: OWNER, value: '500', initialValue: '0', ctime: 1793000000 }),
        next({ __typename: 'DustGenerationsItem', generationMtIndex: 282, owner: OWNER, value: '100', initialValue: '0', ctime: 1793417289 }),
        next({ __typename: 'DustGenerationsItem', generationMtIndex: 300, owner: 'ff'.repeat(33), value: '9', initialValue: '0', ctime: 1 }),
        next({ __typename: 'DustGenerationsProgress', highestIndex: 7554 }),
        { id: '1', type: 'complete' },
      ];
      return [];
    });
    const r = await perUtxoGenerations(tipQuery, 'wss://x/ws', 'mn_dust_preview1…', OWNER, ws);
    expect(r.error).toBeUndefined();
    if (r.error !== undefined) return;
    expect(r.atBlock).toBe(430397);
    expect(r.outputs).toEqual([
      { value: 500n, initialValue: 0n, ctime: 1793000000, dtime: 1795000000 },
      { value: 100n, initialValue: 0n, ctime: 1793417289, dtime: null },
    ]);
    const sub = ws.sent.find((m) => m.type === 'subscribe') as { payload: { variables: Record<string, unknown> } };
    expect(sub.payload.variables).toEqual({ d: 'mn_dust_preview1…', b: 'd3'.repeat(32), c: 0 });
  });

  it('returns the server\'s error instead of throwing', async () => {
    const ws = scripted((m) => (m.type === 'connection_init' ? [{ type: 'connection_ack' }] : m.type === 'subscribe' ? [{ id: '1', type: 'next', payload: { errors: [{ message: 'Field "dustGenerations" argument "blockHash" is required' }] } }] : []));
    const r = await perUtxoGenerations(tipQuery, 'wss://x/ws', 'd', OWNER, ws);
    expect(r.error).toMatch(/blockHash/);
  });

  it('returns an error when the socket closes early, or when there is no WebSocket URL', async () => {
    const ws = scripted(() => 'close');
    expect((await perUtxoGenerations(tipQuery, 'wss://x/ws', 'd', OWNER, ws)).error).toMatch(/closed the subscription/);
    expect((await perUtxoGenerations(tipQuery, undefined, 'd', OWNER, ws)).error).toMatch(/INDEXER_WS_URL/);
  });
});

describe('DUST arithmetic', () => {
  it('grows linearly at 8,267 SPECK per STAR per second up to 5 DUST per NIGHT', () => {
    expect(generatedNow(1_000_000n, 0n, 0, 1)).toBe(8_267_000_000n);
    expect(generatedNow(1_000_000n, 0n, 0, 10_000_000)).toBe(5_000_000_000_000_000n);
    expect(generatedNow(1_000_000n, 100n, 50, 40)).toBe(100n);
    // 604,815 s to cap, as the docs say.
    expect(secondsTo(5_000_000_000_000_000n, 0n, 1_000_000n)).toBe(604_815);
    expect(secondsTo(10n, 20n, 1n)).toBe(0);
  });
});

describe('the subscription over the ws package (Demeter: header on the upgrade, never a key in the URL)', () => {
  const KEY = 'midnightgraphql1wsHeaderSecret42';
  async function server(handle: (sock: import('ws').WebSocket) => void): Promise<{ url: string; seen: { key?: string; protocol?: string; path?: string }[]; close: () => Promise<void> }> {
    const { WebSocketServer } = await import('ws');
    const seen: { key?: string; protocol?: string; path?: string }[] = [];
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (info: { req: import('node:http').IncomingMessage }, cb: (ok: boolean, code?: number) => void) => {
        seen.push({ key: info.req.headers['dmtr-api-key'] as string | undefined, protocol: info.req.headers['sec-websocket-protocol'] as string | undefined, path: info.req.url });
        cb(info.req.headers['dmtr-api-key'] === KEY, 401);
      },
    });
    wss.on('connection', handle);
    await new Promise<void>((r) => wss.on('listening', () => r()));
    const port = (wss.address() as { port: number }).port;
    return { url: `ws://127.0.0.1:${port}/api/v4/graphql/ws`, seen, close: () => new Promise((r) => wss.close(() => r())) };
  }

  it('sends dmtr-api-key on the upgrade with graphql-transport-ws, and reads the snapshot', async () => {
    const s = await server((sock) => sock.on('message', (d) => {
      const m = JSON.parse(String(d)) as { type: string };
      if (m.type === 'connection_init') sock.send(JSON.stringify({ type: 'connection_ack' }));
      if (m.type === 'subscribe') {
        sock.send(JSON.stringify(next({ __typename: 'DustGenerationsItem', generationMtIndex: 5, owner: OWNER, value: '1000000000', initialValue: '0', ctime: 1797617018, backingNight: 'AB'.repeat(32) })));
        sock.send(JSON.stringify(next({ __typename: 'DustGenerationsProgress', highestIndex: 9 })));
        sock.send(JSON.stringify({ id: '1', type: 'complete' }));
      }
    }));
    try {
      const r = await perUtxoGenerations(tipQuery, s.url, 'mn_dust_preprod1…', OWNER, wsWebSocket, { 'dmtr-api-key': KEY });
      expect(r.error).toBeUndefined();
      if (r.error !== undefined) return;
      expect(r.outputs).toEqual([{ value: 1_000_000_000n, initialValue: 0n, ctime: 1797617018, dtime: null, backingNight: 'ab'.repeat(32) }]);
      expect(s.seen).toEqual([{ key: KEY, protocol: 'graphql-transport-ws', path: '/api/v4/graphql/ws' }]);
    } finally {
      await s.close();
    }
  });

  it('a refused upgrade (HTTP 401) is an error that names the status and never the key', async () => {
    const s = await server(() => {});
    try {
      addSecret(KEY);
      const r = await perUtxoGenerations(tipQuery, s.url, 'mn_dust_preprod1…', OWNER, wsWebSocket, { 'dmtr-api-key': 'midnightgraphql1wrongKey' });
      expect(r.error).toMatch(/refused the WebSocket upgrade \(HTTP 401\)/);
      expect(s.seen[0].key).toBe('midnightgraphql1wrongKey');
    } finally {
      await s.close();
    }
  });

  it('indexerClient passes INDEXER_AUTH_HEADER to the WebSocket factory, and redacts any error text', async () => {
    const got: { url: string; protocol: string; headers: Record<string, string> }[] = [];
    const leaky: WebSocketFactory = (url, protocol, headers) => {
      got.push({ url, protocol, headers });
      throw new Error(`boom with ${headers['dmtr-api-key']} in it`);
    };
    const cfg = indexerConfig(NETWORKS.preprod, { INDEXER_AUTH_HEADER: `dmtr-api-key: ${KEY}` });
    const fetcher = async () => new Response(JSON.stringify({ data: { block: { height: 1, hash: 'aa' } } }), { status: 200 });
    const r = await indexerClient(fetcher, NETWORKS.preprod, cfg, leaky).perUtxo('mn_dust_preprod1…', OWNER);
    const attempt = { url: 'wss://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws', protocol: 'graphql-transport-ws', headers: { 'dmtr-api-key': KEY } };
    expect(got).toEqual([attempt, attempt]); // the first attempt and the one retry
    expect(r.error).toMatch(/boom with <redacted> in it/);
    expect(r.error).not.toContain(KEY);
  });
});

describe('indexerClient.perUtxo retries the subscription once', () => {
  const tipFetcher = async () => new Response(JSON.stringify({ data: { block: { height: 7, hash: 'aa' } } }), { status: 200 });
  const cfg = () => indexerConfig(NETWORKS.preprod, { INDEXER_AUTH_HEADER: 'dmtr-api-key: k1' });
  const good = scripted((m) => (m.type === 'connection_init' ? [{ type: 'connection_ack' }] : m.type === 'subscribe' ? [next({ __typename: 'DustGenerationsProgress', highestIndex: 1 }), { id: '1', type: 'complete' }] : []));
  const early = scripted(() => 'close');

  it('a subscription that closes early is tried once more, and the second answer is used', async () => {
    let n = 0;
    const flaky: WebSocketFactory = (u, p, h) => (n++ === 0 ? early(u, p, h) : good(u, p, h));
    const r = await indexerClient(tipFetcher, NETWORKS.preprod, cfg(), flaky).perUtxo('mn_dust_preprod1…', OWNER);
    expect(r.error).toBeUndefined();
    expect(n).toBe(2);
  });

  it('two failures report both, and a refused upgrade (401/403) is not retried', async () => {
    let n = 0;
    const always: WebSocketFactory = (u, p, h) => { n++; return early(u, p, h); };
    const r = await indexerClient(tipFetcher, NETWORKS.preprod, cfg(), always).perUtxo('mn_dust_preprod1…', OWNER);
    expect(n).toBe(2);
    expect(r.error).toMatch(/closed the subscription before it completed \(tried twice; the first attempt: the indexer closed/);
    let m = 0;
    const refused: WebSocketFactory = () => {
      m++;
      const ws: MinimalWebSocket = { onopen: null, onmessage: null, onerror: null, onclose: null, send: () => {}, close: () => {} };
      queueMicrotask(() => ws.onerror?.({ message: 'the indexer refused the WebSocket upgrade (HTTP 401)' }));
      return ws;
    };
    const r2 = await indexerClient(tipFetcher, NETWORKS.preprod, cfg(), refused).perUtxo('mn_dust_preprod1…', OWNER);
    expect(m).toBe(1);
    expect(r2.error).toMatch(/HTTP 401/);
  });
});
