import { header, load, el } from './common.js';
import { cardView, freshness } from './logic.js';

header();
const ORDER = [['not-started', 'not-started'], ['registered-twice', 'registered-twice'], ['working-one', 'one-part'], ['building-up', null], ['ready', 'ready']];
const NAMES = { 'not-started': 'key E', 'registered-twice': 'key F', 'one-part': 'key C', ready: 'key A', 'building-up': 'key A' };
const [live, recording] = await Promise.all([load('data/live.json'), load('data/recorded/building-up.json')]);
const now = Math.floor(Date.now() / 1000);

const f = freshness(live, now);
const stale = document.getElementById('stale');
if (!live) {
  stale.textContent = 'The live data could not be loaded. The cards below show no live wallets.';
  stale.hidden = false;
} else if (f.stale) {
  stale.append(el('strong', {}, 'Data is stale:'), ` last checked at ${f.last}.${f.failed ? ' The last refresh failed, so these are the previous results.' : ''}`);
  stale.hidden = false;
}
document.getElementById('fresh').textContent = live ? `Checked ${f.minutes} min ago · refreshed every 30 min` : '';

const cards = document.getElementById('cards');
for (const [stage, id] of ORDER) {
  const state = id ? live?.wallets?.[id] : recording;
  const v = cardView(stage, state, now, NAMES[id ?? stage], live?.generatedAt);
  const meter = v.bars.length ? el('div', { class: 'meter', role: 'img', 'aria-label': v.figure || 'No DUST' }, v.bars.map((pct) => el('span', {}, el('span', { style: `height: ${pct}%; background: ${v.badge.tone === 'indigo' ? '#4F46E5' : '#0F766E'}` })))) : null;
  cards.append(el('article', { class: 'card' },
    el('div', { class: 'row' }, el('h2', {}, v.title), el('span', { class: `badge ${v.badge.tone}` }, v.badge.label)),
    el('div', { class: 'src' }, v.source),
    v.say ? el('p', { class: 'say' }, v.say) : null,
    meter ? el('div', { style: 'display: flex; flex-direction: column; gap: 6px' }, el('div', { class: 'small' }, el('span', {}, 'DUST in each part'), el('span', {}, v.count)), meter, el('div', { class: 'fig' }, v.figure)) : null,
    v.note ? el('div', { class: 'note' }, v.note) : null,
    v.eng ? el('details', { class: 'eng' }, el('summary', {}, 'Engineer details'), el('pre', {}, v.eng)) : null,
  ));
}
