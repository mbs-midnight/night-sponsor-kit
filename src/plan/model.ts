// plan: the numbers. Pure given an estimate and Cardano parameters, so every
// line is testable; each carries where it came from.
import type { Estimate } from '../estimator/client.js';
import type { CardanoParams } from '../cardano/koios.js';
import {
  maxSplitOutputs,
  minAdaAdaOnly,
  minAdaCnightOutput,
  minAdaRegistration,
  splitSizeAndFee,
  cnightValueSize,
} from '../cardano/sizing.js';
import { DAPP, DUST_KEY_BYTES, type NetworkConfig } from '../networks.js';
import { STAR_PER_NIGHT, toBaseUnits, iso, fromBaseUnits } from '../units.js';

export const KIT_VERSION = '0.1.0';
export const PLAN_FORMAT = 1;

/** A number with its unit and where it came from. Amounts in base units are strings (JSON has no bigint). */
export interface Sourced<T = string> {
  value: T;
  unit: string;
  source: string;
}

export interface TimelineStep {
  step: number;
  name: string;
  /** Earliest time, if every user action happens as soon as it can. */
  earliest: string;
  /** Time this step adds after the previous one, in hours; 0 for a user action. */
  addsHours: number;
  endsWhen: string;
  ready?: boolean;
}

export interface Warning {
  code: string;
  message: string;
}

export interface Plan {
  format: number;
  kitVersion: string;
  createdAt: string;
  network: string;
  start: string;
  estimator: {
    apiUrl: string;
    pageUrl: string;
    apiVersion: string;
    modelVersion: string;
    commit: string | null;
    parametersAsOf: { network: string; block: number; date: string; ledger: string };
    sizedBy: string;
    recommendedNight: number;
    notes: string[];
  };
  layout: {
    stakeKeys: 1;
    nightToHold: Sourced;
    utxoCount: Sourced<number>;
    utxoSizesStar: Sourced<string[]>;
    smallestUtxoStar: string;
    largestUtxoStar: string;
    walletCountIgnored: { estimatorWalletCount: number; estimatorUtxoCountPerWallet: number; why: string };
  };
  ada: {
    registrationLock: Sourced;
    registrationLockComputedMinimum: Sourced;
    registrationLockDApp: Sourced;
    registrationFeeAllowance: Sourced;
    minAdaPerCnightUtxo: Sourced;
    cnightUtxosTotal: Sourced;
    splitFee: Sourced;
    changeMinAda: Sourced;
    total: Sourced;
    lockedWhileRunning: Sourced;
  };
  limits: {
    maxOutputsPerSplit: Sourced<number>;
  };
  ready: {
    readyBy: 'share' | 'cap';
    why: string;
    shareDustPerUtxo: Sourced<number>;
    dustPerDayPerUtxo: Sourced<number>;
    shareHours: Sourced<number>;
    capHours: Sourced<number>;
    readyHours: number;
  };
  timeline: TimelineStep[];
  warnings: Warning[];
  cardanoParameters: {
    epoch: number;
    coinsPerUtxoByte: string;
    minFeeA: string;
    minFeeB: string;
    maxTxSize: number;
    maxValSize: number;
    source: string;
  };
}

/** Plan inputs that are not the estimate. */
export interface PlanContext {
  net: NetworkConfig;
  params: CardanoParams;
  apiUrl: string;
  start: Date;
  now: Date;
}

/** The plan cannot be carried out by v0.1 as asked: exit 2 with the message. */
export class PlanRefused extends Error {}

/**
 * The split's shape for the fee and the per-transaction limit: one cNIGHT
 * input (the registration consolidates the stake key's cNIGHT into one UTXO),
 * two ADA-only inputs, one payment key signing, one change output.
 */
export const ASSUMED_SPLIT = { inputCount: 3, witnessCount: 1 } as const;

/** Equal sizes: the remainder of the integer division goes one STAR each to the first UTXOs. */
export function utxoSizes(totalStar: bigint, n: number): bigint[] {
  if (!Number.isInteger(n) || n < 1) throw new PlanRefused(`the UTXO count must be a whole number of at least 1, not ${n}`);
  const count = BigInt(n);
  const base = totalStar / count;
  const extra = Number(totalStar % count);
  if (base === 0n) throw new PlanRefused(`${fromBaseUnits(totalStar, 6)} NIGHT cannot be split into ${n} UTXOs of at least 1 STAR`);
  return Array.from({ length: n }, (_, i) => (i < extra ? base + 1n : base));
}

/** Which "ready" the estimator's binding constraint calls for. */
export function readyRule(sizedBy: string): { readyBy: 'share' | 'cap'; why: string } {
  if (sizedBy === 'daily burn') {
    return {
      readyBy: 'share',
      why: 'The NIGHT Estimator sized this by daily burn: generation must keep up with spending, and the reservoir only has to absorb the worst stretch. So a UTXO is ready once it holds its share of that stretch.',
    };
  }
  return {
    readyBy: 'cap',
    why: `The NIGHT Estimator sized this by "${sizedBy}": the reservoir has to be full when a peak starts. So a UTXO is ready only at full cap.`,
  };
}

