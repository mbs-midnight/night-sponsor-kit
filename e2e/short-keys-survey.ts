// Generation survey for mainnet registrations by DUST key length (register-design.md §10,
// decision 5). Same rule as short-keys-select.ts: a stake key with exactly one live
// registration that holds cNIGHT now, oldest registration first. Takes every 32-byte key
// that fits and the first N 33-byte keys as the control. Koios and indexer reads only.
// Prints counts and ages only, no identifiers; each zero-rate key gets an anonymous
// diagnosis. Run with node's --env-file (INDEXER_AUTH_HEADER is never printed):
//   npx tsx --env-file=<git-ignored mainnet env file> e2e/short-keys-survey.ts [control=20]
import { readFileSync } from 'node:fs';
import { bech32Decode, dustAddressOf, stakeAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { allRegistrations, cnightUtxos, registrationHistory } from '../src/cardano/registrations.js';
import { dustState, indexerClient, indexerConfig } from '../src/midnight/indexer.js';
import { NETWORKS } from '../src/networks.js';

const control = Number(process.argv[2] ?? 20);
const net = NETWORKS.mainnet;
const fetcher = (u: string, i?: RequestInit) => fetch(u, i);
const koios = koiosClient(fetcher, net, process.env);
const ix = indexerClient(fetcher, net, indexerConfig(net, process.env));
const now = Date.now() / 1000;
const h = (s: number) => `${(s / 3600).toFixed(1)} h`;

const regs = await allRegistrations(koios, net);
const perKey = new Map<string, number>();
for (const r of regs) perKey.set(r.credential, (perKey.get(r.credential) ?? 0) + 1);
const wellFormed = (d: string | undefined, bytes: number) =>
  !!d && d.length === 2 * bytes && (parseInt(d.slice(0, 2), 16) & 3) === 3 && (parseInt(d.slice(0, 2), 16) >> 2) + 4 === bytes - 1;
const oldestSingle = (bytes: number) => regs.filter((r) => wellFormed(r.dust, bytes) && perKey.get(r.credential) === 1).sort((a, b) => a.time - b.time);

const firstPicks = new Set((JSON.parse(readFileSync('e2e/out/short-keys-picks.json', 'utf8')) as { ref: string }[]).map((p) => p.ref));

async function survey(label: string, bytes: number, limit: number) {
  const c = { checked: 0, generating: 0, zeroRate: 0, notRegistered: 0, otherDust: 0 };
  const diagnoses: string[] = [];
  for (const r of oldestSingle(bytes)) {
    if (c.checked >= limit) break;
    const stake = stakeAddressOf(net, r.credential);
    const utxos = await cnightUtxos(koios, net, [stake]);
    if (utxos.reduce((t, u) => t + u.star, 0n) === 0n) continue;
    c.checked++;
    const { status, registrations } = await dustState(ix, stake);
    if (!status.registered) c.notRegistered++;
    else if (status.dustAddress !== dustAddressOf(net, r.dust!)) c.otherDust++;
    else if (status.generationRate > 0n) { c.generating++; continue; }
    else c.zeroRate++;
    // Anything not generating: diagnose, without identifiers.
    const hist = await registrationHistory(koios, net, stake, r.credential);
    const others = hist.events.filter((e) => e.ref !== `${r.tx}#${r.ix}`);
    const windows: [number, number][] = [];
    for (const e of others.filter((x) => x.type === 'registered')) {
      const end = others.find((x) => x.type === 'removed' && x.ref === e.ref)?.time ?? r.time;
      windows.push([e.time, end]);
    }
    const lines = [
      `  ${label} #${diagnoses.length + 1}${firstPicks.has(`${r.tx}#${r.ix}`) ? ' (one of the first 5 picks)' : ''}:`,
      `    current registration ${h(now - r.time)} old`,
      `    cNIGHT UTXOs ${utxos.length}: created ${utxos.map((u) => `${u.time >= r.time ? '+' : '−'}${h(Math.abs(u.time - r.time))}`).join(', ')} relative to the registration`,
      `    counted asset name on all: ${utxos.every((u) => u.star > 0n && u.otherNameStar === 0n)}; address types: ${[...new Set(utxos.map((u) => { const d = bech32Decode(u.address); return d ? `header ${d.bytes[0] >> 4}` : 'unreadable'; }))].join(', ')} (0–3 base)`,
      `    other registrations in the key's newest ${hist.read} txs: ${others.filter((e) => e.type === 'registered').length} made, ${others.filter((e) => e.type === 'removed').length} removed` +
        (windows.length ? `; cNIGHT UTXOs created inside those windows: ${utxos.filter((u) => windows.some(([a, b]) => u.time >= a && u.time <= b)).length}` : ''),
      `    indexer: registered ${status.registered}, rate ${status.generationRate}, nightBalance>0 ${status.nightBalance > 0n}, status UTXO is the registration ${status.utxoTxHash === r.tx && status.utxoOutputIndex === r.ix}; registrations listed ${registrations.length} (valid ${registrations.filter((x) => x.valid).length}, with rate>0 ${registrations.filter((x) => x.generationRate > 0n).length})`,
    ];
    diagnoses.push(lines.join('\n'));
  }
  console.log(`${label}: ${JSON.stringify(c)}`);
  for (const d of diagnoses) console.log(d);
  return c;
}

const k32 = oldestSingle(32).length;
console.log(`single-registration well-formed keys: 32-byte ${k32}, 33-byte ${oldestSingle(33).length}`);
await survey('32-byte', 32, Infinity);
await survey('33-byte control', 33, control);
