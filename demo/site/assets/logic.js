// Pure functions behind the screens: what each card, badge and replay frame says. No DOM; tested in test/demo-site.test.ts.

export const SPECK_PER_DUST = 1e15;
export const STAR_PER_NIGHT = 1e6;

/** A SPECK or STAR decimal string as a plain number of DUST or NIGHT. */
export const dust = (speck) => Number(BigInt(speck)) / SPECK_PER_DUST;
export const night = (star) => Number(BigInt(star)) / STAR_PER_NIGHT;

/** 2,310 / 354.1 / 4.555: grouped, with at most `dp` decimals and no trailing zeros. */
export function fmt(n, dp = 0) {
  return n.toLocaleString('en-US', { maximumFractionDigits: dp, minimumFractionDigits: 0 });
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "25 December" (UTC). */
export const day = (unix) => { const d = new Date(unix * 1000); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
/** "14:02 UTC". */
export const hhmm = (unix) => `${new Date(unix * 1000).toISOString().slice(11, 16)} UTC`;

/** The badge for what check saw: plain words only. */
export function badge(card) {
  switch (card.verdict) {
    case 'REGISTRATION FINDING': return card.registrations === 0 ? { label: 'Not started', tone: 'gray' } : { label: 'Needs fixing', tone: 'red' };
    case 'GENERATING': case 'READY': return { label: 'Working', tone: 'teal' };
    case 'RAMPING': return { label: 'Building up', tone: 'indigo' };
    case 'WAIT FINDING': return { label: 'Waiting for Midnight', tone: 'gray' };
    case 'SPLIT next': return { label: 'Not finished', tone: 'gray' };
    default: return { label: 'Needs fixing', tone: 'red' };
  }
}

const TITLES = { 'not-started': 'Not set up', 'registered-twice': 'Registered twice', 'working-one': 'Working, one part', 'building-up': 'Building up, ten parts', ready: 'Ready, ten parts' };
const PENDING_BADGE = { 'not-started': { label: 'Not started', tone: 'gray' }, 'registered-twice': { label: 'Needs fixing', tone: 'red' } };
const PENDING_SAY = {
  'not-started': 'A wallet that holds NIGHT but has never been registered, so it makes no DUST.',
  'registered-twice': 'A wallet registered more than once makes no DUST at all. This one will be registered twice on purpose, with a test script.',
};
const NO_DUST = { 'not-started': 'No DUST yet', 'registered-twice': 'No DUST while registered twice' };

/** "Each 354 of 500 DUST, full on 25 December" or "4,318 of 5,000 DUST". */
export function figure(card, stage) {
  const parts = card.parts;
  if (!parts.length) return NO_DUST[stage] ?? 'No DUST counted yet';
  const full = parts.every((p) => p.dust === p.cap);
  const when = !full && card.fullAt ? `, full on ${day(card.fullAt)}` : '';
  if (parts.length === 1) return `${fmt(dust(parts[0].dust))} of ${fmt(dust(parts[0].cap))} DUST${when}`;
  const low = Math.min(...parts.map((p) => dust(p.dust)));
  return `Each ${full ? fmt(dust(parts[0].cap)) : fmt(low)} of ${fmt(dust(parts[0].cap))} DUST${when}`;
}

/** What each stage's card says when the wallet is at it. */
function say(stage, card) {
  const n = card.parts.length;
  switch (stage) {
    case 'not-started': return `Holds ${fmt(night(card.nightStar))} NIGHT but is not registered, so it makes no DUST. It needs registering, once.`;
    case 'registered-twice': return 'A wallet registered more than once makes no DUST at all. It needs the extra registration removed.';
    case 'working-one': return 'Registered once and counted. It can pay for one transaction at a time. Split it if you need more at once.';
    case 'building-up': return `Split into ${n} equal parts. Each builds up DUST from zero and is full about 7 days after the split.`;
    case 'ready': return `${n} equal parts, each full. It can pay for ${n} transactions at once, and what it spends builds up again.`;
  }
  return '';
}

/**
 * Everything one card shows. `state` is a live.json wallet entry ({card, lastInStage, pending, error}) or a
 * recording ({recorded: true, recordedAt, note, card}). `now` is Unix seconds.
 */
export function cardView(stage, state, now, name, checkedAt) {
  const title = TITLES[stage];
  if (!state || state.pending) {
    return { title, badge: PENDING_BADGE[stage] ?? { label: 'Coming soon', tone: 'gray' }, source: 'Live wallet coming soon: not set up yet.', say: PENDING_SAY[stage] ?? '', bars: [], count: '', figure: '', note: '', eng: state?.pending ? `to do: ${state.pending}` : '' };
  }
  if (state.recorded) {
    const c = state.card;
    return { ...common(stage, c), title, source: `Recorded ${day(state.recordedAt)} ${new Date(state.recordedAt * 1000).getUTCFullYear()}${state.note ? `: ${state.note.replace(/ \(key [A-Z]\)/, '')}` : ''}`, say: say(stage, c), note: '', eng: engLines(c, name, state.source) };
  }
  const live = state.card;
  // Wallet times are rounded to the hour; how fresh the check is comes from the job's own run time.
  const twice = stage === 'registered-twice' ? ' · registered twice on purpose, with a test script, for this demo' : '';
  const when = state.error && live
    ? `the latest check failed; shown: the last good one, about ${Math.max(1, Math.round((now - live.at) / 3600))} h old`
    : `checked ${Math.max(0, Math.round((now - (checkedAt ?? live?.at ?? now)) / 60))} min ago`;
  const source = `Live wallet · ${when}${twice}`;
  if (live && live.inStage) return { ...common(stage, live), title, source, say: say(stage, live), note: '', eng: engLines(live, name) };
  if (state.lastInStage) {
    const c = state.lastInStage;
    return { ...common(stage, c), title, source, say: say(stage, c), note: `This wallet has left this stage. Shown: its last snapshot from it, ${day(c.at)}.`, eng: engLines(live ?? c, name) };
  }
  if (!live) return { title, badge: { label: 'Not checked yet', tone: 'gray' }, source: 'Live wallet · not checked yet', say: '', bars: [], count: '', figure: '', note: '', eng: state.error ?? '' };
  // Not at its stage yet (the ready wallet before it is full): show it as it is.
  const notYet = stage === 'ready' && live.fullAt ? `Not full yet: every part is full on ${day(live.fullAt)}. Until then this card shows the wallet as it is.` : 'Not at this stage right now. This card shows the wallet as it is.';
  return { ...common(stage, live), title, source, say: notYet, note: '', eng: engLines(live, name) };
}

function common(stage, c) {
  return {
    badge: badge(c),
    bars: c.parts.length ? c.parts.map((p) => Math.round((dust(p.dust) / dust(p.cap)) * 100)) : [0],
    count: `${Math.max(1, c.parts.length)} part${c.parts.length > 1 ? 's' : ''}`,
    figure: figure(c, stage),
  };
}

function engLines(c, name, extra) {
  return [
    name ? `wallet: ${name}` : null,
    `check: ${c.verdict}`,
    `live registrations: ${c.registrations}`,
    `generating outputs: ${c.parts.length}${c.decaying ? `, decaying: ${c.decaying}` : ''}`,
    `cNIGHT held: ${fmt(night(c.nightStar), 6)} NIGHT`,
    `read at: ${new Date(c.at * 1000).toISOString().slice(0, 13)}:00Z (to the hour)`,
    extra ?? null,
  ].filter(Boolean).join('\n');
}

/** The page's freshness: minutes since the last refresh, and whether to show the stale banner. */
export function freshness(live, now) {
  if (!live) return { minutes: null, stale: true, failed: false, last: null };
  const minutes = Math.max(0, Math.floor((now - live.generatedAt) / 60));
  return { minutes, stale: minutes > 90 || live.refreshFailed, failed: Boolean(live.refreshFailed), last: hhmm(live.generatedAt) };
}

// ---- When it goes wrong: totals from the recorded times, by the ledger's formula ----

/** DUST in the old balance, the new one and in total at Unix time t. */
export function wrongTotals(fx, t) {
  const r = fx.night * STAR_PER_NIGHT * fx.rateSpeckPerStarPerS / SPECK_PER_DUST; // DUST per second
  const cap = fx.night * 5;
  const oldAtStop = Math.min(cap, r * (fx.oldStop - fx.oldStart));
  const old = t < fx.oldStart ? 0 : t <= fx.oldStop ? Math.min(cap, r * (t - fx.oldStart)) : Math.max(0, oldAtStop - r * (t - fx.oldStop));
  const neu = t < fx.newStart ? 0 : Math.min(cap, r * (t - fx.newStart));
  return { old, neu, total: old + neu, oldEmptyAt: fx.oldStop + oldAtStop / r };
}

/** Replay keyframes: [replay seconds, Unix time]. The clock slows near each event. About 90 s in all. */
export function wrongKeyframes(fx) {
  const { oldEmptyAt } = wrongTotals(fx, fx.newStart);
  const counted = fx.oldStart + fx.countedAfterHours * 3600;
  return [[0, fx.oldStart], [8, counted], [30, fx.oldStop], [40, fx.third], [50, fx.newStart], [60, fx.newStart], [84, oldEmptyAt], [90, oldEmptyAt + 12 * 3600]];
}

/** The recorded Unix time at replay second p. */
export function clockAt(frames, p) {
  if (p <= frames[0][0]) return frames[0][1];
  for (let i = 1; i < frames.length; i++) {
    const [p1, t1] = frames[i];
    const [p0, t0] = frames[i - 1];
    if (p <= p1) return t0 + ((t1 - t0) * (p - p0)) / (p1 - p0 || 1);
  }
  return frames[frames.length - 1][1];
}

/** Which of the seven events is current at replay second p. */
export function stepAt(p) {
  const starts = [0, 8, 30, 40, 50, 60, 66];
  let s = 0;
  for (let i = 0; i < starts.length; i++) if (p >= starts[i]) s = i;
  return s;
}

/** The replay second each event starts at (for the event list). */
export const WRONG_STEP_STARTS = [0, 8, 30, 40, 50, 60, 66];

// ---- Ten at once: the frames of the animation ----

/** One frame per beat: which parts are taken, whether the eleventh is waiting, and the caption. */
export function tenFrames(fx) {
  const frames = [{ ms: 600, taken: {}, waiting: false, phase: 'free', caption: `${fx.parts} parts, all free.` }];
  const taken = {};
  for (const b of fx.builds) {
    if (b.refused) {
      frames.push({ ms: 1600, taken: { ...taken }, waiting: true, phase: 'wait', caption: 'The eleventh has to wait until a part is free.' });
    } else {
      taken[b.part] = b.k;
      frames.push({ ms: 450, taken: { ...taken }, waiting: false, phase: 'take', caption: `Transaction ${b.k} takes part ${b.part}.` });
    }
  }
  frames.push({ ms: 1600, taken: { ...taken }, waiting: true, phase: 'send', caption: `All ${Object.keys(taken).length} are sent together.` });
  frames.push({ ms: 0, taken: { ...taken }, waiting: true, phase: 'landed', caption: 'Sent together, and accepted together:' });
  return frames;
}
