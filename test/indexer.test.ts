import { describe, expect, it } from 'vitest';
import { redact } from '../src/http.js';
import { indexerConfig, perUtxoGenerations, type MinimalWebSocket, type WebSocketFactory } from '../src/midnight/indexer.js';
import { generatedNow, secondsTo } from '../src/midnight/dust.js';
import { NETWORKS, UsageError } from '../src/networks.js';

describe('indexerConfig', () => {
  it('Preview needs no header and gets a WebSocket URL', () => {
    const c = indexerConfig(NETWORKS.preview, {});
    expect(c.url).toBe('https://indexer.preview.midnight.network/api/v4/graphql');
    expect(c.wsUrl).toBe('wss://indexer.preview.midnight.network/api/v4/graphql/ws');
    expect(c.headers).toEqual({});
  });

  it('Mainnet and Preprod need INDEXER_AUTH_HEADER, which is sent and never printed', () => {
    expect(() => indexerConfig(NETWORKS.mainnet, {})).toThrow(UsageError);
    expect(() => indexerConfig(NETWORKS.preprod, {})).toThrow(/INDEXER_AUTH_HEADER/);
    const c = indexerConfig(NETWORKS.mainnet, { INDEXER_AUTH_HEADER: 'project_id: mainnetSecret123' });
    expect(c.headers).toEqual({ project_id: 'mainnetSecret123' });
    // No WebSocket: Node's WebSocket cannot send the header.
    expect(c.wsUrl).toBeUndefined();
    expect(redact('header mainnetSecret123 leaked')).toBe('header <redacted> leaked');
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
