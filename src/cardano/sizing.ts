// Min-ADA, transaction size and fee, computed with the Cardano serialization
// library on outputs shaped like the real ones. Min-ADA is the Babbage/Conway
// rule (160 + serialized output size) x coinsPerUtxoByte, as CSL implements it.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { DUST_KEY_BYTES, type NetworkConfig } from '../networks.js';
import type { CardanoParams } from './koios.js';

const big = (n: bigint): CSL.BigNum => CSL.BigNum.from_str(n.toString());
const unbig = (b: CSL.BigNum): bigint => BigInt(b.to_str());
const filled = (len: number, byte: number): Uint8Array => new Uint8Array(len).fill(byte);
const hexOf = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/**
 * A base address (key payment, key stake) on the network. Every such address
 * serializes to 57 bytes, so min-ADA and size do not depend on which one.
 */
export function placeholderBaseAddress(net: NetworkConfig): CSL.Address {
  const pay = CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_bytes(filled(28, 0x11)));
  const stake = CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_bytes(filled(28, 0x22)));
  return CSL.BaseAddress.new(net.cardanoNetworkId, pay, stake).to_address();
}

export function cnightValue(net: NetworkConfig, star: bigint, lovelace: bigint): CSL.Value {
  const assets = CSL.Assets.new();
  assets.insert(CSL.AssetName.new(Buffer.from(net.cnightAssetName, 'hex')), big(star));
  const ma = CSL.MultiAsset.new();
  ma.insert(CSL.ScriptHash.from_hex(net.cnightPolicy), assets);
  return CSL.Value.new_with_assets(big(lovelace), ma);
}

const dataCost = (p: CardanoParams): CSL.DataCost => CSL.DataCost.new_coins_per_byte(big(p.coinsPerUtxoByte));

export function minAdaFor(output: CSL.TransactionOutput, p: CardanoParams): bigint {
  return unbig(CSL.min_ada_for_output(output, dataCost(p)));
}

/** Min-ADA of one output carrying `star` cNIGHT to a base address. */
export function minAdaCnightOutput(net: NetworkConfig, star: bigint, p: CardanoParams, address = placeholderBaseAddress(net)): bigint {
  return minAdaFor(CSL.TransactionOutput.new(address, cnightValue(net, star, 0n)), p);
}

/** Min-ADA of one ADA-only output to a base address (the change). */
export function minAdaAdaOnly(net: NetworkConfig, p: CardanoParams, address = placeholderBaseAddress(net)): bigint {
  return minAdaFor(CSL.TransactionOutput.new(address, CSL.Value.new(big(0n))), p);
}

/** The mapping validator's script hash, which is also the auth NFT's policy id. */
export function validatorHash(net: NetworkConfig): string {
  const addr = CSL.Address.from_bech32(net.mappingValidator);
  const ent = CSL.EnterpriseAddress.from_address(addr);
  const hash = ent?.payment_cred().to_scripthash();
  if (!hash) throw new Error(`${net.mappingValidator} is not a script enterprise address`);
  return hash.to_hex();
}

/**
 * The registration datum as the cNgD DApp writes it:
 * Constr0[ Constr0[ bytes28 stake key hash ], bytes dust key ], with
 * indefinite-length lists (CBOR 9f … ff).
 */
export function registrationDatumHex(stakeKeyHash: Uint8Array, dustKey: Uint8Array): string {
  if (stakeKeyHash.length !== 28) throw new Error('a stake key hash is 28 bytes');
  if (dustKey.length > 64) throw new Error('DUST key too long for a one-byte CBOR length');
  const head = dustKey.length < 24 ? (0x40 + dustKey.length).toString(16) : `58${dustKey.length.toString(16).padStart(2, '0')}`;
  return `d8799fd8799f581c${hexOf(stakeKeyHash)}ff${head}${hexOf(dustKey)}ff`;
}

