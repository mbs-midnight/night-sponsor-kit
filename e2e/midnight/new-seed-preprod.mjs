// node new-seed-preprod.mjs a b            (creates the file)
// node new-seed-preprod.mjs --append c     (adds wallets to it; never replaces one)
// Creates throwaway Midnight preprod wallet seeds, one per name, and writes them
// straight to the kit's git-ignored .env.midnight-preprod (mode 600) as
// MIDNIGHT_PREPROD_SEED_<NAME>, with each wallet's DUST address as
// DUST_ADDRESS_<NAME>. Prints only the DUST addresses. Never overwrites the file;
// --append adds new names only and refuses a name the file already has.
// A separate file from .env.preprod, which holds credentials this script never reads.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ledger from '@midnightntwrk/ledger-v9';
import { DustAddress, WalletSeeds } from '@midnightntwrk/wallet-sdk';

const append = process.argv[2] === '--append';
const names = process.argv.slice(append ? 3 : 2);
if (!names.length || names.some((n) => !/^[a-z0-9]+$/.test(n)) || new Set(names).size !== names.length) {
  console.error('usage: node new-seed-preprod.mjs [--append] <name>… (lowercase letters and digits, each once)');
  process.exit(1);
}
const path = fileURLToPath(new URL('../../.env.midnight-preprod', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
try {
  execFileSync('git', ['-C', root, 'check-ignore', '-q', path]);
} catch {
  console.error('.env.midnight-preprod is not git-ignored; refusing to write seeds there.');
  process.exit(1);
}
if (append) {
  if (!existsSync(path)) {
    console.error('.env.midnight-preprod does not exist; run without --append to create it.');
    process.exit(1);
  }
  // Only the variable names are read, to refuse a name that is already there; no value is printed.
  const have = new Set(readFileSync(path, 'utf8').split('\n').map((l) => l.split('=')[0]));
  const taken = names.filter((n) => have.has(`MIDNIGHT_PREPROD_SEED_${n.toUpperCase()}`));
  if (taken.length) {
    console.error(`.env.midnight-preprod already has ${taken.join(', ')}; refusing to replace a wallet.`);
    process.exit(1);
  }
} else if (existsSync(path)) {
  console.error('.env.midnight-preprod exists; refusing to overwrite it (use --append to add wallets).');
  process.exit(1);
}
const lines = [];
const addresses = [];
for (const name of names) {
  const seed = randomBytes(32);
  const dustSeed = WalletSeeds.fromMasterSeed(seed).dust;
  const dustAddress = DustAddress.encodePublicKey('preprod', ledger.DustSecretKey.fromSeed(dustSeed).publicKey);
  const key = name.toUpperCase();
  lines.push(`MIDNIGHT_PREPROD_SEED_${key}=${seed.toString('hex')}`, `DUST_ADDRESS_${key}=${dustAddress}`);
  addresses.push(`DUST_ADDRESS_${key}=${dustAddress}`);
  seed.fill(0);
}
if (append) appendFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
else writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
chmodSync(path, 0o600);
console.log(`${append ? 'appended to' : 'wrote'} .env.midnight-preprod (mode ${(statSync(path).mode & 0o777).toString(8)})`);
for (const a of addresses) console.log(a);
