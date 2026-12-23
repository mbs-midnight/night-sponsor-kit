import { describe, expect, it } from 'vitest';
import { buildPlan, PlanRefused, readyRule, utxoSizes, type Plan } from '../src/plan/model.js';
import { planReport } from '../src/plan/report.js';
import { NETWORKS, type NetworkKey } from '../src/networks.js';
import { estimateFixture, recordedParams } from './helpers.js';

const START = new Date('2026-12-07T09:00:00Z');

async function planFor(name: string, key: NetworkKey = 'mainnet'): Promise<Plan> {
  return buildPlan(estimateFixture(name), {
    net: NETWORKS[key],
    params: await recordedParams(key),
    apiUrl: `https://night-fee-estimator.vercel.app/api/estimate?${name}`,
    start: START,
    now: new Date('2026-12-06T16:00:00Z'),
  });
}

const L = (s: { value: string }): bigint => BigInt(s.value);
const hoursAfterStart = (iso: string): number => (new Date(iso).getTime() - START.getTime()) / 3_600_000;

describe('utxoSizes', () => {
  it('sums exactly and differs by at most 1 STAR', () => {
    for (const [total, n] of [[106_540_000n, 10], [1_000_000n, 7], [999n, 1000], [7_102_620_001n, 40]] as const) {
      if (total < BigInt(n)) {
        expect(() => utxoSizes(total, n)).toThrow(PlanRefused);
        continue;
      }
      const s = utxoSizes(total, n);
      expect(s).toHaveLength(n);
      expect(s.reduce((a, b) => a + b, 0n)).toBe(total);
      const max = s.reduce((a, b) => (b > a ? b : a));
      const min = s.reduce((a, b) => (b < a ? b : a));
      expect(max - min <= 1n).toBe(true);
      // The larger ones come first.
      expect(s[0]).toBe(max);
    }
  });

  it('refuses a count that is not a whole number of at least 1', () => {
    expect(() => utxoSizes(100n, 0)).toThrow(PlanRefused);
    expect(() => utxoSizes(100n, 2.5)).toThrow(PlanRefused);
  });
});

describe('readyRule', () => {
  it('daily burn means the share of the worst stretch; anything peak-related means full cap', () => {
    expect(readyRule('daily burn').readyBy).toBe('share');
    for (const s of ['daily peaks', 'peak size', 'peak day', 'something new']) expect(readyRule(s).readyBy).toBe('cap');
  });
});

