import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { describe, expect, it } from 'vitest';
import {
  cnightValue,
  maxSplitOutputs,
  minAdaAdaOnly,
  minAdaCnightOutput,
  minAdaRegistration,
  placeholderBaseAddress,
  registrationDatumHex,
  registrationOutput,
  splitSizeAndFee,
  validatorHash,
} from '../src/cardano/sizing.js';
import { DAPP, NETWORKS } from '../src/networks.js';
import { fixture, recordedParams } from './helpers.js';

interface Reg { value: string; asset_list: { policy_id: string; asset_name: string; quantity: string }[]; inline_datum: { bytes: string } }

/** DUST key length in a registration datum: 58 NN (one-byte length) or 40-57 (length in the head). */
function dustKeyLength(datum: string): number {
  const rest = datum.slice('d8799fd8799f581c'.length + 56 + 2);
  const h = parseInt(rest.slice(0, 2), 16);
  return h === 0x58 ? parseInt(rest.slice(2, 4), 16) : h - 0x40;
}

describe('registration output', () => {
  it('the auth NFT policy is the mapping validator\'s own script hash', () => {
    for (const key of ['mainnet', 'preview'] as const) {
      const regs = fixture<Reg[]>(`koios/${key}-registrations.json`).body;
      const policies = new Set(regs.flatMap((r) => r.asset_list.map((a) => a.policy_id)));
      expect(policies.has(validatorHash(NETWORKS[key]))).toBe(true);
    }
  });

  it('rebuilds a recorded datum byte for byte from its parts', () => {
    const regs = fixture<Reg[]>('koios/mainnet-registrations.json').body;
    for (const r of regs) {
      const len = dustKeyLength(r.inline_datum.bytes);
      expect(registrationDatumHex(new Uint8Array(28).fill(0xaa), new Uint8Array(len).fill(0xbb))).toBe(r.inline_datum.bytes);
    }
  });

  it('computes the ledger minimum that the smallest live mainnet registrations lock', async () => {
    const p = await recordedParams('mainnet');
    const regs = fixture<Reg[]>('koios/mainnet-registrations.json').body;
    const byLength = new Map<number, bigint[]>();
    for (const r of regs) {
      const len = dustKeyLength(r.inline_datum.bytes);
      byLength.set(len, [...(byLength.get(len) ?? []), BigInt(r.value)]);
    }
    for (const [len, values] of byLength) {
      const min = minAdaRegistration(NETWORKS.mainnet, p, len);
      // No live registration locks less than the minimum, and the leanest lock exactly it.
      expect(values.every((v) => v >= min)).toBe(true);
      expect(values).toContain(min);
    }
    expect(minAdaRegistration(NETWORKS.mainnet, p)).toBe(1_353_340n);
  });

  it('the DApp\'s constant is 368 bytes\' worth at 4,310 lovelace/byte, above the 33-byte minimum', async () => {
    const p = await recordedParams('mainnet');
    expect(p.coinsPerUtxoByte).toBe(4310n);
    expect(DAPP.lovelaceForRegistration).toBe(368n * 4310n);
    expect(DAPP.lovelaceForRegistration > minAdaRegistration(NETWORKS.mainnet, p)).toBe(true);
  });

  it('min-ADA satisfies (160 + serialized size) × coinsPerUtxoByte at its own value', async () => {
    const p = await recordedParams('mainnet');
    const min = minAdaRegistration(NETWORKS.mainnet, p);
    const bytes = registrationOutput(NETWORKS.mainnet, min).to_bytes().length;
    expect(min).toBe(BigInt(160 + bytes) * p.coinsPerUtxoByte);
  });
});

describe('cNIGHT outputs', () => {
  it('min-ADA is the fixpoint of the ledger rule, for small and large amounts', async () => {
    const p = await recordedParams('preview');
    for (const star of [1n, 10_654_000n, 7_102_620_000n, 24_000_000_000_000_000n]) {
      const net = NETWORKS.mainnet;
      const min = minAdaCnightOutput(net, star, p);
      const out = CSL.TransactionOutput.new(placeholderBaseAddress(net), cnightValue(net, star, min));
      expect(min).toBe(BigInt(160 + out.to_bytes().length) * p.coinsPerUtxoByte);
    }
  });

  it('grows with the amount\'s encoding and with the asset name', async () => {
    const p = await recordedParams('mainnet');
    expect(minAdaCnightOutput(NETWORKS.mainnet, 10n ** 12n, p)).toBeGreaterThan(minAdaCnightOutput(NETWORKS.mainnet, 1n, p));
    // Mainnet's asset name is "NIGHT"; the test networks' is empty.
    expect(minAdaCnightOutput(NETWORKS.mainnet, 1n, p)).toBeGreaterThan(minAdaCnightOutput(NETWORKS.preview, 1n, p));
  });

  it('an ADA-only output needs less than a cNIGHT one', async () => {
    const p = await recordedParams('mainnet');
    expect(minAdaAdaOnly(NETWORKS.mainnet, p)).toBeLessThan(minAdaCnightOutput(NETWORKS.mainnet, 1n, p));
  });
});

describe('split size and limit', () => {
  it('fee is minFeeA × size + minFeeB and grows with the outputs', async () => {
    const p = await recordedParams('mainnet');
    const shape = (n: number) => ({ outputs: Array<bigint>(n).fill(10_000_000n), lovelacePerOutput: 1_200_000n, inputCount: 3, witnessCount: 1, change: true });
    const a = splitSizeAndFee(NETWORKS.mainnet, p, shape(10));
    const b = splitSizeAndFee(NETWORKS.mainnet, p, shape(11));
    expect(a.fee).toBe(p.minFeeA * BigInt(a.bytes) + p.minFeeB);
    expect(b.bytes).toBeGreaterThan(a.bytes);
    expect(b.fee).toBeGreaterThan(a.fee);
  });

  it('the limit is the largest N that fits maxTxSize', async () => {
    const p = await recordedParams('mainnet');
    const net = NETWORKS.mainnet;
    const star = 3_551_300n;
    const lovelace = minAdaCnightOutput(net, star, p);
    const n = maxSplitOutputs(net, p, star, lovelace, 3, 1);
    const size = (k: number) => splitSizeAndFee(net, p, { outputs: Array<bigint>(k).fill(star), lovelacePerOutput: lovelace, inputCount: 3, witnessCount: 1, change: true }).bytes;
    expect(size(n)).toBeLessThanOrEqual(p.maxTxSize);
    expect(size(n + 1)).toBeGreaterThan(p.maxTxSize);
    expect(n).toBeGreaterThan(100);
    expect(n).toBeLessThan(200);
  });
});
