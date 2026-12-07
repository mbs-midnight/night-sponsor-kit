// check: the findings and the verdict, from the facts alone. One line per fact,
// the verdict last. Exit 0 = READY, 2 = a finding or still waiting.
// The registration and NIGHT verdicts follow check-dust-registration.mjs in
// midnightntwrk/servicedesk (Apache-2.0); see NOTICE.
import { dustAddressOf } from '../cardano/address.js';
import type { CnightUtxo } from '../cardano/registrations.js';
import { CAP_SPECK_PER_STAR, RATE_SPECK_PER_STAR_PER_S, generatedNow, secondsTo } from '../midnight/dust.js';
import { NETWORKS } from '../networks.js';
import { SPECK_PER_DUST, fromBaseUnits } from '../units.js';
import type { CheckFacts } from './facts.js';

export type Verdict =
  | 'REGISTRATION FINDING'
  | 'REGISTRATION ok'
  | 'WAIT FINDING'
  | 'ESCALATE FINDING'
  | 'DUST ADDRESS FINDING'
  | 'NIGHT FINDING'
  | 'SPLIT next'
  | 'RAMPING'
  | 'READY';

export interface CheckReport {
  lines: string[];
  verdict: Verdict;
  code: 0 | 2;
}

const ESCALATE_HOURS = 24;
const SHOWN = 10;
export const RUNBOOKS = {
  afterRegistration: 'https://github.com/midnightntwrk/servicedesk/blob/main/runbooks/cnight-dust-after-registration-runbook/cnight-dust-after-registration-runbook.md',
  duplicates: 'https://github.com/midnightntwrk/servicedesk/blob/main/runbooks/cnight-dust-duplicate-registration-runbook/cnight-dust-duplicate-registration-runbook.md',
};
const NO_REREGISTER = 'Do not register again.';

