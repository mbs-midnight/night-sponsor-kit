// node address-check.mjs: does the running wallet's own DUST address equal DUST_ADDRESS in .env.preview?
import { MidnightBech32m } from '@midnightntwrk/wallet-sdk';
import { readEnv } from './env.mjs';
import { openWallet } from './wallet.mjs';
const env = readEnv();
const w = await openWallet(env.MIDNIGHT_PREVIEW_SEED);
const st = await w.state();
const enc = MidnightBech32m.encode('preview', st.dust.address).asString();
console.log(JSON.stringify({ walletDustAddress: enc, matchesEnv: enc === env.DUST_ADDRESS }));
await w.stop(); process.exit(0);
