// Build the registration: ADA-only UTXOs at the stake key in, and, when rotating
// (the default), every cNIGHT UTXO at the stake key too; out: the registration
// output (validator, 1,586,080 lovelace, the auth token, the inline datum), one
// rotation output per address that held cNIGHT (the same tokens back, with
// min-ADA), and one change output; +1 auth token minted under the validator's
// policy with the script attached inline; one collateral UTXO with its return;
// the stake key as the only required signer. Unsigned. The caller evaluates the
// script (Ogmios) and checks the result with checkRegister before writing
// anything. docs/drafts/register-design.md §2, §10 decision 1.
//
// Why rotate: Midnight counts a cNIGHT UTXO only if its owner is registered when
// the UTXO is created (midnight-node node-2.1.101, pallets/cnight-observation
// handle_create, lib.rs 791–801), and within one Cardano transaction it handles
// the registration before cNIGHT spends and creates (primitives/cnight-observation
// ordering_rank, lib.rs 433–440). So cNIGHT re-created here counts; cNIGHT left
// where it is never does until it moves.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts, dustKeyIssue, scriptPaymentStakeOf } from './address.js';
import { concat, txFromParts, txParts } from './cbor.js';
import { refOf, type Asset, type StakeUtxo } from './invariants.js';
import type { CardanoParams, PlutusParams } from './koios.js';
import { MAPPING_SCRIPT } from './mapping-script.js';
import type { ExUnits } from './ogmios.js';
import { scriptDataHash, scriptFee } from './plutus.js';
import { minAdaFor, registrationDatumHex, validatorHash } from './sizing.js';
import { addKeyWitnesses, dummyWitnesses } from './witness.js';
import { DAPP, type NetworkConfig } from '../networks.js';
import { ada } from '../units.js';

/** The registration cannot be built as asked: exit 2 with the reason. */
export class RegisterRefused extends Error {}

/** The redeemer `Create` = Constr0[]. */
export const CREATE_REDEEMER = 'd87980';
/** What the registration output locks: the cNgD DApp's amount (register-design.md §1a). */
export const REGISTRATION_LOVELACE = DAPP.lovelaceForRegistration;

/**
 * How many cNIGHT UTXOs a rotating registration holds under the 16,384-byte maximum (measured with
 * buildRegister on preprod parameters, 2026-12-17): 343 at one address (about 36 bytes each, an input);
 * 51 when each sits at its own address (each also needs an output and a payment-key signature).
 */
export const ROTATION_FIT = 'about 340 fit when they sit at one address, about 50 when each sits at its own address';

export interface RegisterInput {
  net: NetworkConfig;
  params: CardanoParams & { plutus: PlutusParams };
  /** The stake key hash to register. */
  credential: string;
  /** The DUST key, hex: a well-formed payload of at most 33 bytes (dustKeyIssue). */
  dustKey: string;
  /** Every UTXO at the stake key. */
  utxos: StakeUtxo[];
  ttlHours: number;
  /** Declared execution units for the mint. */
  units: ExUnits;
  /** Re-create every cNIGHT UTXO at the stake key in this transaction (the default); false: spend none. */
  rotate: boolean;
}

/** One rotation output: the cNIGHT UTXOs at one address, re-created there with the same tokens. */
export interface Rotation {
  address: string;
  from: StakeUtxo[];
  lovelace: bigint;
  assets: Asset[];
}

export interface BuiltRegister {
  tx: Uint8Array;
  inputs: StakeUtxo[];
  collateral: StakeUtxo;
  /** The rotation outputs, in output order (#1…), empty without rotation or without cNIGHT. */
  rotations: Rotation[];
  change: { address: string; lovelace: bigint; assets: Asset[] };
  fee: bigint;
  scriptFee: bigint;
  totalCollateral: bigint;
  collateralReturn: bigint;
  ttlSlot: number;
  ttlTime: number;
  /** Payment key hashes that sign, then the stake key hash. */
  signers: string[];
  signedBytes: number;
  units: ExUnits;
  scriptDataHash: string;
  datumHex: string;
}