const lovelace = (v: bigint, source: string): Sourced => ({ value: v.toString(), unit: 'lovelace', source });

export function buildPlan(est: Estimate, ctx: PlanContext): Plan {
  const { net, params, start } = ctx;
  const warnings: Warning[] = est.warnings.map((w) => ({ code: `estimator.${w.code}`, message: `NIGHT Estimator: ${w.message}` }));

  // Layout: one stake key, all of the estimator's UTXOs on it.
  const n = est.wallets.utxoCount;
  const totalStar = toBaseUnits(est.recommendedNight, 6, 'ceil');
  const sizes = utxoSizes(totalStar, n);
  const smallest = sizes[sizes.length - 1];
  const largest = sizes[0];
  const walletWhy = est.wallets.walletCount > 1
    ? `The NIGHT Estimator suggests ${est.wallets.walletCount} wallets of ${est.wallets.utxoCountPerWallet} UTXOs. This kit provisions one stake key, one registration and one DUST address holding all ${n} UTXOs instead. A wallet can have one transaction in flight per DUST coin, so one wallet with ${n} coins has the concurrency of ${est.wallets.walletCount} wallets with ${est.wallets.utxoCountPerWallet}. The estimator's UTXOs-per-wallet figure is one of its inputs, not a chain limit.`
    : `The NIGHT Estimator suggests 1 wallet, which is what this kit provisions: one stake key, one registration and one DUST address holding all ${n} UTXOs.`;

  // ADA.
  const regComputed = minAdaRegistration(net, params);
  const regDApp = DAPP.lovelaceForRegistration;
  const regUsed = regComputed > regDApp ? regComputed : regDApp;
  const feeAllowance = toBaseUnits(DAPP.minAdaForRegistration, 6) - regDApp;
  const minAdaPerUtxo = minAdaCnightOutput(net, largest, params);
  const cnightTotal = minAdaPerUtxo * BigInt(n);
  const changeMin = minAdaAdaOnly(net, params);
  const maxOutputs = maxSplitOutputs(net, params, largest, minAdaPerUtxo, ASSUMED_SPLIT.inputCount, ASSUMED_SPLIT.witnessCount);
  if (n > maxOutputs) {
    throw new PlanRefused(
      `The NIGHT Estimator asks for ${n} UTXOs, but one split transaction can carry at most ${maxOutputs} cNIGHT outputs of this size (Cardano's maximum transaction size is ${params.maxTxSize} bytes). v0.1 does one split transaction, so it cannot provision this. A multi-transaction split on the same stake key comes in v0.2. Until then, raise the NIGHT per UTXO by lowering utxoCountPerWallet in the estimator, so that walletCount × utxoCountPerWallet ≤ ${maxOutputs}.`,
    );
  }
  if (cnightValueSize(net, largest, minAdaPerUtxo) > params.maxValSize) {
    throw new PlanRefused(`one cNIGHT output's value would exceed Cardano's maximum value size (${params.maxValSize} bytes)`);
  }
  const split = splitSizeAndFee(net, params, { outputs: sizes, lovelacePerOutput: minAdaPerUtxo, ...ASSUMED_SPLIT, change: true });
  const total = regUsed + feeAllowance + cnightTotal + split.fee + changeMin;
  const coins = `${params.coinsPerUtxoByte} lovelace/byte (${params.source})`;

  if (regDApp < regComputed) {
    warnings.push({ code: 'dappLockBelowMinimum', message: `The cNgD DApp locks ${fromBaseUnits(regDApp, 6)} ADA in the registration, below the ledger minimum of ${fromBaseUnits(regComputed, 6)} ADA at today's parameters. Its registration transaction may fail until the DApp is updated.` });
  }

  // Ready: from the smallest UTXO, which fills slowest.
  const dustParams = est.parameters.dust;
  const smallestNight = Number(smallest) / Number(STAR_PER_NIGHT);
  const ratePerUtxo = smallestNight * dustParams.dustPerNightPerDay;
  const shareDust = Math.max(est.wallets.largestFeeDust, est.reservoir.usedByWorstStretchDust / n);
  const shareHours = (shareDust / ratePerUtxo) * 24;
  const capHours = dustParams.timeToCapSeconds / 3600;
  const rule = readyRule(est.sizedBy);
  const readyHours = rule.readyBy === 'share' ? shareHours : capHours;
  if (shareDust > smallestNight * dustParams.dustCapPerNight) {
    warnings.push({ code: 'shareAboveCap', message: `Each UTXO's share of the worst stretch (${+shareDust.toFixed(4)} DUST) is more than a UTXO can hold (${+(smallestNight * dustParams.dustCapPerNight).toFixed(4)} DUST). Use fewer, larger UTXOs.` });
  }

  // Timeline, earliest dates.
  const wait = net.waitHours;
  const at = (h: number): string => iso(new Date(start.getTime() + h * 3_600_000));
  const timeline: TimelineStep[] = [
    { step: 1, name: 'Fund the stake key', earliest: at(0), addsHours: 0, endsWhen: `the stake key holds ${fromBaseUnits(totalStar, 6)} cNIGHT and at least ${fromBaseUnits(total, 6)} ADA` },
    { step: 2, name: 'Register once with `night-sponsor-kit register` (or in the cNgD DApp)', earliest: at(0), addsHours: 0, endsWhen: 'exactly one live registration for the stake key on Cardano' },
    // The split doesn't wait for Midnight. Once the registration is in a Cardano block, Midnight (which reads
    // Cardano in order) applies it before the split's UTXOs, and they count from the split's block: measured on
    // preprod, key A, 2026-12-17 (docs/drafts/register-design.md §6), and on mainnet, Dec 2026 (docs/e2e-mainnet.md). So one wait covers both.
    { step: 3, name: 'Split: sign and submit, once the registration is in a Cardano block', earliest: at(0), addsHours: 0, endsWhen: `${n} equal cNIGHT UTXOs at the stake key, in a later block than the registration` },
    { step: 4, name: 'Registration and split become active on Midnight', earliest: at(wait), addsHours: wait, endsWhen: 'the Midnight indexer reports the stake key registered, following that registration, and counts all the cNIGHT it holds, with DUST counted from the split\'s block' },
    // DUST counts from the split's block, not from when Midnight sees it (Preview and preprod), so the ramp runs
    // from step 3; it still cannot end before step 4.
    { step: 5, name: 'Ramp: each UTXO holds its share of the worst stretch', earliest: at(Math.max(shareHours, wait)), addsHours: Math.max(shareHours - wait, 0), endsWhen: `every UTXO has generated at least ${+shareDust.toFixed(4)} DUST, counted from the split's block`, ...(rule.readyBy === 'share' ? { ready: true } : {}) },
    { step: 6, name: 'Full: each UTXO at its DUST cap', earliest: at(Math.max(capHours, wait)), addsHours: Math.max(capHours - Math.max(shareHours, wait), 0), endsWhen: 'every UTXO at cap (5 DUST per NIGHT), counted from the split\'s block', ...(rule.readyBy === 'cap' ? { ready: true } : {}) },
  ];

  warnings.push(
    { code: 'splitSoon', message: 'Split as soon as the registration is in a Cardano block, with `split --allow-before-active`; there is no need to wait for Midnight to apply it (measured on preprod and mainnet). That is the best time: nothing has been generated yet, so the split gives nothing up. Registering re-creates your cNIGHT (`register` puts it back at the same addresses, one UTXO per address; the DApp moves it all into one UTXO), so Midnight counts it. If you split later, it re-creates the cNIGHT again for the same DUST address: each new UTXO\'s DUST starts at zero, and the DUST already generated decays at the rate the new ones grow. The total stays flat until that DUST is spent or has decayed, then grows again. That costs nothing for an idle key at its cap; a key below its cap, or one spending steadily, loses the growth it would have had, up to the DUST already generated. Until it runs out, that DUST is in the old coins (one, after the DApp); the new coins carry the concurrency once they have ramped.' },
    { code: 'perUtxoCoinMeasured', message: 'Each cNIGHT UTXO backs its own DUST coin, and so adds one transaction in flight: measured on Preview on 2026-12-13 (10 coins, 10 transactions in flight, the 11th refused; docs/e2e-preview.md), not on Mainnet.' },
    { code: 'readyMeaning', message: 'READY means Midnight is generating the DUST. A wallet shows it only on wallet SDK 2.x with an indexer on 4.4.101 or later.' },
    { code: 'doNotRegisterTwice', message: 'Register exactly once. A second registration for the same stake key stops DUST generation for both. If the DApp seems stuck, run `night-sponsor-kit check` instead of registering again.' },
  );

  return {
    format: PLAN_FORMAT,
    kitVersion: KIT_VERSION,
    createdAt: iso(ctx.now),
    network: net.key,
    start: iso(start),
    estimator: {
      apiUrl: ctx.apiUrl,
      pageUrl: est.pageUrl,
      apiVersion: est.apiVersion,
      modelVersion: est.modelVersion,
      commit: est.commit ?? null,
      parametersAsOf: { network: est.parameters.network, block: est.parameters.asOfBlock, date: est.parameters.asOfDate, ledger: est.parameters.ledger },
      sizedBy: est.sizedBy,
      recommendedNight: est.recommendedNight,
      notes: est.notes ?? [],
    },
    layout: {
      stakeKeys: 1,
      nightToHold: { value: totalStar.toString(), unit: 'STAR', source: 'estimator:recommendedNight, rounded up to whole STAR' },
      utxoCount: { value: n, unit: 'UTXO', source: 'estimator:wallets.utxoCount (all wallets, on one stake key)' },
      utxoSizesStar: { value: sizes.map(String), unit: 'STAR', source: totalStar % BigInt(n) === 0n ? `derived:nightToHold / ${n}, divides evenly` : `derived:floor(nightToHold / ${n}), remainder 1 STAR each to the first ${Number(totalStar % BigInt(n))}` },
      smallestUtxoStar: smallest.toString(),
      largestUtxoStar: largest.toString(),
      walletCountIgnored: { estimatorWalletCount: est.wallets.walletCount, estimatorUtxoCountPerWallet: est.wallets.utxoCountPerWallet, why: walletWhy },
    },
    ada: {
      registrationLock: lovelace(regUsed, 'derived:max(computed minimum, cNgD DApp constant); the DApp locks its constant'),
      registrationLockComputedMinimum: lovelace(regComputed, `derived:min-ADA of the registration output (validator address, 1 auth NFT, inline datum with a ${DUST_KEY_BYTES}-byte DUST key) at ${coins}`),
      registrationLockDApp: lovelace(regDApp, `constant:LOVELACE_FOR_REGISTRATION, ${DAPP.source}`),
      registrationFeeAllowance: lovelace(feeAllowance, `allowance:the DApp's MIN_ADA_FOR_REGISTRATION (${DAPP.minAdaForRegistration} ADA) minus its lock; an allowance for the registration fee, not a computation (${DAPP.source})`),
      minAdaPerCnightUtxo: lovelace(minAdaPerUtxo, `derived:min-ADA of a base-address output carrying ${fromBaseUnits(largest, 6)} cNIGHT at ${coins}`),
      cnightUtxosTotal: lovelace(cnightTotal, `derived:${n} × minAdaPerCnightUtxo; stays locked in the UTXOs while they exist`),
      splitFee: lovelace(split.fee, `derived:${params.minFeeA} × ${split.bytes} bytes + ${params.minFeeB}, for a split with ${n} cNIGHT outputs, ${ASSUMED_SPLIT.inputCount} inputs, ${ASSUMED_SPLIT.witnessCount} signer and a change output; split computes the exact fee`),
      changeMinAda: lovelace(changeMin, `derived:min-ADA of one ADA-only base-address output at ${coins}`),
      total: lovelace(total, 'derived:registrationLock + registrationFeeAllowance + cnightUtxosTotal + splitFee + changeMinAda'),
      lockedWhileRunning: lovelace(regUsed + cnightTotal, 'derived:registrationLock + cnightUtxosTotal; returned when the registration is removed and the UTXOs are consolidated'),
    },
    limits: {
      maxOutputsPerSplit: { value: maxOutputs, unit: 'outputs', source: `derived:the most cNIGHT outputs of ${fromBaseUnits(largest, 6)} NIGHT that fit ${params.maxTxSize} bytes with ${ASSUMED_SPLIT.inputCount} inputs, ${ASSUMED_SPLIT.witnessCount} signer and a change output` },
    },
    ready: {
      ...rule,
      shareDustPerUtxo: { value: shareDust, unit: 'DUST', source: `derived:max(estimator:wallets.largestFeeDust ${est.wallets.largestFeeDust}, estimator:reservoir.usedByWorstStretchDust ${est.reservoir.usedByWorstStretchDust} / ${n})` },
      dustPerDayPerUtxo: { value: ratePerUtxo, unit: 'DUST/day', source: `derived:smallest UTXO ${fromBaseUnits(smallest, 6)} NIGHT × estimator:parameters.dust.dustPerNightPerDay ${dustParams.dustPerNightPerDay}` },
      shareHours: { value: shareHours, unit: 'h', source: 'derived:shareDustPerUtxo / dustPerDayPerUtxo × 24' },
      capHours: { value: capHours, unit: 'h', source: `estimator:parameters.dust.timeToCapSeconds ${dustParams.timeToCapSeconds} / 3600` },
      readyHours,
    },
    timeline,
    warnings,
    cardanoParameters: {
      epoch: params.epoch,
      coinsPerUtxoByte: params.coinsPerUtxoByte.toString(),
      minFeeA: params.minFeeA.toString(),
      minFeeB: params.minFeeB.toString(),
      maxTxSize: params.maxTxSize,
      maxValSize: params.maxValSize,
      source: params.source,
    },
  };
}

/** ADA for display from a Sourced lovelace line. */
export const adaOf = (s: Sourced): string => fromBaseUnits(BigInt(s.value), 6);
