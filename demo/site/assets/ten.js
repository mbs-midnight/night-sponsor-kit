import { header, label, load, el } from './common.js';
import { fmt, tenFrames } from './logic.js';

header();
label('Recording', 'A real test on 13 December 2026, played back faster. The sponsor sent these ten itself; no users were involved.');
const fx = await load('data/replay-ten.json');
const lanes = document.getElementById('lanes');
const caption = document.getElementById('caption');
const wait = document.getElementById('wait');
const done = document.getElementById('done');
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
let timer;

if (!fx) {
  caption.textContent = 'The recorded run could not be loaded.';
} else {
  const rows = Array.from({ length: fx.parts }, (_, i) => {
    const label = el('div', { class: 'label' }, 'Free');
    const row = el('div', { class: 'lane' }, el('div', { class: 'name' }, `Part ${i + 1}`), el('div', { class: 'track' }, el('div', { class: 'fill' }), label));
    lanes.append(row);
    return { row, label };
  });
  const frames = tenFrames(fx);
  const show = (f) => {
    caption.textContent = f.caption;
    rows.forEach(({ row, label }, i) => {
      const k = f.taken[i + 1];
      row.className = `lane${k ? (f.phase === 'landed' ? ' landed' : ' taken') : ''}`;
      label.textContent = !k ? 'Free' : f.phase === 'landed' ? `Transaction ${k}: landed` : f.phase === 'send' ? `Transaction ${k}: sending` : `Transaction ${k}`;
    });
    wait.hidden = !f.waiting;
    done.hidden = f.phase !== 'landed';
  };
  const play = () => {
    clearTimeout(timer);
    if (reduce.matches) return show(frames[frames.length - 1]);
    let i = 0;
    const step = () => { show(frames[i]); if (i < frames.length - 1) timer = setTimeout(() => { i++; step(); }, frames[i].ms); };
    step();
  };
  document.getElementById('play').addEventListener('click', play);
  reduce.addEventListener('change', () => { if (reduce.matches) { clearTimeout(timer); show(frames[frames.length - 1]); } });
  play();

  const built = fx.builds.filter((b) => !b.refused);
  const refused = fx.builds.find((b) => b.refused);
  const ms = built.map((b) => b.ms);
  document.getElementById('eng').append(
    el('li', {}, `Each part is one cNIGHT UTXO backing its own DUST coin: about ${fmt(fx.dustEach, 1)} DUST each at the start, ${fmt(fx.ratePerHour, 2)} DUST an hour.`),
    el('li', {}, `${built.length} builds took ${Math.min(...ms)} to ${Math.max(...ms)} ms each; each held one coin until it was submitted.${refused ? ` Build ${refused.k} was refused after ${refused.ms} ms: ${refused.why}.` : ''}`),
    el('li', {}, `All ${built.length} were submitted together in ${fmt(fx.submitAllMs / 1000, 1)} s, and are in Preview block ${fx.blocks.join(', ')} at ${fx.blockTime.slice(11, 19)} UTC.`),
    el('li', {}, 'On Preview, with the sponsor\u2019s own transactions (not user transactions). Source: e2e/out/7b-concurrency-clean.json (the raw run); write-up: docs/e2e-preview.md.'),
  );
}
