// Execution units from Ogmios evaluateTransaction, through Koios's public
// /ogmios endpoint (keyless). Read-only: Ogmios runs the scripts against the
// node's ledger state and returns their budgets; nothing is submitted.
// docs/drafts/register-design.md §3.
import { RemoteError } from '../http.js';
import type { StakeUtxo } from './invariants.js';
import type { KoiosClient } from './koios.js';

export interface ExUnits {
  mem: bigint;
  steps: bigint;
}

export interface Evaluation extends ExUnits {
  purpose: string;
  index: number;
}

/** Evaluates an unsigned transaction (hex). `additional` supplies inputs the ledger does not hold. */
export type Evaluator = (txHex: string, additional?: StakeUtxo[]) => Promise<Evaluation[]>;

interface OgmiosAnswer {
  result?: { validator?: { index?: number; purpose?: string }; budget?: { memory?: number; cpu?: number } }[];
  error?: { code?: number; message?: string; data?: unknown };
}

const safe = (n: bigint, what: string): number => {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new RemoteError(`${what} is too large to send to Ogmios as JSON`);
  return Number(n);
};

/** A UTXO in Ogmios's JSON form, for additionalUtxo. */
export function ogmiosUtxo(u: StakeUtxo): unknown {
  const value: Record<string, Record<string, number>> = { ada: { lovelace: safe(u.lovelace, 'a lovelace amount') } };
  for (const a of u.assets) (value[a.policy] ??= {})[a.name] = safe(a.quantity, 'a token quantity');
  return { transaction: { id: u.tx }, index: u.ix, address: u.address, value, ...(u.datum ? { datum: u.datum } : {}) };
}

export function koiosEvaluator(koios: KoiosClient): Evaluator {
  return async (txHex, additional) => {
    const params: Record<string, unknown> = { transaction: { cbor: txHex } };
    if (additional?.length) params.additionalUtxo = additional.map(ogmiosUtxo);
    const answer = await koios.post<OgmiosAnswer>('/ogmios', { jsonrpc: '2.0', method: 'evaluateTransaction', params, id: null });
    if (answer.error) throw new RemoteError(`Ogmios (through Koios) could not evaluate the transaction: ${answer.error.message ?? 'no message'}${answer.error.data ? ` ${JSON.stringify(answer.error.data).slice(0, 400)}` : ''}`);
    if (!Array.isArray(answer.result)) throw new RemoteError('Ogmios (through Koios) returned no evaluation result');
    return answer.result.map((r) => {
      const mem = r.budget?.memory;
      const cpu = r.budget?.cpu;
      if (!Number.isSafeInteger(mem) || !Number.isSafeInteger(cpu) || r.validator?.purpose === undefined || !Number.isInteger(r.validator.index)) {
        throw new RemoteError(`Ogmios returned an evaluation the kit cannot read: ${JSON.stringify(r).slice(0, 200)}`);
      }
      return { purpose: r.validator.purpose, index: r.validator.index as number, mem: BigInt(mem as number), steps: BigInt(cpu as number) };
    });
  };
}
