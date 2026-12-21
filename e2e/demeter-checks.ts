// Read-only checks of a Midnight indexer before switching to it (docs/drafts/demeter-migration.md).
// The URL and the auth header come from --env-file (INDEXER_URL, INDEXER_AUTH_HEADER "Name: value");
// the header value is never printed. No key is ever put in a URL.
//
//   npx tsx --env-file=<env> e2e/demeter-checks.ts schema        check 1: introspection
//   npx tsx --env-file=<env> e2e/demeter-checks.ts complexity    check 2: the kit's queries as sent
//   npx tsx --env-file=<env> e2e/demeter-checks.ts record <label> <seconds>
//                                                                 check 3: one snapshot per second (tip + DUST state
//                                                                 of the four preprod test keys) to e2e/out/demeter/<label>.jsonl
//   npx tsx --env-file=<env> e2e/demeter-checks.ts subscribe     check 4: dustGenerations over the `ws` package with the
//                                                                 auth header on the upgrade (graphql-transport-ws)
import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { addSecret, redact } from '../src/http.js';
import { dustState, indexerClient, indexerConfig, perUtxoGenerations, registeredTo, type MinimalWebSocket } from '../src/midnight/indexer.js';
import { NETWORKS } from '../src/networks.js';

const net = NETWORKS.preprod;
const env = process.env;
// INDEXER_URL, or the kit's default for preprod, as check uses it.
const url = (env.INDEXER_URL?.trim() || net.indexerUrl).replace(/\/+$/, '');
const raw = env.INDEXER_AUTH_HEADER?.trim();
if (!raw) {
  console.error('set INDEXER_AUTH_HEADER in the env file');
  process.exit(1);
}
const m = /^([A-Za-z0-9-_]+)\s*:\s*(.+)$/.exec(raw);
if (!m) {
  console.error('INDEXER_AUTH_HEADER must look like "Name: value"');
  process.exit(1);
}
const [, headerName, headerValue] = m;
addSecret(headerValue.trim());
const u = new URL(url);
if (u.username || u.password || u.search || /^midnight(graphql|rpc)1/.test(u.hostname)) {
  console.error('refusing: INDEXER_URL must not carry a key (in the host, the user info or the query)');
  process.exit(1);
}
const say = (s: string): void => console.log(redact(s));
say(`indexer: ${u.host}${u.pathname}  (auth header: ${headerName})`);

const KEYS = [
  { name: 'A', stake: 'stake_test1uq982wzwfscew07xsdhc0c7mfk4wdf4ksluzvd88k0yfjvcstpjtj' },
  { name: 'B', stake: 'stake_test1uzsfsahukvy447dlew0hn833ra52vnnssl74aqf06u8h63ccap7qy' },
  { name: 'C', stake: 'stake_test1uqqm84mrkr70wg0qdk4kxde4pzlp6xf9qprau3p2u5kekjgf66uc3' },
  { name: 'D', stake: 'stake_test1up9rhd8yw06pn5gp8r9wcgzc22ta6mvzdzu4es4wdn77jvs3xqgj0' },
];
const D_DUST = { address: 'mn_dust_preprod1wwkj0vj5drtl9wdknnxmygvetzwj8eafvj2ykjws6lmtkucrnsfpj253psl', key: '73ad27b25468d7f2b9b69ccdb22199589d23e7a964944b49d0d7f6bb73039c1219' };

const cfg = indexerConfig(net, env);
const ix = indexerClient((a, i) => fetch(a, i), net, cfg);
const mode = process.argv[2];

