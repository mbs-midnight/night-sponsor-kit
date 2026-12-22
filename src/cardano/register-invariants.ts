// register's invariants, checked on the encoded transaction against the UTXOs
// read from the chain (never against what the builder meant to do). A failure
// is a bug or an attack, and nothing is written. assemble runs them again,
// offline, against the inputs the summary recorded. register-design.md §5.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts, dustKeyIssue } from './address.js';
import { canonicalIssues, concat, decodeAll, encodeHead, fromHex, txParts, type TxParts } from './cbor.js';
import { refOf, type Asset, type StakeUtxo } from './invariants.js';
import type { CardanoParams, PlutusParams } from './koios.js';
import { MAPPING_SCRIPT } from './mapping-script.js';
import type { ExUnits } from './ogmios.js';
import { scriptDataHash, witnessEntry } from './plutus.js';
import { CREATE_REDEEMER, hasCnight, REGISTRATION_LOVELACE, registrationOutputFor, rotationGroups, signedSizeAndFee, sumAssets } from './register-tx.js';
import { minAdaFor, validatorHash } from './sizing.js';
import type { NetworkConfig } from '../networks.js';

/** The most a registration's mint may declare: 10× the measured 80,108 mem and 28,929,016 steps (register-design.md §3). */
export const UNITS_CEILING: ExUnits = { mem: 800_000n, steps: 300_000_000n };

const COMMON_INVARIANTS = [
  'mint is exactly +1 auth token (policy = the validator script hash, empty name), and nothing else',
  'the only required signer is this stake key',
  'one ADA-only collateral UTXO at a signing payment key; total collateral = ⌈collateral % × fee⌉; the collateral return goes back to the same address',
  'the witness set holds only the mapping script (as 258([script]), as cardano-cli writes it) and one Mint redeemer Constr0[] within the execution-unit ceiling; the script data hash recomputes from them and the epoch cost model',
  'no certificates, withdrawals, metadata, reference inputs, votes, proposals, donations or validity start; a TTL after the tip',
  'fee = the minimum for this body, its execution units and its signatures; fits the maximum transaction size and execution units; every output holds its min-ADA',
  'canonical CBOR (CIP-21), so hardware wallets can sign it',
] as const;

const OUTPUTS_ROTATE = [
  'outputs: #0 the mapping validator with exactly 1,586,080 lovelace, one auth token and the inline datum for this stake key and this DUST key; then one output per address that held cNIGHT, re-creating exactly the tokens of the cNIGHT UTXOs spent from that address, back to that same address (a base address of this stake key whose payment key signs); last, the change, to a base address of this stake key whose payment key signs an input',
  'every cNIGHT UTXO at the stake key is spent and re-created after the registration, in this transaction; every input is at a base address of this stake key; ADA in = ADA out + fee; every token in comes back in the re-created cNIGHT outputs or the change, and the change carries no cNIGHT',
] as const;
const OUTPUTS_NO_ROTATE = [
  'exactly two outputs: #0 the mapping validator with exactly 1,586,080 lovelace, one auth token and the inline datum for this stake key and this DUST key; #1 the change, to a base address of this stake key whose payment key signs an input',
  'no cNIGHT is spent (--no-rotate); every input is at a base address of this stake key; ADA in = ADA out + fee; every token in comes back in the change',
] as const;

/** The invariants checked, as the summary lists them. */
export function registerInvariants(rotate: boolean): string[] {
  return [...(rotate ? OUTPUTS_ROTATE : OUTPUTS_NO_ROTATE), ...COMMON_INVARIANTS];
}
/** The default (rotating) list. */
export const REGISTER_INVARIANTS = registerInvariants(true);

