// npm run sample:duplicate-impact -- [mainnet|preview|preprod] [sample size, default 20]
// Picks a random sample of stake keys that have two or more live
// registrations and hold cNIGHT, and asks the Midnight indexer what it makes
// of each one (dustGenerationStatus and dustGenerations). Read-only. Prints
// counts, never addresses or keys. The indexer credentials come from the
// environment only (INDEXER_URL, INDEXER_AUTH_HEADER), and are never printed.
import { randomInt } from 'node:crypto';
import { stakeAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { parseDatum } from '../src/cardano/registrations.js';
import { validatorHash } from '../src/cardano/sizing.js';
import { dustState, indexerClient, indexerConfig } from '../src/midnight/indexer.js';
import { networkOf } from '../src/networks.js';

const net = networkOf(process.argv[2] ?? 'mainnet');
const size = Number(process.argv[3] ?? 20);
// Fail before any request if the indexer credentials are missing.
let ixCfg: ReturnType<typeof indexerConfig>;
try { ixCfg = indexerConfig(net, process.env); } catch (e) { console.error((e as Error).message); process.exit(1); }

let koiosRequests = 0;
let indexerRequests = 0;
const koios = koiosClient((u, i) => { koiosRequests++; return fetch(u, i); }, net, {});
const ix = indexerClient((u, i) => { indexerRequests++; return fetch(u, i); }, net, ixCfg);
const authPolicy = validatorHash(net);

interface Row { inline_datum?: { bytes?: string } | null; asset_list?: { policy_id: string; quantity: string }[] | null }
const [info] = await koios.post<{ utxo_set: Row[] }[]>('/address_info', { _addresses: [net.mappingValidator] });
const perKey = new Map<string, number>();
for (const r of info?.utxo_set ?? []) {
  const d = parseDatum(r.inline_datum?.bytes ?? undefined);
  if (!d || !(r.asset_list ?? []).some((a) => a.policy_id === authPolicy && BigInt(a.quantity) > 0n)) continue;
  perKey.set(d.credential, (perKey.get(d.credential) ?? 0) + 1);
}
const dupStakes = [...perKey].filter(([, n]) => n > 1).map(([c]) => stakeAddressOf(net, c));

const holders: string[] = [];
for (let i = 0; i < dupStakes.length; i += 50) {
  const rows = await koios.post<{ stake_address: string; asset_name: string | null; quantity: string }[]>(`/account_assets?policy_id=eq.${net.cnightPolicy}`, { _stake_addresses: dupStakes.slice(i, i + 50) });
  const held = new Map<string, bigint>();
  for (const a of rows) if ((a.asset_name ?? '') === net.cnightAssetName) held.set(a.stake_address, (held.get(a.stake_address) ?? 0n) + BigInt(a.quantity));
  for (const [s, q] of held) if (q > 0n) holders.push(s);
}

// Uniform random sample without replacement (partial Fisher–Yates).
const pool = [...holders];
const n = Math.min(size, pool.length);
for (let i = 0; i < n; i++) { const j = i + randomInt(pool.length - i); [pool[i], pool[j]] = [pool[j], pool[i]]; }
const sample = pool.slice(0, n);

const counts = {
  registeredFalse: 0,
  registeredTrueZeroRate: 0,
  registeredTrueGenerating: 0,
  zeroGenerationAcrossAllRegistrations: 0,
  anyRegistrationValid: 0,
  noRegistrationsListed: 0,
  errors: 0,
};
const listedRegistrations = new Map<number, number>();
for (const stake of sample) {
  try {
    const { status, registrations } = await dustState(ix, stake);
    if (!status.registered) counts.registeredFalse++;
    else if (status.generationRate === 0n) counts.registeredTrueZeroRate++;
    else counts.registeredTrueGenerating++;
    const rate = registrations.reduce((a, r) => a + r.generationRate, 0n) + (status.registered ? status.generationRate : 0n);
    if (rate === 0n) counts.zeroGenerationAcrossAllRegistrations++;
    if (registrations.some((r) => r.valid)) counts.anyRegistrationValid++;
    if (registrations.length === 0) counts.noRegistrationsListed++;
    listedRegistrations.set(registrations.length, (listedRegistrations.get(registrations.length) ?? 0) + 1);
  } catch (e) {
    counts.errors++;
    console.error(`indexer error: ${(e as Error).message}`);
  }
}

console.log(JSON.stringify({
  network: net.key,
  at: new Date().toISOString(),
  dupKeys: dupStakes.length,
  dupKeysHoldingCnight: holders.length,
  sampled: sample.length,
  ...counts,
  registrationsListedByIndexer: Object.fromEntries([...listedRegistrations].sort((a, b) => a[0] - b[0])),
  koiosRequests,
  indexerRequests,
}, null, 2));
