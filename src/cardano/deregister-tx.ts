// Build `deregister --keep`: spend every live registration of the stake key except
// the kept one, burn one auth token per spent registration, and (by default)
// re-create every cNIGHT UTXO at the stake key in the same transaction, one output
// per address, so Midnight counts it once the key has one registration again.
// The registrations' locked lovelace comes back in the change. One collateral
// UTXO with its return; the stake key as the only required signer. Unsigned.
// docs/drafts/deregister-keep-design.md §3.
//
// Why rotate: Midnight never counts cNIGHT created while the key has two or more
// registrations (handle_create, pallets/cnight-observation/src/lib.rs 791–826, at
// node-2.1.101), and within one Cardano transaction it handles removals before
// cNIGHT spends and creates (ordering_rank, primitives/cnight-observation/src/lib.rs
// 433–440). Measured on Preview: a removal that rotated counted from its block.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts, scriptPaymentStakeOf } from './address.js';
import { concat, txFromParts, txParts } from './cbor.js';
import { refOf, type Asset, type StakeUtxo } from './invariants.js';
import type { CardanoParams, PlutusParams } from './koios.js';
import { MAPPING_SCRIPT } from './mapping-script.js';
import type { ExUnits } from './ogmios.js';
import { scriptDataHash } from './plutus.js';
import { hasCnight, ROTATION_FIT, rotationGroups, signedSizeAndFee, sumAssets, value, type Rotation } from './register-tx.js';
import type { RegistrationUtxo } from './registrations.js';
import { minAdaFor, validatorHash } from './sizing.js';
import type { NetworkConfig } from '../networks.js';
import { ada } from '../units.js';

/** The deregistration cannot be built as asked: exit 2 with the reason. */
export class DeregisterRefused extends Error {}

/** The spend redeemer, Constr0[], as the cNgD DApp uses (any data passes). */
export const SPEND_REDEEMER = 'd87980';
/** The mint redeemer `Burn` = Constr1[]. */
export const BURN_REDEEMER = 'd87a80';

/**
 * Per-redeemer ceilings: 2× the cost measured on mainnet on 2026-12-18
 * (deregister-keep-design.md §3a), for a transaction with `inputs` inputs. A spend
 * looks its own input up in the sorted input list, so its cost grows with its
 * position (at most inputs − 1); the burn folds over every input.
 */
export function spendCeiling(inputs: number): ExUnits {
  return { mem: 2n * (78_544n + 4_194n * BigInt(inputs)), steps: 2n * (25_069_181n + 2_625_477n * BigInt(inputs)) };
}
export function burnCeiling(inputs: number): ExUnits {
  return { mem: 2n * (35_088n + 5_718n * BigInt(inputs)), steps: 2n * (11_802_790n + 3_278_205n * BigInt(inputs)) };
}

export interface DeregisterUnits {
  /** One per removed registration, in input order. */
  spends: ExUnits[];
  burn: ExUnits;
}

export const totalUnits = (u: DeregisterUnits): ExUnits =>
  [...u.spends, u.burn].reduce((s, x) => ({ mem: s.mem + x.mem, steps: s.steps + x.steps }), { mem: 0n, steps: 0n });

export interface DeregisterInput {
  net: NetworkConfig;
  params: CardanoParams & { plutus: PlutusParams };
  /** The stake key hash. */
  credential: string;
  /** The registration to keep, "tx#ix". */
  keep: string;
  /** Every live registration of the key (the kept one included). */
  registrations: RegistrationUtxo[];
  /** Every UTXO at the stake key. */
  utxos: StakeUtxo[];
  ttlHours: number;
  rotate: boolean;
  /** Declared units; omitted, each redeemer declares its ceiling (the build to evaluate). */
  units?: DeregisterUnits;
}

export interface BuiltDeregister {
  tx: Uint8Array;
  /** Every input, in the ledger's order (registrations included). */
  inputs: StakeUtxo[];
  /** The registrations spent, in input order. */
  removed: RegistrationUtxo[];
  kept: RegistrationUtxo;
  collateral: StakeUtxo;
  rotations: Rotation[];
  change: { address: string; lovelace: bigint; assets: Asset[] };
  /** The removed registrations' lovelace, back in the change. */
  returned: bigint;
  fee: bigint;
  scriptFee: bigint;
  totalCollateral: bigint;
  collateralReturn: bigint;
  ttlSlot: number;
  ttlTime: number;
  /** Payment key hashes that sign, then the stake key hash. */
  signers: string[];
  signedBytes: number;
  units: DeregisterUnits;
  scriptDataHash: string;
}

