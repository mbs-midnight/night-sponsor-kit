import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fromJson, type CheckFacts } from '../src/check/facts.js';
import { duplicateWindows, dust, report, type Verdict } from '../src/check/report.js';
import { FIXTURES } from './helpers.js';

interface Fixture {
  name: string;
  kind: 'recorded' | 'derived';
  note: string;
  from?: string;
  expect: { verdict: Verdict; code: 0 | 2 };
  facts: CheckFacts;
}

const DIR = join(FIXTURES, 'check');
const all: Fixture[] = readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => fromJson<Fixture>(readFileSync(join(DIR, f), 'utf8')));
const byName = new Map(all.map((f) => [f.name, f]));
const get = (name: string): Fixture => {
  const f = byName.get(name);
  if (!f) throw new Error(`missing fixture ${name}`);
  return f;
};
const run = (name: string) => report(structuredClone(get(name).facts));
const verdictLine = (lines: string[]): string => lines[lines.length - 1];

describe('every fixture gives the verdict it was recorded for', () => {
  for (const f of all) {
    it(`${f.name} (${f.kind}) → ${f.expect.verdict}`, () => {
      const r = report(structuredClone(f.facts));
      expect(r.verdict).toBe(f.expect.verdict);
      expect(r.code).toBe(f.expect.code);
      expect(verdictLine(r.lines).startsWith(`${f.expect.verdict}:`)).toBe(true);
    });
  }
});

describe('coverage', () => {
  const verdicts: Verdict[] = ['REGISTRATION FINDING', 'REGISTRATION ok', 'WAIT FINDING', 'ESCALATE FINDING', 'DUST ADDRESS FINDING', 'NIGHT FINDING', 'SPLIT next', 'RAMPING', 'READY'];
  it('has a fixture for every verdict, and a recorded one for most', () => {
    const have = new Set(all.map((f) => f.expect.verdict));
    for (const v of verdicts) expect(have, v).toContain(v);
    const recorded = new Set(all.filter((f) => f.kind === 'recorded').map((f) => f.expect.verdict));
    // Verdicts no live key showed when recording are derived; the count keeps that honest.
    expect(recorded.size).toBeGreaterThanOrEqual(5);
  });

  it('derived fixtures name their source and the change', () => {
    for (const f of all.filter((x) => x.kind === 'derived')) {
      expect(f.from && byName.has(f.from), f.name).toBe(true);
      expect(f.note.length, f.name).toBeGreaterThan(10);
    }
  });
});

describe('wording', () => {
  it('every waiting or registration-related finding says not to register again', () => {
    for (const f of all) {
      const r = report(structuredClone(f.facts));
      if (['WAIT FINDING', 'ESCALATE FINDING', 'SPLIT next', 'RAMPING', 'DUST ADDRESS FINDING'].includes(r.verdict)) {
        expect(verdictLine(r.lines), f.name).toMatch(/Do not register again\./);
      }
      if (r.verdict === 'REGISTRATION FINDING' && /live registrations/.test(verdictLine(r.lines))) {
        expect(verdictLine(r.lines)).toMatch(/Do not register again\..*duplicate registrations runbook/);
      }
    }
  });

  it('duplicates never suggest registering', () => {
    const line = verdictLine(run('registration-duplicates').lines);
    expect(line).not.toMatch(/register once/i);
  });

  it('SPLIT next warns about decay', () => {
    expect(verdictLine(run('split-next').lines)).toMatch(/starts decaying once the split spends them/);
  });

  it('READY says what it means for a wallet', () => {
    expect(verdictLine(run('ready-cap').lines)).toMatch(/wallet SDK 2\.x with an indexer on 4\.4\.101/);
  });

  it('never calls the indexer\'s figure a balance', () => {
    for (const f of all) for (const l of report(structuredClone(f.facts)).lines) expect(l).not.toMatch(/\bbalance\b/i);
  });
});