const big = (n: bigint): CSL.BigNum => CSL.BigNum.from_str(n.toString());
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export function value(lovelace: bigint, assets: Asset[]): CSL.Value {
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

/** Carries cNIGHT under the asset name Midnight counts. */
export function hasCnight(net: NetworkConfig, u: { assets: Asset[] }): boolean {
  return u.assets.some((a) => a.policy === net.cnightPolicy && a.name === net.cnightAssetName && a.quantity > 0n);
}

/** The rotation the builder makes: cNIGHT UTXOs grouped by address, in address order. */
export function rotationGroups(net: NetworkConfig, utxos: StakeUtxo[]): { address: string; from: StakeUtxo[] }[] {
  const by = new Map<string, StakeUtxo[]>();
  for (const u of utxos.filter((x) => hasCnight(net, x))) by.set(u.address, [...(by.get(u.address) ?? []), u]);
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([address, from]) => ({ address, from: from.sort((x, y) => refOf(x).localeCompare(refOf(y))) }));
}

export function sumAssets(utxos: { assets: Asset[] }[]): Asset[] {
  const bag = new Map<string, Asset>();
  for (const u of utxos) {
    for (const a of u.assets) {
      const k = `${a.policy}.${a.name}`;
      bag.set(k, { ...a, quantity: (bag.get(k)?.quantity ?? 0n) + a.quantity });
    }
  }
  return [...bag.values()].sort((a, b) => a.policy.localeCompare(b.policy) || a.name.length - b.name.length || a.name.localeCompare(b.name));
}

/** The registration output, with the real datum. */
export function registrationOutputFor(net: NetworkConfig, credential: string, dustKey: string, lovelace: bigint): { output: CSL.TransactionOutput; datumHex: string } {
  const datumHex = registrationDatumHex(Buffer.from(credential, 'hex'), Buffer.from(dustKey, 'hex'));
  const output = CSL.TransactionOutput.new(CSL.Address.from_bech32(net.mappingValidator), value(lovelace, [{ policy: validatorHash(net), name: '', quantity: 1n }]));
  output.set_plutus_data(CSL.PlutusData.from_hex(datumHex));
  return { output, datumHex };
}

/** Signed size and fee once `k` keys have signed. */
export function signedSizeAndFee(tx: Uint8Array, k: number, params: CardanoParams & { plutus: PlutusParams }, units: ExUnits): { bytes: number; fee: bigint; scriptFee: bigint } {
  const parts = txParts(tx);
  const bytes = txFromParts({ ...parts, witnessSet: addKeyWitnesses(parts.witnessSet, dummyWitnesses(k)) }).length;
  const sf = scriptFee(units, params.plutus);
  return { bytes, fee: params.minFeeA * BigInt(bytes) + params.minFeeB + sf, scriptFee: sf };
}

