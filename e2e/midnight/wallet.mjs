// wallet.mjs -- Wallet SDK 2.0.1 on Midnight Preview, for the kit's end-to-end.
// Adapted from fee-estimator-3/scripts/devnet/lib.mjs (same author). The proof
// server is local (docker, port 6300); everything else is Preview's public endpoints.
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  WalletFacade, WalletSeeds, ShieldedWallet, UnshieldedWallet, DustWallet, PublicKey,
  createKeystore, InMemoryTransactionHistoryStorage, WalletEntrySchema, mergeWalletEntries,
  UnshieldedAddress, ShieldedAddress, ShieldedCoinPublicKey, ShieldedEncryptionPublicKey,
} from '@midnightntwrk/wallet-sdk';
import { WebSocket as WsPolyfill } from 'ws';

if (typeof globalThis.WebSocket !== 'function') globalThis.WebSocket = WsPolyfill;

export const PREVIEW = { // Preview
  networkId: 'preview',
  indexerHttp: 'https://indexer.preview.midnight.network/api/v4/graphql',
  indexerWs: 'wss://indexer.preview.midnight.network/api/v4/graphql/ws',
  nodeRpc: 'wss://rpc.preview.midnight.network',
  proofServer: process.env.PROOF_SERVER_URL ?? 'http://localhost:6300',
};
export const NIGHT = ledger.nativeToken().raw;
export const STAR_PER_NIGHT = 1_000_000n;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (h) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));

export async function gql(query) {
  const r = await fetch(PREVIEW.indexerHttp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 300));
  return j.data;
}

export async function openWallet(seed) {
  const seeds = WalletSeeds.fromMasterSeed(hex(seed));
  const zswap = ledger.ZswapSecretKeys.fromSeed(seeds.shielded);
  const keystore = createKeystore({ kind: 'schnorr', secret: seeds.unshielded }, PREVIEW.networkId);
  const costParameters = { additionalFeeOverhead: 2_000_000_000_000n, feeBlocksMargin: 2 };
  const wallet = await WalletFacade.init({
    configuration: {
      networkId: PREVIEW.networkId,
      indexerClientConnection: { indexerHttpUrl: PREVIEW.indexerHttp, indexerWsUrl: PREVIEW.indexerWs },
      provingServerUrl: new URL(PREVIEW.proofServer),
      relayURL: new URL(PREVIEW.nodeRpc),
      txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
      costParameters,
    },
    shielded: (c) => ShieldedWallet(c).startWithSeed(seeds.shielded),
    unshielded: (c) => UnshieldedWallet(c).startWithPublicKey(PublicKey.fromKeyStore(keystore)),
    dust: (c) => DustWallet(c).startWithSeed(seeds.dust),
  });
  await wallet.start(seeds);
  const state = () => new Promise((resolve) => { const s = wallet.state().subscribe((st) => { resolve(st); queueMicrotask(() => s.unsubscribe?.()); }); });
  const w = {
    wallet, keystore, seeds,
    unshieldedAddress: hex(String(keystore.getAddress())),
    coinPublicKey: String(zswap.coinPublicKey),
    encryptionPublicKey: String(zswap.encryptionPublicKey),
    state,
    async dust() {
      const st = await state();
      const night = (st.unshielded?.availableCoins ?? []).filter((c) => String(c?.utxo?.type) === NIGHT);
      return {
        nightUtxos: night.map((c) => ({ value: BigInt(c.utxo.value), registered: !!c?.meta?.registeredForDustGeneration })),
        dustCoins: (st.dust?.availableCoins ?? []).map((c) => BigInt(c?.generatedNow ?? c?.value ?? 0n)),
        // Stable identity for each DUST coin (its value grows every second): nonce, value now, and rate.
        coins: (st.dust?.availableCoins ?? []).map((c) => ({ id: String(c?.token?.nonce ?? '').slice(0, 12), dust: Number(BigInt(c?.generatedNow ?? 0n)) / 1e15, ratePerS: Number(BigInt(c?.rate ?? 0n)) / 1e15 })),
        pendingDust: (st.dust?.pendingCoins ?? []).length,
        lifecycle: (st.lifecycle ?? []).map((e) => e.status?._tag ?? String(e.status)),
        balance: BigInt(st.dust?.balance?.(new Date()) ?? 0n),
      };
    },
    async ready(timeoutMs = 600_000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const st = await state();
        const dp = st?.dust?.progress;
        const coins = (st?.dust?.availableCoins ?? []).length;
        if (dp && dp.isConnected && BigInt(dp.appliedIndex ?? 0) > 0n && dp.appliedIndex === dp.highestRelevantWalletIndex && coins > 0) return;
        if (Date.now() > end) throw new Error(`wallet not ready: ${JSON.stringify({ applied: String(dp?.appliedIndex), relevant: String(dp?.highestRelevantWalletIndex), coins })}`);
        await sleep(1000);
      }
    },
    async synced(timeoutMs = 600_000) {
      await Promise.race([wallet.waitForSyncedState(), sleep(timeoutMs).then(() => { throw new Error('not synced'); })]);
    },
    /** Builds and proves (finalizes) an unshielded transfer; returns { finalized, proveMs }. Does not submit. */
    async buildTransfer(kind, color, outputs) {
      const recv = (to) => (kind === 'unshielded'
        ? new UnshieldedAddress(Buffer.from(to.unshieldedAddress))
        : new ShieldedAddress(ShieldedCoinPublicKey.fromHexString(to.coinPublicKey), ShieldedEncryptionPublicKey.fromHexString(to.encryptionPublicKey)));
      const recipe = await wallet.transferTransaction([{ type: kind, outputs: outputs.map((o) => ({ type: color, receiverAddress: recv(o.to), amount: o.amount })) }], { ttl: new Date(Date.now() + 3_600_000), payFees: true });
      const signed = await wallet.signRecipe(recipe, (d) => keystore.signDataAsync(d));
      const t0 = performance.now();
      const finalized = await wallet.finalizeRecipe(signed);
      return { finalized, proveMs: performance.now() - t0, builtAt: new Date() };
    },
    async registerAll(timeoutMs = 300_000) {
      const st = await state();
      const utxos = (st.unshielded?.availableCoins ?? []).filter((c) => String(c?.utxo?.type) === NIGHT && !c?.meta?.registeredForDustGeneration);
      if (!utxos.length) return undefined;
      const { fee } = await wallet.estimateRegistration(utxos);
      await wallet.waitForGeneratedDust(utxos, fee, { timeoutMs });
      const recipe = await wallet.registerNightUtxosForDustGeneration(utxos, keystore.getPublicKey(), (d) => keystore.signDataAsync(d));
      return String(await wallet.submitTransaction(await wallet.finalizeRecipe(recipe)));
    },
    submit: async (finalized) => String(await wallet.submitTransaction(finalized)),
    stop: () => wallet.stop(),
  };
  return w;
}

export async function until(what, f, timeoutMs = 300_000, everyMs = 1000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`${what}: not reached within ${timeoutMs / 1000}s`);
    await sleep(everyMs);
  }
}

export const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { n: s.length, min: s[0], median: s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2, p90: q(0.9), max: s[s.length - 1] };
};