describe('waits follow the network', () => {
  it('Preview waits 2.5 hours, then later than usual, then escalates at 24 hours', () => {
    expect(verdictLine(run('wait-fresh').lines)).toMatch(/It takes about 2\.5 hours/);
    expect(verdictLine(run('wait-later-than-usual').lines)).toMatch(/later than usual/);
    expect(verdictLine(run('escalate-not-picked-up').lines)).toMatch(/^ESCALATE FINDING: registered/);
    expect(verdictLine(run('wait-following-older').lines)).toMatch(/still follows an older registration/);
  });
});

describe('ready', () => {
  it('per-UTXO data shows one generating output per cNIGHT UTXO', () => {
    const lines = run('ready-cap').lines;
    expect(lines.some((l) => /^MIDNIGHT per UTXO \(subscription at block \d+\)/.test(l))).toBe(true);
    expect(lines.some((l) => /^MIDNIGHT one generating output per cNIGHT UTXO/.test(l))).toBe(true);
  });

  it('falls back to the totals and says so', () => {
    const lines = run('ready-cap-aggregate').lines;
    expect(lines.some((l) => /^MIDNIGHT per UTXO not available/.test(l))).toBe(true);
    expect(lines.some((l) => /estimated from the indexer's totals/.test(l))).toBe(true);
  });

  it('with a plan, sizedBy picks the READY rule, and both times are shown', () => {
    const share = run('ramping-share-with-plan').lines;
    expect(verdictLine(share)).toMatch(/READY is the share of the worst stretch because the plan was sized by "daily burn"/);
    expect(share.some((l) => l.startsWith('DUST share of the worst stretch'))).toBe(true);
    expect(share.some((l) => l.startsWith('DUST full cap'))).toBe(true);
    expect(verdictLine(run('ramping-cap').lines)).toMatch(/READY is full cap because no --plan was given/);
  });

  it('compares the generation rate with the plan', () => {
    expect(run('ready-share-with-plan').lines.some((l) => /^RATE .* the plan implies .*\(\d+(\.\d+)?%\)/.test(l))).toBe(true);
  });
});

describe('NIGHT', () => {
  it('names cNIGHT created before the registration or while two were live', () => {
    expect(verdictLine(run('night-before-registration').lines)).toMatch(/before the registration/);
    expect(verdictLine(run('night-duplicate-window').lines)).toMatch(/while the key had two live registrations/);
  });

  it('flags tokens under the policy with another asset name', () => {
    const lines = run('night-other-asset-name').lines;
    expect(lines.some((l) => l.startsWith('NIGHT note: this stake key also holds'))).toBe(true);
  });
});

describe('duplicateWindows', () => {
  it('finds the window in which two registrations were live', () => {
    const f = structuredClone(get('night-duplicate-window').facts);
    const w = duplicateWindows(f);
    expect(w).toHaveLength(1);
    expect(w[0][0]).toBeLessThan(f.utxos[0].time);
    expect(w[0][1]).toBeGreaterThan(f.utxos[0].time);
    expect(duplicateWindows(structuredClone(get('ready-cap').facts))).toEqual([]);
  });
});

describe('dust()', () => {
  it('shows six decimals and marks amounts below that', () => {
    expect(dust(5_000_000_000_000_000n)).toBe('5 DUST');
    expect(dust(826_700n * 3600n)).toBe('0.000002 DUST');
    expect(dust(826_700n)).toBe('<0.000001 DUST');
    expect(dust(0n)).toBe('0 DUST');
    expect(dust(1_234_567_890_123_456n)).toBe('1.234567 DUST');
  });
});

describe('recorded fixtures stay consistent after sanitizing', () => {
  it('each stake address still encodes its credential, and each DUST key its DUST address', async () => {
    const { stakeAddressOf, dustAddressOf } = await import('../src/cardano/address.js');
    const { NETWORKS } = await import('../src/networks.js');
    for (const f of all.filter((x) => x.kind === 'recorded')) {
      const net = NETWORKS[f.facts.net];
      expect(stakeAddressOf(net, f.facts.credential), f.name).toBe(f.facts.stake);
      const m = f.facts.midnight;
      if (f.facts.live.length === 1 && m?.status.dustAddress) expect(dustAddressOf(net, f.facts.live[0].dust!), f.name).toBe(m.status.dustAddress);
    }
  });
});
