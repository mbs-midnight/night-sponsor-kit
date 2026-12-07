// Build the split: every cNIGHT UTXO at the stake key (plus ADA-only UTXOs,
// largest first, as needed) in; N equal cNIGHT outputs and one change output
// out, all to one base address the same keys control. Unsigned. The caller
// checks the result with checkSplit before writing anything.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts } from './address.js';
import { minFeeSigned, refOf, type Asset, type StakeUtxo } from './invariants.js';
import type { CardanoParams } from './koios.js';
import { maxSplitOutputs, minAdaFor } from './sizing.js';
import type { NetworkConfig } from '../networks.js';
import { PlanRefused, utxoSizes } from '../plan/model.js';
import { fromBaseUnits } from '../units.js';

/** The split cannot be built as asked: exit 2 with the reason. */
export class SplitRefused extends Error {}

export interface SplitInput {
  net: NetworkConfig;
  params: CardanoParams;
  /** The registered stake key hash. */
  credential: string;
  /** Every UTXO at the stake key. */
  utxos: StakeUtxo[];
  /** cNIGHT outputs to make (the plan's utxoCount). */
  n: number;
  /** The plan's NIGHT, in STAR: the stake key must hold at least this. */
  planStar?: bigint;
  /** Destination; default the address of the largest cNIGHT input. */
  to?: string;
  ttlHours: number;
}

export interface BuiltSplit {
  tx: Uint8Array;
  inputs: StakeUtxo[];
  to: string;
  sizes: bigint[];
  totalStar: bigint;
  surplusStar: bigint;
  lovelacePerOutput: bigint;
  change: { lovelace: bigint; assets: Asset[] };
  fee: bigint;
  ttlSlot: number;
  ttlTime: number;
  signers: string[];
  signedBytes: number;
}

const big = (n: bigint): CSL.BigNum => CSL.BigNum.from_str(n.toString());
const ada = (l: bigint): string => `${fromBaseUnits(l, 6)} ADA`;

function value(lovelace: bigint, assets: Asset[]): CSL.Value {
  if (!assets.length) return CSL.Value.new(big(lovelace));
  const ma = CSL.MultiAsset.new();
  const byPolicy = new Map<string, Asset[]>();
  for (const a of assets) byPolicy.set(a.policy, [...(byPolicy.get(a.policy) ?? []), a]);
  for (const [policy, as] of byPolicy) {
    const names = CSL.Assets.new();
    for (const a of as) names.insert(CSL.AssetName.new(Buffer.from(a.name, 'hex')), big(a.quantity));
    ma.insert(CSL.ScriptHash.from_hex(policy), names);
  }
  return CSL.Value.new_with_assets(big(lovelace), ma);
}

/** Star of the cNIGHT Midnight counts (the network's asset name) in a UTXO. */
export const starOf = (net: NetworkConfig, u: { assets: Asset[] }): bigint =>
  u.assets.filter((a) => a.policy === net.cnightPolicy && a.name === net.cnightAssetName).reduce((s, a) => s + a.quantity, 0n);

/** Sum the tokens other than counted cNIGHT, sorted. */
function otherAssets(net: NetworkConfig, utxos: StakeUtxo[]): Asset[] {
  const bag = new Map<string, Asset>();
  for (const u of utxos) {
    for (const a of u.assets) {
      if (a.policy === net.cnightPolicy && a.name === net.cnightAssetName) continue;
      const k = `${a.policy}.${a.name}`;
      const prev = bag.get(k);
      bag.set(k, { ...a, quantity: (prev?.quantity ?? 0n) + a.quantity });
    }
  }
  return [...bag.values()].sort((a, b) => a.policy.localeCompare(b.policy) || a.name.length - b.name.length || a.name.localeCompare(b.name));
}

/** Why `to` cannot receive the split, or undefined if it can. */
export function destinationProblem(net: NetworkConfig, to: string, credential: string, inputPaymentKeys: Set<string>): string | undefined {
  const p = baseKeyParts(to);
  if (p.kind !== 'base-key') return `--to is ${p.error}. It must be a base address (${net.addrHrp}1q…) whose payment key signs one of the inputs and whose stake key is the registered one`;
  if (p.networkId !== net.cardanoNetworkId) return `--to is for another Cardano network than ${net.key}`;
  if (p.stake !== credential) return '--to has another stake key than the registered one. cNIGHT sent there would not count for this registration';
  if (!inputPaymentKeys.has(p.payment)) return "--to's payment key is not one of the keys that sign this split's inputs. The split only returns the cNIGHT to keys that already hold it";
  return undefined;
}

