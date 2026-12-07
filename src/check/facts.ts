// check: everything read from the two chains, as one serializable object.
// report() decides from these facts alone, so recorded facts replay offline.
import { dustAddressOf, stakeAddressOf } from '../cardano/address.js';
import type { KoiosClient } from '../cardano/koios.js';
import {
  cnightUtxos,
  credentialsForDust,
  liveRegistrations,
  registrationHistory,
  type CnightUtxo,
  type HistoryEvent,
  type Registration,
} from '../cardano/registrations.js';
import { dustState, probeSchema, registeredTo, type DustRegistration, type DustStatus, type GenerationOutput, type IndexerClient } from '../midnight/indexer.js';
import { NETWORKS, NETWORK_KEYS, type NetworkKey } from '../networks.js';
import type { Plan } from '../plan/model.js';

/** What check needs from plan.json. */
export interface PlanSummary {
  network: string;
  utxoCount: number;
  sizesStar: bigint[];
  nightStar: bigint;
  readyBy: 'share' | 'cap';
  sizedBy: string;
  shareDust: number;
}

export function summarizePlan(plan: Plan): PlanSummary {
  return {
    network: plan.network,
    utxoCount: plan.layout.utxoCount.value,
    sizesStar: plan.layout.utxoSizesStar.value.map((s) => BigInt(s)),
    nightStar: BigInt(plan.layout.nightToHold.value),
    readyBy: plan.ready.readyBy,
    sizedBy: plan.estimator.sizedBy,
    shareDust: plan.ready.shareDustPerUtxo.value,
  };
}

export interface MidnightFacts {
  status: DustStatus;
  registrations: DustRegistration[];
  /** Per-UTXO generation outputs from the subscription, when it worked. */
  perUtxo?: { outputs: GenerationOutput[]; atBlock: number };
  /** Why per-UTXO data is missing, when it is. */
  perUtxoError?: string;
}

export interface CheckFacts {
  net: NetworkKey;
  /** When the facts were read, Unix seconds. */
  now: number;
  stake: string;
  credential: string;
  live: Registration[];
  others: { net: NetworkKey; count: number }[];
  history?: { events: HistoryEvent[]; read: number };
  utxos: CnightUtxo[];
  midnight?: MidnightFacts;
  midnightSkipped?: boolean;
  /** Other stake keys Midnight counts for the same DUST address, and their cNIGHT. */
  shared?: { stakes: string[]; utxos: CnightUtxo[] };
  expectDust?: string;
  plan?: PlanSummary;
}

export interface GatherInput {
  net: NetworkKey;
  credential: string;
  expectDust?: string;
  cardanoOnly: boolean;
  plan?: PlanSummary;
  now: number;
  koios: KoiosClient;
  /** Koios clients for the other networks, for the "registered elsewhere" hint. */
  otherKoios: Partial<Record<NetworkKey, KoiosClient>>;
  indexer?: IndexerClient;
}

/** The "registered on another network" hint is skipped if it takes longer than this. */
const HINT_TIMEOUT_MS = 15_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
}

export async function gatherFacts(input: GatherInput): Promise<CheckFacts> {
  const net = NETWORKS[input.net];
  const stake = stakeAddressOf(net, input.credential);
  const live = await liveRegistrations(input.koios, net, input.credential);
  const others: CheckFacts['others'] = [];
  for (const other of NETWORK_KEYS.filter((k) => k !== input.net)) {
    const k = input.otherKoios[other];
    if (!k) continue;
    try {
      const found = await withTimeout(liveRegistrations(k, NETWORKS[other], input.credential), HINT_TIMEOUT_MS);
      if (found.length) others.push({ net: other, count: found.length });
    } catch {
      /* another network's answer is only a hint */
    }
  }
  const utxos = await cnightUtxos(input.koios, net, [stake]);
  const history = await registrationHistory(input.koios, net, stake, input.credential);

  let midnight: MidnightFacts | undefined;
  let shared: CheckFacts['shared'];
  if (!input.cardanoOnly && input.indexer) {
    const schema = await probeSchema(input.indexer);
    if (!schema.status || !schema.generations) {
      throw new Error('this indexer has no dustGenerationStatus/dustGenerations query; point INDEXER_URL at a DUST-enabled (ledger 9) indexer');
    }
    const state = await dustState(input.indexer, stake);
    midnight = { ...state };
    const dust = live.length === 1 ? live[0].dust : undefined;
    if (dust && state.status.registered) {
      const dustAddress = dustAddressOf(net, dust);
      if (schema.subscription) {
        const r = await input.indexer.perUtxo(dustAddress, dust);
        if (r.error === undefined) midnight.perUtxo = { outputs: r.outputs, atBlock: r.atBlock };
        else midnight.perUtxoError = r.error;
      } else {
        midnight.perUtxoError = 'this indexer has no dustGenerations subscription with the arguments the kit uses';
      }
      const otherCreds = await credentialsForDust(input.koios, net, dust, input.credential);
      if (otherCreds.length) {
        const counted = await registeredTo(input.indexer, otherCreds.map((c) => stakeAddressOf(net, c)), dustAddress);
        if (counted.length) shared = { stakes: counted, utxos: await cnightUtxos(input.koios, net, counted) };
      }
    }
  }
  return {
    net: input.net,
    now: input.now,
    stake,
    credential: input.credential,
    live,
    others,
    history,
    utxos,
    ...(midnight ? { midnight } : {}),
    ...(input.cardanoOnly ? { midnightSkipped: true } : {}),
    ...(shared ? { shared } : {}),
    ...(input.expectDust ? { expectDust: input.expectDust } : {}),
    ...(input.plan ? { plan: input.plan } : {}),
  };
}

// ---- JSON with bigints, for fixtures and --json ----------------------------

/** JSON with every bigint written as "<digits>n". */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v), 2);
}

/** The inverse of toJson. */
export function fromJson<T>(text: string): T {
  return JSON.parse(text, (_k, v) => (typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as T;
}