/** Body keys a registration uses: inputs, outputs, fee, TTL, mint, script data hash, collateral, required signers, collateral return, total collateral. */
const ALLOWED_BODY_KEYS = new Set([0, 1, 2, 3, 9, 11, 13, 14, 16, 17]);
const BODY_KEY_NAMES: Record<number, string> = {
  4: 'certificates', 5: 'withdrawals', 6: 'protocol parameter update', 7: 'auxiliary data hash', 8: 'validity start',
  15: 'network id', 18: 'reference inputs', 19: 'votes', 20: 'proposals', 21: 'treasury value', 22: 'donation',
};

export interface RegisterContext {
  net: NetworkConfig;
  params: Pick<CardanoParams, 'minFeeA' | 'minFeeB' | 'coinsPerUtxoByte' | 'maxTxSize' | 'maxValSize'> & { plutus: PlutusParams };
  credential: string;
  /** The DUST key, hex (at most 33 bytes; dustKeyIssue). */
  dustKey: string;
  /** The UTXOs the transaction may spend or use as collateral, by "tx#ix", with their chain values. */
  utxos: Map<string, StakeUtxo>;
  /** The chain tip's slot when built; the TTL must be later. */
  tipSlot?: number;
  /** Built to re-create every cNIGHT UTXO (the default), or with --no-rotate. */
  rotate: boolean;
}

export interface CheckedRegister {
  txId: string;
  /** Payment key hashes, then the stake key hash: one witness each. */
  signers: string[];
  fee: bigint;
  ttl: number;
  signedBytes: number;
  inputs: StakeUtxo[];
  outputs: { address: string; lovelace: bigint; assets: Asset[] }[];
  collateral: StakeUtxo;
  totalCollateral: bigint;
  collateralReturn: { address: string; lovelace: bigint };
  units: ExUnits;
  scriptDataHash: string;
}

export interface RegisterResult {
  failures: string[];
  checked: string[];
  register?: CheckedRegister;
}

