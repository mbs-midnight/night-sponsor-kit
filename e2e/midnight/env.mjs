// Reads the git-ignored .env.preview at the kit's root. Values are never printed.
import { readFileSync } from 'node:fs';
export const ENV_FILE = new URL('../../.env.preview', import.meta.url);
export function readEnv() {
  const out = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
