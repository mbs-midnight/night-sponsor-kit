// check: the findings and the verdict, from the facts alone. One line per fact,
// the verdict last. Exit 0 = READY, or GENERATING (one UTXO, no plan), 2 = a finding or still waiting.
// The registration and NIGHT verdicts follow check-dust-registration.mjs in
// midnightntwrk/servicedesk (Apache-2.0); see NOTICE.
import { dustAddressOf } from '../cardano/address.js';
import type { CnightUtxo } from '../cardano/registrations.js';
import { CAP_SPECK_PER_STAR, RATE_SPECK_PER_STAR_PER_S, cnightNonce, generatedNow, secondsTo } from '../midnight/dust.js';
import { NETWORKS, waitText } from '../networks.js';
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
  | 'GENERATING'
  | 'READY';

export interface CheckReport {
  lines: string[];
  verdict: Verdict;
  code: 0 | 2;
}

const ESCALATE_HOURS = 24;
const SHOWN = 10;
/** Clock slack when pairing a Midnight output's ctime with a Cardano block time, in seconds. */
const CTIME_SLACK_S = 60;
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

/**
 * What a split gives up, for SPLIT next. Re-creating cNIGHT for the same DUST address: each new
 * output starts at zero and the old ones decay at the rate the new ones grow (midnight-ledger
 * DustOutput::updated_value), so the total stays flat until the old DUST is spent or has decayed.
 */