const big = (n: bigint): CSL.BigNum => CSL.BigNum.from_str(n.toString());
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const byRef = (a: { tx: string; ix: number }, b: { tx: string; ix: number }): number => a.tx.localeCompare(b.tx) || a.ix - b.ix;

/** A registration as an input the builder and Ogmios understand. */
export const registrationInput = (r: RegistrationUtxo): StakeUtxo => ({ tx: r.tx, ix: r.ix, address: r.address, lovelace: r.lovelace, assets: r.assets, time: r.time, referenceScript: false, datum: r.datum });

export function buildDeregister(i: DeregisterInput): BuiltDeregister {
  const { net, params, credential } = i;
  const plutus = params.plutus;
  if (!Number.isFinite(i.ttlHours) || i.ttlHours <= 0 || i.ttlHours > 720) throw new DeregisterRefused(`--ttl-hours must be more than 0 and at most 720, not ${i.ttlHours}`);
  const kept = i.registrations.find((r) => refOf(r) === i.keep);
  if (!kept) throw new DeregisterRefused(`--keep ${i.keep} is not one of this key's live registrations`);
  const removed = i.registrations.filter((r) => r !== kept).sort(byRef);
  if (!removed.length) throw new DeregisterRefused('the key has one live registration; there is nothing to remove');
  if (i.units && i.units.spends.length !== removed.length) throw new Error('one spend budget per removed registration; this is a bug');

  const atKey = i.utxos.filter((u) => {
    const p = baseKeyParts(u.address);
    return p.kind === 'base-key' && p.stake === credential && !u.referenceScript;
  });
  const byLovelaceDesc = (a: StakeUtxo, b: StakeUtxo): number => (b.lovelace > a.lovelace ? 1 : b.lovelace < a.lovelace ? -1 : refOf(a).localeCompare(refOf(b)));
  const adaOnly = atKey.filter((u) => !u.assets.length).sort(byLovelaceDesc);
  const withTokens = atKey.filter((u) => u.assets.length && !hasCnight(net, u)).sort(byLovelaceDesc);
  if (i.rotate) {
    const atScript = i.utxos.filter((u) => scriptPaymentStakeOf(u.address) === credential && hasCnight(net, u));
    if (atScript.length) {
      throw new DeregisterRefused(`${atScript.length} cNIGHT UTXO(s) at this stake key sit at a script-payment address (${atScript.map((u) => `${refOf(u)} at ${u.address}`).join('; ')}). Rotation re-creates every cNIGHT UTXO in this transaction, and the kit cannot produce a script's witness. Move that cNIGHT to a key address with this stake key first, or pass --no-rotate and run split once Midnight shows the key registered.`);
    }
  }
  const groups = i.rotate ? rotationGroups(net, atKey) : [];
  const rotating = groups.flatMap((g) => g.from);
  const rotations: Rotation[] = groups.map((g) => {
    const assets = sumAssets(g.from);
    const addr = CSL.Address.from_bech32(g.address);
    let lovelace = 0n;
    for (let round = 0; round < 4; round++) {
      const m = minAdaFor(CSL.TransactionOutput.new(addr, value(lovelace, assets)), params);
      if (m === lovelace) break;
      lovelace = m;
    }
    return { address: g.address, from: g.from, lovelace, assets };
  });
  const rotLovelace = rotations.reduce((s, r) => s + r.lovelace, 0n);
  if (!adaOnly.length) {
    throw new DeregisterRefused(`no ADA-only UTXO at this stake key to use as collateral. A Plutus transaction needs one. Send at least 3 ADA, on its own, to an address with this stake key (for example ${atKey[0]?.address ?? 'its base address'}), then run deregister again.`);
  }
  const collateral = adaOnly[0];
  const collAddr = CSL.Address.from_bech32(collateral.address);
  const policy = validatorHash(net);
  const script = CSL.PlutusScript.new_v3(Buffer.from(MAPPING_SCRIPT[net.key], 'hex'));
  if (script.hash().to_hex() !== policy) throw new Error('the vendored mapping script does not hash to the validator; this is a bug');
  const ttlSlot = params.tipSlot + Math.round(i.ttlHours * 3600);
  const regInputs = removed.map(registrationInput);
  const returned = removed.reduce((s, r) => s + r.lovelace, 0n);
  // Every auth token the removed registrations hold is burned; anything else they carry goes to the change.
  const burned = removed.length;
  const regExtras = sumAssets(regInputs).map((a) => (a.policy === policy && a.name === '' ? { ...a, quantity: a.quantity - BigInt(burned) } : a)).filter((a) => a.quantity !== 0n);

  const pool = [...adaOnly.slice(1), ...withTokens];
  let shortBy = 0n;
  for (let k = 0; k <= pool.length; k++) {
    const extra = pool.slice(0, k);
    const inputs = [collateral, ...rotating, ...extra, ...regInputs].sort(byRef);
    const regIndex = removed.map((r) => inputs.findIndex((u) => refOf(u) === refOf(r)));
    const units: DeregisterUnits = i.units ?? { spends: removed.map(() => spendCeiling(inputs.length)), burn: burnCeiling(inputs.length) };
    const total = totalUnits(units);
    const payKeys = [...new Set(inputs.filter((u) => u.address !== net.mappingValidator).map((u) => (baseKeyParts(u.address) as { payment: string }).payment))].sort();
    const signerCount = payKeys.length + 1;
    const assets = sumAssets([collateral, ...extra, { assets: regExtras }]);
    const inLovelace = inputs.reduce((s, u) => s + u.lovelace, 0n);

    const build = (fee: bigint, changeLovelace: bigint, totalColl: bigint): Uint8Array => {
      const txIns = CSL.TransactionInputs.new();
      for (const u of inputs) txIns.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(u.tx), u.ix));
      const outs = CSL.TransactionOutputs.new();
      for (const r of rotations) outs.add(CSL.TransactionOutput.new(CSL.Address.from_bech32(r.address), value(r.lovelace, r.assets)));
      outs.add(CSL.TransactionOutput.new(collAddr, value(changeLovelace, assets)));
      const body = CSL.TransactionBody.new_tx_body(txIns, outs, big(fee));
      body.set_ttl(big(BigInt(ttlSlot)));
      body.set_mint(CSL.Mint.new_from_entry(CSL.ScriptHash.from_hex(policy), CSL.MintAssets.new_from_entry(CSL.AssetName.new(new Uint8Array()), CSL.Int.new_i32(-burned))));
      const coll = CSL.TransactionInputs.new();
      coll.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(collateral.tx), collateral.ix));
      body.set_collateral(coll);
      const signers = CSL.Ed25519KeyHashes.new();
      signers.add(CSL.Ed25519KeyHash.from_hex(credential));
      body.set_required_signers(signers);
      body.set_collateral_return(CSL.TransactionOutput.new(collAddr, CSL.Value.new(big(collateral.lovelace - totalColl))));
      body.set_total_collateral(big(totalColl));

      const scripts = CSL.PlutusScripts.new();
      scripts.add(script);
      const redeemers = CSL.Redeemers.new();
      regIndex.forEach((ix, j) => {
        const u = units.spends[j];
        redeemers.add(CSL.Redeemer.new(CSL.RedeemerTag.new_spend(), big(BigInt(ix)), CSL.PlutusData.from_hex(SPEND_REDEEMER), CSL.ExUnits.new(big(u.mem), big(u.steps))));
      });
      redeemers.add(CSL.Redeemer.new(CSL.RedeemerTag.new_mint(), big(0n), CSL.PlutusData.from_hex(BURN_REDEEMER), CSL.ExUnits.new(big(units.burn.mem), big(units.burn.steps))));
      // {5: redeemers, 7: 258([script])}, as register writes it (register-tx.ts).
      const wsBytes = concat(Uint8Array.of(0xa2, 0x05), redeemers.to_bytes(), Uint8Array.of(0x07, 0xd9, 0x01, 0x02), scripts.to_bytes());
      body.set_script_data_hash(CSL.ScriptDataHash.from_hex(scriptDataHash(wsBytes, plutus.costModelV3)));
      return txFromParts({ body: body.to_bytes(), witnessSet: wsBytes, isValid: true, auxiliary: undefined });
    };

    const totalCollFor = (f: bigint): bigint => ceilDiv(f * BigInt(plutus.collateralPercent), 100n);
    const changeFor = (f: bigint): bigint => (inLovelace - rotLovelace - f > 0n ? inLovelace - rotLovelace - f : 0n);
    let fee = 0n;
    let tx = build(fee, changeFor(fee), totalCollFor(fee));
    let est = signedSizeAndFee(tx, signerCount, params, total);
    for (let round = 0; round < 8 && est.fee !== fee; round++) {
      fee = est.fee;
      tx = build(fee, changeFor(fee), totalCollFor(fee));
      est = signedSizeAndFee(tx, signerCount, params, total);
    }
    if (est.fee !== fee) throw new Error('the fee did not settle; this is a bug');
    const changeLovelace = inLovelace - rotLovelace - fee;
    const changeMin = minAdaFor(CSL.TransactionOutput.new(collAddr, value(changeLovelace > 0n ? changeLovelace : 0n, assets)), params);
    if (changeLovelace < changeMin) {
      shortBy = changeMin - changeLovelace;
      continue;
    }
    const totalCollateral = totalCollFor(fee);
    const collateralReturn = collateral.lovelace - totalCollateral;
    const returnMin = minAdaFor(CSL.TransactionOutput.new(collAddr, CSL.Value.new(big(collateralReturn > 0n ? collateralReturn : 0n))), params);
    if (collateralReturn < returnMin) {
      throw new DeregisterRefused(`the largest ADA-only UTXO (${refOf(collateral)}, ${ada(collateral.lovelace)}) is too small to be collateral: it must cover ${ada(totalCollateral)} plus a return of at least ${ada(returnMin)}. Send at least 5 ADA, on its own, to an address with this stake key.`);
    }
    if (est.bytes > params.maxTxSize) throw new DeregisterRefused(overLimit(`signed, it would be ${est.bytes} bytes, over Cardano's maximum of ${params.maxTxSize}`, removed.length, rotating.length, rotations.length));
    return {
      tx,
      inputs,
      removed,
      kept,
      collateral,
      rotations,
      change: { address: collateral.address, lovelace: changeLovelace, assets },
      returned,
      fee,
      scriptFee: est.scriptFee,
      totalCollateral,
      collateralReturn,
      ttlSlot,
      ttlTime: params.tipTime + Math.round(i.ttlHours * 3600),
      signers: [...payKeys, credential],
      signedBytes: est.bytes,
      units,
      scriptDataHash: scriptDataHash(txParts(tx).witnessSet, plutus.costModelV3),
    };
  }
  const have = atKey.reduce((s, u) => s + u.lovelace, 0n);
  throw new DeregisterRefused(`not enough ADA at the stake key: the transaction needs about ${ada(shortBy)} more than the ${ada(have)} in its key-locked UTXOs (the fee${rotations.length ? `, ${ada(rotLovelace)} of min-ADA for the re-created cNIGHT` : ''} and the change's min-ADA; the removed registrations return ${ada(returned)}). Send ADA to an address with this stake key, then run deregister again.`);
}

/** What to do when the transaction is over a limit (deregister-keep-design.md §3a). */
export function overLimit(what: string, removed: number, rotated: number, rotatedAddresses: number): string {
  if (rotated) {
    return `${what}: it removes ${removed} registration(s) and re-creates ${rotated} cNIGHT UTXO(s) from ${rotatedAddresses} address(es) (for 12 removals, about 255 fit at one address; ${ROTATION_FIT} with fewer). Run \`night-sponsor-kit deregister --keep … --no-rotate\` instead, then, once \`night-sponsor-kit check\` shows the key registered, run \`night-sponsor-kit split\`: it re-creates the cNIGHT, so Midnight counts it.`;
  }
  return `${what}: it removes ${removed} registrations in one transaction, more than fit. The kit does not yet remove them in several runs (no mainnet key had more than 13 registrations on 2026-12-12; 43 removals measured to fit). Nothing was built; please report this key's count.`;
}