describe('plan, sized by daily burn', () => {
  it('holds the estimator\'s NIGHT as its utxoCount equal UTXOs', async () => {
    const est = estimateFixture('daily-burn');
    const p = await planFor('daily-burn');
    expect(p.layout.stakeKeys).toBe(1);
    expect(p.layout.nightToHold.value).toBe('106540000');
    expect(p.layout.utxoCount.value).toBe(est.wallets.utxoCount);
    expect(p.layout.utxoSizesStar.value.every((s) => s === '10654000')).toBe(true);
    expect(p.layout.utxoSizesStar.source).toMatch(/divides evenly/);
  });

  it('READY is the share of the worst stretch, and both times are shown', async () => {
    const p = await planFor('daily-burn');
    expect(p.ready.readyBy).toBe('share');
    // max(0.202927, 13.95 / 10) = 1.395 DUST; 10.654 NIGHT × 0.7142688 DUST/NIGHT/day.
    expect(p.ready.shareDustPerUtxo.value).toBeCloseTo(1.395, 9);
    expect(p.ready.dustPerDayPerUtxo.value).toBeCloseTo(10.654 * 0.7142688, 9);
    expect(p.ready.shareHours.value).toBeCloseTo((1.395 / (10.654 * 0.7142688)) * 24, 9);
    expect(p.ready.capHours.value).toBeCloseTo(604815 / 3600, 9);
    expect(p.ready.readyHours).toBe(p.ready.shareHours.value);
    const ready = p.timeline.filter((s) => s.ready);
    expect(ready.map((s) => s.step)).toEqual([5]);
    expect(p.timeline.find((s) => s.step === 6)?.ready).toBeUndefined();
  });

  it('adds the ADA lines up, shows both registration values and labels the fee as an allowance', async () => {
    const p = await planFor('daily-burn');
    const a = p.ada;
    expect(L(a.registrationLockComputedMinimum)).toBe(1_353_340n);
    expect(L(a.registrationLockDApp)).toBe(1_586_080n);
    expect(L(a.registrationLock)).toBe(1_586_080n);
    expect(L(a.registrationFeeAllowance)).toBe(913_920n);
    expect(a.registrationFeeAllowance.source).toMatch(/^allowance:/);
    expect(L(a.cnightUtxosTotal)).toBe(L(a.minAdaPerCnightUtxo) * 10n);
    expect(L(a.total)).toBe(L(a.registrationLock) + L(a.registrationFeeAllowance) + L(a.cnightUtxosTotal) + L(a.splitFee) + L(a.changeMinAda));
    expect(L(a.lockedWhileRunning)).toBe(L(a.registrationLock) + L(a.cnightUtxosTotal));
    expect(L(a.splitFee)).toBeGreaterThan(155_381n);
    for (const line of Object.values(a)) expect(line.source).toMatch(/^(derived|constant|allowance):/);
  });

  it('dates the timeline with one 12 h wait on mainnet: the split goes in once the registration is in a block', async () => {
    const p = await planFor('daily-burn');
    expect(p.timeline.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6]);
    const at = Object.fromEntries(p.timeline.map((s) => [s.step, hoursAfterStart(s.earliest)]));
    expect(at[1]).toBe(0);
    expect(at[2]).toBe(0);
    expect(at[3]).toBe(0);
    expect(at[4]).toBe(12);
    expect(p.timeline.filter((s) => s.addsHours === 12).map((s) => s.step)).toEqual([4]);
    expect(p.timeline[2].name).toBe('Split: sign and submit, once the registration is in a Cardano block');
    expect(p.timeline[3].name).toBe('Registration and split become active on Midnight');
    // DUST counts from the split's block (step 3), but READY cannot come before Midnight applies it (step 4).
    expect(at[5]).toBeCloseTo(Math.max(p.ready.shareHours.value, 12), 3);
    expect(at[6]).toBeCloseTo(Math.max(p.ready.capHours.value, 12), 3);
  });

  it('dates the timeline with one 2.5 h wait on Preview', async () => {
    const p = await planFor('daily-burn', 'preview');
    expect(hoursAfterStart(p.timeline[2].earliest)).toBe(0);
    expect(hoursAfterStart(p.timeline[3].earliest)).toBe(2.5);
    expect(p.timeline.reduce((h, s) => h + s.addsHours, 0)).toBeCloseTo(Math.max(p.ready.capHours.value, 2.5), 3);
  });

  it('carries the warnings the review asked for', async () => {
    const p = await planFor('daily-burn');
    const codes = p.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['splitSoon', 'perUtxoCoinMeasured', 'readyMeaning', 'doNotRegisterTwice']));
    const splitSoon = p.warnings.find((w) => w.code === 'splitSoon')?.message;
    expect(splitSoon).toMatch(/Split as soon as the registration is in a Cardano block, with `split --allow-before-active`; there is no need to wait for Midnight to apply it \(measured on preprod and mainnet\)/);
    expect(splitSoon).toMatch(/nothing has been generated yet, so the split gives nothing up/);
    expect(splitSoon).toMatch(/the DUST already generated decays at the rate the new ones grow\. The total stays flat until that DUST is spent or has decayed, then grows again/);
    expect(splitSoon).toMatch(/costs nothing for an idle key at its cap; a key below its cap, or one spending steadily, loses the growth it would have had/);
    expect(splitSoon).toMatch(/the new coins carry the concurrency once they have ramped/);
    expect(p.warnings.find((w) => w.code === 'splitSoon')?.message).toMatch(/`register` puts it back at the same addresses/);
    expect(p.timeline.find((s) => s.step === 2)?.name).toBe('Register once with `night-sponsor-kit register` (or in the cNgD DApp)');
    expect(p.warnings.find((w) => w.code === 'readyMeaning')?.message).toMatch(/wallet SDK 2\.x with an indexer on 4\.4\.101/);
    expect(p.warnings.find((w) => w.code === 'perUtxoCoinMeasured')?.message).toMatch(/measured on Preview on 2026-12-13.*not on Mainnet/);
  });
});

