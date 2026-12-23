// split: what is read from the two chains (one serializable object, so a
// recorded copy replays offline), and the decision made from it alone.
import { stakeAddressOf } from '../cardano/address.js';
import { checkSplit, refOf, type InvariantResult, type StakeUtxo } from '../cardano/invariants.js';
import { cardanoParams, type CardanoParams, type KoiosClient } from '../cardano/koios.js';
import { liveRegistrations, type Registration } from '../cardano/registrations.js';
import { buildSplit, SplitRefused, starOf, type BuiltSplit } from '../cardano/split-tx.js';
import { dustState, type DustStatus, type IndexerClient } from '../midnight/indexer.js';
import { NETWORKS, waitText, type NetworkKey } from '../networks.js';

export interface SplitFacts {
  net: NetworkKey;
  /** When the facts were read, Unix seconds. */
  now: number;
  stake: string;
  credential: string;
  live: Registration[];
  utxos: StakeUtxo[];
  params: CardanoParams;
  /** Midnight's view of the stake key; absent with --allow-before-active. */
  midnight?: { status: DustStatus };
}

interface KoiosStakeUtxo {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  block_time: number;
  reference_script?: unknown;
  asset_list?: { policy_id: string; asset_name: string | null; quantity: string }[] | null;
}

const PAGE = 1000;

/** Every UTXO at the stake key, with its tokens. */
export async function stakeUtxos(koios: KoiosClient, stake: string): Promise<StakeUtxo[]> {
  const out: StakeUtxo[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const rows = await koios.post<KoiosStakeUtxo[]>(`/account_utxos?offset=${offset}&limit=${PAGE}&order=tx_hash.asc,tx_index.asc`, { _stake_addresses: [stake], _extended: true });
    for (const r of rows) {
      out.push({
        tx: r.tx_hash,
        ix: r.tx_index,
        address: r.address,
        lovelace: BigInt(r.value),
        assets: (r.asset_list ?? []).map((a) => ({ policy: a.policy_id, name: a.asset_name ?? '', quantity: BigInt(a.quantity) })),
        time: r.block_time,
        referenceScript: Boolean(r.reference_script),
      });
    }
    if (rows.length < PAGE) break;
  }
  return out;
}

export interface GatherSplitInput {
  net: NetworkKey;
  credential: string;
  now: number;
  koios: KoiosClient;
  /** Absent with --allow-before-active: Midnight is not asked. */
  indexer?: IndexerClient;
}

export async function gatherSplitFacts(i: GatherSplitInput): Promise<SplitFacts> {
  const net = NETWORKS[i.net];
  const stake = stakeAddressOf(net, i.credential);
  const live = await liveRegistrations(i.koios, net, i.credential);
  const utxos = await stakeUtxos(i.koios, stake);
  const params = await cardanoParams(i.koios);
  const midnight = i.indexer && live.length === 1 ? { status: (await dustState(i.indexer, stake)).status } : undefined;
  return { net: i.net, now: i.now, stake, credential: i.credential, live, utxos, params, ...(midnight ? { midnight } : {}) };
}

/** What to make: a plan's layout, or (split --into N) N equal UTXOs of whatever the key holds. */
export interface SplitLayout {
  utxoCount: number;
  /** The plan's NIGHT, in STAR; absent with --into. */
  nightStar?: bigint;
  /** The plan's sizes; absent with --into. */
  sizesStar?: readonly bigint[];
}

export interface SplitOptions {
  layout: SplitLayout;
  to?: string;
  ttlHours: number;
  allowBeforeActive: boolean;
}

export type SplitDecision =
  | { kind: 'refused'; reason: string }
  | { kind: 'invariant-failed'; built: BuiltSplit; result: InvariantResult }
  | { kind: 'built'; built: BuiltSplit; result: InvariantResult & { split: NonNullable<InvariantResult['split']> } };

const NO_REREGISTER = 'Do not register again.';
const hoursAgo = (now: number, t: number): string => `${((now - t) / 3600).toFixed(1)} h`;

/** Preconditions, the build, and the invariants, from the facts alone. */
export function decideSplit(f: SplitFacts, o: SplitOptions): SplitDecision {
  const net = NETWORKS[f.net];
  const refused = (reason: string): SplitDecision => ({ kind: 'refused', reason });

  if (f.live.length === 0) return refused(`this stake key has no live registration on Cardano ${f.net}. Register once with \`night-sponsor-kit register\` (or in the cNgD DApp), wait until \`night-sponsor-kit check\` says SPLIT next, then split.`);
  if (f.live.length > 1) return refused(`this stake key has ${f.live.length} live registrations, so Midnight counts none of them, and UTXOs made now would not count either. Follow the cNIGHT→DUST duplicate registrations runbook first. ${NO_REREGISTER}`);
  const reg = f.live[0];
  if (!o.allowBeforeActive) {
    const s = f.midnight?.status;
    const following = s?.utxoTxHash === reg.tx && s?.utxoOutputIndex === reg.ix;
    if (!s || !s.registered || (s.utxoTxHash && !following)) {
      return refused(`Midnight has not picked up the registration ${refOf(reg)} yet (made ${hoursAgo(f.now, reg.time)} ago; it takes ${waitText(net)}). You don't need to wait: add --allow-before-active to split now. The registration is in a Cardano block, and Midnight applies it before the split's UTXOs, which count from the split's block. This is measured on preprod (key A, 2026-12-17: a split in a later Cardano block than the registration, made before Midnight applied it, had all 10 UTXOs counted from the split's block) and on mainnet (Dec 2026: the same, with 2 UTXOs). ${NO_REREGISTER}`);
    }
  }

  // Already laid out as planned, after the registration: nothing to do.
  const cnight = f.utxos.filter((u) => starOf(net, u) > 0n);
  if (cnight.length === o.layout.utxoCount && cnight.every((u) => u.time >= reg.time)) {
    const sizes = cnight.map((u) => starOf(net, u));
    const max = sizes.reduce((a, b) => (b > a ? b : a));
    const min = sizes.reduce((a, b) => (b < a ? b : a));
    if (max - min <= 1n) return refused(`the cNIGHT is already in ${cnight.length} equal UTXOs made after the registration, as asked. Nothing to split; run \`night-sponsor-kit check\`.`);
  }

  let built: BuiltSplit;
  try {
    built = buildSplit({ net, params: f.params, credential: f.credential, utxos: f.utxos, n: o.layout.utxoCount, planStar: o.layout.nightStar, to: o.to, ttlHours: o.ttlHours });
  } catch (e) {
    if (e instanceof SplitRefused) return refused(e.message);
    throw e;
  }
  const result = checkSplit(built.tx, {
    net,
    params: f.params,
    credential: f.credential,
    utxos: new Map(f.utxos.map((u) => [refOf(u), u])),
    n: o.layout.utxoCount,
    planSizes: o.layout.sizesStar,
    tipSlot: f.params.tipSlot,
  });
  if (result.failures.length || !result.split) return { kind: 'invariant-failed', built, result };
  return { kind: 'built', built, result: { ...result, split: result.split } };
}
