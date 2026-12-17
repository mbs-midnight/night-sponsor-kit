// night-sponsor-kit plan <estimator URL>
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_ESTIMATOR_BASE, EstimateRefused, fetchEstimate, resolveEstimatorUrl } from '../estimator/client.js';
import { cardanoParams, koiosClient } from '../cardano/koios.js';
import { buildPlan, PlanRefused } from '../plan/model.js';
import { planReport } from '../plan/report.js';
import { networkOf, UsageError } from '../networks.js';
import { redact, RemoteError, type Fetcher } from '../http.js';

export interface PlanOptions {
  network?: string;
  start?: string;
  out?: string;
  force?: boolean;
}

export interface Deps {
  fetcher: Fetcher;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  log: (line: string) => void;
  error: (line: string) => void;
  writeFile: (path: string, text: string) => void;
  fileExists: (path: string) => boolean;
}

export const realDeps = (): Deps => ({
  fetcher: (url, init) => fetch(url, init),
  env: process.env,
  now: () => new Date(),
  log: (line) => console.log(redact(line)),
  error: (line) => console.error(redact(line)),
  writeFile: (path, text) => writeFileSync(path, text),
  fileExists: (path) => existsSync(path),
});

/** Exit codes: 0 plan written, 2 the estimate cannot be provisioned as asked, 1 could not run. */
export async function runPlan(estimatorArg: string, opts: PlanOptions, deps: Deps): Promise<number> {
  try {
    const net = networkOf(opts.network ?? deps.env.NETWORK);
    const now = deps.now();
    let start = now;
    if (opts.start) {
      start = new Date(opts.start);
      if (Number.isNaN(start.getTime())) throw new UsageError(`--start is not a date: "${opts.start}". Use ISO 8601, for example 2026-12-08T09:00:00Z.`);
    }
    const out = resolve(opts.out ?? 'plan.json');
    if (deps.fileExists(out) && !opts.force) throw new UsageError(`${out} exists. Pass --force to replace it, or --out another file.`);

    const apiUrl = resolveEstimatorUrl(estimatorArg, deps.env.ESTIMATOR_URL?.trim() || DEFAULT_ESTIMATOR_BASE);
    const estimate = await fetchEstimate(deps.fetcher, apiUrl);
    const params = await cardanoParams(koiosClient(deps.fetcher, net, deps.env));
    const plan = buildPlan(estimate, { net, params, apiUrl, start, now });

    for (const line of planReport(plan)) deps.log(line);
    deps.writeFile(out, `${JSON.stringify(plan, null, 2)}\n`);
    deps.log('');
    deps.log(`Wrote ${out}. Next: fund the stake key, register once (\`night-sponsor-kit register <stake address> --dust <DUST address>\`, or the cNgD DApp), then run \`night-sponsor-kit check <stake address> --plan ${opts.out ?? 'plan.json'}\`.`);
    return 0;
  } catch (e) {
    if (e instanceof PlanRefused || e instanceof EstimateRefused) {
      deps.error(`PLAN FINDING: ${e.message}`);
      return 2;
    }
    if (e instanceof UsageError || e instanceof RemoteError) {
      deps.error(`could not run: ${e.message}`);
      return 1;
    }
    deps.error(`could not run: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}