describe('plan, sized by a peak', () => {
  for (const name of ['peak-size', 'peak-day']) {
    it(`${name}: READY is full cap`, async () => {
      const est = estimateFixture(name);
      expect(est.sizedBy).not.toBe('daily burn');
      const p = await planFor(name);
      expect(p.ready.readyBy).toBe('cap');
      expect(p.ready.readyHours).toBe(p.ready.capHours.value);
      expect(p.timeline.filter((s) => s.ready).map((s) => s.step)).toEqual([6]);
      // The share time is still shown.
      expect(p.ready.shareHours.value).toBeGreaterThan(0);
    });
  }
});

describe('plan, several wallets', () => {
  it('puts every UTXO on one stake key and says why walletCount is ignored', async () => {
    const est = estimateFixture('several-wallets');
    expect(est.wallets.walletCount).toBeGreaterThan(1);
    const p = await planFor('several-wallets');
    expect(p.layout.utxoCount.value).toBe(est.wallets.utxoCount);
    expect(p.layout.utxoSizesStar.value).toHaveLength(est.wallets.utxoCount);
    expect(p.layout.walletCountIgnored.estimatorWalletCount).toBe(est.wallets.walletCount);
    expect(p.layout.walletCountIgnored.why).toMatch(/one stake key, one registration and one DUST address holding all 40 UTXOs/);
    expect(p.layout.walletCountIgnored.why).toMatch(/one transaction in flight per DUST coin/);
  });
});

describe('plan, too many UTXOs for one split transaction', () => {
  it('refuses, with the computed limit and the v0.2 note', async () => {
    const est = estimateFixture('too-many-utxos');
    expect(est.wallets.utxoCount).toBe(200);
    await expect(planFor('too-many-utxos')).rejects.toThrow(PlanRefused);
    await expect(planFor('too-many-utxos')).rejects.toThrow(/at most 1\d\d cNIGHT outputs.*v0\.2/s);
  });
});

describe('plan, UTXOs too small', () => {
  it('copies the estimator\'s warning and flags a share above what a UTXO holds', async () => {
    const p = await planFor('utxo-too-small');
    const codes = p.warnings.map((w) => w.code);
    expect(codes).toContain('estimator.utxoTooSmall');
    expect(codes).toContain('shareAboveCap');
  });
});

describe('planReport', () => {
  it('names a source for every figure and marks READY once', async () => {
    const lines = planReport(await planFor('daily-burn'));
    const text = lines.join('\n');
    expect(text).toMatch(/Registration lock\s+1\.58608 ADA/);
    expect(text).toMatch(/ledger minimum for that output is 1\.35334 ADA/);
    expect(text).toMatch(/an allowance, not a computation/);
    expect(text).toMatch(/READY is the share of the worst stretch/);
    expect(lines.filter((l) => l.includes('<- READY'))).toHaveLength(1);
    expect(lines.filter((l) => l.trim().startsWith('from ')).length).toBeGreaterThanOrEqual(10);
  });
  it('the timeline heading gives each network\'s wait, with the kit\'s measurement where it has one', async () => {
    const heading = async (key: NetworkKey) => planReport(await planFor('daily-burn', key)).find((l) => l.startsWith('TIMELINE'));
    expect(await heading('preprod')).toBe('TIMELINE (UTC, earliest; each wait for Midnight is a minimum: at least 12 h (13.1–13.5 h measured on preprod, Dec 2026), not an estimate)');
    expect(await heading('preview')).toBe('TIMELINE (UTC, earliest; each wait for Midnight is a minimum: at least 2.5 h (3.4–3.8 h measured on Preview, Dec 2026), not an estimate)');
    expect(await heading('mainnet')).toBe('TIMELINE (UTC, earliest; each wait for Midnight is a minimum: at least 12 h (about 12¼–12¾ h measured on mainnet, Dec 2026), not an estimate)');
  });
});
