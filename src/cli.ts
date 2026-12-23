#!/usr/bin/env node
// night-sponsor-kit: plan, check, register and split cNIGHT for a DUST sponsor. Never handles keys.
import { Command, Option } from 'commander';
import { realDeps, runPlan } from './commands/plan.js';
import { readFileUtf8, runCheck } from './commands/check.js';
import { runSplit } from './commands/split.js';
import { runAssemble } from './commands/assemble.js';
import { runRegister } from './commands/register.js';
import { runDeregister } from './commands/deregister.js';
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
  .addHelpText('after', '\nEnvironment: INDEXER_URL, INDEXER_AUTH_HEADER ("dmtr-api-key: …" for Demeter on mainnet and preprod; never in a URL), INDEXER_WS_URL, KOIOS_URL, KOIOS_TOKEN.\nExit codes: 0 READY; 2 a finding or still waiting; 1 could not run.')
  .action(async (address: string, opts: { network?: string; plan?: string; dust?: string; cardanoOnly?: boolean; json?: string }) => {
    process.exitCode = await runCheck(address, opts, { ...realDeps(), readFile: readFileUtf8 });
  });

program
  .command('register')
  .description('Build an UNSIGNED cNgD registration (stake key → DUST address) that a custodian, cardano-cli or a hardware wallet can sign. Refuses if the key is already registered. Never asks for keys, never signs, never submits.')
  .argument('<address>', 'the stake address (stake1…) or a base address carrying it (addr1q…)')
  .requiredOption('--dust <address>', 'the DUST address to register (mn_dust1…, mn_dust_preprod1…)')
  .option('--network <network>', 'mainnet, preprod or preview (testnet addresses need it; default: $NETWORK)')
  .option('--ttl-hours <hours>', 'hours the transaction stays valid, for custodians who sign later', '24')
  .option('--out <prefix>', 'output file prefix: <prefix>.cbor.hex, .tx.json, .summary.txt, .summary.json', 'register')
  .option('--no-rotate', 'leave existing cNIGHT where it is (default: re-create it in the registration so Midnight counts it). Without rotation, cNIGHT held before the registration generates nothing until it moves')
  .option('--force', 'replace the output files if they exist')
  .addHelpText('after', '\nReads Koios, and has the script evaluated by Ogmios through Koios (read-only). Environment: KOIOS_URL, KOIOS_TOKEN.\nExit codes: 0 written; 2 refused (the reason is printed); 1 could not run.')
  .action(async (address: string, opts: { dust?: string; network?: string; ttlHours?: string; out?: string; force?: boolean; rotate?: boolean }) => {
    process.exitCode = await runRegister(address, opts, { ...realDeps(), readFile: readFileUtf8 });
  });

program
  .command('deregister')
  .description('Build an UNSIGNED transaction that removes every live registration of a stake key except the one you keep, in one transaction, so Midnight counts the key again. Never removes the last registration. Never asks for keys, never signs, never submits.')
  .argument('<address>', 'the stake address (stake1…) or a base address carrying it (addr1q…)')
  .requiredOption('--keep <tx#ix>', 'the registration to keep (`check` lists the live ones)')
  .option('--network <network>', 'mainnet, preprod or preview (testnet addresses need it; default: $NETWORK)')
  .option('--ttl-hours <hours>', 'hours the transaction stays valid, for custodians who sign later', '24')
  .option('--out <prefix>', 'output file prefix: <prefix>.cbor.hex, .tx.json, .summary.txt, .summary.json', 'deregister')
  .option('--no-rotate', 'leave the cNIGHT where it is (default: re-create it in this transaction so Midnight counts it). Without rotation, cNIGHT created or moved while the key had two or more registrations stays uncounted until it moves')
  .option('--force', 'replace the output files if they exist')
  .addHelpText('after', '\nReads Koios, and has the scripts evaluated by Ogmios through Koios (read-only). Environment: KOIOS_URL, KOIOS_TOKEN.\nExit codes: 0 written; 2 refused (the reason is printed); 1 could not run.')
  .action(async (address: string, opts: { keep?: string; network?: string; ttlHours?: string; out?: string; force?: boolean; rotate?: boolean }) => {
    process.exitCode = await runDeregister(address, opts, { ...realDeps(), readFile: readFileUtf8 });
  });

program
  .command('split')
  .description("Build an UNSIGNED transaction that splits the stake key's cNIGHT into equal UTXOs: the plan's, or --into n. Never asks for keys, never signs, never submits.")
  .argument('<address>', 'the registered stake address (stake1…) or a base address carrying it (addr1q…)')
  .option('--plan <file>', 'the plan.json from `plan`: how many UTXOs to make')
  .option('--into <n>', 'instead of --plan: split all the cNIGHT the stake key holds into n equal UTXOs')
  .option('--network <network>', 'mainnet, preprod or preview (testnet addresses need it; default: $NETWORK)')
  .option('--to <address>', 'where the UTXOs go: a base address whose payment key signs one of the inputs and whose stake key is the registered one (default: the address of the largest cNIGHT input)')
  .option('--ttl-hours <hours>', 'hours the transaction stays valid, for custodians who sign later', '24')
  .option('--out <prefix>', 'output file prefix: <prefix>.cbor.hex, .tx.json, .summary.txt, .summary.json', 'split')
  .option('--force', 'replace the output files if they exist')
  .option('--allow-before-active', "split once the registration is in a Cardano block, without asking Midnight whether it has applied it (measured on preprod and mainnet)")
  .addHelpText('after', '\nEnvironment: INDEXER_URL, INDEXER_AUTH_HEADER ("dmtr-api-key: …" for Demeter on mainnet and preprod; never in a URL), KOIOS_URL, KOIOS_TOKEN.\nExit codes: 0 written; 2 refused (the reason is printed); 1 could not run.')
  .action(async (address: string, opts: { plan?: string; into?: string; network?: string; to?: string; ttlHours?: string; out?: string; force?: boolean; allowBeforeActive?: boolean }) => {
    process.exitCode = await runSplit(address, opts, { ...realDeps(), readFile: readFileUtf8 });
  });

program
  .command('assemble')
  .description('Combine an unsigned split, registration or deregistration with witnesses (CIP-30 witness sets, cardano-cli or cardano-hw-cli witness files, or a signed transaction) into signed.cbor.hex and signed.tx.json. No keys, no submit. It first reads Cardano once: for a split, the key must still have exactly one live registration and every input unspent; for a registration or deregistration, the key\'s registrations must be as the summary recorded.')
  .argument('<tx>', 'split.cbor.hex, register.cbor.hex, deregister.cbor.hex, or their .tx.json')
  .argument('<witness...>', 'one or more witness files')
  .option('--summary <file>', 'the split, register or deregister summary (default: <tx prefix>.summary.json)')
  .option('--out <prefix>', 'output file prefix', 'signed')
  .option('--offline', 'skip the online re-check of Cardano (prints a warning)')
  .option('--force', 'replace the output files if they exist')
  .addOption(new Option('--allow-simulated').hideHelp())
  .addHelpText('after', '\nEnvironment (registration, unless --offline): KOIOS_URL, KOIOS_TOKEN.\nExit codes: 0 written; 2 refused (the reason is printed); 1 could not run.')
  .action(async (tx: string, witnesses: string[], opts: { summary?: string; out?: string; force?: boolean; offline?: boolean; allowSimulated?: boolean }) => {
    process.exitCode = await runAssemble(tx, witnesses, opts, { ...realDeps(), readFile: readFileUtf8 });
  });

await program.parseAsync();
