import { header, label, load, el } from './common.js';
import { cardView, liveLabel, LIVE_URL } from './logic.js';

header();
// [stage, live.json wallet id or null for the recording, the name shown in engineer details]
const MAIN = [['not-started', 'not-started', 'key E'], ['working-one', 'one-part', 'key C'], ['building-up', null, 'key A'], ['ready', 'ready', 'key A']];
const WRONG = [['registered-twice', 'registered-twice', 'key F']];
// The last scheduled check, from the demo-data branch (no redeploy per refresh); if it can't be read, the snapshot shipped with the site.
const [branch, recording] = await Promise.all([load(LIVE_URL), load('data/recorded/building-up.json')]);
const live = branch?.format === 1 ? branch : await load('data/live.json');
const now = Math.floor(Date.now() / 1000);
label(...liveLabel(live, now, branch?.format === 1 ? 'branch' : 'snapshot'));

function card([stage, id, name]) {
  const v = cardView(stage, id ? live?.wallets?.[id] : recording, now, name);
  const colour = v.badge.tone === 'indigo' ? '#4F46E5' : '#0F766E';
  const meter = v.bars.length ? el('div', { class: 'meter', role: 'img', 'aria-label': v.figure || 'No DUST' }, v.bars.map((pct) => el('span', {}, el('span', { style: `height: ${pct}%; background: ${colour}` })))) : null;
  return el('article', { class: 'card' },
    el('div', { class: 'row' }, el('h2', {}, v.title), el('span', { class: `badge ${v.badge.tone}` }, v.badge.label)),
    v.tag ? el('div', { class: 'tag' }, v.tag) : null,
    v.say ? el('p', { class: 'say' }, v.say) : null,
    meter ? el('div', { style: 'display: flex; flex-direction: column; gap: 6px' }, el('div', { class: 'small' }, el('span', {}, 'DUST in each part'), el('span', {}, v.count)), meter, el('div', { class: 'fig' }, v.figure)) : null,
    v.note ? el('div', { class: 'note' }, v.note) : null,
    v.eng ? el('details', { class: 'eng' }, el('summary', {}, 'Engineer details'), el('pre', {}, v.eng)) : null,
  );
}
document.getElementById('cards').append(...MAIN.map(card));
const wrong = document.getElementById('wrong');
wrong.classList.add('single');
wrong.append(...WRONG.map(card));
