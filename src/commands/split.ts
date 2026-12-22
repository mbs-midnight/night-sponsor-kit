// night-sponsor-kit split <stake1… | addr1q…> --plan plan.json
// Builds an unsigned transaction. Never asks for keys, never signs, never submits.
import { basename, resolve } from 'node:path';
import { networkForKey, stakeAddressOf, stakeKeyOf } from '../cardano/address.js';
import { toHex } from '../cardano/cbor.js';
import { koiosClient } from '../cardano/koios.js';
import { RemoteError } from '../http.js';
import { indexerClient, indexerConfig } from '../midnight/indexer.js';
import { NETWORKS, UsageError, type NetworkKey } from '../networks.js';
import { decideSplit, gatherSplitFacts, type SplitFacts } from '../split/facts.js';
import { summaryOf, summaryText, textEnvelope } from '../split/summary.js';
import { loadPlan, type CheckDeps } from './check.js';

export interface SplitCliOptions {
  network?: string;
  plan?: string;
  to?: string;
  ttlHours?: string;
  out?: string;
  force?: boolean;
  allowBeforeActive?: boolean;
}

export const BEFORE_ACTIVE_WARNING =
  'NOTE: --allow-before-active builds the split without asking Midnight whether it has applied the registration. The registration only has to be in a Cardano block: Midnight reads Cardano in order, so it applies the registration before the split\'s UTXOs, and they count from the split\'s block. This is measured on preprod (key A, 2026-12-17: a split in a later Cardano block than the registration, made before Midnight applied it, had all 10 UTXOs counted from the split\'s block); not yet measured on mainnet.';

export interface SplitDeps extends CheckDeps {
  /** Replaces the chain reads (tests replay recorded facts). */
  gather?: (credential: string, net: NetworkKey) => Promise<SplitFacts>;
}

/** Exit codes: 0 written; 2 refused (a precondition), with the reason; 1 could not run, or an invariant failed. */
export async function runSplit(address: string, opts: SplitCliOptions, deps: SplitDeps): Promise<number> {
  try {
    if (!opts.plan) throw new UsageError('--plan <plan.json> is required: the split makes the plan\'s number of UTXOs.');
    const key = stakeKeyOf(address.trim());
    if (key.error !== undefined) throw new UsageError(`the address: ${key.error}.`);
    const n = networkForKey(key, opts.network ?? deps.env.NETWORK);
    if (n.usage) throw new UsageError(n.usage);
    if (n.error) throw new UsageError(n.error);
    const netKey = n.net as NetworkKey;
    const net = NETWORKS[netKey];
    const plan = loadPlan(resolve(opts.plan), deps.readFile);
    if (plan.network !== netKey) throw new UsageError(`the plan is for ${plan.network}, and this address is on ${netKey}`);
    const ttlHours = opts.ttlHours === undefined ? 24 : Number(opts.ttlHours);
    if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 720) throw new UsageError(`--ttl-hours must be a number of hours above 0 and at most 720, not "${opts.ttlHours}"`);

    const prefix = opts.out ?? 'split';
    const files = {
      cbor: resolve(`${prefix}.cbor.hex`),
      envelope: resolve(`${prefix}.tx.json`),
      text: resolve(`${prefix}.summary.txt`),
      json: resolve(`${prefix}.summary.json`),
    };
    const existing = Object.values(files).filter((f) => deps.fileExists(f));
    if (existing.length && !opts.force) throw new UsageError(`${existing.join(', ')} exist(s). Pass --force to replace, or --out another prefix.`);

    const allowBeforeActive = Boolean(opts.allowBeforeActive);
    if (allowBeforeActive) deps.error(BEFORE_ACTIVE_WARNING);

    deps.log(`Reading ${stakeAddressOf(net, key.credential)} on ${netKey}…`);
    const facts = deps.gather
      ? await deps.gather(key.credential, netKey)
      : await gatherSplitFacts({
          net: netKey,
          credential: key.credential,
          now: Math.floor(deps.now().getTime() / 1000),
          koios: koiosClient(deps.fetcher, net, deps.env),
          indexer: allowBeforeActive ? undefined : indexerClient(deps.fetcher, net, indexerConfig(net, deps.env)),
        });

    const d = decideSplit(facts, { plan, to: opts.to?.trim(), ttlHours, allowBeforeActive });
    if (d.kind === 'refused') {
      deps.error(`SPLIT REFUSED: ${d.reason}`);
      return 2;
    }
    if (d.kind === 'invariant-failed') {
      deps.error('SPLIT INVARIANT FAILED. Nothing was written. This is a bug in the kit or unexpected chain data; please report it with this output:');
      for (const f of d.result.failures) deps.error(`  - ${f}`);
      return 1;
    }

    const summary = summaryOf(facts, d.built, d.result.split, { plan, allowBeforeActive, now: deps.now() });
    const text = summaryText(summary, { prefix: basename(prefix), cbor: basename(files.cbor), envelope: basename(files.envelope) });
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
