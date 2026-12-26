import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cardFromCheck, leaks, type Card } from '../demo/scripts/card.js';
import { leftStage, merge, type Live, type WalletConfig } from '../demo/scripts/refresh.js';
import { signFixture, tenFixture } from '../demo/scripts/fixtures.js';
import { badge, cardView, clockAt, LIVE_URL, liveLabel, stepAt, tenFrames, wrongKeyframes, wrongTotals } from '../demo/site/assets/logic.js';

const SITE = join(import.meta.dirname, '..', 'demo', 'site');
const json = (p: string) => JSON.parse(readFileSync(join(SITE, p), 'utf8'));

// A check --json shaped like the kit's, with no real addresses: ten 100-NIGHT parts counted from T.
const T = 1_797_616_800; // on the hour, so rounding leaves it
const NOW = T + 4 * 86400;
const check = (verdict: string, live: number, parts: number, star = 100_000_000n) => ({
  verdict,
  facts: {
    now: NOW,
    live: Array(live).fill({}),
    utxos: Array(parts).fill({ star: `${star}n` }),
    midnight: { status: { registered: live === 1 }, perUtxo: { outputs: Array.from({ length: parts }, () => ({ value: `${star}n`, initialValue: '0n', ctime: T, dtime: null })) } },
  },
});

