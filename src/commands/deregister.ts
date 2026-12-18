// night-sponsor-kit deregister <stake1… | addr1q…> --keep <tx>#<ix>
// Builds an unsigned transaction that removes every live registration of the
// stake key except the kept one. Never asks for keys, never signs, never submits.
// Reads Cardano through Koios, and has the scripts evaluated by Ogmios through
// Koios (read-only). docs/drafts/deregister-keep-design.md.
import { basename, resolve } from 'node:path';
import { networkForKey, stakeAddressOf, stakeKeyOf } from '../cardano/address.js';
import { toHex } from '../cardano/cbor.js';
import { koiosClient } from '../cardano/koios.js';
import { koiosEvaluator, type Evaluator } from '../cardano/ogmios.js';
import { decideDeregister, gatherDeregisterFacts, type DeregisterFacts } from '../deregister/facts.js';
import { deregisterSummaryOf, deregisterSummaryText } from '../deregister/summary.js';
import { RemoteError } from '../http.js';
import { NETWORKS, UsageError, type NetworkKey } from '../networks.js';
import { textEnvelope } from '../split/summary.js';
import type { CheckDeps } from './check.js';

export interface DeregisterCliOptions {
  network?: string;
  keep?: string;
  ttlHours?: string;
  out?: string;
  force?: boolean;
  /** commander's --no-rotate sets this false; default true. */
  rotate?: boolean;
}

export interface DeregisterDeps extends CheckDeps {
  /** Replaces the chain reads (tests replay facts; the e2e dry build adds simulated UTXOs). */
  gather?: (credential: string, net: NetworkKey) => Promise<DeregisterFacts>;
  /** Replaces Ogmios (tests). */
  evaluate?: Evaluator;
  /** The dry build: UTXOs the ledger does not hold, and the banner the summary carries. */
  simulated?: { utxos: DeregisterFacts['utxos']; note: string };
}

const REF = /^([0-9a-f]{64})#(\d+)$/;

/** Exit codes: 0 written; 2 refused (a precondition), with the reason; 1 could not run, or an invariant failed. */
export async function runDeregister(address: string, opts: DeregisterCliOptions, deps: DeregisterDeps): Promise<number> {
  try {
    const key = stakeKeyOf(address.trim());
    if (key.error !== undefined) throw new UsageError(`the address: ${key.error}.`);
    const n = networkForKey(key, opts.network ?? deps.env.NETWORK);
    if (n.usage) throw new UsageError(n.usage);
    if (n.error) throw new UsageError(n.error);
    const netKey = n.net as NetworkKey;
    const net = NETWORKS[netKey];
    const keep = opts.keep?.trim().toLowerCase();
    if (!keep) throw new UsageError('--keep <tx hash>#<index> is required: the registration to keep. `night-sponsor-kit check` lists the live ones.');
    if (!REF.test(keep)) throw new UsageError(`--keep must be a transaction hash and an output index, as <64 hex characters>#<n>, not "${opts.keep}"`);
    const ttlHours = opts.ttlHours === undefined ? 24 : Number(opts.ttlHours);
    if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 720) throw new UsageError(`--ttl-hours must be a number of hours above 0 and at most 720, not "${opts.ttlHours}"`);

    const prefix = opts.out ?? 'deregister';
    const files = { cbor: resolve(`${prefix}.cbor.hex`), envelope: resolve(`${prefix}.tx.json`), text: resolve(`${prefix}.summary.txt`), json: resolve(`${prefix}.summary.json`) };
    const existing = Object.values(files).filter((f) => deps.fileExists(f));
    if (existing.length && !opts.force) throw new UsageError(`${existing.join(', ')} exist(s). Pass --force to replace, or --out another prefix.`);

    deps.log(`Reading ${stakeAddressOf(net, key.credential)} on ${netKey}…`);
    const koios = koiosClient(deps.fetcher, net, deps.env);
    const facts = deps.gather
      ? await deps.gather(key.credential, netKey)
      : await gatherDeregisterFacts({ net: netKey, credential: key.credential, now: Math.floor(deps.now().getTime() / 1000), koios });
    const evaluate = deps.evaluate ?? koiosEvaluator(koios);
    const rotate = opts.rotate !== false;
    const d = await decideDeregister(facts, { keep, ttlHours, rotate, additionalUtxos: deps.simulated?.utxos }, evaluate);
    if (d.kind === 'refused') {
      deps.error(`DEREGISTER REFUSED: ${d.reason}`);
      return 2;
    }
    if (d.kind === 'invariant-failed') {
      deps.error('DEREGISTER INVARIANT FAILED. Nothing was written. This is a bug in the kit or unexpected chain data; please report it with this output:');
      for (const f of d.result.failures) deps.error(`  - ${f}`);
      return 1;
    }
    const summary = deregisterSummaryOf(facts, d.built, d.result.deregister, d.evaluated, { now: deps.now(), simulated: deps.simulated?.note, keep, rotate });
    const text = deregisterSummaryText(summary, { prefix: basename(prefix), cbor: basename(files.cbor), envelope: basename(files.envelope) });
    deps.writeFile(files.cbor, `${toHex(d.built.tx)}\n`);
    deps.writeFile(files.envelope, textEnvelope('Unwitnessed Tx ConwayEra', d.built.tx));
    deps.writeFile(files.json, `${JSON.stringify(summary, null, 2)}\n`);
    deps.writeFile(files.text, `${text.join('\n')}\n`);
    for (const line of text) deps.log(line);
    deps.log('');
    deps.log(`Wrote ${files.cbor}, ${files.envelope}, ${files.text} and ${files.json}. Nothing was signed or submitted.`);
    return 0;
  } catch (e) {
    if (e instanceof UsageError || e instanceof RemoteError) {
      deps.error(`could not run: ${e.message}`);
      return 1;
    }
    deps.error(`could not run: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}
