// night-sponsor-kit register <stake1… | addr1q…> --dust <mn_dust1…>
// Builds an unsigned cNgD registration. Never asks for keys, never signs, never submits.
// Reads Cardano through Koios, and has the script evaluated by Ogmios through
// Koios (read-only). register-design.md.
import { basename, resolve } from 'node:path';
import { dustKeyIssue, dustPayloadOf, networkForKey, stakeAddressOf, stakeKeyOf } from '../cardano/address.js';
import { toHex } from '../cardano/cbor.js';
import { koiosClient } from '../cardano/koios.js';
import { koiosEvaluator, type Evaluator } from '../cardano/ogmios.js';
import { RemoteError } from '../http.js';
import { NETWORKS, UsageError, type NetworkKey } from '../networks.js';
import { decideRegister, gatherRegisterFacts, type RegisterFacts } from '../register/facts.js';
import { registerSummaryOf, registerSummaryText } from '../register/summary.js';
import { textEnvelope } from '../split/summary.js';
import type { CheckDeps } from './check.js';

export interface RegisterCliOptions {
  network?: string;
  dust?: string;
  ttlHours?: string;
  out?: string;
  force?: boolean;
  /** commander's --no-rotate sets this false; default true. */
  rotate?: boolean;
}

export interface RegisterDeps extends CheckDeps {
  /** Replaces the chain reads (tests replay recorded facts; the e2e dry build adds a simulated UTXO). */
  gather?: (credential: string, dustKey: string, net: NetworkKey) => Promise<RegisterFacts>;
  /** Replaces Ogmios (tests replay a recorded answer). */
  evaluate?: Evaluator;
  /** The dry build: UTXOs the ledger does not hold, and the banner the summary carries. */
  simulated?: { utxos: RegisterFacts['utxos']; note: string };
}

/** Exit codes: 0 written; 2 refused (a precondition), with the reason; 1 could not run, or an invariant failed. */
export async function runRegister(address: string, opts: RegisterCliOptions, deps: RegisterDeps): Promise<number> {
  try {
    const key = stakeKeyOf(address.trim());
    if (key.error !== undefined) throw new UsageError(`the address: ${key.error}.`);
    const n = networkForKey(key, opts.network ?? deps.env.NETWORK);
    if (n.usage) throw new UsageError(n.usage);
    if (n.error) throw new UsageError(n.error);
    const netKey = n.net as NetworkKey;
    const net = NETWORKS[netKey];
    if (!opts.dust) throw new UsageError(`--dust <${net.dustHrp}1…> is required: the DUST address the registration names.`);
    const dust = dustPayloadOf(opts.dust.trim(), net);
    if (dust.error !== undefined) throw new UsageError(`${dust.error}.`);
    const keyIssue = dustKeyIssue(dust.payload);
    if (keyIssue) throw new UsageError(`the --dust address: ${keyIssue}. Copy the DUST address from the Midnight wallet again.`);
    const ttlHours = opts.ttlHours === undefined ? 24 : Number(opts.ttlHours);
    if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 720) throw new UsageError(`--ttl-hours must be a number of hours above 0 and at most 720, not "${opts.ttlHours}"`);

    const prefix = opts.out ?? 'register';
    const files = {
      cbor: resolve(`${prefix}.cbor.hex`),
      envelope: resolve(`${prefix}.tx.json`),
      text: resolve(`${prefix}.summary.txt`),
      json: resolve(`${prefix}.summary.json`),
    };
    const existing = Object.values(files).filter((f) => deps.fileExists(f));
    if (existing.length && !opts.force) throw new UsageError(`${existing.join(', ')} exist(s). Pass --force to replace, or --out another prefix.`);

    deps.log(`Reading ${stakeAddressOf(net, key.credential)} on ${netKey}…`);
    const koios = koiosClient(deps.fetcher, net, deps.env);
    const facts = deps.gather
      ? await deps.gather(key.credential, dust.payload, netKey)
      : await gatherRegisterFacts({ net: netKey, credential: key.credential, dustKey: dust.payload, now: Math.floor(deps.now().getTime() / 1000), koios });
    const evaluate = deps.evaluate ?? koiosEvaluator(koios);

    const rotate = opts.rotate !== false;
    const d = await decideRegister(facts, { ttlHours, rotate, additionalUtxos: deps.simulated?.utxos }, evaluate);
    if (d.kind === 'refused') {
      deps.error(`REGISTER REFUSED: ${d.reason}`);
      return 2;
    }
    if (d.kind === 'invariant-failed') {
      deps.error('REGISTER INVARIANT FAILED. Nothing was written. This is a bug in the kit or unexpected chain data; please report it with this output:');
      for (const f of d.result.failures) deps.error(`  - ${f}`);
      return 1;
    }

    const summary = registerSummaryOf(facts, d.built, d.result.register, d.evaluated, { now: deps.now(), simulated: deps.simulated?.note, rotate });
    const text = registerSummaryText(summary, { prefix: basename(prefix), cbor: basename(files.cbor), envelope: basename(files.envelope) });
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
