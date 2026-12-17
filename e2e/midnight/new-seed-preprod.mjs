// node new-seed-preprod.mjs a b
// Creates throwaway Midnight preprod wallet seeds, one per name, and writes them
// straight to the kit's git-ignored .env.midnight-preprod (mode 600) as
// MIDNIGHT_PREPROD_SEED_<NAME>, with each wallet's DUST address as
// DUST_ADDRESS_<NAME>. Prints only the DUST addresses. Never overwrites the file.
// A separate file from .env.preprod, which holds credentials this script never reads.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ledger from '@midnightntwrk/ledger-v9';
import { DustAddress, WalletSeeds } from '@midnightntwrk/wallet-sdk';

const names = process.argv.slice(2);
if (!names.length || names.some((n) => !/^[a-z0-9]+$/.test(n)) || new Set(names).size !== names.length) {
  console.error('usage: node new-seed-preprod.mjs <name>… (lowercase letters and digits, each once)');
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
if (existsSync(path)) {
  console.error('.env.midnight-preprod exists; refusing to overwrite it.');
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
writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
chmodSync(path, 0o600);
console.log(`wrote .env.midnight-preprod (mode ${(statSync(path).mode & 0o777).toString(8)})`);
for (const a of addresses) console.log(a);
