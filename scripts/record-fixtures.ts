// npm run record: refresh the recorded answers the tests replay. Reads public,
// keyless endpoints only (the NIGHT Estimator, Koios, GitHub). Never records a
// token: none is sent. Review the diff before committing.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NETWORKS, NETWORK_KEYS } from '../src/networks.js';
import { DEFAULT_ESTIMATOR_BASE } from '../src/estimator/client.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

/** Estimator scenarios the tests use, by name. */
export const ESTIMATOR_SCENARIOS: Record<string, string> = {
  'daily-burn': 'tx=call_light:300',
  'several-wallets': 'tx=call_light:20000&peakTxPerHour=3000&peakHours=2',
  'peak-size': 'tx=call_light:1000&peakCountPerDay=1/14&peakDayTx=13000&peakTxPerHour=2000&peakHours=6',
  'peak-day': 'tx=call_light:1000&peakCountPerDay=1/30&peakDayTx=29000&peakTxPerHour=5000&peakHours=5',
  'too-many-utxos': 'tx=call_light:2000&utxoCountPerWallet=200',
  'utxo-too-small': 'tx=call_light:5&utxoCountPerWallet=100',
  'unknown-type': 'tx=nope:1',
  'estimate-error': 'tx=call_light:500&peakTxPerHour=500&peakHours=1&peakCountPerDay=1/7&peakDayTx=5000',
};

interface Recorded { url: string; method: string; request?: unknown; status: number; body: unknown; recordedAt: string; note?: string }

async function record(file: string, url: string, init?: { method: string; body: unknown }, transform?: (body: unknown) => unknown, note?: string): Promise<void> {
  const r = await fetch(url, init ? { method: init.method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(init.body) } : { headers: { Accept: 'application/json' } });
  const raw: unknown = await r.json();
  const body = transform ? transform(raw) : raw;
  const rec: Recorded = { url, method: init?.method ?? 'GET', ...(init ? { request: init.body } : {}), status: r.status, body, recordedAt: new Date().toISOString(), ...(note ? { note } : {}) };
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), `${JSON.stringify(rec, null, 2)}\n`);
  console.log(`${r.status} ${file}`);
}

for (const [name, query] of Object.entries(ESTIMATOR_SCENARIOS)) {
  await record(`estimator/${name}.json`, `${DEFAULT_ESTIMATOR_BASE}/api/estimate?${query}`);
}

for (const key of NETWORK_KEYS) {
  const net = NETWORKS[key];
  const tipUrl = `${net.koiosUrl}/tip`;
  const tip = (await (await fetch(tipUrl)).json()) as { epoch_no: number }[];
  await record(`koios/${key}-tip.json`, tipUrl);
  await record(`koios/${key}-epoch_params.json`, `${net.koiosUrl}/epoch_params?_epoch_no=${tip[0].epoch_no}`);
}

// A few live registrations at the mainnet and testnet mapping validators, for
// the registration min-ADA and datum tests.
for (const key of ['mainnet', 'preview'] as const) {
  await record(`koios/${key}-registrations.json`, `${NETWORKS[key].koiosUrl}/address_utxos?limit=25`, {
    method: 'POST',
    body: { _addresses: [NETWORKS[key].mappingValidator], _extended: true },
  }, sanitizeRegistrations, 'Sanitized: only value, assets and the datum are kept; the stake key hash and DUST key bytes are replaced by aa… and bb… of the same length.');
}

/** Keep what the tests need (lovelace, assets, datum shape) and blank out whose registration it is. */
function sanitizeRegistrations(raw: unknown): unknown {
  return (raw as { value: string; asset_list: unknown; inline_datum: { bytes: string } }[]).map((u) => ({
    value: u.value,
    asset_list: u.asset_list,
    inline_datum: { bytes: sanitizeDatum(u.inline_datum.bytes) },
  }));
}

/** d8799f d8799f 581c <28 bytes> ff <bytes head> <dust key> ff */
function sanitizeDatum(hex: string): string {
  const m = /^(d8799fd8799f581c)([0-9a-f]{56})(ff)(5[0-7]|4[0-9a-f]|58[0-9a-f]{2})([0-9a-f]*)(ff)$/.exec(hex);
  if (!m) throw new Error(`unexpected registration datum shape: ${hex}`);
  return `${m[1]}${'aa'.repeat(28)}${m[3]}${m[4]}${'bb'.repeat(m[5].length / 2)}${m[6]}`;
}

// The node's cNIGHT configuration: only the addresses block (the rest is a large UTXO snapshot).
const sha = ((await (await fetch('https://api.github.com/repos/midnightntwrk/midnight-node/commits/main')).json()) as { sha: string }).sha;
for (const key of NETWORK_KEYS) {
  const url = `https://raw.githubusercontent.com/midnightntwrk/midnight-node/${sha}/res/${key}/cnight-config.json`;
  const cfg = (await (await fetch(url)).json()) as { addresses: unknown };
  writeFileSync(join(root, 'node', `${key}-cnight-config.json`), `${JSON.stringify({ source: url, addresses: cfg.addresses }, null, 2)}\n`);
  console.log(`node/${key}-cnight-config.json @ ${sha.slice(0, 9)}`);
}
