// Facts for split and assemble tests: recorded (sanitized Preview reads) and
// synthetic (keys generated here, so assemble can sign for real).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseAddressOf } from '../src/cardano/address.js';
import { refOf, type InvariantContext, type StakeUtxo } from '../src/cardano/invariants.js';
import type { CardanoParams } from '../src/cardano/koios.js';
import { starOf } from '../src/cardano/split-tx.js';
import { fromJson } from '../src/check/facts.js';
import { NETWORKS } from '../src/networks.js';
import { utxoSizes } from '../src/plan/model.js';
import type { SplitFacts, SplitOptions } from '../src/split/facts.js';
import { FIXTURES } from './helpers.js';

export const net = NETWORKS.preview;

export function splitFixture(name: string): SplitFacts {
  return fromJson<{ facts: SplitFacts }>(readFileSync(join(FIXTURES, 'split', `${name}.json`), 'utf8')).facts;
}

export const totalStar = (f: SplitFacts): bigint => f.utxos.reduce((s, u) => s + starOf(net, u), 0n);

/** A plan for n UTXOs of (at most) what the key holds. */
export function planFor(f: SplitFacts, n: number, nightStar = totalStar(f)): SplitOptions['plan'] {
  return { network: f.net, utxoCount: n, nightStar, sizesStar: utxoSizes(nightStar, n) };
}

export function contextFor(f: SplitFacts, n: number): InvariantContext {
  return { net, params: f.params, credential: f.credential, utxos: new Map(f.utxos.map((u) => [refOf(u), u])), n, tipSlot: f.params.tipSlot };
}

// ---- Synthetic: real keys, so signatures verify ------------------------------

export interface Key {
  priv: CSL.PrivateKey;
  hash: string;
}

export function newKey(): Key {
  const priv = CSL.PrivateKey.generate_ed25519();
  return { priv, hash: priv.to_public().hash().to_hex() };
}

const PARAMS: CardanoParams = {
  epoch: 1000,
  tipSlot: 100_000_000,
  tipTime: 1_800_000_000,
  minFeeA: 44n,
  minFeeB: 155_381n,
  coinsPerUtxoByte: 4_310n,
  maxTxSize: 16_384,
  maxValSize: 5_000,
  keyDeposit: 2_000_000n,
  poolDeposit: 500_000_000n,
  source: 'test',
};

let txCounter = 0;
export function utxo(pay: Key, stake: Key, lovelace: bigint, star = 0n, extra: StakeUtxo['assets'] = []): StakeUtxo {
  txCounter++;
  return {
    tx: txCounter.toString(16).padStart(64, '0'),
    ix: 0,
    address: baseAddressOf(net, pay.hash, stake.hash),
    lovelace,
    assets: [...(star ? [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: star }] : []), ...extra],
    time: 1_799_000_000,
    referenceScript: false,
  };
}

/** A stake key registered once and active, holding the given UTXOs. */
export function syntheticFacts(stake: Key, utxos: StakeUtxo[]): SplitFacts {
  const reg = { tx: 'ab'.repeat(32), ix: 0, time: 1_798_000_000, dust: '01'.repeat(33) };
  return {
    net: 'preview',
    now: PARAMS.tipTime,
    stake: 'stake_test1-synthetic',
    credential: stake.hash,
    live: [reg],
    utxos,
    params: PARAMS,
    midnight: { status: { registered: true, dustAddress: null, nightBalance: 0n, generationRate: 0n, currentCapacity: 0n, maxCapacity: 0n, utxoTxHash: reg.tx, utxoOutputIndex: reg.ix } },
  };
}

/** Rebuild a transaction with a changed body (an attacker's or a bug's edit). */
export function mutateBody(tx: Uint8Array, edit: (b: { inputs: CSL.TransactionInputs; outputs: CSL.TransactionOutput[]; fee: bigint; body: CSL.TransactionBody }) => void | ((nb: CSL.TransactionBody) => void)): Uint8Array {
  const t = CSL.Transaction.from_bytes(tx);
  const body = t.body();
  const outs = body.outputs();
  const parts = { inputs: body.inputs(), outputs: Array.from({ length: outs.len() }, (_, i) => outs.get(i)), fee: BigInt(body.fee().to_str()), body };
  const after = edit(parts);
  const list = CSL.TransactionOutputs.new();
  for (const o of parts.outputs) list.add(o);
  const nb = CSL.TransactionBody.new_tx_body(parts.inputs, list, CSL.BigNum.from_str(parts.fee.toString()));
  const ttl = body.ttl_bignum();
  if (ttl) nb.set_ttl(ttl);
  if (after) after(nb);
  return CSL.Transaction.new(nb, t.witness_set(), t.auxiliary_data()).to_bytes();
}

export const outputTo = (address: string, lovelace: bigint, assets?: CSL.MultiAsset): CSL.TransactionOutput =>
  CSL.TransactionOutput.new(CSL.Address.from_bech32(address), assets ? CSL.Value.new_with_assets(CSL.BigNum.from_str(lovelace.toString()), assets) : CSL.Value.new(CSL.BigNum.from_str(lovelace.toString())));

/** A copy of an output with another address, same value. */
export const redirect = (o: CSL.TransactionOutput, address: string): CSL.TransactionOutput => CSL.TransactionOutput.new(CSL.Address.from_bech32(address), o.amount());

/** A copy of an output with another value. */
export const revalue = (o: CSL.TransactionOutput, v: CSL.Value): CSL.TransactionOutput => CSL.TransactionOutput.new(o.address(), v);
