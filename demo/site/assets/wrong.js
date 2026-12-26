import { header, label, load, el } from './common.js';
import { clockAt, day, fmt, stepAt, wrongKeyframes, wrongTotals, WRONG_STEP_STARTS } from './logic.js';

header();
const fx = await load('data/replay-wrong.json');
const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); return e; };
const iso = (t) => new Date(t * 1000).toISOString().slice(0, 19).replace('T', ' ');

if (!fx) {
  $('evtitle').textContent = 'The recorded data could not be loaded.';
} else {
  const frames = wrongKeyframes(fx);
  const END = frames[frames.length - 1][0];
  const t0 = frames[0][1];
  const t1 = frames[frames.length - 1][1];
  const stop = wrongTotals(fx, fx.oldStop);
  const gap = fx.newStart - fx.oldStop;
  const gapMin = Math.round(gap / 60);
  // How many typical transactions an amount of DUST pays for, at the estimator's mainnet fee: 17, 7,700.
  const txs = (v) => { const n = v / fx.typicalFeeDust; return fmt(n < 1000 ? Math.round(n) : Math.round(n / 100) * 100); };
  const gapDust = stop.total - wrongTotals(fx, fx.newStart).total;
  const peak = stop.total;
  const [first, final] = fx.readings; // the wallet's own values, from two read-only syncs
  const yMax = Math.ceil((wrongTotals(fx, t1).total * 1.08) / 100) * 100;
  let W = 1000;
  const H = 280;
  const X = (t) => ((t - t0) / (t1 - t0)) * W;
  const Y = (v) => 250 - (v / yMax) * 225;

  const through = day(Date.parse(fx.recordedThrough) / 1000);
  label('Recording', `This happened to a real test wallet, ${day(Date.parse(fx.recordedFrom) / 1000).split(' ')[0]} to ${through}. Times are recorded. DUST was read from the wallet on ${day(first.at).split(' ')[0]} and ${day(final.at)}; every other amount is calculated from the times.`);

  // The chart: totals sampled from the formula, drawn at the box's real width so its text stays readable.
  const chart = $('chart');
  chart.setAttribute('aria-label', `Total DUST over time, calculated from the recorded times: it rises to ${fmt(peak)}, stops at the second registration, falls ${fmt(gapDust, 3)} until the fix, then holds until the old balance is gone on ${day(stop.oldEmptyAt)}, then grows. Read from the wallet: ${fmt(first.total, 3)} on ${day(first.at)} and ${fmt(final.total, 3)} on ${day(final.at)}.`);
  const head = svg('line', { x1: 0, y1: 12, x2: 0, y2: 250, stroke: '#0F172A', 'stroke-width': 1.5 });
  const line = (fn, attrs) => {
    const pts = [];
    const n = Math.round(W / 2.5);
    for (let i = 0; i <= n; i++) { const t = t0 + ((t1 - t0) * i) / n; pts.push([X(t), Y(fn(t))]); }
    for (const t of [fx.oldStop, fx.third, fx.newStart, stop.oldEmptyAt]) pts.push([X(t), Y(fn(t))]);
    const ok = pts.filter(([, y]) => Number.isFinite(y)).sort((a, b) => a[0] - b[0]).map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`);
    chart.append(svg('polyline', { points: ok.join(' '), fill: 'none', ...attrs }));
  };
  const text = (x, y, str, attrs = {}) => { const e = svg('text', { x, y, 'font-size': 13, fill: '#475569', ...attrs }); e.textContent = str; chart.append(e); };
  const draw = () => {
    W = Math.max(300, Math.round(chart.getBoundingClientRect().width) || 1000);
    chart.setAttribute('viewBox', `0 0 ${W} ${H}`);
    chart.replaceChildren();
    chart.append(svg('line', { x1: 0, y1: 250, x2: W, y2: 250, stroke: '#CBD5E1' }));
    chart.append(svg('line', { x1: 0, y1: Y(peak), x2: W, y2: Y(peak), stroke: '#E2E8F0', 'stroke-dasharray': '4 4' }));
    text(6, Y(peak) - 8, `${fmt(peak)} DUST`);
    chart.append(svg('rect', { x: X(fx.oldStop), y: 20, width: Math.max(2, X(fx.newStart) - X(fx.oldStop)), height: 230, fill: '#DC2626' }));
    const gapLabel = W < 640 ? `${gapMin} min, nothing counted` : `registered more than once: ${gapMin} minutes with nothing counted`;
    text(X(fx.oldStop) + 8, 36, gapLabel, { fill: '#991B1B' });
    line((t) => (t < fx.oldStop ? NaN : wrongTotals(fx, t).old), { stroke: '#94A3B8', 'stroke-width': 2, 'stroke-dasharray': '6 5' });
    line((t) => (t < fx.newStart ? NaN : wrongTotals(fx, t).neu), { stroke: '#2563EB', 'stroke-width': 2 });
    line((t) => wrongTotals(fx, t).total, { stroke: '#0F766E', 'stroke-width': 3 });
    for (const r of fx.readings) chart.append(svg('circle', { cx: X(r.at), cy: Y(r.total), r: 5, fill: '#fff', stroke: '#0F766E', 'stroke-width': 2 }));
    text(W - 14, Y(final.total) - 8, `${fmt(final.total)} DUST`, { 'text-anchor': 'end' });
    const every = W < 640 ? 2 : 1;
    let k = 0;
    for (let d = Math.ceil(t0 / 86400) * 86400; d < t1; d += 86400, k++) {
      if (k % every || X(d) < 24 || X(d) > W - 30) continue;
      text(X(d), 272, day(d).replace(' December', ' Dec'), { 'font-size': 12, 'text-anchor': 'middle' });
    }
    chart.append(head);
  };
  draw();
  let resizeTimer;
  addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { draw(); render(); }, 150); });

  const B = { wait: ['Waiting for Midnight', 'gray'], work: ['Working', 'teal'], fix: ['Needs fixing', 'red'] };
  const E = [
    { title: 'Registered once', clock: iso(fx.oldStart), regs: 1, b: B.wait, say: 'One registration. The wallet\u2019s 1,000 NIGHT is moved in the same transaction, so Midnight counts it from this moment.' },
    { title: 'Midnight starts counting', clock: fx.countedAfterText, regs: 1, b: B.work, say: `Midnight sees the registration ${fx.countedAfterText}, and counts the DUST from the registration itself. It builds up at ${fmt(fx.night * 0.0297612, 2)} DUST an hour.` },
    { title: 'Registered a second time', clock: iso(fx.oldStop), regs: 2, b: B.fix, say: 'A second registration, made on purpose with a test script. A wallet registered more than once makes no DUST, so building up stops here.' },
    { title: 'Registered a third time', clock: iso(fx.third), regs: 3, b: B.fix, say: 'A third registration, also from the test script. Nothing builds up, and the balance starts to shrink.' },
    { title: 'Fixed: one kept, the others removed', clock: iso(fx.newStart), regs: 1, b: B.wait, say: 'One transaction keeps the first registration, removes the other two, and moves the NIGHT again so it counts from this moment.' },
    { title: `The gap: ${gapMin} minutes`, clock: `${iso(fx.oldStop).slice(11)} to ${iso(fx.newStart).slice(11)}`, regs: 1, b: B.wait, say: `From the second registration to the fix, ${gapMin} minutes passed with nothing counted: ${fmt(gapDust, 3)} DUST.` },
    { title: 'Counting again', clock: `from ${iso(fx.newStart)}`, regs: 1, b: B.work, say: `A new balance built up from the fix while the old one shrank just as fast, so the total held: ${fmt(first.total, 3)} DUST, read from the wallet on ${day(first.at)}. The old balance ran out on ${day(stop.oldEmptyAt)} and the total grew again: ${fmt(final.total, 3)} DUST, read from the wallet on ${day(final.at)}.` },
  ];

  let p = 0;
  let playing = false;
  let last = 0;
  const buttons = E.map((e, i) => {
    const b = el('button', { type: 'button', onclick: () => { p = WRONG_STEP_STARTS[i]; render(); } }, el('span', { class: 'n' }, i + 1), el('span', { style: 'display: flex; flex-direction: column; gap: 2px' }, el('span', { class: 't' }, e.title), el('span', { class: 'c' }, e.clock)));
    $('events').append(el('li', {}, b));
    return b;
  });
  const render = () => {
    const t = clockAt(frames, p);
    const s = stepAt(p);
    const e = E[s];
    $('clock').textContent = s === 1 ? fx.countedAfterText : iso(Math.round(t));
    $('pos').value = String(p);
    head.setAttribute('x1', X(t).toFixed(1)); head.setAttribute('x2', X(t).toFixed(1));
    $('evn').textContent = `EVENT ${s + 1} OF ${E.length}`;
    $('evbadge').textContent = e.b[0]; $('evbadge').className = `badge ${e.b[1]}`;
    $('evtitle').textContent = e.title; $('evsay').textContent = e.say;
    $('evtotal').textContent = `${fmt(wrongTotals(fx, t).total, 3)}${s === 5 ? ` (\u2212${fmt(gapDust, 3)})` : ''}`;
    $('evsource').textContent = p >= END ? `read from the wallet, ${day(final.at)}` : 'calculated';
    $('evregs').textContent = String(e.regs);
    buttons.forEach((b, i) => { b.toggleAttribute('aria-current', i === s); if (i === s) b.setAttribute('aria-current', 'step'); b.classList.toggle('past', i < s); });
    $('play').textContent = playing ? 'Pause' : p >= END ? 'Play again' : 'Play';
  };
  const tick = (ts) => {
    if (!playing) return;
    if (last) p = Math.min(END, p + (ts - last) / 1000);
    last = ts;
    if (p >= END) playing = false;
    render();
    if (playing) requestAnimationFrame(tick);
  };
  const play = () => { if (p >= END) p = 0; playing = true; last = 0; requestAnimationFrame(tick); };
  $('play').addEventListener('click', () => { if (playing) { playing = false; render(); } else play(); });
  $('restart').addEventListener('click', () => { playing = false; p = 0; render(); });
  $('pos').addEventListener('input', (ev) => { playing = false; p = Number(ev.target.value); render(); });
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  reduce.addEventListener('change', () => { if (reduce.matches) { playing = false; render(); } });
  const start = Number(new URLSearchParams(location.search).get('at'));
  if (Number.isFinite(start) && start > 0) p = Math.min(END, start);
  render();
  if (!reduce.matches && !start) play();

  $('costlead').textContent = `This one was fixed in ${gapMin} minutes. Left alone, the wallet would have gone on making nothing.`;
  $('gapcost').textContent = `${fmt(gapDust, 3)} DUST`;
  $('gaptext').textContent = `Enough for about ${txs(gapDust)} typical transactions.`;
  $('decaycost').textContent = `Up to ${fmt(Math.floor(peak))} DUST`;
  $('decaytext').textContent = `Enough for about ${txs(Math.floor(peak))} typical transactions.`;
  $('decaywhy').textContent = `The fix restarted the count from zero while the old balance shrank just as fast, so the total stayed flat until ${day(stop.oldEmptyAt)} instead of growing.`;
  $('eng').append(
    el('li', {}, 'Preprod key D, 1,000 NIGHT. The extra registrations were made with e2e/make-duplicate.ts; the fix was deregister --keep, rotating.'),
    el('li', {}, `The gap is ${gap} s (${iso(fx.oldStop).slice(11)} to ${iso(fx.newStart).slice(11)}): ${fmt(gapDust, 3)} DUST at 1,000 NIGHT \u00d7 ${fx.rateSpeckPerStarPerS} SPECK per STAR per second.`),
    el('li', {}, `Typical transactions: DUST \u00f7 ${fx.typicalFeeDust} DUST, the typical fee on mainnet (${fx.typicalFeeSource}). Preprod fees may differ.`),
    el('li', {}, `Old output: ctime ${fx.oldStart}, dtime ${fx.oldStop}. New output: ctime ${fx.newStart}, initial value 0. From the per-UTXO subscription.`),
    el('li', {}, `Generation ${fx.rateSpeckPerStarPerS} SPECK per STAR per second. After its dtime the old output decays at the same rate (ledger DustOutput::updated_value); the indexer doesn't report that value, so the line is calculated. Empty at ${iso(stop.oldEmptyAt)}Z, by the formula.`),
    el('li', {}, `Read from the wallet (read-only syncs of its DUST coins): ${iso(first.at)}Z, old ${first.old} + new ${first.neu} = ${first.total} DUST; ${iso(final.at)}Z, new ${final.neu} DUST, the old coin no longer listed. Both match the formula to 0.000001 DUST.`),
    el('li', {}, `check said: WAIT, GENERATING, REGISTRATION FINDING (2, then 3 registrations), WAIT, GENERATING. Source: ${fx.source}.`),
  );
}