export function buildSplit(i: SplitInput): BuiltSplit {
  const { net, params, credential } = i;
  if (!Number.isFinite(i.ttlHours) || i.ttlHours <= 0 || i.ttlHours > 720) throw new SplitRefused(`--ttl-hours must be more than 0 and at most 720, not ${i.ttlHours}`);

  const atKey = i.utxos.filter((u) => {
    const p = baseKeyParts(u.address);
    return p.kind === 'base-key' && p.stake === credential;
  });
  const cnight = i.utxos.filter((u) => starOf(net, u) > 0n);
  const stuck = cnight.filter((u) => !atKey.includes(u));
  if (stuck.length) throw new SplitRefused(`${stuck.length} cNIGHT UTXO(s) are at an address whose payment part is a script (${stuck.map(refOf).join(', ')}). The kit spends only key-locked UTXOs; move that cNIGHT to a base address of this stake key first.`);
  if (!cnight.length) throw new SplitRefused('this stake key holds no cNIGHT under the asset name Midnight counts, so there is nothing to split.');
  const withRefScript = cnight.filter((u) => u.referenceScript);
  if (withRefScript.length) throw new SplitRefused(`cNIGHT UTXO(s) ${withRefScript.map(refOf).join(', ')} carry a reference script, which raises the fee of any transaction that spends them. v0.1 does not build that; move the cNIGHT first.`);
  cnight.sort((a, b) => (starOf(net, b) > starOf(net, a) ? 1 : starOf(net, b) < starOf(net, a) ? -1 : a.time - b.time || refOf(a).localeCompare(refOf(b))));

  const totalStar = cnight.reduce((s, u) => s + starOf(net, u), 0n);
  if (i.planStar !== undefined && totalStar < i.planStar) {
    throw new SplitRefused(`the stake key holds ${fromBaseUnits(totalStar, 6)} cNIGHT, less than the plan's ${fromBaseUnits(i.planStar, 6)}. Send the rest to an address with this stake key first; cNIGHT received after the split stays in its own UTXO.`);
  }
  let sizes: bigint[];
  try {
    sizes = utxoSizes(totalStar, i.n);
  } catch (e) {
    throw new SplitRefused(e instanceof PlanRefused ? e.message : String(e));
  }
  const to = i.to ?? cnight[0].address;
  // Kind, network and stake key now; the payment key once the inputs are chosen.
  const early = destinationProblem(net, to, credential, new Set([(baseKeyParts(to) as { payment?: string }).payment ?? '']));
  if (early) throw new SplitRefused(`${early}.`);
  const toAddr = CSL.Address.from_bech32(to);
  const largest = sizes[0];

  const adaOnly = atKey
    .filter((u) => !u.assets.length && !u.referenceScript)
    .sort((a, b) => (b.lovelace > a.lovelace ? 1 : b.lovelace < a.lovelace ? -1 : refOf(a).localeCompare(refOf(b))));

  const perOutput = minAdaFor(CSL.TransactionOutput.new(toAddr, value(0n, [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: largest }])), params);
  const ttlSlot = params.tipSlot + Math.round(i.ttlHours * 3600);

  let shortBy = 0n;
  for (let k = 0; k <= adaOnly.length; k++) {
    const inputs = [...cnight, ...adaOnly.slice(0, k)].sort((a, b) => a.tx.localeCompare(b.tx) || a.ix - b.ix);
    const payKeys = new Set(inputs.map((u) => (baseKeyParts(u.address) as { payment: string }).payment));
    const others = otherAssets(net, inputs);
    const inLovelace = inputs.reduce((s, u) => s + u.lovelace, 0n);

    const build = (fee: bigint, changeLovelace: bigint): Uint8Array => {
      const txIns = CSL.TransactionInputs.new();
      for (const u of inputs) txIns.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(u.tx), u.ix));
      const outs = CSL.TransactionOutputs.new();
      for (const s of sizes) outs.add(CSL.TransactionOutput.new(toAddr, value(perOutput, [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: s }])));
      outs.add(CSL.TransactionOutput.new(toAddr, value(changeLovelace, others)));
      const body = CSL.TransactionBody.new_tx_body(txIns, outs, big(fee));
      body.set_ttl(big(BigInt(ttlSlot)));
      return CSL.Transaction.new(body, CSL.TransactionWitnessSet.new(), undefined).to_bytes();
    };

    // Fee fixpoint: the fee and the change both sit in the body.
    let fee = 0n;
    let tx = build(fee, inLovelace);
    for (let round = 0; round < 8; round++) {
      const next = minFeeSigned(tx.length, payKeys.size, params).fee;
      const change = inLovelace - perOutput * BigInt(sizes.length) - next;
      tx = build(next, change > 0n ? change : 0n);
      if (next === fee) break;
      fee = next;
    }
    const changeLovelace = inLovelace - perOutput * BigInt(sizes.length) - fee;
    const changeMin = minAdaFor(CSL.TransactionOutput.new(toAddr, value(changeLovelace > 0n ? changeLovelace : 0n, others)), params);
    if (changeLovelace < changeMin) {
      shortBy = changeMin - changeLovelace;
      continue;
    }

    const problem = destinationProblem(net, to, credential, payKeys);
    if (problem) throw new SplitRefused(`${problem}. The inputs are at: ${[...new Set(inputs.map((u) => u.address))].join(', ')}.`);

    const signed = minFeeSigned(tx.length, payKeys.size, params);
    if (signed.bytes > params.maxTxSize) {
      const fits = maxSplitOutputs(net, params, largest, perOutput, inputs.length, payKeys.size);
      throw new SplitRefused(`${sizes.length} cNIGHT outputs do not fit one transaction with these ${inputs.length} inputs: at most ${fits} do (Cardano's maximum transaction size is ${params.maxTxSize} bytes). v0.1 does one split transaction; a multi-transaction split comes in v0.2.`);
    }
    return {
      tx,
      inputs,
      to,
      sizes,
      totalStar,
      surplusStar: i.planStar !== undefined ? totalStar - i.planStar : 0n,
      lovelacePerOutput: perOutput,
      change: { lovelace: changeLovelace, assets: others },
      fee,
      ttlSlot,
      ttlTime: params.tipTime + Math.round(i.ttlHours * 3600),
      signers: [...payKeys].sort(),
      signedBytes: signed.bytes,
    };
  }
  const have = atKey.filter((u) => !u.referenceScript && (!u.assets.length || starOf(net, u) > 0n)).reduce((s, u) => s + u.lovelace, 0n);
  throw new SplitRefused(`not enough ADA at the stake key: the split needs about ${ada(shortBy)} more than the ${ada(have)} in its cNIGHT and ADA-only UTXOs (${sizes.length} outputs × ${ada(perOutput)} min-ADA, the fee, and the change's min-ADA). Send ADA to an address with this stake key, then run split again.`);
}