describe('demo data job: cards from check --json', () => {
  it('computes each part by the ledger formula and says when every part is full', () => {
    const c = cardFromCheck(check('RAMPING', 1, 10), 'building-up');
    expect(c.parts).toHaveLength(10);
    expect(c.parts[0].dust).toBe((100_000_000n * 8_267n * BigInt(4 * 86400)).toString());
    expect(c.parts[0].cap).toBe((100_000_000n * 5_000_000_000n).toString());
    expect(c.fullAt).toBe(T + 604_800); // 604,815 s to full, to the hour
    expect(c.inStage).toBe(true);
    expect(c.nightStar).toBe('1000000000');
  });
  it('rounds every time to the hour; DUST is the whole hours that really passed, never more', () => {
    const odd = check('RAMPING', 1, 2);
    odd.facts.now = T + 4 * 86400 + 1799;
    odd.facts.midnight.perUtxo.outputs.forEach((o) => { o.ctime = T + 1801; });
    const c = cardFromCheck(odd, 'building-up');
    expect(c.at % 3600).toBe(0);
    expect(c.parts.every((p) => p.ctime % 3600 === 0)).toBe(true);
    expect(c.fullAt! % 3600).toBe(0);
    // 4 days less 2 s really passed: 95 whole hours, not the 96 between the rounded times.
    expect(c.parts[0].dust).toBe((100_000_000n * 8_267n * BigInt(95 * 3600)).toString());
  });
  it('knows each stage from the verdict and the counts', () => {
    expect(cardFromCheck(check('REGISTRATION FINDING', 0, 0), 'not-started').inStage).toBe(true);
    expect(cardFromCheck(check('REGISTRATION FINDING', 2, 1), 'registered-twice').inStage).toBe(true);
    expect(cardFromCheck(check('REGISTRATION FINDING', 2, 1), 'not-started').inStage).toBe(false);
    expect(cardFromCheck(check('GENERATING', 1, 1, 1_000_000_000n), 'working-one').inStage).toBe(true);
    expect(cardFromCheck(check('RAMPING', 1, 10), 'ready').inStage).toBe(false);
  });
  it('the leak scan catches addresses, keys and ids, the header name and secrets, and passes clean text', () => {
    expect(leaks('stake_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq')).toContain('a Cardano address');
    expect(leaks('mn_dust_preprod1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toContain('a Midnight address');
    expect(leaks('0123456789abcdef0123456789abcdef0123456789abcdef01234567')).toContain('a key, credential or transaction id');
    expect(leaks('fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210')).toContain('a key, credential or transaction id');
    expect(leaks('dmtr-api-key: x')).toContain('the indexer auth header name');
    expect(leaks('value sekret-12345 here', ['sekret-12345'])).toContain('a secret value');
    expect(leaks(JSON.stringify(cardFromCheck(check('RAMPING', 1, 10), 'building-up')))).toEqual([]);
  });
});

describe('demo data job: merging runs', () => {
  const cfg: WalletConfig[] = [
    { id: 'pending', stage: 'not-started', stake: null, todo: 'not created yet' },
    { id: 'a', stage: 'working-one', stake: 'x' },
  ];
  const good = cardFromCheck(check('GENERATING', 1, 1, 1_000_000_000n), 'working-one');
  const moved: Card = cardFromCheck(check('RAMPING', 1, 10), 'working-one');
  it('a failed check keeps the previous card and marks the run failed; a pending wallet says so', () => {
    const first = merge(cfg, { a: good }, undefined, NOW, 'preprod');
    expect(first.refreshFailed).toBe(false);
    expect(first.wallets.pending).toEqual({ card: null, pending: 'not created yet' });
    expect(first.wallets.a.lastInStage).toEqual(good);
    const second = merge(cfg, { a: { error: 'check could not run (exit 1)' } }, first, NOW + 1800, 'preprod');
    expect(second.refreshFailed).toBe(true);
    expect(second.wallets.a.card).toEqual(good);
    expect(second.wallets.a.error).toMatch(/could not run/);
  });
  it('keeps the last card from the stage when a wallet leaves it, and reports the move once', () => {
    const first = merge(cfg, { a: good }, undefined, NOW, 'preprod');
    const second = merge(cfg, { a: moved }, first, NOW + 1800, 'preprod');
    expect(second.wallets.a.card).toEqual(moved);
    expect(second.wallets.a.lastInStage).toEqual(good);
    expect(leftStage(first, second)).toEqual(['a']);
    expect(leftStage(second, merge(cfg, { a: moved }, second, NOW + 3600, 'preprod'))).toEqual([]);
  });
});

describe('demo screens: plain words', () => {
  const live = (card: Card): Live['wallets'][string] => ({ card });
  it('badges are Not started, Needs fixing, Working, Building up', () => {
    expect(badge({ verdict: 'REGISTRATION FINDING', registrations: 0 })).toEqual({ label: 'Not started', tone: 'gray' });
    expect(badge({ verdict: 'REGISTRATION FINDING', registrations: 2 }).label).toBe('Needs fixing');
    expect(badge({ verdict: 'GENERATING', registrations: 1 }).label).toBe('Working');
    expect(badge({ verdict: 'READY', registrations: 1 }).label).toBe('Working');
    expect(badge({ verdict: 'RAMPING', registrations: 1 }).label).toBe('Building up');
  });
  it('no card says FINDING, key, output or a command outside its engineer details', () => {
    const views = [
      cardView('not-started', { card: null, pending: 'x' }, NOW),
      cardView('registered-twice', { card: null, pending: 'x' }, NOW),
      cardView('working-one', live(cardFromCheck(check('GENERATING', 1, 1, 1_000_000_000n), 'working-one')), NOW, 'key C'),
      cardView('building-up', json('data/recorded/building-up.json'), NOW, 'key A'),
      cardView('ready', live(cardFromCheck(check('RAMPING', 1, 10), 'ready')), NOW, 'key A'),
      cardView('ready', live(cardFromCheck(check('READY', 1, 10), 'ready')), NOW, 'key A'),
    ];
    for (const v of views) {
      const visible = [v.title, v.badge.label, v.tag, v.say, v.figure, v.note, v.count].join(' ');
      expect(visible).not.toMatch(/checked \d+ min|refreshed every/);
      expect(visible).not.toMatch(/FINDING|GENERATING|RAMPING|READY\b|\bkey [A-D]\b|\boutputs?\b|UTXO|deregister|--keep|--into|night-sponsor-kit|calculated/);
    }
    expect(views[0].badge.label).toBe('Not started');
    expect(views[2].say).toBe('Registered once and counted. It can pay for one transaction at a time. Split it if you need more at once.');
  });
  it('the building-up card is key A\'s first reading after its split, 18 December, tagged as a recording', () => {
    const v = cardView('building-up', json('data/recorded/building-up.json'), NOW, 'key A');
    expect(v.tag).toBe('Recording, 18 December 2026');
    expect(v.figure).toBe('Each 39 of 500 DUST, full on 24 December');
    expect(v.eng).toMatch(/wallet: key A[\s\S]*395\.9893 DUST, over its ten equal parts/);
    expect(v.badge.label).toBe('Building up');
  });
  it('the ready wallet before it is full is "Almost ready", and says when; checked cards carry no tag or time', () => {
    const v = cardView('ready', live(cardFromCheck(check('RAMPING', 1, 10), 'ready')), NOW, 'key A');
    expect(v.title).toBe('Almost ready');
    expect(v.say).toMatch(/Every part is full on 25 December/);
    expect(v.tag).toBe('');
    expect(cardView('ready', live(cardFromCheck(check('READY', 1, 10), 'ready')), NOW).title).toBe('Ready, ten parts');
  });
  it('the Setup stages label: when the wallets were last checked, from the data branch, or a dated snapshot when that cannot be read', () => {
    const note = 'The card marked Recording is from earlier.';
    const checked = (min: number, refreshFailed = false) => liveLabel({ generatedAt: NOW - min * 60, refreshFailed }, NOW);
    expect(checked(180)).toEqual(['Real wallets on a test network, last checked 3 h ago', note]);
    expect(checked(114)[0]).toMatch(/last checked 2 h ago$/);
    expect(checked(7)[0]).toMatch(/last checked less than 1 h ago$/);
    expect(checked(125, true)[1]).toBe(`${note} The latest check of some of them failed; those cards say so.`);
    const snap = liveLabel({ generatedAt: Date.UTC(2026, 11, 23, 18, 4) / 1000, refreshFailed: false }, NOW, 'snapshot');
    expect(snap).toEqual(['Snapshot, taken 23 December 2026, 18:04 UTC', 'These are real wallets on a test network, as they were then. The card marked Recording is from earlier still.']);
    expect(liveLabel(null, NOW)[0]).toBe('Unavailable');
    expect(LIVE_URL).toBe('https://raw.githubusercontent.com/mbs-midnight/night-sponsor-kit/demo-data/live.json');
    const failed = cardView('working-one', { card: cardFromCheck(check('GENERATING', 1, 1, 1_000_000_000n), 'working-one'), error: 'x' }, NOW + 7200);
    expect(failed.note).toMatch(/^The latest check of this wallet failed\. Shown: the last good one, from about 2 h ago\.$/);
  });
  it('the site ships a snapshot of the wallet data, used when the data branch cannot be read', () => {
    const snap = json('data/live.json');
    expect(snap.format).toBe(1);
    expect(Object.keys(snap.wallets).sort()).toEqual(['not-started', 'one-part', 'ready', 'registered-twice']);
    const js = readFileSync(join(SITE, 'assets/stages.js'), 'utf8');
    expect(js).toContain("const live = branch?.format === 1 ? branch : await load('data/live.json');");
  });
  it('no page is for search engines: noindex on every page, robots.txt and a header', () => {
    for (const f of readdirSync(SITE).filter((n) => n.endsWith('.html'))) expect([f, readFileSync(join(SITE, f), 'utf8')]).toEqual([f, expect.stringContaining('<meta name="robots" content="noindex, nofollow">')]);
    expect(readFileSync(join(SITE, 'robots.txt'), 'utf8')).toMatch(/User-agent: \*\nDisallow: \/\n/);
    expect(json('vercel.json').headers[0].headers).toEqual([{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }]);
  });
  it('each screen carries its one label, in its words', () => {
    const src = (f: string) => readFileSync(join(SITE, f), 'utf8');
    expect(src('assets/ten.js')).toContain("label('Recording', 'A real test on 13 December 2026, played back faster. The sponsor sent these ten itself; no users were involved.')");
    expect(src('assets/sign.js')).toContain("label('Real examples', 'The kit built these transactions. They can\\u2019t be signed here.')");
    expect(src('assets/stages.js')).toContain("label(...liveLabel(live, now, branch?.format === 1 ? 'branch' : 'snapshot'));");
    expect(src('assets/wrong.js')).toMatch(/label\('Recording', `This happened to a real test wallet, .* Times are recorded\. DUST was read from the wallet on \$\{day\(first\.at\)\.split\(' '\)\[0\]\} and \$\{day\(final\.at\)\}; every other amount is calculated from the times\.`\)/);
    expect(src('assets/wrong.js') + src('wrong.html')).not.toMatch(/\bmeasured\b/);
    expect(src('index.html')).toContain('Everything in this demo comes from real wallets on test networks, apart from figures marked as calculated. Nothing is simulated.');
    for (const f of ['ten.html', 'wrong.html', 'stages.html']) expect(src(f)).not.toMatch(/class="(banner|chip)"|refreshed every/);
    // Setup stages says the registered-twice point once, on the card.
    expect(src('stages.html')).not.toMatch(/makes no DUST until it is fixed/);
    // What you would sign: the fee rounded, the exact one in engineer details.
    expect(src('assets/sign.js')).toContain("el('dd', {}, `about ${fmt(Number(f.feeLovelace) / 1e6, 2)} ADA`)");
    expect(src('assets/sign.js')).toContain('`fee: ${ada(f.feeLovelace)} (${f.feeLovelace} lovelace)`');
  });
  it('nothing the site says calls these wallets live, engineer details included', () => {
    const w = json('data/live.json').wallets;
    const said = [
      ...liveLabel({ generatedAt: NOW - 7200, refreshFailed: true }, NOW), ...liveLabel({ generatedAt: NOW, refreshFailed: true }, NOW, 'snapshot'),
      ...Object.values(w).flatMap((s) => { const v = cardView((s as { card: Card }).card.stage, s, NOW, 'key A'); return [v.title, v.tag, v.say, v.note, v.figure, v.eng]; }),
      ...readdirSync(SITE).filter((n) => n.endsWith('.html')).map((f) => readFileSync(join(SITE, f), 'utf8').replace(/aria-live/g, '')),
    ];
    for (const t of said) expect(t).not.toMatch(/\blive\b/i);
    expect(readFileSync(join(SITE, 'assets/wrong.js'), 'utf8')).not.toMatch(/\blive\b/i);
  });
  it('the job runs every 3 hours, away from the hour and the half hour', () => {
    expect(readFileSync(join(SITE, '../../.github/workflows/demo.yml'), 'utf8')).toMatch(/- cron: '17 \*\/3 \* \* \*'/);
  });
});

describe('demo replays', () => {
  const wrong = json('data/replay-wrong.json');
  it('when it goes wrong: the totals the ledger formula gives at each recorded time', () => {
    expect(wrongTotals(wrong, wrong.oldStop).total.toFixed(3)).toBe('2067.428');
    expect(wrongTotals(wrong, wrong.third).total.toFixed(2)).toBe('2065.66');
    expect(wrongTotals(wrong, wrong.newStart).total.toFixed(3)).toBe('2062.873');
    expect(new Date(wrongTotals(wrong, wrong.newStart).oldEmptyAt * 1000).toISOString()).toBe('2026-12-24T12:59:42.000Z');
    expect(wrong.newStart - wrong.oldStop).toBe(551);
  });
  it('when it goes wrong: both readings from the wallet match the formula and the saved files, and the replay ends at the last', () => {
    const [first, final] = wrong.readings;
    for (const [r, file] of [[first, '2026-12-23'], [final, '2026-12-26']]) {
      const t = wrongTotals(wrong, r.at);
      expect(t.total).toBeCloseTo(r.total, 5);
      expect(t.neu).toBeCloseTo(r.neu, 5);
      expect(t.old).toBeCloseTo(r.old ?? 0, 5);
      const saved = json(`../readings/key-d-wallet-${file}.json`);
      expect([Date.parse(saved.valuedAt) / 1000, saved.totalDust]).toEqual([r.at, r.total]);
    }
    expect(final.old).toBeNull();
    expect(final.total).toBeGreaterThan(first.total);
    const k = wrongKeyframes(wrong);
    expect(clockAt(k, 90)).toBe(final.at);
    expect(wrong.recordedThrough).toBe(new Date(final.at * 1000).toISOString().slice(0, 10));
  });
  it('the shipped snapshot has key A ready, with every part full', () => {
    const v = cardView('ready', json('data/live.json').wallets.ready, NOW, 'key A');
    expect([v.title, v.badge.label, v.figure]).toEqual(['Ready, ten parts', 'Working', 'Each 500 of 500 DUST']);
  });
  it('when it goes wrong: what it cost, in minutes and typical transactions at the estimator\'s mainnet fee', () => {
    const gapDust = wrongTotals(wrong, wrong.oldStop).total - wrongTotals(wrong, wrong.newStart).total;
    expect(Math.round((wrong.newStart - wrong.oldStop) / 60)).toBe(9);
    expect(Math.round(gapDust / wrong.typicalFeeDust)).toBe(17);
    expect(Math.round(Math.floor(wrongTotals(wrong, wrong.oldStop).total) / wrong.typicalFeeDust / 100) * 100).toBe(7700);
    expect(wrong.typicalFeeSource).toMatch(/call_typical.*mainnet/);
    const js = readFileSync(join(SITE, 'assets/wrong.js'), 'utf8');
    expect(js).toContain('This one was fixed in ${gapMin} minutes. Left alone, the wallet would have gone on making nothing.');
    expect(js).toContain('Enough for about ${txs(gapDust)} typical transactions.');
    expect(js).toMatch(/The gap is \$\{gap\} s/);
    expect(js).toMatch(/the typical fee on mainnet/);
    expect(js).not.toMatch(/\$\{gap\} (seconds|s with)/);
  });
  it('when it goes wrong: about 90 s, the clock passes each event at its step', () => {
    const k = wrongKeyframes(wrong);
    expect(k[k.length - 1][0]).toBe(90);
    expect(clockAt(k, 30)).toBe(wrong.oldStop);
    expect(clockAt(k, 50)).toBe(wrong.newStart);
    expect(clockAt(k, 62)).toBe(wrong.newStart); // the gap step holds the clock at the fix
    expect([0, 8, 30, 40, 50, 60, 66, 89].map(stepAt)).toEqual([0, 1, 2, 3, 4, 5, 6, 6]);
  });
  it('ten at once: ten parts taken in the recorded order, then the eleventh has to wait, then all ten land', () => {
    const fx = json('data/replay-ten.json');
    expect(fx.builds.filter((b: { refused: boolean }) => !b.refused)).toHaveLength(10);
    expect(fx.blocks).toEqual([519755]);
    const frames = tenFrames(fx);
    expect(frames[1].caption).toBe('Transaction 1 takes part 4.');
    expect(frames.find((f) => f.phase === 'wait')!.caption).toBe('The eleventh has to wait until a part is free.');
    const end = frames[frames.length - 1];
    expect(end.phase).toBe('landed');
    expect(Object.keys(end.taken)).toHaveLength(10);
    expect(readFileSync(join(SITE, 'ten.html'), 'utf8')).toMatch(/The eleventh has to wait until a part is free\./);
  });
  it('the fixtures builders keep only plain fields', () => {
    expect(tenFixture({ start: { at: 'x', coins: [{ dust: 1, ratePerHour: 2 }] }, builds: [{ k: 1, outcome: 'built and held', ms: 5, coinTaken: [`${'ab'.repeat(32)}#3`] }], submitAllMs: 9, includedIn: [{ height: 7, timestamp: 0 }] }).builds[0]).toEqual({ k: 1, ms: 5, part: 4, refused: false, why: null });
    const f = signFixture({ kind: 'x', network: 'preprod', createdAt: '2026-12-23T00:00:00Z', fee: '1', ttl: { time: '2026-12-24T00:00:00Z' }, inputs: [], outputs: [], signers: ['c'], credential: 'c', invariants: [] }, 'split');
    expect(f).toMatchObject({ validHours: 24, signers: { payment: 0, stake: true } });
  });
});

describe('demo: nothing committed under demo/ leaks', () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  it('the saved readings (not served yet) are free of addresses, keys, ids and the header name', () => {
    const dir = join(SITE, '..', 'readings');
    const files = walk(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect([f, leaks(readFileSync(f, 'utf8'))]).toEqual([f, []]);
  });
  it('every data file and page is free of addresses, keys, ids and the header name', () => {
    // Everything the deployment serves, the shipped live.json snapshot included; the fonts are binary.
    const files = walk(SITE).filter((f) => !f.endsWith('.woff2'));
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect([f, leaks(readFileSync(f, 'utf8'))]).toEqual([f, []]);
  });
  it('the site requests nothing from elsewhere but its own data branch: fonts are served with it, and the only outside link is the estimator', () => {
    const code = walk(SITE).filter((f) => /\.(html|css|js)$/.test(f));
    for (const f of code) {
      const urls = readFileSync(f, 'utf8').match(/https?:\/\/[^\s'")<>]+/g) ?? [];
      expect([f, urls.filter((u) => !u.startsWith('https://night-fee-estimator.vercel.app') && u !== 'http://www.w3.org/2000/svg' && u !== 'https://raw.githubusercontent.com/mbs-midnight/night-sponsor-kit/demo-data/live.json')]).toEqual([f, []]);
    }
  });
  it('the first screen says the 470 NIGHT is for mainnet', () => {
    expect(readFileSync(join(SITE, 'index.html'), 'utf8')).toMatch(/For example, on mainnet[\s\S]*1,000 typical transactions a day needs about 470 NIGHT/);
  });
});
