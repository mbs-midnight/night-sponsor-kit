// demo: turn one saved `check --json` into a dated recording for a card no scheduled check can keep
// (a wallet building up doesn't stay building up). Only the slim card is kept: no addresses or ids.
//
//   tsx demo/scripts/record.ts <check.json> <stage> <out.json> [--note <text>]
import { readFileSync, writeFileSync } from 'node:fs';
import { cardFromCheck, leaks, STAGES, type Stage } from './card.js';

const [file, stage, out] = process.argv.slice(2);
const i = process.argv.indexOf('--note');
const note = i > 0 ? process.argv[i + 1] : undefined;
if (!file || !out || !(STAGES as readonly string[]).includes(stage)) {
  console.error(`usage: record.ts <check.json> <${STAGES.join('|')}> <out.json> [--note <text>]`);
  process.exit(1);
}
const card = cardFromCheck(JSON.parse(readFileSync(file, 'utf8')), stage as Stage);
const text = `${JSON.stringify({ format: 1, recorded: true, recordedAt: card.at, source: 'night-sponsor-kit check --json, read-only', ...(note ? { note } : {}), card }, null, 2)}\n`;
const found = leaks(text);
if (found.length) {
  console.error(`refusing to write: the recording contains ${found.join(', ')}`);
  process.exit(3);
}
writeFileSync(out, text);
console.log(`${stage}: ${card.verdict}, ${card.parts.length} part(s), recorded at ${new Date(card.at * 1000).toISOString()}${card.inStage ? '' : ' (NOT at its stage)'}`);
