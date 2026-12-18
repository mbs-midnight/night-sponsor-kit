// The split's invariants, checked on the encoded transaction against the
// UTXOs read from the chain (never against what the builder meant to do). A
// failure is a bug or an attack, and nothing is written. assemble runs the
// same checks again, offline, against the inputs the summary recorded.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts } from './address.js';
import { canonicalIssues, decodeAll, txParts, type TxParts } from './cbor.js';
import type { CardanoParams } from './koios.js';
import { minAdaFor } from './sizing.js';
import type { NetworkConfig } from '../networks.js';

export interface Asset {
  policy: string;
  /** Hex asset name. */
  name: string;
  quantity: bigint;
}

/** A UTXO at the stake key, as read from the chain. */
export interface StakeUtxo {
  tx: string;
  ix: number;
  address: string;
  lovelace: bigint;
  assets: Asset[];
  /** Block time, Unix seconds. */
  time: number;
  /** Carries a reference script (which raises the fee of a transaction that spends it). */
  referenceScript: boolean;
  /** The inline datum, hex, where the kit needs it (a registration a deregistration spends; Ogmios evaluates with it). */
  datum?: string;
}

export const refOf = (u: { tx: string; ix: number }): string => `${u.tx}#${u.ix}`;

export interface InvariantContext {
  net: NetworkConfig;
  params: Pick<CardanoParams, 'minFeeA' | 'minFeeB' | 'coinsPerUtxoByte' | 'maxTxSize' | 'maxValSize'>;
  /** The registered stake key hash. */
  credential: string;
  /** The UTXOs the transaction may spend, by "tx#ix", with their chain values. */
  utxos: Map<string, StakeUtxo>;
  /** How many cNIGHT outputs there must be. */
  n: number;
  /** Plan sizes in STAR; the outputs match them, or differ from each other by at most 1 STAR. */
  planSizes?: readonly bigint[];
  /** The chain tip's slot when built; the TTL must be later. */
  tipSlot?: number;
}

/** Body keys the split uses: inputs, outputs, fee, TTL. */
const ALLOWED_BODY_KEYS = new Set([0, 1, 2, 3]);
const BODY_KEY_NAMES: Record<number, string> = {
  4: 'certificates', 5: 'withdrawals', 6: 'protocol parameter update', 7: 'auxiliary data hash', 8: 'validity start',
  9: 'mint', 11: 'script data hash', 13: 'collateral inputs', 14: 'required signers', 15: 'network id',
  16: 'collateral return', 17: 'total collateral', 18: 'reference inputs', 19: 'votes', 20: 'proposals',
  21: 'treasury value', 22: 'donation',
};

/** Size of the witness set assemble writes for k key witnesses: {0: 258([k × [vkey, sig]])}. */
export function witnessSetSize(k: number): number {
  const arrayHead = k < 24 ? 1 : k < 256 ? 2 : 3;
  return 1 + 1 + 3 + arrayHead + 101 * k;
}

/** The minimum fee once k payment keys have signed; `unsignedLength` has an empty witness set (1 byte). */
export function minFeeSigned(unsignedLength: number, k: number, p: InvariantContext['params']): { fee: bigint; bytes: number } {
  const bytes = unsignedLength - 1 + witnessSetSize(k);
  return { fee: p.minFeeA * BigInt(bytes) + p.minFeeB, bytes };
}

type Bag = Map<string, bigint>;
const assetKey = (policy: string, name: string): string => `${policy}.${name}`;
function add(bag: Bag, key: string, q: bigint): void {
  bag.set(key, (bag.get(key) ?? 0n) + q);
}

function outputAssets(out: CSL.TransactionOutput): Asset[] {
  const ma = out.amount().multiasset();
  const assets: Asset[] = [];
  if (!ma) return assets;
  const policies = ma.keys();
  for (let i = 0; i < policies.len(); i++) {
    const policy = policies.get(i);
    const as = ma.get(policy);
    if (!as) continue;
    const names = as.keys();
    for (let j = 0; j < names.len(); j++) {
      const name = names.get(j);
      assets.push({ policy: policy.to_hex(), name: Buffer.from(name.name()).toString('hex'), quantity: BigInt(as.get(name)?.to_str() ?? '0') });
    }
  }
  return assets;
}

export interface CheckedSplit {
  txId: string;
  /** Payment key hashes that must sign. */
  signers: string[];
  fee: bigint;
  ttl: number;
  signedBytes: number;
  inputs: StakeUtxo[];
  outputs: { address: string; lovelace: bigint; star: bigint; assets: Asset[] }[];
}