export function outputAssets(out: CSL.TransactionOutput): Asset[] {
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

export const bech = (a: CSL.Address): string => {
  try {
    return a.to_bech32(a.network_id() === 1 ? 'addr' : 'addr_test');
  } catch {
    return `a Byron address (${a.to_hex()})`;
  }
};
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** Check a registration transaction. An empty `failures` means every invariant holds. */
export function checkRegister(tx: Uint8Array, ctx: RegisterContext): RegisterResult {
  const failures: string[] = [];
  const fail = (m: string): void => {
    failures.push(m);
  };
  const checked = registerInvariants(ctx.rotate);
  const { net, params } = ctx;
  const plutus = params.plutus;
  const policy = validatorHash(net);
  const keyIssue = dustKeyIssue(ctx.dustKey);
  if (keyIssue) return { failures: [keyIssue], checked };

  let parts: TxParts;
  try {
    parts = txParts(tx);
  } catch (e) {
    return { failures: [`not a transaction: ${e instanceof Error ? e.message : String(e)}`], checked };
  }
  for (const issue of canonicalIssues(tx)) fail(`not canonical CBOR (CIP-21): ${issue}`);
  if (!parts.isValid) fail('the validity flag is false');
  if (parts.auxiliary) fail('it carries auxiliary data (metadata or scripts)');

  const bodyItem = decodeAll(parts.body);
  for (let i = 0; i < bodyItem.children.length; i += 2) {
    const k = bodyItem.children[i];
    const key = k.major === 0 ? Number(k.arg) : -1;
    if (!ALLOWED_BODY_KEYS.has(key)) fail(`the body has ${BODY_KEY_NAMES[key] ?? `field ${key}`}`);
  }
  let body: CSL.TransactionBody;
  let ws: CSL.TransactionWitnessSet;
  try {
    body = CSL.TransactionBody.from_bytes(parts.body);
    ws = CSL.TransactionWitnessSet.from_bytes(parts.witnessSet);
  } catch (e) {
    return { failures: [...failures, `the body or witness set does not decode: ${String(e)}`], checked };
  }

  // Inputs: known UTXOs at base addresses of this stake key, each once.
  const inputs: StakeUtxo[] = [];
  const seen = new Set<string>();
  const ins = body.inputs();
  for (let i = 0; i < ins.len(); i++) {
    const ref = `${ins.get(i).transaction_id().to_hex()}#${ins.get(i).index()}`;
    if (seen.has(ref)) fail(`input ${ref} appears twice`);
    seen.add(ref);
    const u = ctx.utxos.get(ref);
    if (!u) fail(`input ${ref} is not one of the stake key's UTXOs the kit read`);
    else inputs.push(u);
  }
  if (!inputs.length) fail('it has no inputs');
  const payKeys = new Set<string>();
  for (const u of inputs) {
    const p = baseKeyParts(u.address);
    if (p.kind !== 'base-key') fail(`input ${refOf(u)} is at an address that is ${p.error}`);
    else if (p.stake !== ctx.credential) fail(`input ${refOf(u)} is not at this stake key`);
    else payKeys.add(p.payment);
  }

  // Outputs: the registration, then the change.
  const outs = body.outputs();
  const outputs: CheckedRegister['outputs'] = [];
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    outputs.push({ address: bech(o.address()), lovelace: BigInt(o.amount().coin().to_str()), assets: outputAssets(o) });
    if (o.has_script_ref()) fail(`output ${i} carries a reference script`);
    const min = minAdaFor(o, params as CardanoParams);
    if (outputs[i].lovelace < min) fail(`output ${i} holds ${outputs[i].lovelace} lovelace, below its min-ADA of ${min}`);
    if (o.amount().to_bytes().length > params.maxValSize) fail(`output ${i}'s value exceeds the maximum value size`);
  }
  // Rotation: which cNIGHT inputs, grouped by address, the outputs after #0 must re-create.
  const cnightIn = inputs.filter((u) => hasCnight(net, u));
  if (ctx.rotate) {
    for (const u of ctx.utxos.values()) {
      if (hasCnight(net, u) && !seen.has(refOf(u))) fail(`cNIGHT UTXO ${refOf(u)} is not spent: rotating, every cNIGHT UTXO at the stake key is re-created after the registration`);
    }
  } else if (cnightIn.length) {
    fail(`${cnightIn.length} input(s) carry cNIGHT (${cnightIn.map(refOf).join(', ')}), but this registration was built with --no-rotate`);
  }
  const groups = ctx.rotate ? rotationGroups(net, cnightIn) : [];
  const want = 2 + groups.length;
  if (outs.len() !== want) {
    fail(groups.length
      ? `it has ${outs.len()} outputs, not exactly ${want} (the registration, ${groups.length} re-created cNIGHT output(s), the change)`
      : `it has ${outs.len()} outputs, not exactly two (the registration and the change)`);
  }
  const changeIx = outs.len() - 1;
  if (outs.len() >= 1) {
    const reg = outs.get(0);
    const expected = registrationOutputFor(net, ctx.credential, ctx.dustKey, REGISTRATION_LOVELACE).output;
    if (outputs[0].address !== net.mappingValidator) fail(`output 0 pays ${outputs[0].address}, not the mapping validator ${net.mappingValidator}`);
    if (outputs[0].lovelace !== REGISTRATION_LOVELACE) fail(`output 0 locks ${outputs[0].lovelace} lovelace, not exactly ${REGISTRATION_LOVELACE}`);
    const a = outputs[0].assets;
    if (a.length !== 1 || a[0].policy !== policy || a[0].name !== '' || a[0].quantity !== 1n) fail('output 0 does not hold exactly one auth token and nothing else');
    const datum = reg.plutus_data();
    if (!datum) fail('output 0 has no inline datum');
    else if (datum.to_hex() !== expected.plutus_data()?.to_hex()) fail(`output 0's datum is not the registration for stake key ${ctx.credential} and this DUST key`);
    if (reg.to_hex() !== expected.to_hex()) fail('output 0 is not encoded as the registration output');
  }
  const keyed = (i: number, what: string): void => {
    const p = baseKeyParts(outputs[i].address);
    if (p.kind !== 'base-key') fail(`output ${i} (${what}) pays ${outputs[i].address}, which is ${p.error}`);
    else {
      if (p.networkId !== net.cardanoNetworkId) fail(`output ${i} (${what}) is for another network`);
      if (p.stake !== ctx.credential) fail(`output ${i} (${what}) pays ${outputs[i].address}, whose stake key is not this one`);
      if (!payKeys.has(p.payment)) fail(`output ${i} (${what}) pays ${outputs[i].address}, whose payment key signs none of the inputs`);
    }
    const o = outs.get(i);
    if (o.has_plutus_data() || o.has_data_hash()) fail(`output ${i} (${what}) carries a datum`);
  };
  const assetKey = (a: Asset): string => `${a.policy}.${a.name}`;
  const sameAssets = (x: Asset[], y: Asset[]): boolean => {
    const m = new Map<string, bigint>();
    for (const a of x) m.set(assetKey(a), (m.get(assetKey(a)) ?? 0n) + a.quantity);
    for (const a of y) m.set(assetKey(a), (m.get(assetKey(a)) ?? 0n) - a.quantity);
    return [...m.values()].every((v) => v === 0n);
  };
  groups.forEach((g, j) => {
    const i = 1 + j;
    if (i >= changeIx) return;
    keyed(i, 're-created cNIGHT');
    if (outputs[i].address !== g.address) fail(`output ${i} re-creates cNIGHT at ${outputs[i].address}, not back at ${g.address}, where ${g.from.map(refOf).join(', ')} held it`);
    if (!sameAssets(outputs[i].assets, sumAssets(g.from))) fail(`output ${i} does not carry exactly the tokens of ${g.from.map(refOf).join(', ')} (cNIGHT out must equal cNIGHT in, per address)`);
  });
  if (outs.len() >= 2) {
    keyed(changeIx, 'change');
    if (ctx.rotate && hasCnight(net, outputs[changeIx])) fail(`the change (output ${changeIx}) carries cNIGHT: rotating, all cNIGHT goes back in the re-created outputs`);
  }

  // Mint: exactly +1 of the validator policy, empty name.
  const mint = body.mint();
  // CSL writes the mint as [[policy, {name: quantity}], …].
  const mintJson = mint ? (JSON.parse(mint.to_json()) as [string, Record<string, string>][]) : [];
  const mintEntries = mintJson.flatMap(([p, names]) => Object.entries(names).map(([n, q]) => ({ p, n, q })));
  if (mintEntries.length !== 1 || mintEntries[0].p !== policy || mintEntries[0].n !== '' || mintEntries[0].q !== '1') fail(`the mint is ${JSON.stringify(mintJson)}, not exactly +1 of ${policy} with an empty name`);

  // Conservation: ADA, and every token in comes back in the change.
  const fee = BigInt(body.fee().to_str());
  const inLovelace = inputs.reduce((s, u) => s + u.lovelace, 0n);
  const outLovelace = outputs.reduce((s, o) => s + o.lovelace, 0n);
  if (inLovelace !== outLovelace + fee) fail(`ADA in (${inLovelace}) ≠ ADA out (${outLovelace}) + fee (${fee})`);
  const bag = new Map<string, bigint>();
  for (const u of inputs) for (const x of u.assets) bag.set(`${x.policy}.${x.name}`, (bag.get(`${x.policy}.${x.name}`) ?? 0n) + x.quantity);
  const outBag = new Map<string, bigint>();
  for (const o of outputs.slice(1)) for (const x of o.assets) outBag.set(`${x.policy}.${x.name}`, (outBag.get(`${x.policy}.${x.name}`) ?? 0n) + x.quantity);
  for (const k of new Set([...bag.keys(), ...outBag.keys()])) {
    if ((bag.get(k) ?? 0n) !== (outBag.get(k) ?? 0n)) fail(`token ${k}: ${bag.get(k) ?? 0n} in, ${outBag.get(k) ?? 0n} out${ctx.rotate ? ' (re-created cNIGHT outputs and change)' : ' in the change'}`);
  }

  // Required signers: this stake key only.
  const rs = body.required_signers();
  const required = rs ? Array.from({ length: rs.len() }, (_, i) => rs.get(i).to_hex()) : [];
  if (required.length !== 1 || required[0] !== ctx.credential) fail(`the required signers are [${required.join(', ')}], not exactly this stake key ${ctx.credential}`);

  // Collateral.
  const coll = body.collateral();
  const totalColl = body.total_collateral();
  const ret = body.collateral_return();
  let collateral: StakeUtxo | undefined;
  if (!coll || coll.len() !== 1) fail(`it has ${coll?.len() ?? 0} collateral inputs, not exactly one`);
  else {
    const ref = `${coll.get(0).transaction_id().to_hex()}#${coll.get(0).index()}`;
    collateral = ctx.utxos.get(ref);
    if (!collateral) fail(`the collateral ${ref} is not one of the stake key's UTXOs the kit read`);
    else {
      const p = baseKeyParts(collateral.address);
      if (collateral.assets.length) fail(`the collateral ${ref} carries tokens`);
      if (p.kind !== 'base-key' || p.stake !== ctx.credential || !payKeys.has(p.payment)) fail(`the collateral ${ref} is not at a payment key that signs this transaction`);
    }
  }
  const expectedTotal = ceilDiv(fee * BigInt(plutus.collateralPercent), 100n);
  if (!totalColl) fail('it has no total collateral');
  else if (BigInt(totalColl.to_str()) !== expectedTotal) fail(`the total collateral is ${totalColl.to_str()} lovelace, not ⌈${plutus.collateralPercent} % × fee⌉ = ${expectedTotal}`);
  let collateralReturn: CheckedRegister['collateralReturn'] | undefined;
  if (!ret) fail('it has no collateral return');
  else {
    collateralReturn = { address: bech(ret.address()), lovelace: BigInt(ret.amount().coin().to_str()) };
    if (collateral && collateralReturn.address !== collateral.address) fail(`the collateral return goes to ${collateralReturn.address}, not back to the collateral's address`);
    if (ret.amount().multiasset()?.len()) fail('the collateral return carries tokens');
    if (ret.has_plutus_data() || ret.has_data_hash() || ret.has_script_ref()) fail('the collateral return carries a datum or a script');
    if (collateral && totalColl && collateralReturn.lovelace !== collateral.lovelace - BigInt(totalColl.to_str())) fail('collateral in − collateral return ≠ total collateral');
    if (collateralReturn.lovelace < minAdaFor(ret, params as CardanoParams)) fail('the collateral return is below its min-ADA');
  }

  // Witness set: the mapping script and one Mint redeemer, nothing else.
  const wsRoot = decodeAll(parts.witnessSet);
  const wsKeys: number[] = [];
  for (let i = 0; i < wsRoot.children.length; i += 2) wsKeys.push(Number(wsRoot.children[i].arg));
  if (wsKeys.join(',') !== '5,7') fail(`the witness set has entries [${wsKeys.join(', ')}], not exactly the redeemers (5) and the PlutusV3 script (7)`);
  const scriptEntry = witnessEntry(parts.witnessSet, 7);
  const script = fromHex(MAPPING_SCRIPT[net.key]);
  const expectedEntry = concat(Uint8Array.of(0xd9, 0x01, 0x02, 0x81), encodeHead(2, script.length), script);
  if (scriptEntry && Buffer.compare(Buffer.from(scriptEntry), Buffer.from(expectedEntry)) !== 0) fail('the script entry (7) is not encoded as 258([the mapping script]), the form the fee was computed for');
  const scripts = ws.plutus_scripts();
  if (!scripts || scripts.len() !== 1) fail(`the witness set holds ${scripts?.len() ?? 0} Plutus scripts, not exactly one`);
  else {
    const s = scripts.get(0);
    if (s.language_version().kind() !== CSL.LanguageKind.PlutusV3 || Buffer.from(s.bytes()).toString('hex') !== MAPPING_SCRIPT[net.key]) fail("the witness set's script is not the mapping validator's");
    if (s.hash().to_hex() !== policy) fail("the witness set's script does not hash to the validator");
  }
  const reds = ws.redeemers();
  let units: ExUnits = { mem: 0n, steps: 0n };
  if (!reds || reds.len() !== 1) fail(`the witness set holds ${reds?.len() ?? 0} redeemers, not exactly one`);
  else {
    const r = reds.get(0);
    units = { mem: BigInt(r.ex_units().mem().to_str()), steps: BigInt(r.ex_units().steps().to_str()) };
    if (r.tag().kind() !== CSL.RedeemerTagKind.Mint || r.index().to_str() !== '0') fail('the redeemer is not for the mint (index 0)');
    if (r.data().to_hex() !== CREATE_REDEEMER) fail(`the redeemer data is ${r.data().to_hex()}, not Create (${CREATE_REDEEMER})`);
    if (units.mem > UNITS_CEILING.mem || units.steps > UNITS_CEILING.steps) fail(`the declared execution units (${units.mem} mem, ${units.steps} steps) are above the kit's ceiling (${UNITS_CEILING.mem}, ${UNITS_CEILING.steps})`);
    if (units.mem > plutus.maxTxExMem || units.steps > plutus.maxTxExSteps) fail('the declared execution units exceed the per-transaction maximum');
  }
  let sdh = '';
  try {
    sdh = scriptDataHash(parts.witnessSet, plutus.costModelV3);
  } catch (e) {
    fail(`the script data hash cannot be computed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (witnessEntry(parts.witnessSet, 0)) fail('the witness set already holds key witnesses');
  if (body.script_data_hash()?.to_hex() !== sdh) fail(`the script data hash is ${body.script_data_hash()?.to_hex() ?? 'missing'}, not ${sdh} (recomputed from the witness set and the epoch's PlutusV3 cost model)`);

  // TTL, fee, size.
  const ttlBn = body.ttl_bignum();
  const ttl = ttlBn ? Number(ttlBn.to_str()) : 0;
  if (!ttlBn) fail('it has no TTL');
  else if (ctx.tipSlot !== undefined && ttl <= ctx.tipSlot) fail(`the TTL (slot ${ttl}) is not after the chain tip (slot ${ctx.tipSlot})`);
  const signers = [...[...payKeys].sort(), ctx.credential];
  if (witnessEntry(parts.witnessSet, 0)) return { failures, checked };
  const signed = signedSizeAndFee(tx, signers.length, params as CardanoParams & { plutus: PlutusParams }, units);
  if (fee !== signed.fee) fail(`the fee is ${fee} lovelace, not the minimum ${signed.fee} for ${signed.bytes} bytes with ${signers.length} signatures and these execution units`);
  if (signed.bytes > params.maxTxSize) fail(`signed, the transaction is ${signed.bytes} bytes, over the maximum of ${params.maxTxSize}`);

  if (failures.length || !collateral || !collateralReturn || !totalColl) return { failures, checked };
  const txId = CSL.FixedTransaction.from_bytes(tx).transaction_hash().to_hex();
  return {
    failures,
    checked,
    register: { txId, signers, fee, ttl, signedBytes: signed.bytes, inputs, outputs, collateral, totalCollateral: BigInt(totalColl.to_str()), collateralReturn, units, scriptDataHash: sdh },
  };
}