export function splitCost(regs: { currentCapacity: bigint; generationRate: bigint; nightBalance: bigint }[], coins: number, heldStar: bigint, now: number): string {
  const generated = sum(regs.map((r) => r.currentCapacity));
  const uncounted = heldStar - sum(regs.map((r) => r.nightBalance));
  const more = uncounted > 0n ? ` The split also makes the ${night(uncounted)} Midnight doesn't count now generate, so the total also grows at that NIGHT's rate from the start.` : '';
  const rate = sum(regs.map((r) => r.generationRate));
  if (generated === 0n || rate === 0n) {
    return `Midnight has generated no DUST on the current cNIGHT, so the split gives nothing up: now is the best time to split.`;
  }
  const gone = now + Number(generated / rate);
  return `The best time to split is right after registering, while little DUST has been generated. The split re-creates the cNIGHT for the same DUST address: each new UTXO's DUST starts at zero, and the ${dust(generated)} already generated decays at the rate the new ones grow. The total stays flat until that DUST is spent or has decayed (by ${when(gone)}, ${hours((gone - now) / 3600)} from now), then grows again. That costs nothing for an idle key at its cap; a key below its cap, or one spending steadily, loses the growth it would have had, up to ${dust(generated)}. Until it runs out, that DUST is in ${uncounted > 0n ? 'the coins Midnight counts now' : coins === 1 ? 'one coin (one transaction in flight)' : `the current ${coins} coins`}; the new coins carry the concurrency once they have ramped.${more}`;
}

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
    if (last?.type === 'removed') return done('REGISTRATION FINDING', `nothing is registered now. The last registration, ${last.ref}, was removed on ${when(last.time)} in ${last.tx}, so no DUST is generated. A DApp page that still says "Registration Syncing" is showing the removed registration. If you did not remove it, stop and escalate (${RUNBOOKS.afterRegistration}, Diagnose 2); otherwise register once with \`night-sponsor-kit register\`, which re-creates your cNIGHT in the registration transaction so Midnight counts it (or in the cNgD DApp, which moves it too).`);
    if (facts.others.length) return done('REGISTRATION FINDING', `this key has no registration on Cardano ${facts.net}, only on ${facts.others.map((o) => o.net).join(' and ')}. A registration counts only on its own network: register once on ${facts.net}.`);
    return done('REGISTRATION FINDING', `this stake key has no registration on Cardano ${facts.net}, so no DUST is generated. Register once: \`night-sponsor-kit register ${facts.stake} --dust <your DUST address>${facts.net === 'mainnet' ? '' : ` --network ${facts.net}`}\` builds the transaction for your wallet, custodian or cardano-cli to sign, and re-creates your cNIGHT in it so Midnight counts it (or register in the cNgD DApp instead), then run check again.`);
  }
  if (facts.live.length > 1) {
    // Only the measured part (deregister-keep-design.md §8): cNIGHT created or moved while the key is duplicated
    // doesn't count (Preview, docs/e2e-preview.md §4). That counted cNIGHT keeps generating until spent is from
    // the node source only, and stays out of this message.
    const refs = facts.live.map((r) => `${r.tx}#${r.ix}`);
    return done('REGISTRATION FINDING', `${facts.live.length} live registrations for one stake key. Midnight treats the key as unregistered, and cNIGHT created or moved while the key has two or more live registrations doesn't count. Keep one and remove the rest in one transaction: \`night-sponsor-kit deregister ${facts.stake} --keep <one of ${refs.join(', ')}>${facts.net === 'mainnet' ? '' : ` --network ${facts.net}`}\`, which also re-creates your cNIGHT so Midnight counts it. ${NO_REREGISTER} The cNIGHT→DUST duplicate registrations runbook is the alternative: ${RUNBOOKS.duplicates}`);
  }
  const reg = facts.live[0];
  const regAge = ageH(reg.time);
  // Midnight counts the registration from when the key last had exactly one, which is later than the
  // registration itself if a duplicate was removed after it (measured on Preview, docs/e2e-preview.md).
  const windows = duplicateWindows(facts);
  const since = Math.max(reg.time, ...windows.map(([, b]) => b).filter(Number.isFinite));
  const sinceAge = ageH(since);
  const sinceWhat = since > reg.time ? `the key has had exactly one registration since ${when(since)} (${hours(sinceAge)} ago)` : `registered ${hours(regAge)} ago`;

  if (held === 0n) {
    return done('NIGHT FINDING', `registered once, but this stake key holds no cNIGHT${otherName ? ` under the asset name Midnight counts` : ''} on Cardano ${facts.net}, so there is nothing to generate DUST from. Send cNIGHT to an address with this stake key (addr…q…, not an enterprise addr…v… address).`);
  }

  if (!m) {
    return done('REGISTRATION ok', `registered once, ${hours(regAge)} ago, and the key holds cNIGHT. Run check again without --cardano-only to check Midnight.`, 0);
  }

  // ---- Layout: has the split happened? --------------------------------------
  const plan = facts.plan;
  const sizes = utxos.map((u) => u.star).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const maxSize = sizes[0];
  const minSize = sizes[sizes.length - 1];
  let layoutOk: boolean;
  if (plan) {
    const want = [...plan.sizesStar].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    const asPlanned = sizes.length === want.length && sizes.every((s, i) => (s > want[i] ? s - want[i] : want[i] - s) <= 1n);
    // `split` spreads any cNIGHT beyond the plan evenly over the plan's N outputs,
    // so N equal UTXOs (±1 STAR), none smaller than the plan's smallest, are the split's own layout.
    const spreadSurplus = !asPlanned && sizes.length === want.length && maxSize - minSize <= 1n && minSize >= want[want.length - 1] && held > plan.nightStar;
    layoutOk = asPlanned || spreadSurplus;
    lines.push(`LAYOUT ${utxos.length} cNIGHT UTXO(s); the plan has ${plan.utxoCount} of ${night(want[want.length - 1])}${want[0] !== want[want.length - 1] ? ` to ${night(want[0])}` : ''}: ${asPlanned ? 'matches' : spreadSurplus ? `matches, with the ${night(held - plan.nightStar)} beyond the plan spread evenly (${night(minSize)} each), as split does` : 'does not match'}`);
    if (held < plan.nightStar) lines.push(`LAYOUT note: the stake key holds ${night(held)}, less than the plan's ${night(plan.nightStar)}. Add cNIGHT before the split, or the split is refused.`);
  } else {
    layoutOk = utxos.length > 1;
    lines.push(`LAYOUT ${utxos.length} cNIGHT UTXO(s), ${night(minSize)} to ${night(maxSize)} (no --plan given, so nothing to compare with)`);
  }
  // One cNIGHT UTXO and no plan: if it was made after the registration (registered by `register`
  // with rotation, or the DApp), Midnight counts it, and the key needs a split only for more than
  // one transaction in flight. Let the counting below decide (WAIT, then GENERATING). A UTXO made
  // before the registration, or while there were two, never counts: it needs the split anyway.
  const single = !plan && utxos.length === 1 && utxos[0].time >= reg.time && !windows.some(([a, b]) => utxos[0].time >= a && utxos[0].time < b);
  // ---- Midnight picked it up? ----------------------------------------------
  const following = m.status.utxoTxHash === reg.tx && m.status.utxoOutputIndex === reg.ix;
  const pickedUp = m.status.registered && (following || !m.status.utxoTxHash);
  if (!pickedUp) {
    // No need to wait for Midnight to split: once the registration is in a Cardano block, Midnight applies it
    // before the split's UTXOs, which count from the split's block (preprod, key A, 2026-12-17; mainnet, Dec 2026).
    // Measured only for a plain registration, so not after a duplicate was removed (since > reg.time): WAIT there.
    const wrongDust = facts.expectDust !== undefined && facts.expectDust !== reg.dust;
    if (!layoutOk && !single && since === reg.time && sinceAge < ESCALATE_HOURS && !wrongDust) {
      return done('SPLIT next', `registered once, in a Cardano block ${hours(sinceAge)} ago; Midnight has not applied it yet (it takes ${waitText(net)}, so not before ${when(since + WAIT * 3600)}). The cNIGHT is in ${utxos.length} UTXO(s)${plan ? `, not the plan's ${plan.utxoCount} equal ones` : ''}. Split now, without waiting: \`night-sponsor-kit split ${facts.stake}${plan ? ' --plan <plan.json>' : ''} --allow-before-active\`. Midnight reads Cardano in order, so it applies the registration before the split's UTXOs, and they count from the split's block: measured on preprod (key A, 2026-12-17) and on mainnet (Dec 2026). ${splitCost(m.registrations.filter((r) => r.valid && r.dustAddress === m.status.dustAddress && m.status.registered), utxos.length, held, facts.now)} ${NO_REREGISTER}`);
    }
    const what = m.status.registered ? `Midnight still follows an older registration, ${m.status.utxoTxHash}#${m.status.utxoOutputIndex}` : 'Midnight has not picked it up yet';
    if (sinceAge < WAIT) return done('WAIT FINDING', `${sinceWhat} and ${what}. It takes ${waitText(net)}, so not before ${when(since + WAIT * 3600)}. ${NO_REREGISTER}`);
    if (sinceAge < ESCALATE_HOURS) return done('WAIT FINDING', `${sinceWhat} and ${what} (it takes ${waitText(net)}). Check again; escalate only after ${when(since + ESCALATE_HOURS * 3600)}. ${NO_REREGISTER}`);
    return done('ESCALATE FINDING', `${sinceWhat} and ${what}. Open a servicedesk issue with this output (${RUNBOOKS.afterRegistration}, Diagnose 1). ${NO_REREGISTER}`);
  }
  if (reg.dust && m.status.dustAddress && dustBech(reg.dust) !== m.status.dustAddress) {
    return done('ESCALATE FINDING', `the DUST address on Cardano (${dustBech(reg.dust)}) and on Midnight (${m.status.dustAddress}) differ. Open a servicedesk issue with this output. ${NO_REREGISTER}`);
  }
  if (facts.expectDust && facts.expectDust !== reg.dust) {
    return done('DUST ADDRESS FINDING', `DUST is generated for ${dustBech(reg.dust)}, not for the DUST address given (${dustBech(facts.expectDust)}). The DUST goes to the other address's wallet. See ${RUNBOOKS.afterRegistration}, Diagnose 3. ${NO_REREGISTER}`);
  }

  if (!layoutOk && !single) {
    return done('SPLIT next', `registered once and active on Midnight, and the cNIGHT is in ${utxos.length} UTXO(s)${plan ? `, not the plan's ${plan.utxoCount} equal ones` : ''}. Run \`night-sponsor-kit split ${facts.stake}${plan ? ' --plan <plan.json>' : ''}\` soon. ${splitCost(m.registrations.filter((r) => r.valid && r.dustAddress === m.status.dustAddress), utxos.length, held, facts.now)} ${NO_REREGISTER}`);
  }
  if (!plan && maxSize - minSize > 0n) {
    const spread = Number(((maxSize - minSize) * 10_000n) / maxSize) / 100;
    if (spread > 1) lines.push(`LAYOUT note: the UTXOs are not equal (${night(minSize)} to ${night(maxSize)}, ${spread}% apart). The wallet spends the smallest DUST coin first, so the smallest UTXO runs dry first.`);
  }

  // ---- Counted on Midnight? -------------------------------------------------
  const beforeReg = utxos.filter((u) => u.time < reg.time);
  const inDup = utxos.filter((u) => windows.some(([a, b]) => u.time >= a && u.time < b));
  const never = [...new Set([...beforeReg, ...inDup])];
  if (never.length) {
    return done('NIGHT FINDING', `${never.length} of ${utxos.length} cNIGHT UTXO(s) (${night(sum(never.map((u) => u.star)))}) were created ${beforeReg.length ? 'before the registration' : ''}${beforeReg.length && inDup.length ? ' or ' : ''}${inDup.length ? 'while the key had two live registrations' : ''}, and Midnight never counts those. Move that cNIGHT again, in a transaction of its own, to an address with this stake key (run split again). ${NO_REREGISTER}`);
  }

  const counted = m.registrations.filter((r) => r.valid && r.dustAddress === m.status.dustAddress);
  const generatingAgg = sum(counted.map((r) => r.nightBalance));
  const all = [...utxos, ...sharedUtxos];
  // Until Midnight sees a spend, the spent UTXO's output still shows as generating (measured on Preview),
  // so an output counts only if it pairs with a cNIGHT UTXO held now. By reference: the output's
  // backingNight is the nonce of its Cardano txid#index (cnightNonce). If the indexer gives no
  // backingNight, fall back to one-to-one by value, created no earlier than the UTXO, and say so.
  const perGenAll = m.perUtxo?.outputs.filter((o) => o.dtime === null);
  let perGen: typeof perGenAll;
  let pairedBy: 'reference' | 'amount' | undefined;
  if (perGenAll) {
    if (perGenAll.every((o) => o.backingNight)) {
      pairedBy = 'reference';
      const held = new Set(all.map((u) => cnightNonce(u.ref)));
      perGen = perGenAll.filter((o) => held.has(o.backingNight!));
    } else {
      pairedBy = 'amount';
      const free = [...all];
      perGen = perGenAll.filter((o) => {
        const i = free.findIndex((u) => u.star === o.value && o.ctime >= u.time - CTIME_SLACK_S);
        if (i < 0) return false;
        free.splice(i, 1);
        return true;
      });
      lines.push(`MIDNIGHT note: the indexer gave no backingNight, so generating outputs were paired with cNIGHT UTXOs by amount and creation time, not by reference (txid#index).`);
    }
  }
  const stale = perGenAll ? perGenAll.length - perGen!.length : 0;
  if (stale) lines.push(`MIDNIGHT note: ${stale} generating output(s) (${night(sum(perGenAll!.filter((o) => !perGen!.includes(o)).map((o) => o.value)))}) back no cNIGHT UTXO the key holds now: Midnight has not seen ${stale === 1 ? 'its' : 'their'} spend yet.`);
  const generating = perGen ? sum(perGen.map((o) => o.value)) : generatingAgg;
  const allTotal = sum(all.map((u) => u.star));
  const allRecent = sum(all.filter(isRecent).map((u) => u.star));
  const allOld = sum(all.filter((u) => u.time < facts.now - ESCALATE_HOURS * 3600).map((u) => u.star));
  const late = allTotal - allRecent;
  const newest = Math.max(...utxos.map((u) => u.time));
  if (generating === 0n && late === 0n) {
    return done('WAIT FINDING', `the ${utxos.length} cNIGHT UTXO(s) arrived in the last ${WAIT} hours, and Midnight does not count them yet. Midnight sees them ${waitText(net)} after their block, so not before ${when(newest + WAIT * 3600)}; their DUST counts from that block. ${NO_REREGISTER}`);
  }
  if (generating < allOld) {
    return done('NIGHT FINDING', `Midnight counts ${generating ? `only ${night(generating)}` : 'no NIGHT'} for this DUST address, although ${night(allOld)} has been held for more than ${ESCALATE_HOURS} hours. Midnight never counts a cNIGHT UTXO created in a transaction that changed the registration, so that cNIGHT has to move again (run split again). If that does not explain it, escalate (${RUNBOOKS.afterRegistration}, Root cause 5). ${NO_REREGISTER}`);
  }
  if (generating < late) {
    return done('WAIT FINDING', `Midnight counts ${generating ? `only ${night(generating)}` : 'none'} of the ${night(late)} held for more than ${WAIT} hours, which is later than the minimum (${waitText(net)}). Check again; escalate only after ${when(newest + ESCALATE_HOURS * 3600)}. ${NO_REREGISTER}`);
  }
  if (generating < allTotal) {
    return done('WAIT FINDING', `Midnight counts ${night(generating)} of ${night(allTotal)}; the ${night(allRecent)} received in the last ${WAIT} hours is not counted yet. Midnight sees it ${waitText(net)} after its block, so not before ${when(newest + WAIT * 3600)}; its DUST counts from that block. ${NO_REREGISTER}`);
  }

  // One DUST coin per cNIGHT UTXO: the subscription shows it directly.
  if (perGen) {
    const mine = perGen.map((o) => o.value).sort((a, b) => (a < b ? 1 : -1));
    const theirs = all.map((u) => u.star).sort((a, b) => (a < b ? 1 : -1));
    const same = mine.length === theirs.length && mine.every((v, i) => v === theirs[i]);
    const how = pairedBy === 'reference' ? 'by reference (txid#index)' : 'by amount and creation time';
    lines.push(same
      ? `MIDNIGHT one generating output per cNIGHT UTXO: ${mine.length} outputs match the ${theirs.length} UTXOs one to one, ${how}, so each backs its own DUST coin.`
      : `MIDNIGHT note: ${mine.length} generating output(s) for ${theirs.length} cNIGHT UTXO(s); they do not match one to one (paired ${how}).`);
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
  if (single) {
    return done('GENERATING', `registered once, and Midnight counts the ${night(held)} in this key's one cNIGHT UTXO, so DUST is generating (full cap ${toCap ? `by ${when(facts.now + toCap)}` : 'reached'}). One cNIGHT UTXO backs one DUST coin, so the wallet can have one transaction in flight at a time. Split only if you need more than one transaction in flight: run \`night-sponsor-kit plan\`, then \`night-sponsor-kit split ${facts.stake} --plan <plan.json>\`. ${walletNote} ${NO_REREGISTER}`, 0);
  }
  if (remaining > 0) {
    return done('RAMPING', `every UTXO is counted and generating. ${why}; expect READY at ${when(facts.now + remaining)} (${hours(remaining / 3600)})${estimate ? ', estimated from the indexer\'s totals' : ''}. ${NO_REREGISTER}`);
  }
  return done('READY', `registered once, ${utxos.length} UTXO(s) counted, and ${readyBy === 'share' ? 'each holds its share of the worst stretch' : 'each is at full cap'} (${why}). ${walletNote}`, 0);
}

