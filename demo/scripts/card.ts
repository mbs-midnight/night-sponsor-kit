// demo: the slim card the site reads, from the kit's own `check --json`.
// Only counts, amounts and times: no addresses, transaction ids or keys. Every time is rounded to the
// hour, and each part's DUST is what it generated in the whole hours that really passed (rounded down),
// so a figure is never above the true one and gives no time more exactly than the hour.
import { CAP_SPECK_PER_STAR, generatedNow, secondsTo } from '../../src/midnight/dust.js';

export const STAGES = ['not-started', 'registered-twice', 'working-one', 'building-up', 'ready'] as const;
export type Stage = (typeof STAGES)[number];

export interface Part {
  /** cNIGHT backing this part, in STAR (decimal string). */
  night: string;
  /** DUST it holds, in SPECK (decimal string), by the ledger's formula, before fees: whole hours only. */
  dust: string;
  /** Its cap, in SPECK. */
  cap: string;
  /** When Midnight counts it from, Unix seconds, to the hour. */
  ctime: number;
}

export interface Card {
  /** The stage this wallet stands for. */
  stage: Stage;
  /** When check read the chains, Unix seconds, to the hour. */
  at: number;
  /** check's verdict word, for the engineer details. */
  verdict: string;
  /** Live registrations on Cardano. */
  registrations: number;
  /** Midnight counts the key as registered. */
  counted: boolean;
  /** cNIGHT held, in STAR. */
  nightStar: string;
  /** Generating parts, largest first. */
  parts: Part[];
  /** Outputs whose backing NIGHT was spent, still decaying. */
  decaying: number;
  /** When every part is full, Unix seconds; null with no parts. */
  fullAt: number | null;
  /** The wallet is at the stage it stands for. */
  inStage: boolean;
}

/** To the nearest hour, Unix seconds. */
export const toHour = (t: number): number => Math.round(t / 3600) * 3600;

/** check --json writes bigints as "123n". */
const big = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  if (typeof v === 'string') return BigInt(v.replace(/n$/, '') || '0');
  return 0n;
};

interface CheckJson {
  verdict: string;
  facts: {
    now: number;
    live?: unknown[];
    utxos?: { star?: unknown }[];
    midnight?: {
      status?: { registered?: boolean };
      perUtxo?: { outputs?: { value: unknown; initialValue: unknown; ctime: number; dtime: number | null }[] };
    };
  };
}

export function inStage(stage: Stage, verdict: string, registrations: number, parts: number): boolean {
  switch (stage) {
    case 'not-started': return verdict === 'REGISTRATION FINDING' && registrations === 0;
    case 'registered-twice': return verdict === 'REGISTRATION FINDING' && registrations >= 2;
    case 'working-one': return verdict === 'GENERATING' && parts === 1;
    case 'building-up': return verdict === 'RAMPING';
    case 'ready': return verdict === 'READY';
  }
}

export function cardFromCheck(json: CheckJson, stage: Stage): Card {
  const f = json.facts;
  const at = toHour(f.now);
  const outputs = f.midnight?.perUtxo?.outputs ?? [];
  const parts: Part[] = outputs
    .filter((o) => o.dtime === null || o.dtime === undefined)
    .map((o) => {
      const star = big(o.value);
      const hours = Math.max(0, Math.floor((f.now - o.ctime) / 3600)) * 3600;
      return { night: star.toString(), dust: generatedNow(star, big(o.initialValue), 0, hours).toString(), cap: (star * CAP_SPECK_PER_STAR).toString(), ctime: toHour(o.ctime) };
    })
    .sort((a, b) => (BigInt(b.night) > BigInt(a.night) ? 1 : BigInt(b.night) < BigInt(a.night) ? -1 : a.ctime - b.ctime));
  const toFull = parts.map((p) => secondsTo(BigInt(p.cap), BigInt(p.dust), BigInt(p.night)));
  const registrations = f.live?.length ?? 0;
  return {
    stage,
    at,
    verdict: json.verdict,
    registrations,
    counted: Boolean(f.midnight?.status?.registered),
    nightStar: (f.utxos ?? []).reduce((s, u) => s + big(u.star), 0n).toString(),
    parts,
    decaying: outputs.length - parts.length,
    fullAt: parts.length ? toHour(at + Math.max(...toFull)) : null,
    inStage: inStage(stage, json.verdict, registrations, parts.length),
  };
}

/** What must never be published: addresses, 28-to-32-byte hex (keys, credentials, ids), the Demeter header, and any secret given. */
export function leaks(text: string, secrets: string[] = []): string[] {
  const found: string[] = [];
  const patterns: [string, RegExp][] = [
    ['a Cardano address', /\b(stake|addr)(_test)?1[02-9ac-hj-np-z]{20,}/],
    ['a Midnight address', /\bmn_[a-z_]*1[02-9ac-hj-np-z]{20,}/],
    ['a key, credential or transaction id', /\b[0-9a-f]{56}(?:[0-9a-f]{8})?\b/i],
    ['the indexer auth header name', /dmtr-api-key/i],
  ];
  for (const [what, re] of patterns) if (re.test(text)) found.push(what);
  for (const s of secrets) if (s.length >= 8 && text.includes(s)) found.push('a secret value');
  return found;
}
