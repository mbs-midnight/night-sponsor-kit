// READ-ONLY. Syncs one preprod Midnight wallet's DUST and records each coin's value with the time.
// It builds, signs and submits nothing: no transaction call appears below.
//
//   node --env-file=../../.env.midnight-preprod --env-file=../../.env.preprod-demeter \
//        read-dust-preprod.mjs <NAME> <expected DUST address> <out.json> [<txid#ix>=<label> …]
//
// The seed is MIDNIGHT_PREPROD_SEED_<NAME> (never printed). Demeter needs its key as a header, which this
// SDK's indexer client cannot send, so a proxy on 127.0.0.1 adds INDEXER_AUTH_HEADER to each request and to
// the WebSocket upgrade; the key never appears in a URL. The DUST address derived from the seed must equal
// the expected one, or nothing is synced. Coins are named by the Cardano UTXOs given (backingNight is
// blake2b-256("asset_create" || txid || u16 BE index), midnight-node handle_create).
import { createServer } from 'node:http';
import { request } from 'node:https';
import { writeFileSync } from 'node:fs';
import { blake2b } from '@noble/hashes/blake2b';
import * as ledger from '@midnightntwrk/ledger-v9';
import * as ledgerV8 from '@midnightntwrk/ledger-v8';
import {
  WalletSeeds, DustWallet, DustAddress, DefaultForkSchedule,
  InMemoryTransactionHistoryStorage, WalletEntrySchema, mergeWalletEntries,
} from '@midnightntwrk/wallet-sdk';
import { WebSocket, WebSocketServer } from 'ws';

if (typeof globalThis.WebSocket !== 'function') globalThis.WebSocket = WebSocket;

// UPSTREAM_URL picks another indexer (no key in it); ONCE=1 stops at the first rate limit; MAX_MIN caps the run.
const UPSTREAM = process.env.UPSTREAM_URL || 'https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql';
if (/[?&](key|token|api|project)/i.test(UPSTREAM)) { console.error('refusing an upstream URL that carries a key'); process.exit(1); }
const ONCE = process.env.ONCE === '1';
const MAX_MS = Number(process.env.MAX_MIN || 30) * 60_000;
const t0run = Date.now();
const limited = (what) => { console.error(`RATE LIMITED (${what}) after ${Math.round((Date.now() - t0run) / 1000)} s; stopping, no retry`); process.exit(3); };
const [name, expected, out, ...named] = process.argv.slice(2);
if (!name || !expected || !out) { console.error('usage: read-dust-preprod.mjs <NAME> <expected DUST address> <out.json> [txid#ix=label …]'); process.exit(1); }
const seedHex = process.env[`MIDNIGHT_PREPROD_SEED_${name.toUpperCase()}`];
const header = process.env.INDEXER_AUTH_HEADER ?? '';
const m = /^([^:]+):\s*(.+)$/.exec(header);
if (!seedHex || !m) { console.error('missing the seed or INDEXER_AUTH_HEADER in the env files (values not shown)'); process.exit(1); }
const auth = { [m[1].trim()]: m[2].trim() };

const seeds = WalletSeeds.fromMasterSeed(Uint8Array.from(Buffer.from(seedHex.replace(/^0x/, ''), 'hex')));
const derived = DustAddress.encodePublicKey('preprod', ledger.DustSecretKey.fromSeed(seeds.dust).publicKey);
if (derived !== expected) { console.error('the seed does not derive the expected DUST address; nothing synced'); process.exit(2); }
console.log('seed derives the expected DUST address: yes');

