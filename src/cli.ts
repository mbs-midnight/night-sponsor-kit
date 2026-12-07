#!/usr/bin/env node
// night-sponsor-kit: plan, check and split cNIGHT for a DUST sponsor. Never handles keys.
import { Command } from 'commander';
import { realDeps, runPlan } from './commands/plan.js';
import { readFileUtf8, runCheck } from './commands/check.js';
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

program
  .command('check')
  .description('Read-only: is the stake key registered once, is every cNIGHT UTXO counted on Midnight, and when is the sponsor READY?')
  .argument('<address>', 'the stake address (stake1…, stake_test1…) or a base address carrying the stake key (addr1q…, addr_test1q…)')
  .option('--network <network>', 'mainnet, preprod or preview (testnet addresses need it; default: $NETWORK)')
  .option('--plan <file>', 'compare with this plan.json: layout, rate and the READY rule')
  .option('--dust <address>', 'check that DUST goes to this DUST address (mn_dust…)')
  .option('--cardano-only', 'skip the Midnight indexer (no INDEXER_AUTH_HEADER needed)')
  .option('--json <file>', 'also write the facts and the verdict as JSON')
  .addHelpText('after', '\nEnvironment: INDEXER_URL, INDEXER_AUTH_HEADER ("project_id: …" for Blockfrost on mainnet and preprod), INDEXER_WS_URL, KOIOS_URL, KOIOS_TOKEN.\nExit codes: 0 READY; 2 a finding or still waiting; 1 could not run.')
  .action(async (address: string, opts: { network?: string; plan?: string; dust?: string; cardanoOnly?: boolean; json?: string }) => {
    process.exitCode = await runCheck(address, opts, { ...realDeps(), readFile: readFileUtf8 });
  });

await program.parseAsync();
