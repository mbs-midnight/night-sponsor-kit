// Read-only checks of a Midnight indexer before switching to it (docs/drafts/demeter-migration.md).
// The URL and the auth header come from --env-file (INDEXER_URL, else the kit's default for the
// network; INDEXER_AUTH_HEADER "Name: value"). The header value is never printed, and the kit
// refuses an INDEXER_URL that carries a key.
//
//   npx tsx --env-file=<env> e2e/demeter-checks.ts <mode> [--network preprod|mainnet] [--keys <file>]
//     pick <n>                  choose n stake keys with exactly one live registration (Koios only), spread over
//                               registration time, to e2e/out/demeter/<network>-keys.json
//     schema                    check 1: introspection of everything the kit uses
//     complexity                check 2: the kit's queries as it sends them
//     record <label> <seconds>  check 3: one snapshot per second (tip + DUST state of every key, one request per
//                               ten keys) to e2e/out/demeter/<label>.jsonl; join two labels by height to compare
//     subscribe                 check 4: the kit's dustGenerations subscription (ws package, header on the upgrade)
//     capacity                  per key: the indexer's currentCapacity against the capacity its own per-UTXO outputs
//                               imply (the "4.4.101+ reports capacity correctly" question)
// Without --keys, the preprod test keys A–D are used.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dustAddressOf, stakeAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { allRegistrations } from '../src/cardano/registrations.js';
import { redact } from '../src/http.js';
import { CAP_SPECK_PER_STAR, RATE_SPECK_PER_STAR_PER_S, generatedNow } from '../src/midnight/dust.js';
import { dustState, indexerClient, indexerConfig, registeredTo } from '../src/midnight/indexer.js';
import { NETWORKS, type NetworkKey } from '../src/networks.js';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const netKey = (opt('--network') ?? 'preprod') as NetworkKey;
if (!['preprod', 'mainnet'].includes(netKey)) {
  console.error('--network must be preprod or mainnet');
  process.exit(1);
}
const net = NETWORKS[netKey];
const OUT = fileURLToPath(new URL('./out/demeter/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const say = (s: string): void => console.log(redact(s));
const big = (v: unknown): bigint => BigInt(String(v));

interface Key { name: string; stake: string; dustAddress?: string; dustKey?: string }
const PREPROD_KEYS: Key[] = [
  { name: 'A', stake: 'stake_test1uq982wzwfscew07xsdhc0c7mfk4wdf4ksluzvd88k0yfjvcstpjtj', dustAddress: 'mn_dust_preprod1wwa3jmehrxzf772z04e0qq6kgmkk6v8r5ehs0qedcvgsav8m2ydxcn750lk', dustKey: '73bb196f3719849f79427d72f0035646ed6d30e3a66f07832dc3110eb0fb511a6c' },
  { name: 'B', stake: 'stake_test1uzsfsahukvy447dlew0hn833ra52vnnssl74aqf06u8h63ccap7qy', dustAddress: 'mn_dust_preprod1d7nglwc7kymfd8gntxn0gxyy5egygkhjsadnhrrzkt7e5c7wg9as44rd7e', dustKey: '6fa68fbb1eb136969d1359a6f41884a650445af2875b3b8c62b2fd9a63ce417b' },
  { name: 'C', stake: 'stake_test1uqqm84mrkr70wg0qdk4kxde4pzlp6xf9qprau3p2u5kekjgf66uc3', dustAddress: 'mn_dust_preprod1ww259llm7hnwsjm79qml2j4fm5wkezm8u25ye5rzcsj02kfwzkxk7enf3k3', dustKey: '739542fffbf5e6e84b7e2837f54aa9dd1d6c8b67e2a84cd062c424f5592e158d6f' },
  { name: 'D', stake: 'stake_test1up9rhd8yw06pn5gp8r9wcgzc22ta6mvzdzu4es4wdn77jvs3xqgj0', dustAddress: 'mn_dust_preprod1wwkj0vj5drtl9wdknnxmygvetzwj8eafvj2ykjws6lmtkucrnsfpj253psl', dustKey: '73ad27b25468d7f2b9b69ccdb22199589d23e7a964944b49d0d7f6bb73039c1219' },
];
const keysFile = opt('--keys');
const KEYS: Key[] = keysFile ? (JSON.parse(readFileSync(keysFile, 'utf8')) as Key[]) : PREPROD_KEYS;
const mode = args[0];

async function pick(n: number): Promise<void> {
  const koios = koiosClient((a, i) => fetch(a, i), net, process.env);
  const regs = await allRegistrations(koios, net);
  const count = new Map<string, number>();
  for (const r of regs) count.set(r.credential, (count.get(r.credential) ?? 0) + 1);
  const single = regs.filter((r) => count.get(r.credential) === 1 && r.dust).sort((a, b) => a.time - b.time);
  // --recent: the newest n (registered within the last 7 days, so still below the cap); otherwise spread over time.
  const recent = args.includes('--recent');
  const weekAgo = Date.now() / 1000 - 7 * 86_400;
  const pool = recent ? single.filter((r) => r.time > weekAgo).slice(-n) : single;
  const step = pool.length / n;
  const picked = recent ? pool : Array.from({ length: Math.min(n, pool.length) }, (_, i) => pool[Math.floor(i * step)]);
  const tag = recent ? 'r' : netKey[0];
  const keys: Key[] = picked.map((r, i) => ({ name: `${tag}${i + 1}`, stake: stakeAddressOf(net, r.credential), dustAddress: dustAddressOf(net, r.dust!), dustKey: r.dust! }));
  const file = `${netKey}-keys${recent ? '-recent' : ''}.json`;
  writeFileSync(`${OUT}${file}`, `${JSON.stringify(keys, null, 2)}\n`);
  say(`${regs.length} live registrations, ${single.length} keys with exactly one; picked ${keys.length}${recent ? ' registered in the last 7 days' : ', spread over registration time,'} to e2e/out/demeter/${file}`);
}

const client = (): ReturnType<typeof indexerClient> => {
  const c = indexerConfig(net, process.env);
  const u = new URL(c.url);
  say(`indexer: ${u.host}${u.pathname}  (auth header: ${Object.keys(c.headers).join(', ') || 'none'}; ${netKey})`);
  return indexerClient((a, i) => fetch(a, i), net, c);
};

async function schema(): Promise<void> {
  const ix = client();
  type T = { kind: string; name: string | null; ofType: T | null };
  type F = { name: string; args?: { name: string }[]; type: T };
  type Ty = { kind: string; fields: F[] | null; possibleTypes: { name: string }[] | null } | null;
  const tyQ = (n: string): string => `${n}: __type(name: "${n}") { kind possibleTypes { name } fields { name args { name } type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }`;
  const base = (t: T | null): string => (t ? (t.name ?? base(t.ofType)) : '?');
  const top = await ix.query<Record<string, Ty>>(`{ ${tyQ('Query')} ${tyQ('Subscription')} }`);
  const q = top.Query?.fields ?? [];
  const s = top.Subscription?.fields ?? [];
  let bad = 0;
  const field = (where: string, fs: F[], name: string, want: string[]): string => {
    const f = fs.find((x) => x.name === name);
    if (!f) { say(`  MISSING ${where}.${name}`); bad++; return '?'; }
    const have = (f.args ?? []).map((a) => a.name);
    const miss = want.filter((a) => !have.includes(a));
    bad += miss.length;
    say(`  ${miss.length ? 'MISSING ARGS' : 'ok'}  ${where}.${name}(${have.join(', ')}) → ${base(f.type)}${miss.length ? `  missing: ${miss.join(', ')}` : ''}`);
    return base(f.type);
  };
  const statusT = field('Query', q, 'dustGenerationStatus', ['cardanoRewardAddresses']);
  const gensT = field('Query', q, 'dustGenerations', ['cardanoRewardAddresses']);
  field('Query', q, 'block', ['offset']);
  const subT = field('Subscription', s, 'dustGenerations', ['dustAddress', 'blockHash', 'dtimeCutoffHeight']);
  const names = [statusT, gensT, subT, 'DustGenerationsItem', 'DustGenerationDtimeUpdateItem', 'DustGenerationsProgress'].filter((x) => x !== '?');
  const t = await ix.query<Record<string, Ty>>(`{ ${names.map(tyQ).join(' ')} }`);
  const regT = base((t[gensT]?.fields ?? []).find((f) => f.name === 'registrations')?.type ?? null);
  if (regT !== '?') Object.assign(t, await ix.query<Record<string, Ty>>(`{ ${tyQ(regT)} }`));
  const need = (n: string, fs: string[]): void => {
    const have = (t[n]?.fields ?? []).map((f) => f.name);
    const miss = fs.filter((f) => !have.includes(f));
    bad += miss.length;
    say(`  ${miss.length ? 'MISSING FIELDS' : 'ok'}  ${n} { ${fs.join(' ')} }${miss.length ? `  missing: ${miss.join(', ')}` : ''}`);
  };
  need(statusT, ['cardanoRewardAddress', 'registered', 'dustAddress', 'nightBalance', 'generationRate', 'currentCapacity', 'maxCapacity', 'utxoTxHash', 'utxoOutputIndex']);
  need(gensT, ['registrations']);
  need(regT, ['dustAddress', 'valid', 'nightBalance', 'generationRate', 'maxCapacity', 'currentCapacity', 'utxoTxHash', 'utxoOutputIndex']);
  const members = (t[subT]?.possibleTypes ?? []).map((p) => p.name);
  const missM = ['DustGenerationsItem', 'DustGenerationDtimeUpdateItem', 'DustGenerationsProgress'].filter((x) => !members.includes(x));
  bad += missM.length;
  say(`  ${missM.length ? 'MISSING MEMBERS' : 'ok'}  ${subT} = ${members.join(' | ')}`);
  need('DustGenerationsItem', ['generationMtIndex', 'owner', 'value', 'initialValue', 'ctime', 'backingNight']);
  need('DustGenerationDtimeUpdateItem', ['generationMtIndex', 'owner', 'newDtime']);
  need('DustGenerationsProgress', ['highestIndex']);
  say(bad ? `SCHEMA: ${bad} missing` : 'SCHEMA: everything the kit uses is there');
  process.exitCode = bad ? 2 : 0;
}

const F = 'cardanoRewardAddress registered dustAddress nightBalance generationRate currentCapacity maxCapacity utxoTxHash utxoOutputIndex';
const R = 'dustAddress valid nightBalance generationRate maxCapacity currentCapacity utxoTxHash utxoOutputIndex';
const snapshotQuery = (ks: Key[]): string => {
  const list = ks.map((k) => `"${k.stake}"`).join(',');
  return `{ block { height hash timestamp } s: dustGenerationStatus(cardanoRewardAddresses: [${list}]) { ${F} } g: dustGenerations(cardanoRewardAddresses: [${list}]) { registrations { ${R} } } }`;
};

async function complexity(): Promise<void> {
  const ix = client();
  let bad = 0;
  const run = async (label: string, f: () => Promise<unknown>): Promise<void> => {
    try { await f(); say(`  ok  ${label}`); } catch (e) { bad++; say(`  FAIL ${label}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  await run('dustState (dustGenerationStatus + dustGenerations.registrations, one stake key, as check sends it)', () => dustState(ix, KEYS[0].stake));
  const ten = Array.from({ length: 10 }, (_, i) => KEYS[i % KEYS.length].stake);
  await run('registeredTo (dustGenerationStatus for 10 stake keys, the indexer maximum)', () => registeredTo(ix, ten, KEYS[0].dustAddress ?? ''));
  await run('tip { block { height hash } }', () => ix.query('{ block { height hash } }'));
  await run(`record's snapshot (tip + status and registrations for ${Math.min(10, KEYS.length)} keys in one request)`, () => ix.query(snapshotQuery(KEYS.slice(0, 10))));
  say(bad ? `COMPLEXITY: ${bad} refused` : 'COMPLEXITY: all accepted');
  process.exitCode = bad ? 2 : 0;
}

async function record(label: string, seconds: number): Promise<void> {
  const ix = client();
  const file = `${OUT}${label}.jsonl`;
  const groups: Key[][] = [];
  for (let i = 0; i < KEYS.length; i += 10) groups.push(KEYS.slice(i, i + 10));
  const end = Date.now() + seconds * 1000;
  let n = 0;
  while (Date.now() < end) {
    for (const [gi, g] of groups.entries()) {
      const t = new Date().toISOString();
      try {
        appendFileSync(file, `${JSON.stringify({ t, group: gi, ...(await ix.query<Record<string, unknown>>(snapshotQuery(g))) })}\n`);
      } catch (e) {
        appendFileSync(file, `${JSON.stringify({ t, group: gi, error: redact(e instanceof Error ? e.message : String(e)) })}\n`);
      }
    }
    n++;
    await new Promise((r) => setTimeout(r, 1000));
  }
  say(`recorded ${n} rounds of ${groups.length} request(s) to e2e/out/demeter/${label}.jsonl`);
}

async function subscribe(): Promise<void> {
  const ix = client();
  let bad = 0;
  for (const k of KEYS.filter((x) => x.dustAddress && x.dustKey)) {
    const started = Date.now();
    const r = await ix.perUtxo(k.dustAddress!, k.dustKey!);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (r.error !== undefined) { bad++; say(`  FAIL ${k.name}: ${r.error} (${secs} s)`); continue; }
    const live = r.outputs.filter((o) => o.dtime === null);
    say(`  ok  ${k.name}: ${r.outputs.length} output(s), ${live.length} generating (${live.reduce((t, o) => t + o.value, 0n) / 1_000_000n} NIGHT), at block ${r.atBlock} (${secs} s)`);
  }
  say(bad ? `SUBSCRIPTION: ${bad} failed` : 'SUBSCRIPTION: ok for every key');
  process.exitCode = bad ? 2 : 0;
}

/**
 * The indexer's currentCapacity for a key's registration, against what the DUST address's own per-UTXO
 * outputs imply at the tip's time: each generating output (no dtime) grows linearly from initialValue at
 * RATE per STAR per second up to the cap, from ctime. Keys with a dtime'd output are listed, not judged
 * (their decay is not modeled here).
 */
async function capacity(): Promise<void> {
  const ix = client();
  let judged = 0;
  let off = 0;
  for (const k of KEYS.filter((x) => x.dustAddress && x.dustKey)) {
    const sub = await ix.perUtxo(k.dustAddress!, k.dustKey!);
    if (sub.error !== undefined) { say(`  ${k.name}: subscription failed: ${sub.error}`); continue; }
    const d = await ix.query<{ block: { height: number; timestamp: number }; g: { registrations: { valid: boolean; currentCapacity: string; maxCapacity: string; dustAddress: string }[] }[] }>(
      `{ block { height timestamp } g: dustGenerations(cardanoRewardAddresses: ["${k.stake}"]) { registrations { valid currentCapacity maxCapacity dustAddress } } }`,
    );
    const at = Math.floor(d.block.timestamp / 1000);
    const decayed = sub.outputs.filter((o) => o.dtime !== null);
    const live = sub.outputs.filter((o) => o.dtime === null);
    const implied = live.reduce((t, o) => t + generatedNow(o.value, o.initialValue, o.ctime, at), 0n);
    const cap = live.reduce((t, o) => t + o.value * CAP_SPECK_PER_STAR, 0n);
    const reg = d.g[0]?.registrations.find((x) => x.dustAddress === k.dustAddress && x.valid);
    const reported = reg ? big(reg.currentCapacity) : 0n;
    const dust = (v: bigint): string => (Number(v) / 1e15).toFixed(6);
    // The indexer may compute at its own clock rather than the tip's timestamp: allow 30 s of growth.
    const slack = live.reduce((t, o) => t + o.value, 0n) * RATE_SPECK_PER_STAR_PER_S * 30n;
    const diff = reported - implied;
    const within = (diff < 0n ? -diff : diff) <= slack;
    if (decayed.length === 0) { judged++; if (!within) off++; }
    say(`  ${decayed.length ? 'n/a ' : within ? 'ok  ' : 'OFF '} ${k.name}: reported ${dust(reported)} DUST; implied by ${live.length} generating output(s) ${dust(implied)} DUST (cap ${dust(cap)}); maxCapacity ${reg ? dust(big(reg.maxCapacity)) : '?'}${decayed.length ? `; ${decayed.length} output(s) with a dtime, not judged` : ''}${reg ? '' : '; no valid registration for this DUST address'}`);
  }
  say(`CAPACITY: ${judged} key(s) judged, ${off} off`);
  process.exitCode = off ? 2 : 0;
}

if (mode === 'pick') await pick(Number(args[1] ?? 20));
else if (mode === 'schema') await schema();
else if (mode === 'complexity') await complexity();
else if (mode === 'record') await record(args[1] ?? 'snap', Number(args[2] ?? 90));
else if (mode === 'subscribe') await subscribe();
else if (mode === 'capacity') await capacity();
else {
  console.error('usage: demeter-checks.ts pick <n> | schema | complexity | record <label> <seconds> | subscribe | capacity  [--network preprod|mainnet] [--keys file]');
  process.exit(1);
}