const night = (star: bigint): string => `${fromBaseUnits(star, 6)} NIGHT`;
/** DUST to 6 decimals (rounded down); amounts below that show as "<0.000001". */
export function dust(speck: bigint): string {
  const micro = speck / (SPECK_PER_DUST / 1_000_000n);
  if (micro === 0n && speck > 0n) return '<0.000001 DUST';
  return `${fromBaseUnits(micro, 6)} DUST`;
}
const when = (secs: number): string => new Date(secs * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const hours = (h: number): string => (h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`);
const sum = (xs: bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);
const dustToSpeck = (d: number): bigint => BigInt(Math.ceil(d * 1e6)) * (SPECK_PER_DUST / 1_000_000n);

/** Time ranges (Unix seconds) in which the key had two or more live registrations, from its history. */
export function duplicateWindows(facts: CheckFacts): [number, number][] {
  const events = facts.history?.events ?? [];
  // Live count at the start of the history window: today's count minus what the window added.
  let count = facts.live.length - events.reduce((n, e) => n + (e.type === 'registered' ? 1 : -1), 0);
  const out: [number, number][] = [];
  let start: number | undefined = count >= 2 ? 0 : undefined;
  for (const e of events) {
    count += e.type === 'registered' ? 1 : -1;
    if (count >= 2 && start === undefined) start = e.time;
    if (count < 2 && start !== undefined) {
      out.push([start, e.time]);
      start = undefined;
    }
  }
  if (start !== undefined) out.push([start, Number.POSITIVE_INFINITY]);
  return out;
}

export function report(facts: CheckFacts): CheckReport {
  const net = NETWORKS[facts.net];
  const WAIT = net.waitHours;
  const lines: string[] = [];
  const ageH = (t: number): number => (facts.now - t) / 3600;
  const dustBech = (payload: string | undefined): string => (payload ? dustAddressOf(net, payload) : 'none');
  const done = (verdict: Verdict, text: string, code: 0 | 2 = 2): CheckReport => {
    lines.push(`${verdict}: ${text}`);
    return { lines, verdict, code };
  };

  // ---- Facts --------------------------------------------------------------
  lines.push(`CARDANO ${facts.live.length} live registration(s) for this stake key at the ${facts.net} mapping validator`);
  for (const r of facts.live) lines.push(`CARDANO ${when(r.time)}  ${r.tx}#${r.ix}  ${hours(ageH(r.time))} ago  DUST address ${dustBech(r.dust)}`);
  if (facts.history) {
    const ev = facts.history.events;
    if (ev.length > SHOWN) lines.push(`HISTORY ${ev.length - SHOWN} earlier event(s) not shown`);
    for (const e of ev.slice(-SHOWN)) lines.push(`HISTORY ${when(e.time)}  ${e.type === 'registered' ? `registered  ${e.ref}` : `removed     ${e.ref}, in ${e.tx}`}`);
    if (ev.length === 0) lines.push(`HISTORY no registration made or removed in the ${facts.history.read} newest transaction(s) of this stake key`);
  }
  const utxos = facts.utxos.filter((u) => u.star > 0n);
  const held = sum(utxos.map((u) => u.star));
  const recentCut = facts.now - WAIT * 3600;
  const isRecent = (u: CnightUtxo): boolean => u.time > recentCut;
  lines.push(`NIGHT ${night(held)} (cNIGHT) in ${utxos.length} UTXO(s) at this stake key${utxos.some(isRecent) ? `, ${night(sum(utxos.filter(isRecent).map((u) => u.star)))} of it received in the last ${WAIT} hours` : ''}`);
  for (const u of utxos.slice(0, SHOWN * 2)) lines.push(`NIGHT ${when(u.time)}  ${u.ref}  ${night(u.star)}`);
  if (utxos.length > SHOWN * 2) lines.push(`NIGHT ${utxos.length - SHOWN * 2} more UTXO(s) not shown`);
  const otherName = sum(facts.utxos.map((u) => u.otherNameStar));
  if (otherName > 0n) {
    lines.push(`NIGHT note: this stake key also holds ${fromBaseUnits(otherName, 6)} of a token under the cNIGHT policy with another asset name. Midnight ${facts.net} counts only the asset named "${Buffer.from(net.cnightAssetName, 'hex').toString('utf8')}", so it generates no DUST.`);
  }
  const sharedUtxos = (facts.shared?.utxos ?? []).filter((u) => u.star > 0n);
  if (facts.shared?.stakes.length) {
    lines.push(`SHARED ${facts.shared.stakes.length} other stake key(s) that Midnight counts for this DUST address hold ${night(sum(sharedUtxos.map((u) => u.star)))} (cNIGHT). Midnight counts NIGHT per DUST address, so its figures include theirs.`);
  }
  for (const o of facts.others) lines.push(`OTHER NETWORK ${o.count} live registration(s) for the same key on Cardano ${o.net}`);

  const m = facts.midnight;
  if (m) {
    lines.push(`MIDNIGHT ${m.status.registered ? 'registered' : 'not registered'}${m.status.utxoTxHash ? `, following ${m.status.utxoTxHash}#${m.status.utxoOutputIndex}` : ''}${m.status.dustAddress ? `, DUST address ${m.status.dustAddress}` : ''}`);
    for (const r of m.registrations) {
      lines.push(`MIDNIGHT ${r.valid ? 'valid' : 'NOT valid'}: ${night(r.nightBalance)} generating ${dust(r.generationRate * 3600n)} per hour for ${r.dustAddress}; ${dust(r.currentCapacity)} of a ${dust(r.maxCapacity)} cap generated (the indexer's figure, before fees)`);
    }
    if (m.perUtxo) {
      const gen = m.perUtxo.outputs.filter((o) => o.dtime === null);
      lines.push(`MIDNIGHT per UTXO (subscription at block ${m.perUtxo.atBlock}): ${gen.length} generating output(s)${gen.length ? `: ${gen.slice(0, SHOWN).map((o) => night(o.value)).join(', ')}${gen.length > SHOWN ? ', …' : ''}` : ''}${m.perUtxo.outputs.length > gen.length ? `; ${m.perUtxo.outputs.length - gen.length} decaying (backing NIGHT spent)` : ''}`);
    } else if (m.perUtxoError) {
      lines.push(`MIDNIGHT per UTXO not available (${m.perUtxoError}); using the indexer's totals`);
    }
  } else if (facts.midnightSkipped) {
    lines.push('MIDNIGHT not checked (--cardano-only)');
  }

  // ---- Registration ---------------------------------------------------------
  if (facts.live.length === 0) {
    const last = facts.history?.events.at(-1);
    if (last?.type === 'removed') return done('REGISTRATION FINDING', `nothing is registered now. The last registration, ${last.ref}, was removed on ${when(last.time)} in ${last.tx}, so no DUST is generated. A DApp page that still says "Registration Syncing" is showing the removed registration. If you did not remove it, stop and escalate (${RUNBOOKS.afterRegistration}, Diagnose 2); otherwise register once in the cNgD DApp.`);
    if (facts.others.length) return done('REGISTRATION FINDING', `this key has no registration on Cardano ${facts.net}, only on ${facts.others.map((o) => o.net).join(' and ')}. A registration counts only on its own network: register once on ${facts.net}.`);
    return done('REGISTRATION FINDING', `this stake key has no registration on Cardano ${facts.net}, so no DUST is generated. Register once in the cNgD DApp, then run check again.`);
  }
  if (facts.live.length > 1) {
    return done('REGISTRATION FINDING', `${facts.live.length} live registrations for one stake key. Midnight treats the key as unregistered, so no DUST is generated from any of them. ${NO_REREGISTER} Follow the cNIGHT→DUST duplicate registrations runbook: ${RUNBOOKS.duplicates}`);
  }
  const reg = facts.live[0];
  const regAge = ageH(reg.time);

  if (held === 0n) {
    return done('NIGHT FINDING', `registered once, but this stake key holds no cNIGHT${otherName ? ` under the asset name Midnight counts` : ''} on Cardano ${facts.net}, so there is nothing to generate DUST from. Send cNIGHT to an address with this stake key (addr…q…, not an enterprise addr…v… address).`);
  }

  if (!m) {
    return done('REGISTRATION ok', `registered once, ${hours(regAge)} ago, and the key holds cNIGHT. Run check again without --cardano-only to check Midnight.`, 0);
  }

  // ---- Midnight picked it up? ----------------------------------------------
  const following = m.status.utxoTxHash === reg.tx && m.status.utxoOutputIndex === reg.ix;
  const pickedUp = m.status.registered && (following || !m.status.utxoTxHash);
  if (!pickedUp) {
    const what = m.status.registered ? `Midnight still follows an older registration, ${m.status.utxoTxHash}#${m.status.utxoOutputIndex}` : 'Midnight has not picked it up yet';
    if (regAge < WAIT) return done('WAIT FINDING', `registered ${hours(regAge)} ago and ${what}. It takes about ${WAIT} hours, so expect it after ${when(reg.time + WAIT * 3600)}. ${NO_REREGISTER}`);
    if (regAge < ESCALATE_HOURS) return done('WAIT FINDING', `registered ${hours(regAge)} ago and ${what}, which is later than usual. Check again after ${when(reg.time + ESCALATE_HOURS * 3600)}. ${NO_REREGISTER}`);
    return done('ESCALATE FINDING', `registered ${hours(regAge)} ago and ${what}. Open a servicedesk issue with this output (${RUNBOOKS.afterRegistration}, Diagnose 1). ${NO_REREGISTER}`);
  }
  if (reg.dust && m.status.dustAddress && dustBech(reg.dust) !== m.status.dustAddress) {
    return done('ESCALATE FINDING', `the DUST address on Cardano (${dustBech(reg.dust)}) and on Midnight (${m.status.dustAddress}) differ. Open a servicedesk issue with this output. ${NO_REREGISTER}`);
  }
  if (facts.expectDust && facts.expectDust !== reg.dust) {
    return done('DUST ADDRESS FINDING', `DUST is generated for ${dustBech(reg.dust)}, not for the DUST address given (${dustBech(facts.expectDust)}). The DUST goes to the other address's wallet. See ${RUNBOOKS.afterRegistration}, Diagnose 3. ${NO_REREGISTER}`);
  }

  // ---- Layout: has the split happened? --------------------------------------
  const plan = facts.plan;
  const sizes = utxos.map((u) => u.star).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const maxSize = sizes[0];
  const minSize = sizes[sizes.length - 1];
  let layoutOk: boolean;
  if (plan) {
    const want = [...plan.sizesStar].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    layoutOk = sizes.length === want.length && sizes.every((s, i) => (s > want[i] ? s - want[i] : want[i] - s) <= 1n);
    lines.push(`LAYOUT ${utxos.length} cNIGHT UTXO(s); the plan has ${plan.utxoCount} of ${night(want[want.length - 1])}${want[0] !== want[want.length - 1] ? ` to ${night(want[0])}` : ''}: ${layoutOk ? 'matches' : 'does not match'}`);
    if (held < plan.nightStar) lines.push(`LAYOUT note: the stake key holds ${night(held)}, less than the plan's ${night(plan.nightStar)}. Add cNIGHT before the split, or the split is refused.`);
  } else {
    layoutOk = utxos.length > 1;
    lines.push(`LAYOUT ${utxos.length} cNIGHT UTXO(s), ${night(minSize)} to ${night(maxSize)} (no --plan given, so nothing to compare with)`);
  }
  if (!layoutOk) {
    return done('SPLIT next', `registered once and active on Midnight, and the cNIGHT is in ${utxos.length} UTXO(s)${plan ? `, not the plan's ${plan.utxoCount} equal ones` : ''}. Run \`night-sponsor-kit split ${facts.stake}${plan ? ' --plan <plan.json>' : ''}\` soon: DUST already generated on the current UTXO(s) starts decaying once the split spends them, and the new UTXOs start from zero. ${NO_REREGISTER}`);
  }
  if (!plan && maxSize - minSize > 0n) {
    const spread = Number(((maxSize - minSize) * 10_000n) / maxSize) / 100;
    if (spread > 1) lines.push(`LAYOUT note: the UTXOs are not equal (${night(minSize)} to ${night(maxSize)}, ${spread}% apart). The wallet spends the smallest DUST coin first, so the smallest UTXO runs dry first.`);
  }

  // ---- Counted on Midnight? -------------------------------------------------
  const beforeReg = utxos.filter((u) => u.time < reg.time);
  const windows = duplicateWindows(facts);
  const inDup = utxos.filter((u) => windows.some(([a, b]) => u.time >= a && u.time < b));
  const never = [...new Set([...beforeReg, ...inDup])];
  if (never.length) {
    return done('NIGHT FINDING', `${never.length} of ${utxos.length} cNIGHT UTXO(s) (${night(sum(never.map((u) => u.star)))}) were created ${beforeReg.length ? 'before the registration' : ''}${beforeReg.length && inDup.length ? ' or ' : ''}${inDup.length ? 'while the key had two live registrations' : ''}, and Midnight never counts those. Move that cNIGHT again, in a transaction of its own, to an address with this stake key (run split again). ${NO_REREGISTER}`);
  }

  const counted = m.registrations.filter((r) => r.valid && r.dustAddress === m.status.dustAddress);
  const generatingAgg = sum(counted.map((r) => r.nightBalance));
  const perGen = m.perUtxo?.outputs.filter((o) => o.dtime === null);
  const generating = perGen ? sum(perGen.map((o) => o.value)) : generatingAgg;
  const all = [...utxos, ...sharedUtxos];
  const allTotal = sum(all.map((u) => u.star));
  const allRecent = sum(all.filter(isRecent).map((u) => u.star));
  const allOld = sum(all.filter((u) => u.time < facts.now - ESCALATE_HOURS * 3600).map((u) => u.star));
  const late = allTotal - allRecent;
  const newest = Math.max(...utxos.map((u) => u.time));
  if (generating === 0n && late === 0n) {
    return done('WAIT FINDING', `the ${utxos.length} cNIGHT UTXO(s) arrived in the last ${WAIT} hours, and Midnight does not count them yet. Expect them after ${when(newest + WAIT * 3600)}. ${NO_REREGISTER}`);
  }
  if (generating < allOld) {
    return done('NIGHT FINDING', `Midnight counts ${generating ? `only ${night(generating)}` : 'no NIGHT'} for this DUST address, although ${night(allOld)} has been held for more than ${ESCALATE_HOURS} hours. Midnight never counts a cNIGHT UTXO created in a transaction that changed the registration, so that cNIGHT has to move again (run split again). If that does not explain it, escalate (${RUNBOOKS.afterRegistration}, Root cause 5). ${NO_REREGISTER}`);
  }
  if (generating < late) {
    return done('WAIT FINDING', `Midnight counts ${generating ? `only ${night(generating)}` : 'none'} of the ${night(late)} held for more than ${WAIT} hours, which is later than usual. Check again after ${when(newest + ESCALATE_HOURS * 3600)}. ${NO_REREGISTER}`);
  }
  if (generating < allTotal) {
    return done('WAIT FINDING', `Midnight counts ${night(generating)} of ${night(allTotal)}; the ${night(allRecent)} received in the last ${WAIT} hours is not counted yet. Expect it after ${when(newest + WAIT * 3600)}. ${NO_REREGISTER}`);
  }

  // One DUST coin per cNIGHT UTXO: the subscription shows it directly.
  if (perGen) {
    const mine = perGen.map((o) => o.value).sort((a, b) => (a < b ? 1 : -1));
    const theirs = all.map((u) => u.star).sort((a, b) => (a < b ? 1 : -1));
    const same = mine.length === theirs.length && mine.every((v, i) => v === theirs[i]);
    lines.push(same
      ? `MIDNIGHT one generating output per cNIGHT UTXO: ${mine.length} outputs match the ${theirs.length} UTXOs one to one, so each backs its own DUST coin.`
      : `MIDNIGHT note: ${mine.length} generating output(s) for ${theirs.length} cNIGHT UTXO(s); they do not match one to one.`);
  }

  // ---- Rate vs plan ---------------------------------------------------------
  const rate = sum(counted.map((r) => r.generationRate));
  const expectedStar = (plan ? plan.nightStar : held) + sum(sharedUtxos.map((u) => u.star));
  const expectedRate = expectedStar * RATE_SPECK_PER_STAR_PER_S;
  const ratio = expectedRate ? Number((rate * 10_000n) / expectedRate) / 100 : 0;
  lines.push(`RATE Midnight generates ${dust(rate * 3600n)} per hour for this DUST address; ${plan ? 'the plan' : 'the cNIGHT held'} implies ${dust(expectedRate * 3600n)} per hour (${ratio}%)`);
  if (m.status.nightBalance < generatingAgg) {
    lines.push(`DAPP note: the cNgD DApp's Generation Rate shows ${dust(m.status.generationRate * 3600n)} per hour, because it reads only the newest generating UTXO (${night(m.status.nightBalance)}). The totals above are the full figures.`);
  }

  // ---- Ready ----------------------------------------------------------------
  const readyBy = plan?.readyBy ?? 'cap';
  const shareSpeck = plan ? dustToSpeck(plan.shareDust) : undefined;
  interface Unit { value: bigint; now: bigint }
  let unitsNow: Unit[];
  let estimate = false;
  if (perGen) {
    unitsNow = perGen.map((o) => ({ value: o.value, now: generatedNow(o.value, o.initialValue, o.ctime, facts.now) }));
  } else {
    // Totals only: share the generated DUST out in proportion to each UTXO's NIGHT.
    estimate = true;
    const capTotal = sum(counted.map((r) => r.currentCapacity));
    unitsNow = all.map((u) => ({ value: u.star, now: allTotal ? (capTotal * u.star) / allTotal : 0n }));
  }
  const capOf = (u: Unit): bigint => u.value * CAP_SPECK_PER_STAR;
  const shareOf = (u: Unit): bigint => (shareSpeck !== undefined && shareSpeck < capOf(u) ? shareSpeck : capOf(u));
  const toShare = Math.max(...unitsNow.map((u) => secondsTo(shareOf(u), u.now, u.value)));
  const toCap = Math.max(...unitsNow.map((u) => secondsTo(capOf(u), u.now, u.value)));
  const lowest = unitsNow.reduce((a, b) => (b.now * a.value < a.now * b.value ? b : a));
  lines.push(`DUST lowest UTXO: ${dust(lowest.now)} of its ${dust(capOf(lowest))} cap${estimate ? ' (estimated from the indexer\'s totals, in proportion to NIGHT)' : ''}`);
  if (shareSpeck !== undefined) lines.push(`DUST share of the worst stretch (${dust(shareSpeck)} per UTXO): ${toShare ? `every UTXO reaches it by ${when(facts.now + toShare)} (${hours(toShare / 3600)})` : 'every UTXO holds it'}`);
  lines.push(`DUST full cap: ${toCap ? `every UTXO reaches it by ${when(facts.now + toCap)} (${hours(toCap / 3600)})` : 'every UTXO is at cap'}`);
  const why = plan ? `READY is ${readyBy === 'share' ? 'the share of the worst stretch' : 'full cap'} because the plan was sized by "${plan.sizedBy}"` : 'READY is full cap because no --plan was given';
  const remaining = readyBy === 'share' ? toShare : toCap;
  const walletNote = 'Midnight is generating; a wallet shows the DUST only on wallet SDK 2.x with an indexer on 4.4.101 or later.';
  if (remaining > 0) {
    return done('RAMPING', `every UTXO is counted and generating. ${why}; expect READY at ${when(facts.now + remaining)} (${hours(remaining / 3600)})${estimate ? ', estimated from the indexer\'s totals' : ''}. ${NO_REREGISTER}`);
  }
  return done('READY', `registered once, ${utxos.length} UTXO(s) counted, and ${readyBy === 'share' ? 'each holds its share of the worst stretch' : 'each is at full cap'} (${why}). ${walletNote}`, 0);
}

