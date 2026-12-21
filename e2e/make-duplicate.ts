// TEST ONLY. TESTNETS ONLY. NEVER EXPORTED.
//   - Test only: it exists to create the duplicate registrations that `check`'s duplicate
//     finding and `deregister --keep` are tested against. It is not part of the kit.
//   - Testnets only: it refuses any network but preprod and preview, and an address whose
//     network does not match; it never builds for mainnet.
//   - Never exported: nothing in src/ imports it, it is not in the CLI or the package build
//     (tsconfig.build.json covers src/ only), and it must stay that way.
//
// It builds a DUPLICATE cNgD registration for a stake key that already has one.
//
// It builds the registration the way the cNgD DApp's buildRegistrationTransaction does:
// every cNIGHT UTXO at the stake key re-created after the registration, and no check for a
// live registration. It reuses the kit's register pieces (gatherRegisterFacts,
// decideRegister, registerSummaryOf/Text) and only hides the live registrations from
// decideRegister's refusal. The summary says so at the top, and lists the live ones.
// Unsigned, as with register; nothing is signed or submitted here. assemble's online
// check refuses a registration for a key that is already registered, so assemble this one
// with --offline.
//
// Usage: npx tsx --env-file=<env file> e2e/make-duplicate.ts <addr_test1q… | stake_test1…> --dust <mn_dust_preprod1…> --network preprod --out <prefix> [--force]
import { existsSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { dustKeyIssue, dustPayloadOf, networkForKey, stakeKeyOf } from '../src/cardano/address.js';
import { toHex } from '../src/cardano/cbor.js';
import { koiosClient } from '../src/cardano/koios.js';
import { koiosEvaluator } from '../src/cardano/ogmios.js';
import { NETWORKS, type NetworkKey } from '../src/networks.js';
import { NO_REREGISTER, decideRegister, gatherRegisterFacts } from '../src/register/facts.js';
import { registerSummaryOf, registerSummaryText } from '../src/register/summary.js';
import { textEnvelope } from '../src/split/summary.js';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg: string): never => {
  console.error(`make-duplicate: ${msg}`);
  process.exit(2);
};
const address = args[0];
const dustArg = opt('--dust');
const network = opt('--network');
const prefix = opt('--out');
if (!address || !dustArg || !network || !prefix) fail('usage: e2e/make-duplicate.ts <addr_test1q… | stake_test1…> --dust <mn_dust_preprod1…> --network preprod|preview --out <prefix> [--force]');
if (network === 'mainnet' || network === undefined || !['preprod', 'preview'].includes(network)) fail(`refusing network "${network}": test networks only (preprod, preview), never mainnet`);
const key = stakeKeyOf(address!.trim());
if (key.error !== undefined) fail(`the address: ${key.error}`);
const n = networkForKey(key, network);
if (n.usage || n.error) fail(n.usage ?? n.error!);
if (n.net === 'mainnet' || n.net !== network) fail(`the address is for ${n.net}, not ${network}; refusing`);
const netKey = n.net as NetworkKey;
const net = NETWORKS[netKey];
const dust = dustPayloadOf(dustArg!.trim(), net);
if (dust.error !== undefined) fail(dust.error);
const keyIssue = dustKeyIssue(dust.payload!);
if (keyIssue) fail(`the --dust address: ${keyIssue}`);

const files = { cbor: resolve(`${prefix}.cbor.hex`), envelope: resolve(`${prefix}.tx.json`), text: resolve(`${prefix}.summary.txt`), json: resolve(`${prefix}.summary.json`) };
if (!args.includes('--force') && Object.values(files).some((f) => existsSync(f))) fail(`output files with prefix ${prefix} exist; pass --force to replace them`);

const koios = koiosClient((u, i) => fetch(u, i), net, process.env);
const facts = await gatherRegisterFacts({ net: netKey, credential: key.credential!, dustKey: dust.payload!, now: Math.floor(Date.now() / 1000), koios });
const liveRefs = facts.live.map((r) => `${r.tx}#${r.ix}`);
// The one deviation from register: decideRegister does not see the live registrations.
const d = await decideRegister({ ...facts, live: [] }, { ttlHours: 24, rotate: true }, koiosEvaluator(koios));
if (d.kind === 'refused') fail(`refused: ${d.reason}`);
if (d.kind === 'invariant-failed') fail(`invariant failed:\n  - ${d.result.failures.join('\n  - ')}`);
if (d.kind !== 'built') process.exit(1);

const summary = { ...registerSummaryOf({ ...facts, live: [] }, d.built, d.result.register, d.evaluated, { now: new Date(), rotate: true }), testDuplicate: { liveWhenBuilt: liveRefs } };
const kitText = registerSummaryText(summary, { prefix: basename(prefix!), cbor: basename(files.cbor), envelope: basename(files.envelope) });
const noLive = kitText.findIndex((l) => l.startsWith('It has no live registration now'));
const advice = kitText.indexOf(NO_REREGISTER);
if (noLive < 0 || advice < 0) fail('the register summary text changed; update make-duplicate.ts');
const banner = [
  `TEST-ONLY DUPLICATE (e2e/make-duplicate.ts, ${netKey}): this registration is meant to make the key's registrations a duplicate.`,
  `  Submitting it gives the key ${liveRefs.length + 1} live registrations; Midnight then treats the key as unregistered until all but one are removed.`,
  '',
];
const liveLine = liveRefs.length
  ? `It has ${liveRefs.length} live registration(s) now, checked on Cardano when this was built: ${liveRefs.join(', ')}. This adds one more.`
  : 'It has no live registration now (checked on Cardano when this was built), so this is not a duplicate yet.';
const text = [
  ...banner,
  ...kitText.slice(0, noLive),
  liveLine,
  ...kitText.slice(noLive + 1, advice),
  'Assemble with --offline (assemble\'s online check refuses a key that is already registered). After it is on chain,',
  `\`night-sponsor-kit check ${facts.stake}\` should show the duplicate finding; remove the extras with \`deregister --keep\`.`,
];
writeFileSync(files.cbor, `${toHex(d.built.tx)}\n`);
writeFileSync(files.envelope, textEnvelope('Unwitnessed Tx ConwayEra', d.built.tx));
writeFileSync(files.json, `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(files.text, `${text.join('\n')}\n`);
for (const l of text) console.log(l);
console.log(`\nWrote ${files.cbor}, ${files.envelope}, ${files.text} and ${files.json}. Nothing was signed or submitted.`);
