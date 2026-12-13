// node new-seed.mjs
// Creates a throwaway Preview wallet seed and writes it straight to the kit's
// git-ignored .env.preview (mode 600) as MIDNIGHT_PREVIEW_SEED, with its DUST
// address as DUST_ADDRESS. Prints only the DUST address. Never overwrites.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as ledger from '@midnightntwrk/ledger-v9';
import { DustAddress, WalletSeeds } from '@midnightntwrk/wallet-sdk';
import { ENV_FILE, readEnv } from './env.mjs';

const path = fileURLToPath(ENV_FILE);
const root = fileURLToPath(new URL('../../', import.meta.url));
try {
  execFileSync('git', ['-C', root, 'check-ignore', '-q', path]);
} catch {
  console.error('.env.preview is not git-ignored; refusing to write a seed there.');
  process.exit(1);
}
// An existing file is replaced only if it holds no seed; its DUST address is
// kept as PREVIOUS_DUST_ADDRESS (it belongs to a wallet without a seed).
let previous = '';
if (existsSync(path)) {
  const old = readEnv();
  if (old.MIDNIGHT_PREVIEW_SEED) {
    console.error('.env.preview already holds a seed; refusing to overwrite it.');
    process.exit(1);
  }
  if (old.DUST_ADDRESS) previous = `PREVIOUS_DUST_ADDRESS=${old.DUST_ADDRESS}\n`;
}
const seed = randomBytes(32);
const dustSeed = WalletSeeds.fromMasterSeed(seed).dust;
const dustAddress = DustAddress.encodePublicKey('preview', ledger.DustSecretKey.fromSeed(dustSeed).publicKey);
writeFileSync(path, `MIDNIGHT_PREVIEW_SEED=${seed.toString('hex')}\nDUST_ADDRESS=${dustAddress}\n${previous}`, { mode: 0o600 });
chmodSync(path, 0o600);
seed.fill(0);
console.log(`wrote .env.preview (mode ${(statSync(path).mode & 0o777).toString(8)})`);
console.log(`DUST_ADDRESS=${dustAddress}`);
