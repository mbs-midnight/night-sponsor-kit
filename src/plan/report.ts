// plan: the printed explanation. Every figure is followed by where it came from.
import type { Plan, Sourced } from './model.js';
import { duration, fromBaseUnits } from '../units.js';
import { NETWORK_KEYS, NETWORKS, waitText, type NetworkKey } from '../networks.js';

const A = (s: Sourced): string => `${fromBaseUnits(BigInt(s.value), 6)} ADA`;
const N = (star: string): string => `${fromBaseUnits(BigInt(star), 6)} NIGHT`;
const from = (source: string): string => `      from ${source}`;

export function planReport(plan: Plan): string[] {
  const out: string[] = [];
  const e = plan.estimator;
  const l = plan.layout;
  const a = plan.ada;
  const r = plan.ready;
  const push = (...lines: string[]): void => void out.push(...lines);

  push(
    `PLAN for one sponsor on Cardano ${plan.network}`,
    `  NIGHT Estimator model ${e.modelVersion}${e.commit ? `, commit ${e.commit}` : ''}, API version ${e.apiVersion}; fees and DUST parameters as of ${e.parametersAsOf.network} block ${e.parametersAsOf.block} (${e.parametersAsOf.date}, ${e.parametersAsOf.ledger})`,
    `  ${e.pageUrl}`,
  );
  for (const note of e.notes) push(`  estimator note: ${note}`);
  const estWarnings = plan.warnings.filter((w) => w.code.startsWith('estimator.'));
  if (estWarnings.length) {
    push('', 'ESTIMATOR WARNINGS');
    for (const w of estWarnings) push(`  ${w.message}`);
  }

  const sizes = l.utxoSizesStar.value;
  const equal = l.smallestUtxoStar === l.largestUtxoStar;
  push(
    '',
    'LAYOUT: one stake key, one registration, one DUST address',
    `  NIGHT to hold        ${N(l.nightToHold.value)}`,
    from(l.nightToHold.source),
    `  UTXOs                ${l.utxoCount.value}`,
    from(l.utxoCount.source),
    `  UTXO size            ${equal ? `${N(l.largestUtxoStar)} each` : `${N(l.largestUtxoStar)} (${sizes.filter((s) => s === l.largestUtxoStar).length}) and ${N(l.smallestUtxoStar)} (${sizes.filter((s) => s === l.smallestUtxoStar).length}), 1 STAR apart`}`,
    from(l.utxoSizesStar.source),
    `  Why one stake key    ${l.walletCountIgnored.why}`,
    '',
    `ADA (Cardano protocol parameters of epoch ${plan.cardanoParameters.epoch})`,
    `  Registration lock            ${A(a.registrationLock)}`,
    `      the cNgD DApp locks ${A(a.registrationLockDApp)} (${a.registrationLockDApp.source.replace(/^constant:/, '')});`,
    `      the ledger minimum for that output is ${A(a.registrationLockComputedMinimum)}`,
    from(a.registrationLockComputedMinimum.source.replace(/^derived:/, '')),
    `  Registration fee allowance   ${A(a.registrationFeeAllowance)}  (an allowance, not a computation)`,
    from(a.registrationFeeAllowance.source.replace(/^allowance:/, '')),
    `  cNIGHT UTXOs                 ${l.utxoCount.value} × ${A(a.minAdaPerCnightUtxo)} = ${A(a.cnightUtxosTotal)}`,
    from(a.minAdaPerCnightUtxo.source.replace(/^derived:/, '')),
    `  Split fee (estimate)         ${A(a.splitFee)}`,
    from(a.splitFee.source.replace(/^derived:/, '')),
    `  Change output                ${A(a.changeMinAda)}`,
    from(a.changeMinAda.source.replace(/^derived:/, '')),
    `  Have at the stake key before you start: ${A(a.total)}`,
    `  Locked while the sponsor runs:          ${A(a.lockedWhileRunning)} (returned when you stop and consolidate)`,
    `  One split transaction carries up to ${plan.limits.maxOutputsPerSplit.value} cNIGHT outputs of this size.`,
    '',
    'READY',
    `  Share of the worst stretch   ${+r.shareDustPerUtxo.value.toFixed(4)} DUST per UTXO, ${duration(r.shareHours.value)} after the split's block (and not before the split is active)`,
    from(r.shareDustPerUtxo.source.replace(/^derived:/, '')),
    `  Generation per UTXO          ${+r.dustPerDayPerUtxo.value.toFixed(4)} DUST/day`,
    from(r.dustPerDayPerUtxo.source.replace(/^derived:/, '')),
    `  Full cap                     ${duration(r.capHours.value)} after the split's block`,
    from(r.capHours.source),
    `  READY is ${r.readyBy === 'share' ? 'the share of the worst stretch' : 'full cap'}, because the estimator's binding constraint is "${e.sizedBy}". ${r.why}`,
    '',
    timelineHeader(plan.network),
  );
  for (const s of plan.timeline) {
    push(`  ${s.step}. ${s.earliest}  ${s.name}${s.addsHours ? ` (+${duration(s.addsHours)})` : ' (your action)'}${s.ready ? '  <- READY' : ''}`, `        done when ${s.endsWhen}`);
  }
  const notes = plan.warnings.filter((w) => !w.code.startsWith('estimator.'));
  push('', 'BEFORE YOU START');
  for (const w of notes) push(`  - ${w.message}`);
  return out;
}

/** The timeline's heading, with the network's wait for Midnight where the plan names a known network. */
function timelineHeader(network: string): string {
  const wait = (NETWORK_KEYS as readonly string[]).includes(network) ? `: ${waitText(NETWORKS[network as NetworkKey])}` : '';
  return `TIMELINE (UTC, earliest; each wait for Midnight is a minimum${wait}, not an estimate)`;
}
