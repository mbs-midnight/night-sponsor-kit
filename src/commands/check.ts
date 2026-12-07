// night-sponsor-kit check <stake1… | addr1q…>  (read-only)
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dustPayloadOf, networkForKey, stakeAddressOf, stakeKeyOf } from '../cardano/address.js';
import { koiosClient } from '../cardano/koios.js';
import { gatherFacts, summarizePlan, toJson, type PlanSummary } from '../check/facts.js';
import { report } from '../check/report.js';
import { RemoteError } from '../http.js';
import { indexerClient, indexerConfig } from '../midnight/indexer.js';
import { NETWORKS, NETWORK_KEYS, UsageError, type NetworkKey } from '../networks.js';
import { PLAN_FORMAT, type Plan } from '../plan/model.js';
import type { Deps } from './plan.js';

export interface CheckOptions {
  network?: string;
  dust?: string;
  plan?: string;
  cardanoOnly?: boolean;
  json?: string;
}

export interface CheckDeps extends Deps {
  readFile: (path: string) => string;
}

export function loadPlan(path: string, readFile: (p: string) => string): PlanSummary {
  let plan: Plan;
  try {
    plan = JSON.parse(readFile(path)) as Plan;
  } catch (e) {
    throw new UsageError(`could not read the plan ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (plan.format !== PLAN_FORMAT || !plan.layout?.utxoSizesStar) throw new UsageError(`${path} is not a night-sponsor-kit plan (format ${PLAN_FORMAT})`);
  return summarizePlan(plan);
}

/** Exit codes: 0 READY (or, with --cardano-only, registered once and holding cNIGHT); 2 a finding or still waiting; 1 could not run. */
export async function runCheck(address: string, opts: CheckOptions, deps: CheckDeps): Promise<number> {
  try {
    const key = stakeKeyOf(address.trim());
    if (key.error !== undefined) {
      deps.log(`ADDRESS FINDING: ${key.error}.`);
      return 2;
    }
    const n = networkForKey(key, opts.network ?? deps.env.NETWORK);
    if (n.usage) throw new UsageError(n.usage);
    if (n.error) {
      deps.log(`ADDRESS FINDING: ${n.error}`);
      return 2;
    }
    const netKey = n.net as NetworkKey;
    const net = NETWORKS[netKey];
    deps.log(`ADDRESS ok: stake key ${key.credential} on ${netKey} (${stakeAddressOf(net, key.credential)})`);

    let expectDust: string | undefined;
    if (opts.dust) {
      const d = dustPayloadOf(opts.dust.trim(), net);
      if (d.error !== undefined) {
        deps.log(`ADDRESS FINDING: ${d.error}.`);
        return 2;
      }
      expectDust = d.payload;
    }
    let plan: PlanSummary | undefined;
    if (opts.plan) {
      plan = loadPlan(resolve(opts.plan), deps.readFile);
      if (plan.network !== netKey) throw new UsageError(`the plan is for ${plan.network}, and this address is on ${netKey}`);
    }

    const cardanoOnly = Boolean(opts.cardanoOnly);
    const indexer = cardanoOnly ? undefined : indexerClient(deps.fetcher, net, indexerConfig(net, deps.env));
    const koios = koiosClient(deps.fetcher, net, deps.env);
    const otherKoios = Object.fromEntries(
      // Only networks that share the Cardano network id: a mainnet key on a testnet
      // validator (or the reverse) is rare, and the mainnet validator is slow to search.
      NETWORK_KEYS.filter((k) => k !== netKey && NETWORKS[k].cardanoNetworkId === net.cardanoNetworkId).map((k) => [k, koiosClient(deps.fetcher, NETWORKS[k], { ...deps.env, KOIOS_URL: '' })]),
    );
    const facts = await gatherFacts({
      net: netKey,
      credential: key.credential,
      expectDust,
      cardanoOnly,
      plan,
      now: Math.floor(deps.now().getTime() / 1000),
      koios,
      otherKoios,
      indexer,
    });
    const r = report(facts);
    for (const line of r.lines) deps.log(line);
    if (opts.json) deps.writeFile(resolve(opts.json), `${toJson({ verdict: r.verdict, code: r.code, lines: r.lines, facts })}\n`);
    return r.code;
  } catch (e) {
    if (e instanceof UsageError || e instanceof RemoteError) {
      deps.error(`could not run: ${e.message}`);
      return 1;
    }
    deps.error(`could not run: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}

export const readFileUtf8 = (p: string): string => readFileSync(p, 'utf8');
