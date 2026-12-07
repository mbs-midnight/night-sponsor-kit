#!/usr/bin/env node
// night-sponsor-kit: plan, check and split cNIGHT for a DUST sponsor. Never handles keys.
import { Command } from 'commander';
import { realDeps, runPlan } from './commands/plan.js';
import { DEFAULT_ESTIMATOR_BASE } from './estimator/client.js';
import { KIT_VERSION } from './plan/model.js';

const program = new Command();
program
  .name('night-sponsor-kit')
  .description('Turn a NIGHT Estimator result into a provisioned DUST sponsor. Reads public data and builds unsigned transactions; never asks for keys.')
  .version(KIT_VERSION);

program
  .command('plan')
  .description('Fetch an estimate from the NIGHT Estimator and write plan.json: NIGHT to hold, UTXO count and size, ADA needed, and a dated timeline.')
  .argument('<estimator>', `the NIGHT Estimator link (${DEFAULT_ESTIMATOR_BASE}/?tx=…), its API URL, or just its query (tx=call_light:300)`)
  .option('--network <network>', 'Cardano network: mainnet, preprod or preview (default: $NETWORK or mainnet)')
  .option('--start <time>', 'date the timeline from this ISO 8601 time (default: now)')
  .option('--out <file>', 'where to write the plan', 'plan.json')
  .option('--force', 'replace the output file if it exists')
  .action(async (estimator: string, opts: { network?: string; start?: string; out?: string; force?: boolean }) => {
    process.exitCode = await runPlan(estimator, opts, realDeps());
  });

await program.parseAsync();
