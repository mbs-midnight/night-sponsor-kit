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
  source: string;
}

interface Tip { epoch_no: number; abs_slot: number; block_time: number }
interface EpochParams {
  epoch_no: number;
  min_fee_a: number | string;
  min_fee_b: number | string;
  coins_per_utxo_size: number | string;
  max_tx_size: number | string;
  max_val_size: number | string;
  key_deposit: number | string;
  pool_deposit: number | string;
}

export async function cardanoParams(koios: KoiosClient): Promise<CardanoParams> {
  const [tip] = await koios.get<Tip[]>('/tip');
  if (!tip) throw new RemoteError('Koios returned no chain tip');
  const [p] = await koios.get<EpochParams[]>(`/epoch_params?_epoch_no=${tip.epoch_no}`);
  if (!p) throw new RemoteError(`Koios returned no protocol parameters for epoch ${tip.epoch_no}`);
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
    source: `koios:${koios.base}/epoch_params?_epoch_no=${p.epoch_no}`,
  };
}
