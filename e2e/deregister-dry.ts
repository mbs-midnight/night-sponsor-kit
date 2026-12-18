// A dry `deregister --keep` build on preprod, before any duplicate exists: the real
// parameters (Koios) and the real script evaluation (Ogmios through Koios,
// read-only), with SIMULATED registrations and UTXOs that do not exist on chain,
// passed to Ogmios as additionalUtxo. The output is marked SIMULATED, DO NOT SIGN;
// no transaction built this way can be submitted. Nothing is signed or submitted.
//
// Usage: npx tsx e2e/deregister-dry.ts [addr_test1q…] [--registrations 3] [--cnight-utxos 1] [--no-rotate] [--out e2e/out/deregister-dry]
// Without an address it uses a placeholder base address (payment 0x11…, stake 0x22…).
// The registrations name DUST keys from the placeholder pattern (0x73, then 0x44…/0x45…).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stakeAddressOf, stakeKeyOf } from '../src/cardano/address.js';
import { cardanoParams, koiosClient } from '../src/cardano/koios.js';
import { registrationInput } from '../src/cardano/deregister-tx.js';
import type { RegistrationUtxo } from '../src/cardano/registrations.js';
import { placeholderBaseAddress, registrationDatumHex, validatorHash } from '../src/cardano/sizing.js';
import { runDeregister } from '../src/commands/deregister.js';
import { realDeps } from '../src/commands/plan.js';
import type { DeregisterFacts } from '../src/deregister/facts.js';
import { NETWORKS } from '../src/networks.js';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const net = NETWORKS.preprod;
const address = args[0]?.startsWith('addr_test1q') ? args[0] : placeholderBaseAddress(net).to_bech32('addr_test');
const key = stakeKeyOf(address);
if (key.error !== undefined) throw new Error(key.error);
const regCount = Number(opt('--registrations') ?? 3);
const cnightCount = Number(opt('--cnight-utxos') ?? 1);
const rotate = !args.includes('--no-rotate');
const out = opt('--out') ?? 'e2e/out/deregister-dry';
mkdirSync(dirname(out), { recursive: true });

const now = Math.floor(Date.now() / 1000);
const policy = validatorHash(net);
const dustKey = (n: number): string => `73${(0x44 + (n % 2)).toString(16).repeat(32)}`;
const id = (tag: string, n: number): string => `${tag}${n.toString(16).padStart(64 - tag.length, '0')}`;
const live: RegistrationUtxo[] = Array.from({ length: regCount }, (_, n) => ({
  tx: id('dd', n), ix: 0, time: now - 86_400 * (regCount - n), dust: dustKey(n === 0 ? 0 : n), address: net.mappingValidator,
  lovelace: 1_586_080n, assets: [{ policy, name: '', quantity: 1n }],
  datum: registrationDatumHex(Buffer.from(key.credential, 'hex'), Buffer.from(dustKey(n === 0 ? 0 : n), 'hex')),
}));
const utxos = [
  { tx: id('ee', 0), ix: 0, address, lovelace: 20_000_000n, assets: [], time: now - 3600, referenceScript: false },
  ...Array.from({ length: cnightCount }, (_, n) => ({ tx: id('ec', n), ix: 1, address, lovelace: 1_500_000n, assets: [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: 1_000_000_000n / BigInt(cnightCount) }], time: now - 3600, referenceScript: false })),
];
const keep = `${live[0].tx}#0`;
const note = `the ${regCount} registrations and ${utxos.length} UTXOs of ${stakeAddressOf(net, key.credential)} are fabricated (ids dd…, ee…, ec…) and do not exist on chain; the scripts and parameters are preprod's own. Built to review the summary before key D.`;

const deps = {
  ...realDeps(),
  readFile: (p: string) => readFileSync(p, 'utf8'),
  writeFile: (p: string, t: string) => writeFileSync(p, t),
  fileExists: (p: string) => existsSync(p),
  simulated: { utxos: [...utxos, ...live.map(registrationInput)], note },
  gather: async (): Promise<DeregisterFacts> => {
    const params = await cardanoParams(koiosClient(realDeps().fetcher, net, process.env));
    return { net: 'preprod', now, stake: stakeAddressOf(net, key.credential), credential: key.credential, live, tokenless: [], utxos, params };
  },
};
process.exitCode = await runDeregister(address, { network: 'preprod', keep, rotate, out, force: true }, deps);
