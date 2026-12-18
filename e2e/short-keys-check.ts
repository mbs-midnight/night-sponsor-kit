// For the picks from short-keys-select.ts: does the Midnight indexer show each
// registration (32-byte DUST key) applied and generating? Indexer and Koios reads
// only. Prints counts only. The credential comes from the environment and is never
// printed: run with node's --env-file, e.g.
//   npx tsx --env-file=<git-ignored file with INDEXER_AUTH_HEADER for mainnet> e2e/short-keys-check.ts
import { readFileSync } from 'node:fs';
import { dustAddressOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { cnightUtxos } from '../src/cardano/registrations.js';
import { dustState, indexerClient, indexerConfig } from '../src/midnight/indexer.js';
import { NETWORKS } from '../src/networks.js';

const net = NETWORKS.mainnet;
const picks = JSON.parse(readFileSync('e2e/out/short-keys-picks.json', 'utf8')) as { ref: string; stake: string; dust: string }[];
const fetcher = (u: string, i?: RequestInit) => fetch(u, i);
const ix = indexerClient(fetcher, net, indexerConfig(net, process.env));
const koios = koiosClient(fetcher, net, process.env);
const c = { generating: 0, registeredOtherDust: 0, registeredRateZeroWithCnight: 0, notRegistered: 0, utxoMismatch: 0 };
for (const p of picks) {
  const { status } = await dustState(ix, p.stake);
  const star = (await cnightUtxos(koios, net, [p.stake])).reduce((t, u) => t + u.star, 0n);
  const [tx, ix0] = p.ref.split('#');
  if (!status.registered) c.notRegistered++;
  else if (status.dustAddress !== dustAddressOf(net, p.dust)) c.registeredOtherDust++;
  else if (status.generationRate > 0n) c.generating++;
  else if (star > 0n) c.registeredRateZeroWithCnight++;
  if (status.registered && status.utxoTxHash && (status.utxoTxHash !== tx || status.utxoOutputIndex !== Number(ix0))) c.utxoMismatch++;
}
console.log(`checked ${picks.length}: ${JSON.stringify(c)}`);
const bad = c.notRegistered + c.registeredOtherDust + c.registeredRateZeroWithCnight;
console.log(bad ? `STOP: ${bad} single-registration 32-byte key(s) not generating` : 'all generating');
process.exitCode = bad ? 2 : 0;
