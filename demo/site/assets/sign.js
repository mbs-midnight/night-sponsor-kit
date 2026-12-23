import { header, label, load, el } from './common.js';
import { day, fmt, night } from './logic.js';

header();
label('Real examples', 'The kit built these transactions. They can\u2019t be signed here.');
const KINDS = [['register', 'Register'], ['split', 'Split into parts'], ['repair', 'Fix a double registration']];
const data = Object.fromEntries(await Promise.all(KINDS.map(async ([k]) => [k, await load(`data/sign-${k}.json`)])));
const ada = (lovelace) => `${fmt(Number(lovelace) / 1e6, 6)} ADA`;
const tick = () => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('width', '18'); s.setAttribute('height', '18'); s.setAttribute('viewBox', '0 0 18 18'); s.setAttribute('aria-hidden', 'true'); s.style.flex = 'none'; s.innerHTML = '<path d="M3.5 9.5 L7.5 13 L14.5 5" fill="none" stroke="#0F766E" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'; return s; };

// Plain-language reading of each fixture. The checks in the aside are short plain versions of the kit's own;
// its exact wording is in the engineer details.
function view(kind, f) {
  const nIn = fmt(night(f.nightIn));
  const parts = f.nightOut.length;
  const each = fmt(night(f.nightOut[0]));
  const signs = f.signers.stake ? 'Your wallet, twice: its payment key and its stake key' : 'Your wallet, once';
  if (kind === 'register') return {
    title: 'Register this wallet, once', who: 'For a wallet that is not set up',
    what: 'Links the wallet\u2019s NIGHT to one DUST address, and moves the NIGHT back to the same place in the same transaction so Midnight counts it. It leaves a deposit, returned if the registration is ever removed.',
    ins: [`${nIn} NIGHT, from your own address`, 'ADA for the deposit and the fee'],
    outs: [`The registration, with a ${ada(f.depositLovelace)} deposit`, `${nIn} NIGHT, at the same address`, 'Your remaining ADA'],
    signs, after: 'Midnight picks it up at least 12 hours later. You can split into parts as soon as it is on chain. Never register a second time.',
    checks: ['Exactly one registration, for this wallet and this DUST address', 'The wallet has no registration already', 'All the NIGHT comes back to your own addresses', 'Every other token comes back in full', 'The fee is the lowest possible'],
  };
  if (kind === 'split') return {
    title: `Split the NIGHT into ${parts} equal parts`, who: 'For a wallet with one part',
    what: `Takes the wallet\u2019s NIGHT and returns it as ${parts} equal parts at one of your own addresses. Each part can then pay for its own transaction, so the wallet can pay for ${parts} at once.`,
    ins: [`${nIn} NIGHT in 1 part, from your own address`, 'ADA for the fee'],
    outs: [`${parts} parts of ${each} NIGHT each, at the same address`, 'Your remaining ADA, with any other tokens'],
    signs, after: 'Midnight counts the new parts from this transaction, and shows them at least 12 hours later. Never register a second time.',
    checks: ['Everything goes to an address your wallet controls', 'Every part keeps your registration', `All the NIGHT is in exactly ${parts} equal parts`, 'Every other token comes back in full', 'The fee is the lowest possible'],
  };
  return {
    title: `Keep one registration, remove the other${f.removed > 1 ? ` ${f.removed}` : ''}`, who: 'For a wallet registered more than once',
    what: `Keeps the oldest registration, removes the ${f.removed > 1 ? `other ${f.removed}` : 'extra one'}, and moves the NIGHT back to the same place so it counts again. The removed registrations\u2019 deposits come back to you.`,
    ins: [`The ${f.removed} extra registration${f.removed > 1 ? 's' : ''}, with their deposits`, `${nIn} NIGHT, from your own address`, 'ADA for the fee'],
    outs: ['The kept registration, untouched', `${nIn} NIGHT, at the same address`, `Your remaining ADA, with ${ada(f.returnedLovelace)} of deposits returned`],
    signs, after: 'Midnight picks it up at least 12 hours later, and counts the NIGHT from this transaction. Never register a second time.',
    checks: ['The kept registration is not touched', 'Every other registration for this wallet is removed', 'Each removed deposit comes back to you', 'All the NIGHT comes back to your own addresses', 'The fee is the lowest possible'],
  };
}

const tabs = document.getElementById('tabs');
const panel = document.getElementById('panel');
const aside = document.getElementById('checks');
const show = (kind) => {
  for (const b of tabs.children) b.setAttribute('aria-selected', String(b.dataset.kind === kind));
  const f = data[kind];
  if (!f) { panel.replaceChildren(el('p', {}, 'This example could not be loaded.')); aside.replaceChildren(); return; }
  const v = view(kind, f);
  const built = Date.parse(f.builtAt) / 1000;
  panel.replaceChildren(
    el('div', { style: 'display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: center' }, el('div', { class: 'ex' }, `Example, built ${day(built)} ${new Date(built * 1000).getUTCFullYear()}`), el('div', { class: 'muted', style: 'font-size: 13px' }, v.who)),
    el('div', { style: 'display: flex; flex-direction: column; gap: 8px' }, el('h2', {}, v.title), el('p', { class: 'what' }, v.what)),
    el('div', { class: 'io' }, el('div', { class: 'in' }, el('h3', {}, 'Goes in'), v.ins.map((r) => el('div', { class: 'row' }, r))), el('div', { class: 'out' }, el('h3', {}, 'Comes back'), v.outs.map((r) => el('div', { class: 'row' }, r)))),
    el('dl', {}, el('div', {}, el('dt', {}, 'Fee'), el('dd', {}, `about ${fmt(Number(f.feeLovelace) / 1e6, 2)} ADA`)), el('div', {}, el('dt', {}, 'Valid for'), el('dd', {}, `${f.validHours} hours`)), el('div', {}, el('dt', {}, 'Who signs'), el('dd', { style: 'font-weight: 400; font-size: 16px' }, v.signs))),
    el('div', { class: 'after' }, v.after),
    el('details', { class: 'eng' }, el('summary', {}, 'Engineer details'), el('pre', {}, [`command: night-sponsor-kit ${kind === 'repair' ? 'deregister <stake> --keep <oldest>' : kind === 'split' ? `split <stake> --into ${f.nightOut.length}` : 'register <stake> --dust <address>'}`, `built: ${f.builtAt} on ${f.network}`, `fee: ${ada(f.feeLovelace)} (${f.feeLovelace} lovelace)`, `signers: ${f.signers.payment} payment key(s)${f.signers.stake ? ' + the stake key' : '; the stake key does not sign'}`, 'the kit\u2019s own checks, as it wrote them:', ...f.checks.map((c) => `  - ${c}`)].join('\n'))),
  );
  aside.replaceChildren(el('h2', {}, 'Checked before the kit wrote it'), ...v.checks.map((c) => el('div', { class: 'ok' }, tick(), el('span', {}, c))));
};
for (const [k, label] of KINDS) tabs.append(el('button', { type: 'button', role: 'tab', 'data-kind': k, onclick: () => show(k) }, label));
show(new URLSearchParams(location.search).get('tab') ?? 'split');
