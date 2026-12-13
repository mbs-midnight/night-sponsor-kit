// node coins.mjs [out.json]: syncs the throwaway wallet and lists every DUST coin it holds, with its value
// now, rate, ctime, dtime, and the Cardano cNIGHT UTXO behind it. backingNight is
// blake2b-256("asset_create" || txid || u16 BE index) (midnight-node node-2.1.101,
// pallets/cnight-observation/src/lib.rs handle_create), so each coin is named by its txid#index.
// Prints no secret: the seed stays in .env.preview.
import { writeFileSync } from 'node:fs';
import { blake2b } from '@noble/hashes/blake2b';
import { readEnv } from './env.mjs';
import { openWallet, sleep } from './wallet.mjs';

const SPLIT = '23a43ba30c615baa24fc7536186fdf3eecdec0aea8e38c8ba392823a7894e3eb';
const KNOWN = [
  ...Array.from({ length: 10 }, (_, i) => `${SPLIT}#${i}`),
  '844bcf65a16f82cf13da6b0439f92920ad34b8efdb418223951e4be2f181c66d#0',
  'ca6bca135bb1135139123ded3dd5ce954c7dd8e1ba33b3b7ecaf4fdb86d3ba27#1',
  '307a89f763a39ea13bb423cc600b2808c5856b68ce6c9c4185239874d5250af8#1',
];
const nonce = (ref) => {
  const [tx, ix] = ref.split('#');
  return Buffer.from(blake2b(Buffer.concat([Buffer.from('asset_create'), Buffer.from(tx, 'hex'), Buffer.from([Number(ix) >> 8, Number(ix) & 255])]), { dkLen: 32 })).toString('hex');
};
const byNonce = new Map(KNOWN.map((r) => [nonce(r), r]));
const hexOf = (v) => (typeof v === 'string' ? v : typeof v === 'bigint' ? v.toString(16).padStart(64, '0') : Buffer.from(v ?? []).toString('hex')).toLowerCase().replace(/^0x/, '');

export async function listCoins(w) {
  const st = await w.state();
  const now = new Date();
  const coins = (st.dust?.availableCoins ?? []).map((c) => {
    const bn = hexOf(c.token?.backingNight);
    return {
      cardano: byNonce.get(bn) ?? `unknown (backingNight ${bn.slice(0, 16)}…)`,
      dust: Number(BigInt(c.generatedNow ?? 0n)) / 1e15,
      ratePerHour: (Number(BigInt(c.rate ?? 0n)) * 3600) / 1e15,
      ctime: c.token?.ctime instanceof Date ? c.token.ctime.toISOString() : String(c.token?.ctime),
      dtime: c.dtime instanceof Date ? c.dtime.toISOString() : null,
      decaying: c.dtime instanceof Date && c.dtime <= now,
    };
  }).sort((a, b) => a.cardano.localeCompare(b.cardano));
  return { at: now.toISOString(), pending: (st.dust?.pendingCoins ?? []).length, coins, withValue: coins.filter((c) => c.dust > 0).length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = readEnv();
  const t0 = Date.now();
  const w = await openWallet(env.MIDNIGHT_PREVIEW_SEED);
  for (;;) {
    const st = await w.state();
    if (st?.isSynced) break;
    if (Date.now() - t0 > 900_000) { console.log('not synced within 15 min'); process.exit(1); }
    await sleep(10_000);
  }
  const r = { syncedInS: Math.round((Date.now() - t0) / 1000), ...(await listCoins(w)) };
  console.log(JSON.stringify(r, null, 1));
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(r, null, 1));
  await w.stop();
  process.exit(0);
}