/** The registration output: validator address, 1 auth NFT (empty name), inline datum. */
export function registrationOutput(net: NetworkConfig, lovelace = 0n, dustKeyBytes = DUST_KEY_BYTES): CSL.TransactionOutput {
  const assets = CSL.Assets.new();
  assets.insert(CSL.AssetName.new(new Uint8Array()), big(1n));
  const ma = CSL.MultiAsset.new();
  ma.insert(CSL.ScriptHash.from_hex(validatorHash(net)), assets);
  const out = CSL.TransactionOutput.new(CSL.Address.from_bech32(net.mappingValidator), CSL.Value.new_with_assets(big(lovelace), ma));
  out.set_plutus_data(CSL.PlutusData.from_hex(registrationDatumHex(filled(28, 0x33), filled(dustKeyBytes, 0x44))));
  return out;
}

export function minAdaRegistration(net: NetworkConfig, p: CardanoParams, dustKeyBytes = DUST_KEY_BYTES): bigint {
  return minAdaFor(registrationOutput(net, 0n, dustKeyBytes), p);
}

export interface SplitShape {
  /** cNIGHT per output, in STAR. */
  outputs: readonly bigint[];
  /** Lovelace on each cNIGHT output. */
  lovelacePerOutput: bigint;
  inputCount: number;
  /** Distinct payment keys that sign (one vkey witness each). */
  witnessCount: number;
  /** Whether an ADA-only change output is added. */
  change: boolean;
}

export interface SizeAndFee {
  bytes: number;
  fee: bigint;
}

// Upper bounds for fields whose value is not known yet: any fee and any TTL
// below 2^32 encode in 5 bytes, so a 5-byte placeholder sizes them exactly.
const FEE_PLACEHOLDER = 4_000_000n;
const TTL_PLACEHOLDER = 4_000_000_000n;

/**
 * Size and minimum fee of a split transaction of this shape, signed. Inputs,
 * keys and signatures are placeholders of the right length; the real split
 * recomputes this on its own body.
 */
export function splitSizeAndFee(net: NetworkConfig, p: CardanoParams, shape: SplitShape): SizeAndFee {
  const address = placeholderBaseAddress(net);
  const inputs = CSL.TransactionInputs.new();
  for (let i = 0; i < shape.inputCount; i++) {
    inputs.add(CSL.TransactionInput.new(CSL.TransactionHash.from_bytes(filled(32, i + 1)), i));
  }
  const outputs = CSL.TransactionOutputs.new();
  for (const star of shape.outputs) outputs.add(CSL.TransactionOutput.new(address, cnightValue(net, star, shape.lovelacePerOutput)));
  if (shape.change) outputs.add(CSL.TransactionOutput.new(address, CSL.Value.new(big(10_000_000n))));
  const body = CSL.TransactionBody.new_tx_body(inputs, outputs, big(FEE_PLACEHOLDER));
  body.set_ttl(big(TTL_PLACEHOLDER));
  const witnesses = CSL.TransactionWitnessSet.new();
  const vkeys = CSL.Vkeywitnesses.new();
  for (let i = 0; i < shape.witnessCount; i++) {
    vkeys.add(CSL.Vkeywitness.new(CSL.Vkey.new(CSL.PublicKey.from_bytes(filled(32, i + 1))), CSL.Ed25519Signature.from_bytes(filled(64, i + 1))));
  }
  witnesses.set_vkeys(vkeys);
  const tx = CSL.Transaction.new(body, witnesses, undefined);
  const fee = unbig(CSL.min_fee(tx, CSL.LinearFee.new(big(p.minFeeA), big(p.minFeeB))));
  return { bytes: tx.to_bytes().length, fee };
}

/** Serialized size of one cNIGHT output's value, for the maxValSize check. */
export function cnightValueSize(net: NetworkConfig, star: bigint, lovelace: bigint): number {
  return cnightValue(net, star, lovelace).to_bytes().length;
}

/**
 * The most cNIGHT outputs of `star` each that fit one signed transaction of
 * at most maxTxSize bytes, with the given inputs, witnesses and a change output.
 */
export function maxSplitOutputs(net: NetworkConfig, p: CardanoParams, star: bigint, lovelacePerOutput: bigint, inputCount: number, witnessCount: number): number {
  const fits = (n: number): boolean =>
    splitSizeAndFee(net, p, { outputs: Array<bigint>(n).fill(star), lovelacePerOutput, inputCount, witnessCount, change: true }).bytes <= p.maxTxSize;
  if (!fits(1)) return 0;
  let lo = 1;
  let hi = 2;
  while (fits(hi)) {
    lo = hi;
    hi *= 2;
    if (hi > 100_000) return lo;
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
