// Preload for the Preview end-to-end: node --import ./e2e/record.mjs …
// Appends every HTTP request/answer and WebSocket message to
// e2e/raw/<E2E_STEP>.jsonl (git-ignored). Header values are never written.
// Query parameters whose names look like credentials are dropped, and the
// values of secret environment variables are blanked anywhere in a line.
import { appendFileSync, mkdirSync } from 'node:fs';

const step = process.env.E2E_STEP ?? 'unnamed';
const dir = new URL('./raw/', import.meta.url);
mkdirSync(dir, { recursive: true });
const file = new URL(`${step}.jsonl`, dir);
const SECRET_ENV = /SEED|TOKEN|KEY|SECRET|AUTH|PROJECT|PASSWORD|MNEMONIC/i;
const secrets = [];
for (const [k, v] of Object.entries(process.env)) {
  if (!SECRET_ENV.test(k) || !v || v.trim().length < 8) continue;
  secrets.push(v.trim());
  const m = /^[A-Za-z0-9-_]+\s*:\s*(.+)$/.exec(v.trim()); // "Name: value" headers
  if (m) secrets.push(m[1].trim());
}
const SECRET_PARAM = /key|token|secret|auth|project|seed|pass|sig|api/i;
export function cleanUrl(u) {
  try {
    const url = new URL(u);
    for (const name of [...url.searchParams.keys()]) if (SECRET_PARAM.test(name)) url.searchParams.set(name, '<dropped>');
    url.username = ''; url.password = '';
    return url.toString();
  } catch { return '<unparsable url>'; }
}
const scrub = (line) => secrets.reduce((l, s) => l.split(s).join('<redacted>'), line);
const log = (o) => appendFileSync(file, scrub(JSON.stringify({ at: new Date().toISOString(), ...o })) + '\n');

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const t0 = Date.now();
  const r = await realFetch(url, init);
  const text = await r.clone().text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  let req;
  try { req = init.body ? JSON.parse(String(init.body)) : undefined; } catch { req = String(init.body); }
  log({ kind: 'http', method: init.method ?? 'GET', url: cleanUrl(String(url)), request: req, status: r.status, ms: Date.now() - t0, body });
  return r;
};

const RealWS = globalThis.WebSocket;
if (RealWS) {
  globalThis.WebSocket = class extends RealWS {
    constructor(url, protocols) {
      super(url, protocols);
      log({ kind: 'ws-open', url: cleanUrl(String(url)) });
      this.addEventListener('message', (e) => { let d; try { d = JSON.parse(String(e.data)); } catch { d = String(e.data); } log({ kind: 'ws-in', data: d }); });
    }
    send(data) { let d; try { d = JSON.parse(String(data)); } catch { d = String(data); } log({ kind: 'ws-out', data: d }); super.send(data); }
  };
}
