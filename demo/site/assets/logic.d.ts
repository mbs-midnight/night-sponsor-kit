// Types for logic.js, for the tests (the site loads the .js directly).
import type { Card } from '../../scripts/card.js';
export interface Badge { label: string; tone: 'gray' | 'red' | 'teal' | 'indigo' }
export interface CardView { title: string; tag: string; badge: Badge; say: string; bars: number[]; count: string; figure: string; note: string; eng: string }
export interface WrongFixture { night: number; rateSpeckPerStarPerS: number; oldStart: number; countedAfterHours: number; oldStop: number; third: number; newStart: number; readings: { at: number; old: number | null; neu: number; total: number }[]; [k: string]: unknown }
export interface TenFixture { parts: number; builds: { k: number; ms: number; part: number | null; refused: boolean }[]; [k: string]: unknown }
export interface TenFrame { ms: number; taken: Record<number, number>; waiting: boolean; phase: 'free' | 'take' | 'wait' | 'send' | 'landed'; caption: string }
export const SPECK_PER_DUST: number;
export const STAR_PER_NIGHT: number;
export function dust(speck: string): number;
export function night(star: string): number;
export function fmt(n: number, dp?: number): string;
export function day(unix: number): string;
export function hhmm(unix: number): string;
export function badge(card: Pick<Card, 'verdict' | 'registrations'>): Badge;
export function figure(card: Card, stage: string): string;
export function cardView(stage: string, state: unknown, now: number, name?: string): CardView;
export const LIVE_URL: string;
export function liveLabel(live: { generatedAt: number; refreshFailed: boolean } | null, now: number, from?: 'branch' | 'snapshot'): [string, string];
export function freshness(live: { generatedAt: number; refreshFailed: boolean } | null, now: number): { minutes: number | null; stale: boolean; failed: boolean; last: string | null };
export function wrongTotals(fx: WrongFixture, t: number): { old: number; neu: number; total: number; oldEmptyAt: number };
export function wrongKeyframes(fx: WrongFixture): [number, number][];
export function clockAt(frames: [number, number][], p: number): number;
export function stepAt(p: number): number;
export const WRONG_STEP_STARTS: number[];
export function tenFrames(fx: TenFixture): TenFrame[];
