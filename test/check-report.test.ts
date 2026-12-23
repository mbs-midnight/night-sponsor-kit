import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fromJson, type CheckFacts } from '../src/check/facts.js';
import { duplicateWindows, dust, report, splitCost, type Verdict } from '../src/check/report.js';
import { FIXTURES } from './helpers.js';
import { bech32Decode, bech32Encode } from '../src/cardano/address.js';
import { NETWORKS } from '../src/networks.js';
import { cnightNonce } from '../src/midnight/dust.js';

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
  const verdicts: Verdict[] = ['REGISTRATION FINDING', 'REGISTRATION ok', 'WAIT FINDING', 'ESCALATE FINDING', 'DUST ADDRESS FINDING', 'NIGHT FINDING', 'SPLIT next', 'RAMPING', 'GENERATING', 'READY'];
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

  it('an unregistered key is pointed to register first, with the DApp as the alternative', () => {
    const facts = structuredClone(get('registration-none').facts);
    facts.history = undefined;
    const line = verdictLine(report(facts).lines);
    expect(line).toContain(`night-sponsor-kit register ${facts.stake} --dust <your DUST address> --network ${facts.net}`);
    expect(line).toMatch(/re-creates your cNIGHT in it so Midnight counts it \(or register in the cNgD DApp instead\)/);
    const main = report({ ...facts, net: 'mainnet' });
    expect(verdictLine(main.lines)).not.toMatch(/--network/);
  });

  it('a removed registration suggests register, or the DApp', () => {
    expect(verdictLine(run('registration-removed').lines)).toMatch(/register once with `night-sponsor-kit register`, which re-creates your cNIGHT in the registration transaction so Midnight counts it \(or in the cNgD DApp, which moves it too\)/);
  });

  describe('one cNIGHT UTXO and no plan (GENERATING, 2026-12-17)', () => {
    it('made in the registration and counted: GENERATING, exit 0, split only for more transactions in flight', () => {
      const r = run('split-next');
      expect(r.verdict).toBe('GENERATING');
      expect(r.code).toBe(0);
      const line = verdictLine(r.lines);
      expect(line).toMatch(/Midnight counts the 1000 NIGHT in this key's one cNIGHT UTXO, so DUST is generating/);
      expect(line).toMatch(/one transaction in flight at a time\. Split only if you need more than one transaction in flight: run `night-sponsor-kit plan`, then `night-sponsor-kit split .* --plan <plan\.json>`/);
      expect(line).toMatch(/Do not register again\./);
    });

    it('made before the registration: still SPLIT next (Midnight never counts it)', () => {
      const facts = structuredClone(get('split-next').facts);
      facts.utxos[0].time = facts.live[0].time - 3600;
      expect(report(facts).verdict).toBe('SPLIT next');
    });

    it('with a plan: still SPLIT next', () => {
      expect(run('split-next-with-plan').verdict).toBe('SPLIT next');
    });

    it('made in the registration but not counted yet: WAIT, then GENERATING', () => {
      const facts = structuredClone(get('split-next').facts);
      facts.now = facts.utxos[0].time + 3600;
      facts.midnight!.registrations = facts.midnight!.registrations.map((x) => ({ ...x, nightBalance: 0n, generationRate: 0n, currentCapacity: 0n }));
      if (facts.midnight!.perUtxo) facts.midnight!.perUtxo.outputs = [];
      const r = report(facts);
      expect(r.verdict).toBe('WAIT FINDING');
      expect(verdictLine(r.lines)).toMatch(/the 1 cNIGHT UTXO\(s\) arrived in the last [0-9.]+ hours, and Midnight does not count them yet/);
    });
  });

  describe('SPLIT next once the registration is in a Cardano block', () => {
    // Recorded after activation; Midnight's view set back to "not applied yet", 1 h after the registration.
    const before = (h = 1): CheckFacts => {
      const facts = structuredClone(get('e2e-preview-split-next').facts);
      facts.history = { ...facts.history!, events: [] }; // a plain registration: no duplicate before it
      facts.now = facts.live[0].time + h * 3600;
      facts.midnight!.status = { ...facts.midnight!.status, registered: false, utxoTxHash: null, utxoOutputIndex: null, currentCapacity: 0n, generationRate: 0n, nightBalance: 0n };
      facts.midnight!.registrations = [];
      if (facts.midnight!.perUtxo) facts.midnight!.perUtxo.outputs = [];
      return facts;
    };

    it('says split now, with --allow-before-active, before Midnight applies the registration', () => {
      const r = report(before());
      expect(r.verdict).toBe('SPLIT next');
      const v = verdictLine(r.lines);
      expect(v).toMatch(/registered once, in a Cardano block 1\.0 h ago; Midnight has not applied it yet/);
      expect(v).toMatch(/Split now, without waiting: `night-sponsor-kit split stake_test1\S+ --plan <plan\.json> --allow-before-active`/);
      expect(v).toMatch(/measured on preprod \(key A, 2026-12-17\) and on mainnet \(Dec 2026\)\./);
      expect(v).toMatch(/Midnight has generated no DUST on the current cNIGHT, so the split gives nothing up: now is the best time to split/);
      expect(v).toMatch(/Do not register again\.$/);
    });

    it('past the escalation time it escalates instead', () => {
      expect(report(before(30)).verdict).toBe('ESCALATE FINDING');
    });

    it('a DUST address other than --dust is reported first', () => {
      const facts = before();
      facts.expectDust = 'ab'.repeat(32);
      expect(report(facts).verdict).toBe('WAIT FINDING');
    });

    it('after a duplicate was removed it still waits (measured only for a plain registration)', () => {
      expect(run('e2e-preview-wait-after-removal').verdict).toBe('WAIT FINDING');
    });

    it('one UTXO re-created in the registration, no plan: nothing to split, so WAIT', () => {
      const facts = structuredClone(get('split-next').facts);
      facts.now = facts.live[0].time + 3600;
      facts.midnight!.status = { ...facts.midnight!.status, registered: false, utxoTxHash: null, utxoOutputIndex: null };
      facts.midnight!.registrations = [];
      expect(report(facts).verdict).toBe('WAIT FINDING');
    });
  });

  describe('SPLIT next: what the split gives up', () => {
    const line = (): string => verdictLine(run('e2e-preview-split-next').lines);

    it('the old DUST decays at the rate the new UTXOs grow; the total stays flat, then grows', () => {
      expect(line()).toMatch(/each new UTXO's DUST starts at zero, and the 105\.271978 DUST already generated decays at the rate the new ones grow/);
      expect(line()).toMatch(/The total stays flat until that DUST is spent or has decayed \(by 2026-12-13T01:09:27Z, 3\.5 h from now\), then grows again/);
    });

    it('costs nothing at the cap when idle; below the cap or spending, the lost growth up to the old DUST', () => {
      expect(line()).toMatch(/costs nothing for an idle key at its cap; a key below its cap, or one spending steadily, loses the growth it would have had, up to 105\.271978 DUST/);
    });

    it('one coin until the old DUST runs out; the new coins carry the concurrency once ramped', () => {
      expect(line()).toMatch(/that DUST is in one coin \(one transaction in flight\); the new coins carry the concurrency once they have ramped/);
      expect(verdictLine(run('split-next-with-plan').lines)).toMatch(/that DUST is in the current 121 coins/);
    });

    it('best right after registering; with nothing generated, says now is the best time', () => {
      expect(line()).toMatch(/The best time to split is right after registering/);
      const facts = structuredClone(get('e2e-preview-split-next').facts);
      facts.midnight!.registrations = facts.midnight!.registrations.map((r) => ({ ...r, currentCapacity: 0n }));
      const r = report(facts);
      expect(r.verdict).toBe('SPLIT next');
      expect(verdictLine(r.lines)).toMatch(/Midnight has generated no DUST on the current cNIGHT, so the split gives nothing up: now is the best time to split/);
      expect(verdictLine(r.lines)).not.toMatch(/decays/);
    });

    it('never says "starts from zero" for the key as a whole, nor that DUST is lost to decay', () => {
      expect(line()).not.toMatch(/start from zero|starts decaying once/);
    });

    it("key D's numbers: 2,067.4 DUST on 1000 NIGHT decays by the ledger's empty time", () => {
      const text = splitCost([{ currentCapacity: 2_067_427_894_000_000_000n, generationRate: 8_267_000_000_000n, nightBalance: 1_000_000_000n }], 1, 1_000_000_000n, 1797867100);
      expect(text).toMatch(/the 2067\.427894 DUST already generated/);
      expect(text).toMatch(/by 2026-12-24T12:59:42Z, 2\.9 days from now/);
    });

    it('cNIGHT Midnight does not count yet: the split adds its generation on top', () => {
      const text = splitCost([{ currentCapacity: 1_000_000_000_000_000n, generationRate: 8_267_000_000_000n, nightBalance: 1_000_000_000n }], 2, 1_500_000_000n, 0);
      expect(text).toMatch(/The split also makes the 500 NIGHT Midnight doesn't count now generate, so the total also grows at that NIGHT's rate from the start/);
      expect(text).toMatch(/that DUST is in the coins Midnight counts now/);
    });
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
    expect(verdictLine(run('wait-fresh').lines)).toMatch(/It takes at least 2\.5 h \(3\.4–3\.8 h measured on Preview, Dec 2026\), so not before/);
    expect(verdictLine(run('wait-later-than-usual').lines)).toMatch(/Check again; escalate only after/);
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
  it('1 DUST = 10^15 SPECK: the Preview e2e figures print as whole DUST, not thousandths', () => {
    // A 100-NIGHT UTXO generates 826,700,000,000 SPECK/s (docs/e2e-preview.md).
    const perUtxo = 826_700_000_000n;
    expect(dust(perUtxo * 13_578n)).toBe('11.224932 DUST');
    expect(dust(perUtxo * 16_614n)).toBe('13.734793 DUST');
    expect(dust(perUtxo * 3600n)).toBe('2.97612 DUST');
    expect(dust(perUtxo * 10n * 3600n)).toBe('29.7612 DUST');
    // The indexer's own currentCapacity at the first RAMPING and the READY checks.
    expect(dust(11_224_932_600_000_000n)).toBe('11.224932 DUST');
    expect(dust(13_734_793_800_000_000n)).toBe('13.734793 DUST');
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

describe('Preview end-to-end (recorded, docs/e2e-preview.md)', () => {
  it('after a duplicate is removed, the wait counts from the removal, not the surviving registration', () => {
    const v = verdictLine(run('e2e-preview-wait-after-removal').lines);
    expect(v).toMatch(/^WAIT FINDING: the key has had exactly one registration since /);
  });
  it('accepts the split\'s own layout: the plan\'s count, surplus spread evenly', () => {
    const lines = run('e2e-preview-split-not-seen').lines;
    expect(lines.some((l) => /^LAYOUT .*matches, with the .* beyond the plan spread evenly/.test(l))).toBe(true);
  });
  it('does not count a spent UTXO\'s output that Midnight still shows as generating', () => {
    const lines = run('e2e-preview-split-not-seen').lines;
    expect(lines.some((l) => /back no cNIGHT UTXO the key holds now/.test(l))).toBe(true);
    expect(verdictLine(lines)).toMatch(/^WAIT FINDING: the 10 cNIGHT UTXO\(s\) arrived/);
  });
  it('once Midnight counts the split, it ramps with READY at the predicted second', () => {
    const lines = run('e2e-preview-split-ramping').lines;
    expect(verdictLine(lines)).toMatch(/^RAMPING: .*expect READY at 2026-12-13T03:27:23Z/);
  });
  it('at READY, prints the DUST in whole DUST (1 DUST = 10^15 SPECK)', () => {
    const lines = run('e2e-preview-ready').lines;
    expect(verdictLine(lines)).toMatch(/^READY: registered once, 10 UTXO\(s\) counted/);
    expect(lines.some((l) => /^MIDNIGHT valid: 1000 NIGHT generating 29\.7612 DUST per hour for .*; 137\.347938 DUST of a 5000 DUST cap generated/.test(l))).toBe(true);
    expect(lines).toContain('DUST lowest UTXO: 13.74554 DUST of its 500 DUST cap');
    expect(lines.some((l) => /share of the worst stretch \(13\.327001 DUST per UTXO\): every UTXO holds it/.test(l))).toBe(true);
  });
});

describe('wait wording follows the network', () => {
  // Re-encode the Midnight side's DUST addresses for the target network, as its indexer would give them.
  const relabel = <T,>(v: T, hrp: string): T => {
    const walk = (x: unknown): unknown => {
      if (typeof x === 'string' && x.startsWith('mn_dust_preview1')) { const d = bech32Decode(x)!; return bech32Encode(hrp, d.bytes, d.encoding); }
      if (Array.isArray(x)) return x.map(walk);
      if (x && typeof x === 'object' && typeof x !== 'bigint') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)]));
      return x;
    };
    return walk(v) as T;
  };
  const on = (name: string, net: 'mainnet' | 'preprod' | 'preview') => report({ ...relabel(structuredClone(get(name).facts), NETWORKS[net].dustHrp), net }).lines;
  for (const name of ['wait-fresh', 'wait-split-recent', 'e2e-preview-wait-after-removal', 'e2e-preview-split-not-seen']) {
    it(`${name}: each network prints its own measurement, and only its own`, () => {
      expect(verdictLine(on(name, 'preview'))).toMatch(/at least 2\.5 h \(3\.4–3\.8 h measured on Preview, Dec 2026\)/);
      const preprod = on(name, 'preprod');
      expect(verdictLine(preprod)).toMatch(/at least 12 h \(13\.1–13\.5 h measured on preprod, Dec 2026\)/);
      expect(preprod.join('\n')).not.toMatch(/Preview|2\.5 h/);
      const mainnet = on(name, 'mainnet');
      expect(verdictLine(mainnet)).toMatch(/at least 12 h \(about 12¼–12¾ h measured on mainnet, Dec 2026\)/);
      expect(mainnet.join('\n')).not.toMatch(/Preview|preprod|2\.5 h|13\.1/);
      expect(preprod.join('\n')).not.toMatch(/12¼/);
    });
  }
});

describe('generating outputs pair with cNIGHT UTXOs by reference', () => {
  it('cnightNonce matches the backingNight the Preview indexer gave (2026-12-12)', () => {
    // The throwaway e2e wallet's own UTXOs (docs/e2e-preview.md); the indexer's backingNight for each.
    expect(cnightNonce('844bcf65a16f82cf13da6b0439f92920ad34b8efdb418223951e4be2f181c66d#0')).toBe('f3ea4654fffd7f1b929d023b124fb6a6592d1819904982b23e8b520722fd1f76');
    expect(cnightNonce('ca6bca135bb1135139123ded3dd5ce954c7dd8e1ba33b3b7ecaf4fdb86d3ba27#1')).toBe('059e9c46127d21a74b5522b2dce59c2d1e40a0b85c9da4f7fe84f65fd83d8683');
  });
  const withOutputs = (backing: (ref: string) => string | undefined) => {
    const facts = structuredClone(get('e2e-preview-split-not-seen').facts);
    facts.midnight!.perUtxo!.outputs = facts.utxos.map((u) => ({ value: u.star, initialValue: 0n, ctime: u.time, dtime: null, ...(backing(u.ref) ? { backingNight: backing(u.ref) } : {}) }));
    return report(facts).lines;
  };
  it('counts outputs whose backingNight is a held UTXO\'s nonce, and says it paired by reference', () => {
    const lines = withOutputs(cnightNonce);
    expect(lines.some((l) => /one to one, by reference \(txid#index\)/.test(l))).toBe(true);
    expect(lines.some((l) => /paired with cNIGHT UTXOs by amount/.test(l))).toBe(false);
  });
  it('does not count outputs of the same amount whose backingNight is another UTXO\'s', () => {
    const lines = withOutputs((ref) => cnightNonce(`${'0'.repeat(64)}#${ref.split('#')[1]}`));
    expect(verdictLine(lines)).toMatch(/^WAIT FINDING/);
    expect(lines.some((l) => /10 generating output\(s\) .* back no cNIGHT UTXO the key holds now/.test(l))).toBe(true);
  });
  it('falls back to amount and creation time without backingNight, and says so', () => {
    const lines = withOutputs(() => undefined);
    expect(lines.some((l) => /^MIDNIGHT note: the indexer gave no backingNight, so generating outputs were paired .* by amount and creation time/.test(l))).toBe(true);
    expect(lines.some((l) => /one to one, by amount and creation time/.test(l))).toBe(true);
  });
});

describe('duplicate registrations: the measured wording and the fix', () => {
  it('points to deregister --keep with the live registrations, and says only what was measured', () => {
    const f = get('registration-duplicates');
    const r = run('registration-duplicates');
    const v = verdictLine(r.lines);
    expect(r.verdict).toBe('REGISTRATION FINDING');
    expect(v).toMatch(/cNIGHT created or moved while the key has two or more live registrations doesn't count/);
    expect(v).toMatch(/night-sponsor-kit deregister \S+ --keep <one of /);
    for (const l of f.facts.live) expect(v).toContain(`${l.tx}#${l.ix}`);
    expect(v).toMatch(/runbook is the alternative/);
    // From the node source only, never in check's output (deregister-keep-design.md §2, §8).
    expect(v).not.toMatch(/keeps generating|until spent|no DUST is generated from any/);
  });
});
