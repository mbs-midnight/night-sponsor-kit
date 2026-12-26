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
    case 'registered-twice': return 'Registered twice, on purpose, with a test script. A wallet registered more than once makes no DUST at all. It needs the extra registration removed.';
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
export function cardView(stage, state, now, name) {
  const title = TITLES[stage];
  // `tag` marks the one card that is not live; live cards carry no per-card time (the screen's label has it).
  if (!state || state.pending) {
    return { title, tag: '', badge: PENDING_BADGE[stage] ?? { label: 'Coming soon', tone: 'gray' }, say: PENDING_SAY[stage] ?? '', bars: [], count: '', figure: '', note: 'This wallet is not set up yet.', eng: state?.pending ? `to do: ${state.pending}` : '' };
  }
  if (state.recorded) {
    const c = state.card;
    const date = new Date(state.recordedAt * 1000);
    return { ...common(stage, c), title, tag: `Recording, ${day(state.recordedAt)} ${date.getUTCFullYear()}`, say: say(stage, c), note: '', eng: engLines(c, name, [state.source, state.note].filter(Boolean).join('; ')) };
  }
  const live = state.card;
  const failed = state.error && live ? `The latest check of this wallet failed. Shown: the last good one, from about ${Math.max(1, Math.round((now - live.at) / 3600))} h ago.` : '';
  if (live && live.inStage) return { ...common(stage, live), title, tag: '', say: say(stage, live), note: failed, eng: engLines(live, name) };
  if (state.lastInStage) {
    const c = state.lastInStage;
    return { ...common(stage, c), title, tag: '', say: say(stage, c), note: `This wallet has left this stage. Shown: its last snapshot from it, ${day(c.at)}.`, eng: engLines(live ?? c, name) };
  }
  if (!live) return { title, tag: '', badge: { label: 'Not checked yet', tone: 'gray' }, say: '', bars: [], count: '', figure: '', note: 'Not checked yet.', eng: state.error ?? '' };
  // Not at its stage yet: the ready wallet before it is full is "Almost ready".
  if (stage === 'ready' && live.fullAt) {
    return { ...common(stage, live), title: 'Almost ready', tag: '', say: `Ten equal parts, nearly full. Every part is full on ${day(live.fullAt)}; then it can pay for ten transactions at once.`, note: failed, eng: engLines(live, name) };
  }
  return { ...common(stage, live), title, tag: '', say: 'Not at this stage right now. This card shows the wallet as it is.', note: failed, eng: engLines(live, name) };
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

/** Where the live data is: the demo-data branch the scheduled job writes, read without a redeploy. */
export const LIVE_URL = 'https://raw.githubusercontent.com/mbs-midnight/night-sponsor-kit/demo-data/live.json';

/**
 * The Setup stages label, as [first word(s), sentence]. `from` is 'branch' when live.json came from the
 * demo-data branch, 'snapshot' when the copy shipped with the site was used instead.
 */
export function liveLabel(live, now, from = 'branch') {
  if (!live) return ['Unavailable', 'The wallet data could not be loaded. Only the recording below is shown.'];
  const failed = live.refreshFailed ? ' The latest check of some of them failed; those cards say so.' : '';
  if (from === 'snapshot') {
    const d = new Date(live.generatedAt * 1000);
    return [`Snapshot, taken ${day(live.generatedAt)} ${d.getUTCFullYear()}, ${hhmm(live.generatedAt)}`, `These are real wallets on a test network, as they were then. The card marked Recording is from earlier still.${failed}`];
  }
  const m = Math.max(0, Math.floor((now - live.generatedAt) / 60));
  const ago = m < 1 ? 'less than a minute ago' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
  return ['Live', `These are real wallets on a test network; the card marked Recording is not live. The kit last asked the network about them ${ago}.${failed}`];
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
  // The clock holds at the fix through its step and the gap's (50 to 66 s), then runs to the old balance's end
  // and on to the last reading from the wallet.
  return [[0, fx.oldStart], [8, counted], [30, fx.oldStop], [40, fx.third], [50, fx.newStart], [66, fx.newStart], [84, oldEmptyAt], [90, fx.readings[fx.readings.length - 1].at]];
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
