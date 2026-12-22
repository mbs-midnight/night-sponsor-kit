// One read-only poll of the indexer for a stake key: prints one JSON line with the time,
// dustGenerationStatus and the per-registration list (the duplicate-cost measurement for
// key D's deregister --keep end-to-end). The credential comes from --env-file; never printed.
//   npx tsx --env-file=<env file> e2e/dup-cost-poll.ts <stake_test1…>
import { dustState, indexerClient, indexerConfig } from '../src/midnight/indexer.js';
import { NETWORKS } from '../src/networks.js';

const net = NETWORKS.preprod;
const ix = indexerClient((u, i) => fetch(u, i), net, indexerConfig(net, process.env));
const t = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
try {
  const { status, registrations } = await dustState(ix, process.argv[2]);
  console.log(JSON.stringify({ t, status, registrations }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
} catch (e) {
  console.log(JSON.stringify({ t, error: e instanceof Error ? e.message.replace(/project_id\S*|midnightgraphql1\S*/gi, '[redacted]') : String(e) }));
}
