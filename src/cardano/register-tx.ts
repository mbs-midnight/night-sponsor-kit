// Build the registration: ADA-only UTXOs at the stake key (cNIGHT ones only if
// needed) in; the registration output (validator, 1,586,080 lovelace, the auth
// token, the inline datum) and one change output out; +1 auth token minted under
// the validator's policy with the script attached inline; one collateral UTXO
// with its return; the stake key as the only required signer. Unsigned. The
// caller evaluates the script (Ogmios) and checks the result with
// checkRegister before writing anything. docs/drafts/register-design.md §2.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts, dustKeyIssue } from './address.js';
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
}

export interface BuiltRegister {
  tx: Uint8Array;
  inputs: StakeUtxo[];
  collateral: StakeUtxo;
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

function sumAssets(utxos: StakeUtxo[]): Asset[] {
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
  const withTokens = atKey.filter((u) => u.assets.length).sort(byLovelaceDesc);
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

  // Candidate input sets: the collateral UTXO first, then more ADA-only, then token-carrying ones.
  const pool = [...adaOnly.slice(1), ...withTokens];
  let shortBy = 0n;
  for (let k = 0; k <= pool.length; k++) {
    const inputs = [collateral, ...pool.slice(0, k)].sort((a, b) => a.tx.localeCompare(b.tx) || a.ix - b.ix);
    const payKeys = [...new Set(inputs.map((u) => (baseKeyParts(u.address) as { payment: string }).payment))].sort();
    const signerCount = payKeys.length + 1;
    const assets = sumAssets(inputs);
    const inLovelace = inputs.reduce((s, u) => s + u.lovelace, 0n);

    const build = (fee: bigint, changeLovelace: bigint, totalColl: bigint): Uint8Array => {
      const txIns = CSL.TransactionInputs.new();
      for (const u of inputs) txIns.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(u.tx), u.ix));
      const outs = CSL.TransactionOutputs.new();
      outs.add(registrationOutputFor(net, credential, i.dustKey, REGISTRATION_LOVELACE).output);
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
    const changeFor = (f: bigint): bigint => (inLovelace - REGISTRATION_LOVELACE - f > 0n ? inLovelace - REGISTRATION_LOVELACE - f : 0n);
    let fee = 0n;
    let tx = build(fee, changeFor(fee), totalCollFor(fee));
    let est = signedSizeAndFee(tx, signerCount, params, i.units);
    for (let round = 0; round < 8 && est.fee !== fee; round++) {
      fee = est.fee;
      tx = build(fee, changeFor(fee), totalCollFor(fee));
      est = signedSizeAndFee(tx, signerCount, params, i.units);
    }
    if (est.fee !== fee) throw new Error('the fee did not settle; this is a bug');
    const changeLovelace = inLovelace - REGISTRATION_LOVELACE - fee;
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
    if (est.bytes > params.maxTxSize) throw new RegisterRefused(`signed, the registration would be ${est.bytes} bytes, over Cardano's maximum of ${params.maxTxSize}`);
    return {
      tx,
      inputs,
      collateral,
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
  throw new RegisterRefused(`not enough ADA at the stake key: the registration needs about ${ada(shortBy)} more than the ${ada(have)} in its key-locked UTXOs (${ada(REGISTRATION_LOVELACE)} locked in the registration, the fee, and the change's min-ADA). Send ADA to an address with this stake key, then run register again.`);
}