async function schema(): Promise<void> {
  type F = { name: string; args?: { name: string; type: T }[]; type: T };
  type T = { kind: string; name: string | null; ofType: T | null };
  const typeQ = (n: string): string => `${n}: __type(name: "${n}") { kind possibleTypes { name } fields { name type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }`;
  const fieldsQ = `fields { name args { name type { kind name ofType { kind name ofType { kind name } } } } type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }`;
  const d = await ix.query<Record<string, { kind: string; fields: F[] | null; possibleTypes: { name: string }[] | null } | null> & { __schema: { queryType: { name: string }; subscriptionType: { name: string } | null } }>(
    `{ __schema { queryType { name } subscriptionType { name } } q: __type(name: "Query") { kind possibleTypes { name } ${fieldsQ} } s: __type(name: "Subscription") { kind possibleTypes { name } ${fieldsQ} } }`,
  );
  const base = (t: T | null): string => (t ? (t.name ?? base(t.ofType)) : '?');
  const q = d.q?.fields ?? [];
  const s = d.s?.fields ?? [];
  const want = [
    { where: 'Query', f: q.find((x) => x.name === 'dustGenerationStatus'), args: ['cardanoRewardAddresses'] },
    { where: 'Query', f: q.find((x) => x.name === 'dustGenerations'), args: ['cardanoRewardAddresses'] },
    { where: 'Query', f: q.find((x) => x.name === 'block'), args: [] },
    { where: 'Subscription', f: s.find((x) => x.name === 'dustGenerations'), args: ['dustAddress', 'blockHash', 'dtimeCutoffHeight'] },
  ];
  let bad = 0;
  for (const w of want) {
    if (!w.f) { say(`  MISSING ${w.where}.${w.args.length ? '' : 'block'}${w.args.join(',')}`); bad++; continue; }
    const have = (w.f.args ?? []).map((a) => a.name);
    const miss = w.args.filter((a) => !have.includes(a));
    say(`  ${miss.length ? 'MISSING ARGS' : 'ok'}  ${w.where}.${w.f.name}(${have.join(', ')}) → ${base(w.f.type)}${miss.length ? `  missing: ${miss.join(', ')}` : ''}`);
    bad += miss.length;
  }
  const statusType = base(q.find((x) => x.name === 'dustGenerationStatus')?.type ?? null);
  const gensType = base(q.find((x) => x.name === 'dustGenerations')?.type ?? null);
  const subType = base(s.find((x) => x.name === 'dustGenerations')?.type ?? null);
  const t1 = await ix.query<Record<string, { kind: string; fields: F[] | null; possibleTypes: { name: string }[] | null } | null>>(`{ ${[statusType, gensType, subType].filter((x) => x !== '?').map(typeQ).join(' ')} }`);
  const fieldsOf = (n: string): string[] => (t1[n]?.fields ?? []).map((f) => f.name);
  const need = (n: string, fs: string[]): void => {
    const have = fieldsOf(n);
    const miss = fs.filter((f) => !have.includes(f));
    say(`  ${miss.length ? 'MISSING FIELDS' : 'ok'}  ${n} { ${fs.join(' ')} }${miss.length ? `  missing: ${miss.join(', ')}` : ''}`);
    bad += miss.length;
  };
  need(statusType, ['cardanoRewardAddress', 'registered', 'dustAddress', 'nightBalance', 'generationRate', 'currentCapacity', 'maxCapacity', 'utxoTxHash', 'utxoOutputIndex']);
  need(gensType, ['registrations']);
  const regType = base((t1[gensType]?.fields ?? []).find((f) => f.name === 'registrations')?.type ?? null);
  const t2 = await ix.query<Record<string, { kind: string; fields: F[] | null; possibleTypes: { name: string }[] | null } | null>>(
    `{ ${[regType, 'DustGenerationsItem', 'DustGenerationDtimeUpdateItem', 'DustGenerationsProgress'].map(typeQ).join(' ')} }`,
  );
  Object.assign(t1, t2);
  need(regType, ['dustAddress', 'valid', 'nightBalance', 'generationRate', 'maxCapacity', 'currentCapacity', 'utxoTxHash', 'utxoOutputIndex']);
  const members = (t1[subType]?.possibleTypes ?? []).map((p) => p.name);
  const wantMembers = ['DustGenerationsItem', 'DustGenerationDtimeUpdateItem', 'DustGenerationsProgress'];
  const missM = wantMembers.filter((x) => !members.includes(x));
  say(`  ${missM.length ? 'MISSING MEMBERS' : 'ok'}  ${subType} = ${members.join(' | ')}${missM.length ? `  missing: ${missM.join(', ')}` : ''}`);
  bad += missM.length;
  need('DustGenerationsItem', ['generationMtIndex', 'owner', 'value', 'initialValue', 'ctime', 'backingNight']);
  need('DustGenerationDtimeUpdateItem', ['generationMtIndex', 'owner', 'newDtime']);
  need('DustGenerationsProgress', ['highestIndex']);
  say(bad ? `SCHEMA: ${bad} missing` : 'SCHEMA: everything the kit uses is there');
  process.exitCode = bad ? 2 : 0;
}