export function buildRegister(i: RegisterInput): BuiltRegister {
  const { net, params, credential } = i;
  const plutus = params.plutus;
  if (!Number.isFinite(i.ttlHours) || i.ttlHours <= 0 || i.ttlHours > 720) throw new RegisterRefused(`--ttl-hours must be more than 0 and at most 720, not ${i.ttlHours}`);
  const keyIssue = dustKeyIssue(i.dustKey);
  if (keyIssue) throw new RegisterRefused(keyIssue);

  const atKey = i.utxos.filter((u) => {
    const p = baseKeyParts(u.address);
    return p.kind === 'base-key' && p.stake === credential && !u.referenceScript;
  });
  const byLovelaceDesc = (a: StakeUtxo, b: StakeUtxo): number => (b.lovelace > a.lovelace ? 1 : b.lovelace < a.lovelace ? -1 : refOf(a).localeCompare(refOf(b)));
  const adaOnly = atKey.filter((u) => !u.assets.length).sort(byLovelaceDesc);
  // cNIGHT is spent only to rotate it, and then all of it; never just to cover ADA.
  const withTokens = atKey.filter((u) => u.assets.length && !hasCnight(net, u)).sort(byLovelaceDesc);
  if (i.rotate) {
    const atScript = i.utxos.filter((u) => scriptPaymentStakeOf(u.address) === credential && hasCnight(net, u));
    if (atScript.length) {
      throw new RegisterRefused(`${atScript.length} cNIGHT UTXO(s) at this stake key sit at a script-payment address (${atScript.map((u) => `${refOf(u)} at ${u.address}`).join('; ')}). Rotation re-creates every cNIGHT UTXO in the registration transaction, and the kit cannot produce a script's witness. Move that cNIGHT to a key address with this stake key first, or pass --no-rotate: the registration then leaves all cNIGHT where it is, and none of it generates DUST until it moves (run split after the registration is active).`);
    }
  }
  const groups = i.rotate ? rotationGroups(net, atKey) : [];
  const rotating = groups.flatMap((g) => g.from);
  const rotations: Rotation[] = groups.map((g) => {
    const assets = sumAssets(g.from);
    const addr = CSL.Address.from_bech32(g.address);
    // min-ADA depends on the coin's own encoded size: settle it.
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
    throw new RegisterRefused(`no ADA-only UTXO at this stake key to use as collateral. A Plutus transaction needs one. Send at least 3 ADA, on its own, to an address with this stake key (for example ${atKey[0]?.address ?? 'its base address'}), then run register again.`);
  }
  const collateral = adaOnly[0];
  const collAddr = CSL.Address.from_bech32(collateral.address);
  const { output: regOut, datumHex } = registrationOutputFor(net, credential, i.dustKey, REGISTRATION_LOVELACE);
  const regMin = minAdaFor(regOut, params);
  if (regMin > REGISTRATION_LOVELACE) {
    throw new RegisterRefused(`the ledger minimum for the registration output is now ${ada(regMin)}, above the ${ada(REGISTRATION_LOVELACE)} the cNgD DApp locks. The kit locks exactly the DApp's amount (register-design.md §1a), so it stops here; this needs a kit update.`);
  }

  const policy = validatorHash(net);
  const script = CSL.PlutusScript.new_v3(Buffer.from(MAPPING_SCRIPT[net.key], 'hex'));
  if (script.hash().to_hex() !== policy) throw new Error('the vendored mapping script does not hash to the validator; this is a bug');
  const ttlSlot = params.tipSlot + Math.round(i.ttlHours * 3600);

  // Candidate input sets: the collateral UTXO and the cNIGHT being rotated first, then more
  // ADA-only, then token-carrying ones without cNIGHT.
  const pool = [...adaOnly.slice(1), ...withTokens];
  let shortBy = 0n;
  for (let k = 0; k <= pool.length; k++) {
    const extra = pool.slice(0, k);
    const inputs = [collateral, ...rotating, ...extra].sort((a, b) => a.tx.localeCompare(b.tx) || a.ix - b.ix);
    const payKeys = [...new Set(inputs.map((u) => (baseKeyParts(u.address) as { payment: string }).payment))].sort();
    const signerCount = payKeys.length + 1;
    // The change carries every token not rotated.
    const assets = sumAssets([collateral, ...extra]);
    const inLovelace = inputs.reduce((s, u) => s + u.lovelace, 0n);
    const lockedOut = REGISTRATION_LOVELACE + rotLovelace;

    const build = (fee: bigint, changeLovelace: bigint, totalColl: bigint): Uint8Array => {
      const txIns = CSL.TransactionInputs.new();
      for (const u of inputs) txIns.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(u.tx), u.ix));
      const outs = CSL.TransactionOutputs.new();
      outs.add(registrationOutputFor(net, credential, i.dustKey, REGISTRATION_LOVELACE).output);
      for (const r of rotations) outs.add(CSL.TransactionOutput.new(CSL.Address.from_bech32(r.address), value(r.lovelace, r.assets)));
      outs.add(CSL.TransactionOutput.new(collAddr, value(changeLovelace, assets)));
      const body = CSL.TransactionBody.new_tx_body(txIns, outs, big(fee));
      body.set_ttl(big(BigInt(ttlSlot)));
      const mintAssets = CSL.MintAssets.new_from_entry(CSL.AssetName.new(new Uint8Array()), CSL.Int.new_i32(1));
      body.set_mint(CSL.Mint.new_from_entry(CSL.ScriptHash.from_hex(policy), mintAssets));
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
      redeemers.add(CSL.Redeemer.new(CSL.RedeemerTag.new_mint(), big(0n), CSL.PlutusData.from_hex(CREATE_REDEEMER), CSL.ExUnits.new(big(i.units.mem), big(i.units.steps))));
      // {5: redeemers, 7: 258([script])}, written by hand so the keys stay in canonical order.
      // The script list carries the Conway set tag 258, as the DApp's registrations and
      // cardano-cli's `transaction sign` write it: a signer that re-encodes the witness set
      // that way then produces the size the fee was computed for (3 bytes, 132 lovelace).
      const wsBytes = concat(Uint8Array.of(0xa2, 0x05), redeemers.to_bytes(), Uint8Array.of(0x07, 0xd9, 0x01, 0x02), scripts.to_bytes());
      body.set_script_data_hash(CSL.ScriptDataHash.from_hex(scriptDataHash(wsBytes, plutus.costModelV3)));
      return txFromParts({ body: body.to_bytes(), witnessSet: wsBytes, isValid: true, auxiliary: undefined });
    };

    // Fee fixpoint: the fee, the change and the total collateral all sit in the body.
    const totalCollFor = (f: bigint): bigint => ceilDiv(f * BigInt(plutus.collateralPercent), 100n);
    const changeFor = (f: bigint): bigint => (inLovelace - lockedOut - f > 0n ? inLovelace - lockedOut - f : 0n);
    let fee = 0n;
    let tx = build(fee, changeFor(fee), totalCollFor(fee));
    let est = signedSizeAndFee(tx, signerCount, params, i.units);
    for (let round = 0; round < 8 && est.fee !== fee; round++) {
      fee = est.fee;
      tx = build(fee, changeFor(fee), totalCollFor(fee));
      est = signedSizeAndFee(tx, signerCount, params, i.units);
    }
    if (est.fee !== fee) throw new Error('the fee did not settle; this is a bug');
    const changeLovelace = inLovelace - lockedOut - fee;
    const changeMin = minAdaFor(CSL.TransactionOutput.new(collAddr, value(changeLovelace > 0n ? changeLovelace : 0n, assets)), params);
    if (changeLovelace < changeMin) {
      shortBy = changeMin - changeLovelace;
      continue;
    }
    const totalCollateral = totalCollFor(fee);
    const collateralReturn = collateral.lovelace - totalCollateral;
    const returnMin = minAdaFor(CSL.TransactionOutput.new(collAddr, CSL.Value.new(big(collateralReturn > 0n ? collateralReturn : 0n))), params);
    if (collateralReturn < returnMin) {
      throw new RegisterRefused(`the largest ADA-only UTXO (${refOf(collateral)}, ${ada(collateral.lovelace)}) is too small to be collateral: it must cover ${ada(totalCollateral)} plus a return of at least ${ada(returnMin)}. Send at least 3 ADA, on its own, to an address with this stake key.`);
    }
    if (est.bytes > params.maxTxSize) {
      if (rotating.length) {
        throw new RegisterRefused(`signed, the registration would be ${est.bytes} bytes, over Cardano's maximum of ${params.maxTxSize}: it re-creates ${rotating.length} cNIGHT UTXO(s) from ${rotations.length} address(es) (${ROTATION_FIT}). Run \`night-sponsor-kit register --no-rotate\` instead, then, once \`night-sponsor-kit check\` says the registration is active, run \`night-sponsor-kit split\`: it re-creates the cNIGHT after the registration, so Midnight counts it. Until the split, that cNIGHT generates no DUST.`);
      }
      throw new RegisterRefused(`signed, the registration would be ${est.bytes} bytes, over Cardano's maximum of ${params.maxTxSize}`);
    }
    return {
      tx,
      inputs,
      collateral,
      rotations,
      change: { address: collateral.address, lovelace: changeLovelace, assets },
      fee,
      scriptFee: est.scriptFee,
      totalCollateral,
      collateralReturn,
      ttlSlot,
      ttlTime: params.tipTime + Math.round(i.ttlHours * 3600),
      signers: [...payKeys, credential],
      signedBytes: est.bytes,
      units: i.units,
      scriptDataHash: scriptDataHash(txParts(tx).witnessSet, plutus.costModelV3),
      datumHex,
    };
  }
  const have = atKey.reduce((s, u) => s + u.lovelace, 0n);
  throw new RegisterRefused(`not enough ADA at the stake key: the registration needs about ${ada(shortBy)} more than the ${ada(have)} in its key-locked UTXOs (${ada(REGISTRATION_LOVELACE)} locked in the registration${rotations.length ? `, ${ada(rotLovelace)} of min-ADA for the re-created cNIGHT` : ''}, the fee, and the change's min-ADA). Send ADA to an address with this stake key, then run register again.`);
}
