// The notice and header every screen shares. Each page has <div id="top" data-page="…" data-net="…"></div>.
const PAGES = [
  ['index.html', 'How it works'],
  ['ten.html', 'Ten at once'],
  ['stages.html', 'Setup stages'],
  ['wrong.html', 'When it goes wrong'],
  ['sign.html', 'What you would sign'],
];

export function header() {
  const top = document.getElementById('top');
  const page = top.dataset.page;
  const net = top.dataset.net || 'Test network (preprod)';
  const notice = document.createElement('div');
  notice.className = 'notice';
  notice.innerHTML = '<div class="wrap"><strong>This is a demo of the sponsor kit, not a place to register.</strong> To register on mainnet, use the cNgD DApp, after checking that you haven\'t registered already.</div>';
  const bar = document.createElement('div');
  bar.className = 'bar';
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  const brand = document.createElement('div');
  brand.className = 'brand';
  brand.textContent = 'Sponsor kit demo';
  const nav = document.createElement('nav');
  nav.className = 'nav';
  nav.setAttribute('aria-label', 'Screens');
  for (const [href, label] of PAGES) {
    const a = document.createElement('a');
    a.href = href;
    a.textContent = label;
    if (href === page) a.setAttribute('aria-current', 'page');
    nav.append(a);
  }
  const pill = document.createElement('div');
  pill.className = 'net';
  pill.textContent = net;
  wrap.append(brand, nav, pill);
  bar.append(wrap);
  top.replaceWith(notice, bar);
}

/** Fetch a JSON file next to the page; null if it isn't there. */
export async function load(path) {
  try {
    const r = await fetch(path, { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Build an element: el('p', { class: 'x' }, 'text', child…). Text is always set as text, never as HTML. */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

/**
 * The one label at the top of a screen that says what is real: "Recording.", "Real wallets on a test network, last checked 2 h ago." or "Real examples.",
 * then one plain sentence. Same place and style on every screen: the first thing in <main>.
 */
export function label(kind, text) {
  const main = document.querySelector('main');
  const box = el('p', { class: 'reality', role: 'note' }, el('strong', {}, `${kind}.`), ' ', el('span', { id: 'reality-text' }, text));
  main.prepend(box);
  return box;
}