async function complexity(): Promise<void> {
  let bad = 0;
  const run = async (label: string, f: () => Promise<unknown>): Promise<void> => {
    try { await f(); say(`  ok  ${label}`); } catch (e) { bad++; say(`  FAIL ${label}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  await run('dustState (dustGenerationStatus + dustGenerations.registrations, one stake key, as check sends it)', () => dustState(ix, KEYS[3].stake));
  const ten = Array.from({ length: 10 }, (_, i) => KEYS[i % 4].stake);
  await run('registeredTo (dustGenerationStatus for 10 stake keys, the indexer maximum)', () => registeredTo(ix, ten, D_DUST.address));
  await run('tip { block { height hash } }', () => ix.query('{ block { height hash } }'));
  say(bad ? `COMPLEXITY: ${bad} refused` : 'COMPLEXITY: all accepted');
  process.exitCode = bad ? 2 : 0;
}

async function record(label: string, seconds: number): Promise<void> {
  const dir = fileURLToPath(new URL('./out/demeter/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = `${dir}${label}.jsonl`;
  const F = 'registered dustAddress nightBalance generationRate currentCapacity maxCapacity utxoTxHash utxoOutputIndex';
  const R = 'dustAddress valid nightBalance generationRate maxCapacity currentCapacity utxoTxHash utxoOutputIndex';
  const q = `{ block { height hash timestamp } ${KEYS.map((k) => `s${k.name}: dustGenerationStatus(cardanoRewardAddresses: ["${k.stake}"]) { ${F} } g${k.name}: dustGenerations(cardanoRewardAddresses: ["${k.stake}"]) { registrations { ${R} } }`).join(' ')} }`;
  const end = Date.now() + seconds * 1000;
  let n = 0;
  while (Date.now() < end) {
    const t = new Date().toISOString();
    try {
      const d = await ix.query<Record<string, unknown>>(q);
      appendFileSync(file, `${JSON.stringify({ t, ...d })}\n`);
    } catch (e) {
      appendFileSync(file, `${JSON.stringify({ t, error: redact(e instanceof Error ? e.message : String(e)) })}\n`);
    }
    n++;
    await new Promise((r) => setTimeout(r, 1000));
  }
  say(`recorded ${n} snapshots to e2e/out/demeter/${label}.jsonl`);
}

async function subscribe(): Promise<void> {
  const require = createRequire(import.meta.url);
  // The `ws` package can send headers on the upgrade; Node's built-in WebSocket cannot.
  const WS = require(fileURLToPath(new URL('../../night-sponsor-kit/e2e/midnight/node_modules/ws', import.meta.url))) as new (u: string, p: string, o: { headers: Record<string, string> }) => {
    on(ev: string, f: (...a: unknown[]) => void): void; send(d: string): void; close(): void;
  };
  const wsUrl = `${url!.replace(/^http/, 'ws')}/ws`;
  say(`subscription: ${new URL(wsUrl).host}${new URL(wsUrl).pathname}, header ${headerName} on the upgrade`);
  const seen = new Map<string, number>();
  const factory = (u2: string, protocol: string): MinimalWebSocket => {
    const s = new WS(u2, protocol, { headers: { [headerName]: headerValue.trim() } });
    const mws: MinimalWebSocket = { onopen: null, onmessage: null, onerror: null, onclose: null, send: (d) => s.send(d), close: () => s.close() };
    s.on('open', () => { seen.set('(socket open)', 1); mws.onopen?.(); });
    s.on('message', (d: unknown) => {
      let type = 'unparsed';
      try { const j = JSON.parse(String(d)) as { type?: string; payload?: { data?: { dustGenerations?: { __typename?: string } } } }; type = j.payload?.data?.dustGenerations?.__typename ?? j.type ?? '?'; } catch { /* counted as unparsed */ }
      seen.set(type, (seen.get(type) ?? 0) + 1);
      mws.onmessage?.({ data: String(d) });
    });
    s.on('error', (e: unknown) => mws.onerror?.(e));
    s.on('unexpected-response', (_req: unknown, res: unknown) => { say(`  upgrade refused: HTTP ${(res as { statusCode?: number }).statusCode}`); });
    s.on('close', () => mws.onclose?.());
    return mws;
  };
  const r = await perUtxoGenerations(ix.query, wsUrl, D_DUST.address, D_DUST.key, factory);
  say(`  messages received: ${[...seen].map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  if (r.error !== undefined) {
    say(`SUBSCRIPTION FAILED: ${r.error}`);
    process.exitCode = 2;
    return;
  }
  say(`SUBSCRIPTION ok at block ${JSON.stringify(r.atBlock)}: ${r.outputs.length} generation output(s) for key D's DUST address`);
  for (const o of r.outputs) say(`  ${JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
}

if (mode === 'schema') await schema();
else if (mode === 'complexity') await complexity();
else if (mode === 'record') await record(process.argv[3] ?? 'snap', Number(process.argv[4] ?? 90));
else if (mode === 'subscribe') await subscribe();
else {
  console.error('usage: demeter-checks.ts schema | complexity | record <label> <seconds> | subscribe');
  process.exit(1);
}