export interface InvariantResult {
  failures: string[];
  /** What was checked, for the summary. */
  checked: string[];
  split?: CheckedSplit;
}

export const INVARIANTS = [
  'every output pays a payment key that signs one of the inputs',
  'every output carries the registered stake key',
  'cNIGHT out = cNIGHT in, in exactly N outputs of equal size (±1 STAR) or the plan\'s sizes',
  'every other token in the inputs comes back in the change',
  'ADA in = ADA out + fee',
  'no certificates, withdrawals, mint, metadata, scripts, collateral, reference inputs, required signers, votes or datums',
  'fee = the minimum for this body with its signatures; fits the maximum transaction and value sizes; every output holds its min-ADA',
  'canonical CBOR (CIP-21), so hardware wallets can sign it',
] as const;

/** Check a split transaction. An empty `failures` means every invariant holds. */
export function checkSplit(tx: Uint8Array, ctx: InvariantContext): InvariantResult {
  const failures: string[] = [];
  const fail = (m: string): void => {
    failures.push(m);
  };
  const { net, params } = ctx;

  let parts: TxParts;
  try {
    parts = txParts(tx);
  } catch (e) {
    return { failures: [`not a transaction: ${e instanceof Error ? e.message : String(e)}`], checked: [...INVARIANTS] };
  }
  for (const issue of canonicalIssues(tx)) fail(`not canonical CBOR (CIP-21): ${issue}`);
  if (!parts.isValid) fail('the validity flag is false');
  if (parts.auxiliary) fail('it carries auxiliary data (metadata or scripts)');
  if (parts.witnessSet.length !== 1 || parts.witnessSet[0] !== 0xa0) fail('the witness set is not empty');

  const bodyItem = decodeAll(parts.body);
  for (let i = 0; i < bodyItem.children.length; i += 2) {
    const k = bodyItem.children[i];
    const key = k.major === 0 ? Number(k.arg) : -1;
    if (!ALLOWED_BODY_KEYS.has(key)) fail(`the body has ${BODY_KEY_NAMES[key] ?? `field ${key}`}`);
  }

  let body: CSL.TransactionBody;
  try {
    body = CSL.TransactionBody.from_bytes(parts.body);
  } catch (e) {
    return { failures: [...failures, `the body does not decode: ${String(e)}`], checked: [...INVARIANTS] };
  }

  // Inputs: known UTXOs at the stake key, each once.
  const inputs: StakeUtxo[] = [];
  const seen = new Set<string>();
  const ins = body.inputs();
  for (let i = 0; i < ins.len(); i++) {
    const ref = `${ins.get(i).transaction_id().to_hex()}#${ins.get(i).index()}`;
    if (seen.has(ref)) fail(`input ${ref} appears twice`);
    seen.add(ref);
    const u = ctx.utxos.get(ref);
    if (!u) {
      fail(`input ${ref} is not one of the stake key's UTXOs the kit read`);
      continue;
    }
    inputs.push(u);
  }
  const payKeys = new Set<string>();
  for (const u of inputs) {
    const p = baseKeyParts(u.address);
    if (p.kind !== 'base-key') fail(`input ${refOf(u)} is at an address that is ${p.error}`);
    else if (p.stake !== ctx.credential) fail(`input ${refOf(u)} is not at the registered stake key`);
    else payKeys.add(p.payment);
  }
  const signers = [...payKeys].sort();

  // Outputs.
  const cnight = assetKey(net.cnightPolicy, net.cnightAssetName);
  const inBag: Bag = new Map();
  let inLovelace = 0n;
  for (const u of inputs) {
    inLovelace += u.lovelace;
    for (const a of u.assets) add(inBag, assetKey(a.policy, a.name), a.quantity);
  }
  const outBag: Bag = new Map();
  let outLovelace = 0n;
  const outputs: CheckedSplit['outputs'] = [];
  const outs = body.outputs();
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    let address: string;
    try {
      address = o.address().to_bech32(o.address().network_id() === 1 ? 'addr' : 'addr_test');
    } catch {
      address = `a Byron address (${o.address().to_hex()})`;
    }
    const p = address.startsWith('a Byron') ? ({ kind: 'other', error: 'a Byron address (no stake key)' } as const) : baseKeyParts(address);
    if (p.kind !== 'base-key') fail(`output ${i} pays ${address}, which is ${p.error}`);
    else {
      if (p.networkId !== net.cardanoNetworkId) fail(`output ${i} is for another network`);
      if (p.stake !== ctx.credential) fail(`output ${i} pays ${address}, whose stake key is not the registered one`);
      if (!payKeys.has(p.payment)) fail(`output ${i} pays ${address}, whose payment key signs none of the inputs`);
    }
    if (o.has_plutus_data() || o.has_data_hash()) fail(`output ${i} carries a datum`);
    if (o.has_script_ref()) fail(`output ${i} carries a reference script`);
    const lovelace = BigInt(o.amount().coin().to_str());
    const assets = outputAssets(o);
    outLovelace += lovelace;
    for (const a of assets) add(outBag, assetKey(a.policy, a.name), a.quantity);
    const min = minAdaFor(o, params as CardanoParams);
    if (lovelace < min) fail(`output ${i} holds ${lovelace} lovelace, below its min-ADA of ${min}`);
    if (o.amount().to_bytes().length > params.maxValSize) fail(`output ${i}'s value exceeds the maximum value size (${params.maxValSize} bytes)`);
    const star = assets.filter((a) => assetKey(a.policy, a.name) === cnight).reduce((s, a) => s + a.quantity, 0n);
    outputs.push({ address, lovelace, star, assets });
  }

  // cNIGHT: conserved, in exactly N equal outputs that carry nothing else.
  const carriers = outputs.filter((o) => o.star > 0n);
  if ((inBag.get(cnight) ?? 0n) !== (outBag.get(cnight) ?? 0n)) fail(`cNIGHT in (${inBag.get(cnight) ?? 0n} STAR) differs from cNIGHT out (${outBag.get(cnight) ?? 0n} STAR)`);
  if (carriers.length !== ctx.n) fail(`${carriers.length} outputs carry cNIGHT, not ${ctx.n}`);
  for (const [i, o] of outputs.entries()) {
    if (o.star > 0n && o.assets.length !== 1) fail(`cNIGHT output ${i} carries other tokens too`);
  }
  if (carriers.length) {
    const sizes = carriers.map((o) => o.star);
    const spread = sizes.reduce((a, b) => (b > a ? b : a)) - sizes.reduce((a, b) => (b < a ? b : a));
    const matchesPlan = ctx.planSizes !== undefined && ctx.planSizes.length === sizes.length && sizes.every((s, i) => s === ctx.planSizes![i]);
    if (spread > 1n && !matchesPlan) fail(`cNIGHT output sizes differ by ${spread} STAR`);
  }
  // Every other token comes back in the change (the one output without cNIGHT).
  const change = outputs.filter((o) => o.star === 0n);
  if (change.length !== 1) fail(`${change.length} outputs without cNIGHT, not exactly one change output`);
  for (const key of new Set([...inBag.keys(), ...outBag.keys()])) {
    if (key === cnight) continue;
    const inQ = inBag.get(key) ?? 0n;
    const changeQ = change.flatMap((o) => o.assets).filter((a) => assetKey(a.policy, a.name) === key).reduce((s, a) => s + a.quantity, 0n);
    const outQ = outBag.get(key) ?? 0n;
    if (outQ !== inQ) fail(`token ${key}: ${inQ} in, ${outQ} out`);
    else if (changeQ !== inQ) fail(`token ${key} is not all in the change output`);
  }

  // ADA, fee, size, TTL.
  const fee = BigInt(body.fee().to_str());
  if (inLovelace !== outLovelace + fee) fail(`ADA in (${inLovelace}) ≠ ADA out (${outLovelace}) + fee (${fee})`);
  const signed = minFeeSigned(tx.length, signers.length, params);
  if (fee !== signed.fee) fail(`the fee is ${fee} lovelace, not the minimum ${signed.fee} for ${signed.bytes} bytes with ${signers.length} signature(s)`);
  if (signed.bytes > params.maxTxSize) fail(`signed, the transaction is ${signed.bytes} bytes, over the maximum of ${params.maxTxSize}`);
  const ttlBn = body.ttl_bignum();
  const ttl = ttlBn ? Number(ttlBn.to_str()) : 0;
  if (!ttlBn) fail('it has no TTL');
  else if (ctx.tipSlot !== undefined && ttl <= ctx.tipSlot) fail(`the TTL (slot ${ttl}) is not after the chain tip (slot ${ctx.tipSlot})`);
  if (!inputs.length) fail('it has no inputs');

  const txId = CSL.FixedTransaction.from_bytes(tx).transaction_hash().to_hex();
  return { failures, checked: [...INVARIANTS], split: { txId, signers, fee, ttl, signedBytes: signed.bytes, inputs, outputs } };
}