// ---- the header-adding proxy, local only ----
const server = createServer((req, res) => {
  if (process.env.DEBUG_PROXY) console.error(`proxy: ${req.method} ${req.url}`);
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const up = request(UPSTREAM, { method: req.method, headers: { 'content-type': req.headers['content-type'] ?? 'application/json', ...auth } }, (r) => {
      if (r.statusCode === 429 && ONCE) limited('HTTP 429');
      if (process.env.DEBUG_PROXY && (r.statusCode ?? 0) >= 400) console.error(`proxy: upstream HTTP ${r.statusCode}`);
      res.writeHead(r.statusCode ?? 502, { 'content-type': r.headers['content-type'] ?? 'application/json' });
      r.pipe(res);
    });
    up.on('error', (e) => { res.writeHead(502); res.end(String(e.message)); });
    up.end(Buffer.concat(chunks));
  });
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (client) => {
    const protocol = req.headers['sec-websocket-protocol']?.split(',')[0]?.trim() || 'graphql-transport-ws';
    if (process.env.DEBUG_PROXY) console.error(`proxy: upgrade ${req.url} protocol ${protocol}`);
    // Every client message, kept until the upstream has answered once, so a refused connection can be retried
    // without the wallet noticing: Demeter turns away connections opened too quickly ("1008 rate limit exceeded").
    const sent = [];
    let answered = false;
    let tries = 0;
    let upstream;
    let closed = false;
    const shut = () => { if (closed) return; closed = true; try { client.close(); } catch { /* already closed */ } try { upstream?.close(); } catch { /* already closed */ } };
    const connect = () => {
      tries++;
      upstream = new WebSocket(`${UPSTREAM.replace(/^http/, 'ws')}/ws`, protocol, { headers: auth, handshakeTimeout: 30_000 });
      upstream.on('open', () => { if (process.env.DEBUG_PROXY) console.error(`proxy: upstream open (try ${tries}), replaying ${sent.length} message(s)`); for (const [d, bin] of sent) upstream.send(d, { binary: bin }); });
      upstream.on('message', (d, bin) => { if (!answered && process.env.DEBUG_PROXY) console.error(`proxy: first upstream message: ${String(d).slice(0, 60)}`); answered = true; if (client.readyState === WebSocket.OPEN) client.send(d, { binary: bin }); });
      upstream.on('close', (c, r) => {
        if (process.env.DEBUG_PROXY) console.error(`proxy: upstream closed ${c} ${String(r).slice(0, 60)} (try ${tries})`);
        if (c === 1008 && ONCE) limited(`WebSocket 1008 ${String(r).slice(0, 40)}`);
        if (!answered && c === 1008 && tries < 8 && !closed) { setTimeout(connect, 2000 * tries); return; }
        shut();
      });
      upstream.on('unexpected-response', (_q, r) => { console.error(`proxy: upstream refused the upgrade, HTTP ${r.statusCode}`); if (ONCE) limited(`upgrade refused, HTTP ${r.statusCode}`); shut(); });
      upstream.on('error', (e) => { if (process.env.DEBUG_PROXY) console.error(`proxy: upstream error ${e.message}`); });
    };
    client.on('message', (d, bin) => {
      if (process.env.DEBUG_PROXY && !answered) console.error(`proxy: client message ${bin ? '(binary)' : String(d).slice(0, 60)}`);
      if (!answered) sent.push([d, bin]);
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(d, { binary: bin });
    });
    client.on('close', (c) => { if (process.env.DEBUG_PROXY) console.error(`proxy: client closed ${c}`); shut(); });
    connect();
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const local = `http://127.0.0.1:${port}/api/v4/graphql`;

// ---- the DUST wallet alone: read-only, and one indexer subscription (Demeter limits WebSocket connections) ----
const dust = await DustWallet({
  networkId: 'preprod',
  indexerClientConnection: { indexerHttpUrl: local, indexerWsUrl: `ws://127.0.0.1:${port}/api/v4/graphql/ws` },
  txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
  costParameters: { additionalFeeOverhead: 2_000_000_000_000n, feeBlocksMargin: 2 },
  forks: DefaultForkSchedule,
  // Key D's coins date from after the ledger-9 fork, so the ledger-8 DUST history is skipped (fresh start only).
  skipLedgerV8DustHistory: true,
}).startWithSeed(seeds.dust);
// The same keys the facade derives (wallet-sdk-facade dustKeysOf): one per ledger version.
await dust.start({ v8: ledgerV8.DustSecretKey.fromSeed(seeds.dust), v9: ledger.DustSecretKey.fromSeed(seeds.dust) });
const wallet = dust;
const state = () => new Promise((resolve) => { const s = dust.state.subscribe((st) => { resolve({ dust: st }); queueMicrotask(() => s.unsubscribe?.()); }); });

const nonce = (ref) => {
  const [tx, ix] = ref.split('#');
  return Buffer.from(blake2b(Buffer.concat([Buffer.from('asset_create'), Buffer.from(tx, 'hex'), Buffer.from([Number(ix) >> 8, Number(ix) & 255])]), { dkLen: 32 })).toString('hex');
};
const labels = new Map(named.map((p) => { const [ref, label] = p.split('='); return [nonce(ref), label]; }));
const hexOf = (v) => (typeof v === 'string' ? v : typeof v === 'bigint' ? v.toString(16).padStart(64, '0') : Buffer.from(v ?? []).toString('hex')).toLowerCase().replace(/^0x/, '');
const iso = (d) => (d instanceof Date ? d.toISOString() : d == null ? null : String(d));

const t0 = Date.now();
let last = '';
for (;;) {
  const st = await state();
  const dp = st?.dust?.progress;
  const coins = (st?.dust?.availableCoins ?? []).length;
  const line = `dust applied ${dp?.appliedIndex} of ${dp?.highestRelevantWalletIndex}, connected ${dp?.isConnected}, coins ${coins}`;
  if (line !== last) { console.log(`${Math.round((Date.now() - t0) / 1000)} s: ${line}`); last = line; }
  if (dp?.isConnected && BigInt(dp.appliedIndex ?? 0) > 0n && dp.appliedIndex === dp.highestRelevantWalletIndex) break;
  if (Date.now() - t0run > MAX_MS) { console.error(`dust not synced within ${MAX_MS / 60_000} min; stopping`); process.exit(4); }
  await new Promise((r) => setTimeout(r, 5000));
}

const st = await state();
const at = new Date();
const coins = (st.dust?.availableCoins ?? []).map((c) => {
  const bn = hexOf(c.token?.backingNight);
  return {
    backing: labels.get(bn) ?? 'unknown',
    valueDust: Number(BigInt(c.generatedNow ?? 0n)) / 1e15,
    valueSpeck: String(c.generatedNow ?? ''),
    ratePerSecondDust: Number(BigInt(c.rate ?? 0n)) / 1e15,
    initialValueSpeck: String(c.token?.initialValue ?? ''),
    nightStar: String(c.token?.value ?? ''),
    ctime: iso(c.token?.ctime),
    dtime: iso(c.dtime ?? c.token?.dtime),
  };
});
const reading = {
  wallet: name.toUpperCase(),
  network: 'preprod',
  at: at.toISOString(),
  syncedInS: Math.round((Date.now() - t0) / 1000),
  balanceDust: Number(BigInt(st.dust?.balance?.(at) ?? 0n)) / 1e15,
  pendingCoins: (st.dust?.pendingCoins ?? []).length,
  coins,
};
writeFileSync(out, `${JSON.stringify(reading, null, 2)}\n`);
console.log(JSON.stringify({ ...reading, coins: coins.map(({ valueSpeck: _v, initialValueSpeck: _i, ...c }) => c) }, null, 2));
await wallet.stop();
server.close();
process.exit(0);
