// A dry `register` build on preprod for an address that is not funded yet:
// the real chain reads (Koios) and the real script evaluation (Ogmios through
// Koios, read-only), plus ONE SIMULATED ADA-only UTXO that does not exist on
// chain, passed to Ogmios as additionalUtxo. The output is marked SIMULATED,
// DO NOT SIGN; no transaction built this way can be submitted (its input does
// not exist). Nothing is signed or submitted.
//
// Usage: npx tsx e2e/register-dry.ts <addr_test1q…> [--dust <mn_dust_preprod1…>] [--lovelace 10000000] [--out e2e/out/register-dry]
// Without --dust it uses a placeholder 33-byte DUST key (0x73 then 0x44…), also marked.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { dustAddressOf, stakeKeyOf } from '../src/cardano/address.js';
import { koiosClient } from '../src/cardano/koios.js';
import { runRegister } from '../src/commands/register.js';
import { realDeps } from '../src/commands/plan.js';
import { NETWORKS } from '../src/networks.js';
import { gatherRegisterFacts } from '../src/register/facts.js';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const address = args[0];
if (!address?.startsWith('addr_test1q')) {
  console.error('usage: npx tsx e2e/register-dry.ts <addr_test1q…> [--dust <mn_dust_preprod1…>] [--lovelace N] [--out prefix]');
  process.exit(1);
}
const net = NETWORKS.preprod;
const key = stakeKeyOf(address);
if (key.error !== undefined) throw new Error(key.error);
const placeholderDust = dustAddressOf(net, `73${'44'.repeat(32)}`);
const dust = opt('--dust') ?? placeholderDust;
const lovelace = BigInt(opt('--lovelace') ?? '10000000');
const out = opt('--out') ?? 'e2e/out/register-dry';
mkdirSync(dirname(out), { recursive: true });

const simulated = [{ tx: 'ee'.repeat(32), ix: 0, address, lovelace, assets: [], time: Math.floor(Date.now() / 1000), referenceScript: false }];
const note = `input ${simulated[0].tx.slice(0, 8)}…#0 (${Number(lovelace) / 1e6} ADA at ${address}) does not exist on chain; it stands in for the funding${dust === placeholderDust ? ', and the DUST key is a placeholder (0x73, then 0x44 × 32)' : ''}. Built to review the summary before funding.`;

const deps = {
  ...realDeps(),
  readFile: (p: string) => readFileSync(p, 'utf8'),
  writeFile: (p: string, t: string) => writeFileSync(p, t),
  fileExists: (p: string) => existsSync(p),
  simulated: { utxos: simulated, note },
  gather: async (credential: string, dustKey: string) => {
    const f = await gatherRegisterFacts({ net: 'preprod', credential, dustKey, now: Math.floor(Date.now() / 1000), koios: koiosClient(realDeps().fetcher, net, process.env) });
    return { ...f, utxos: [...f.utxos, ...simulated] };
  },
};
process.exitCode = await runRegister(address, { network: 'preprod', dust, out, force: true }, deps);
