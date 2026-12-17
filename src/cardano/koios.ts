// Koios (keyless Cardano reads). KOIOS_URL overrides the network default;
// KOIOS_TOKEN, if set, is sent as a bearer token for the higher rate limit.
import { RemoteError, addSecret, hostOf, requestJson, type Fetcher } from '../http.js';
import type { NetworkConfig } from '../networks.js';

export interface KoiosClient {
  readonly base: string;
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export function koiosClient(fetcher: Fetcher, net: NetworkConfig, env: NodeJS.ProcessEnv = process.env): KoiosClient {
  const base = (env.KOIOS_URL?.trim() || net.koiosUrl).replace(/\/+$/, '');
  const token = env.KOIOS_TOKEN?.trim();
  addSecret(token);
  const headers: Record<string, string> = { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const call = async <T>(path: string, init: RequestInit): Promise<T> => {
    const url = `${base}${path}`;
    const { status, body } = await requestJson<T>(fetcher, url, init);
    if (status !== 200) throw new RemoteError(`Koios (${hostOf(url)}) answered HTTP ${status} for ${path.split('?')[0]}: ${JSON.stringify(body).slice(0, 200)}`);
    return body;
  };
  return {
    base,
    get: (path) => call(path, { headers }),
    post: (path, body) => call(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  };
}

/** The Cardano protocol parameters the kit computes with, from one epoch. */
export interface CardanoParams {
  epoch: number;
  /** Absolute slot and its time at the tip when read; for TTLs. */
  tipSlot: number;
  tipTime: number;
  minFeeA: bigint;
  minFeeB: bigint;
  coinsPerUtxoByte: bigint;
  maxTxSize: number;
  maxValSize: number;
  keyDeposit: bigint;
  poolDeposit: bigint;
  /** Plutus parameters, where the epoch has them (register needs them; split does not). */
  plutus?: PlutusParams;
  source: string;
}

/** An exact rational, as the ledger keeps execution prices. */
export interface Ratio { num: bigint; den: bigint }

export interface PlutusParams {
  priceMem: Ratio;
  priceStep: Ratio;
  collateralPercent: number;
  maxCollateralInputs: number;
  maxTxExMem: bigint;
  maxTxExSteps: bigint;
  /** The epoch's PlutusV3 cost model, in ledger order. */
  costModelV3: number[];
}

/** A decimal number (as JSON gives it, e.g. 0.0577 or 7.21e-05) as an exact ratio. */
export function ratioOf(v: number | string): Ratio {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) throw new RemoteError(`not a price: ${String(v)}`);
  // toFixed(20) would expose float noise; the shortest round-trip form is what the ledger published.
  const [mant, expPart] = String(typeof v === 'string' ? v : n).toLowerCase().split('e');
  const exp = expPart ? Number(expPart) : 0;
  const [int, frac = ''] = mant.split('.');
  let num = BigInt(int + frac);
  let den = 10n ** BigInt(frac.length);
  if (exp > 0) num *= 10n ** BigInt(exp);
  else if (exp < 0) den *= 10n ** BigInt(-exp);
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? (a === 0n ? 1n : a) : gcd(b, a % b));

export interface Tip { epoch_no: number; abs_slot: number; block_time: number }
export interface EpochParams {
  epoch_no: number;
  min_fee_a: number | string;
  min_fee_b: number | string;
  coins_per_utxo_size: number | string;
  max_tx_size: number | string;
  max_val_size: number | string;
  key_deposit: number | string;
  pool_deposit: number | string;
  price_mem?: number | string | null;
  price_step?: number | string | null;
  collateral_percent?: number | string | null;
  max_collateral_inputs?: number | string | null;
  max_tx_ex_mem?: number | string | null;
  max_tx_ex_steps?: number | string | null;
  cost_models?: { PlutusV3?: number[] } | null;
}

function plutusOf(p: EpochParams): PlutusParams | undefined {
  const v3 = p.cost_models?.PlutusV3;
  if (p.price_mem == null || p.price_step == null || p.collateral_percent == null || p.max_collateral_inputs == null || p.max_tx_ex_mem == null || p.max_tx_ex_steps == null || !Array.isArray(v3) || !v3.length) return undefined;
  if (!v3.every((x) => Number.isSafeInteger(x))) throw new RemoteError('Koios epoch_params has a PlutusV3 cost model that is not a list of integers');
  return {
    priceMem: ratioOf(p.price_mem),
    priceStep: ratioOf(p.price_step),
    collateralPercent: Number(p.collateral_percent),
    maxCollateralInputs: Number(p.max_collateral_inputs),
    maxTxExMem: BigInt(p.max_tx_ex_mem),
    maxTxExSteps: BigInt(p.max_tx_ex_steps),
    costModelV3: v3,
  };
}

export async function cardanoParams(koios: KoiosClient): Promise<CardanoParams> {
  const [tip] = await koios.get<Tip[]>('/tip');
  if (!tip) throw new RemoteError('Koios returned no chain tip');
  const [p] = await koios.get<EpochParams[]>(`/epoch_params?_epoch_no=${tip.epoch_no}`);
  if (!p) throw new RemoteError(`Koios returned no protocol parameters for epoch ${tip.epoch_no}`);
  return paramsFrom(tip, p, `koios:${koios.base}/epoch_params?_epoch_no=${p.epoch_no}`);
}

/** The parameters from Koios's /tip and /epoch_params answers (recorded copies replay through this too). */
export function paramsFrom(tip: Tip, p: EpochParams, source: string): CardanoParams {
  const big = (v: number | string, name: string): bigint => {
    if (v === null || v === undefined || !/^\d+$/.test(String(v))) throw new RemoteError(`Koios epoch_params has no usable ${name}`);
    return BigInt(v);
  };
  return {
    epoch: p.epoch_no,
    tipSlot: tip.abs_slot,
    tipTime: tip.block_time,
    minFeeA: big(p.min_fee_a, 'min_fee_a'),
    minFeeB: big(p.min_fee_b, 'min_fee_b'),
    coinsPerUtxoByte: big(p.coins_per_utxo_size, 'coins_per_utxo_size'),
    maxTxSize: Number(big(p.max_tx_size, 'max_tx_size')),
    maxValSize: Number(big(p.max_val_size, 'max_val_size')),
    keyDeposit: big(p.key_deposit, 'key_deposit'),
    poolDeposit: big(p.pool_deposit, 'pool_deposit'),
    ...(plutusOf(p) ? { plutus: plutusOf(p) } : {}),
    source,
  };
}
