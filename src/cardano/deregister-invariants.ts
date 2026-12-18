// deregister --keep's invariants, checked on the encoded transaction against the
// registrations and UTXOs read from the chain (never against what the builder
// meant to do). A failure is a bug or an attack, and nothing is written. assemble
// runs them again, offline, against what the summary recorded.
// docs/drafts/deregister-keep-design.md §5.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { baseKeyParts } from './address.js';
import { canonicalIssues, concat, decodeAll, encodeHead, fromHex, txParts, type TxParts } from './cbor.js';
import { burnCeiling, BURN_REDEEMER, spendCeiling, SPEND_REDEEMER, totalUnits, type DeregisterUnits } from './deregister-tx.js';
import { refOf, type Asset, type StakeUtxo } from './invariants.js';
import type { CardanoParams, PlutusParams } from './koios.js';
import { MAPPING_SCRIPT } from './mapping-script.js';
import { scriptDataHash, witnessEntry } from './plutus.js';
import { bech, outputAssets } from './register-invariants.js';
import { hasCnight, rotationGroups, signedSizeAndFee, sumAssets } from './register-tx.js';
import { parseDatum, type RegistrationUtxo } from './registrations.js';
import { minAdaFor, validatorHash } from './sizing.js';
import type { NetworkConfig } from '../networks.js';

const COMMON = [
  'the validator inputs are exactly the key\'s live registrations except the kept one; the kept registration is not spent, and no other validator UTXO is',
  'each spent registration carries a datum naming this stake key',
  'mint is exactly −n of the auth token (policy = the validator script hash, empty name) for n spent registrations, and nothing else',
  'one spend redeemer Constr0[] per spent registration and nothing else spent by script; one mint redeemer Burn = Constr1[]; each within its ceiling (2× the measured cost for this many inputs), the total within the per-transaction maximum',
  'the only required signer is this stake key; no output pays the mapping validator',
  'one ADA-only collateral UTXO at a signing payment key; total collateral = ⌈collateral % × fee⌉; the collateral return goes back to the same address',
  'the witness set holds only the mapping script (as 258([script])) and the redeemers; the script data hash recomputes from them and the epoch cost model',
  'no certificates, withdrawals, metadata, reference inputs, votes, proposals, donations or validity start; a TTL after the tip',
  'fee = the minimum for this body, its execution units and its signatures; fits the maximum transaction size; every output holds its min-ADA',
  'canonical CBOR (CIP-21), so hardware wallets can sign it',
] as const;
const ROTATE = [
  'outputs: one output per address that held cNIGHT, re-creating exactly the tokens of the cNIGHT UTXOs spent from that address, back to that address (a base address of this stake key whose payment key signs); last, the change, to such an address',
  'every cNIGHT UTXO at the stake key is spent and re-created in this transaction; ADA in = ADA out + fee (the removed registrations\' lovelace comes back in the change); every token in, less the burned auth tokens, comes back, and the change carries no cNIGHT',
] as const;
const NO_ROTATE = [
  'exactly one output: the change, to a base address of this stake key whose payment key signs an input',
  'no cNIGHT is spent (--no-rotate); ADA in = ADA out + fee (the removed registrations\' lovelace comes back in the change); every token in, less the burned auth tokens, comes back in the change',
] as const;

export function deregisterInvariants(rotate: boolean): string[] {
  return [...(rotate ? ROTATE : NO_ROTATE), ...COMMON];
}

/** Body keys a deregistration uses: inputs, outputs, fee, TTL, mint, script data hash, collateral, required signers, collateral return, total collateral. */
const ALLOWED_BODY_KEYS = new Set([0, 1, 2, 3, 9, 11, 13, 14, 16, 17]);
const BODY_KEY_NAMES: Record<number, string> = {
  4: 'certificates', 5: 'withdrawals', 6: 'protocol parameter update', 7: 'auxiliary data hash', 8: 'validity start',
  15: 'network id', 18: 'reference inputs', 19: 'votes', 20: 'proposals', 21: 'treasury value', 22: 'donation',
};

export interface DeregisterContext {
  net: NetworkConfig;
  params: Pick<CardanoParams, 'minFeeA' | 'minFeeB' | 'coinsPerUtxoByte' | 'maxTxSize' | 'maxValSize'> & { plutus: PlutusParams };
  credential: string;
  keep: string;
  /** Every live registration of the key, by "tx#ix", with value and datum. */
  registrations: Map<string, RegistrationUtxo>;
  /** The stake key's UTXOs the transaction may spend or use as collateral, by "tx#ix". */
  utxos: Map<string, StakeUtxo>;
  tipSlot?: number;
  rotate: boolean;
}

export interface CheckedDeregister {
  txId: string;
  signers: string[];
  fee: bigint;
  ttl: number;
  signedBytes: number;
  /** The stake key's inputs (registrations excluded). */
  inputs: StakeUtxo[];
  removed: RegistrationUtxo[];
  outputs: { address: string; lovelace: bigint; assets: Asset[] }[];
  collateral: StakeUtxo;
  totalCollateral: bigint;
  collateralReturn: { address: string; lovelace: bigint };
  units: DeregisterUnits;
  scriptDataHash: string;
}

export interface DeregisterResult {
  failures: string[];
  checked: string[];
  deregister?: CheckedDeregister;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const assetKey = (a: Asset): string => `${a.policy}.${a.name}`;

export function checkDeregister(tx: Uint8Array, ctx: DeregisterContext): DeregisterResult {
  const failures: string[] = [];
  const fail = (m: string): void => void failures.push(m);
  const checked = deregisterInvariants(ctx.rotate);
  const { net, params } = ctx;
  const plutus = params.plutus;
  const policy = validatorHash(net);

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

  // Inputs, in the ledger's order: the stake key's UTXOs, and registrations of this key other than --keep.
  const ins = body.inputs();
  const refs: string[] = [];
  for (let i = 0; i < ins.len(); i++) refs.push(`${ins.get(i).transaction_id().to_hex()}#${ins.get(i).index()}`);
  const sorted = [...refs].sort((a, b) => a.split('#')[0].localeCompare(b.split('#')[0]) || Number(a.split('#')[1]) - Number(b.split('#')[1]));
  if (refs.join() !== sorted.join()) fail('the inputs are not in the ledger\'s order, so the redeemer indexes would point at the wrong inputs');
  const seen = new Set<string>();
  const inputs: StakeUtxo[] = [];
  const removed: RegistrationUtxo[] = [];
  const removedIndex: number[] = [];
  refs.forEach((ref, i) => {
    if (seen.has(ref)) fail(`input ${ref} appears twice`);
    seen.add(ref);
    const reg = ctx.registrations.get(ref);
    if (reg) {
      if (ref === ctx.keep) fail(`input ${ref} spends the registration --keep names`);
      removed.push(reg);
      removedIndex.push(i);
      return;
    }
    const u = ctx.utxos.get(ref);
    if (!u) fail(`input ${ref} is neither one of the stake key's UTXOs nor one of its registrations the kit read`);
    else if (u.address === net.mappingValidator) fail(`input ${ref} is a validator UTXO that is not one of this key's live registrations`);
    else inputs.push(u);
  });
  for (const [ref] of ctx.registrations) {
    if (ref !== ctx.keep && !seen.has(ref)) fail(`registration ${ref} is not spent: every live registration except --keep must be removed`);
  }
  if (!ctx.registrations.has(ctx.keep)) fail(`--keep ${ctx.keep} is not one of the key's live registrations`);
  for (const r of removed) {
    const d = parseDatum(r.datum);
    if (r.address !== net.mappingValidator) fail(`registration ${refOf(r)} is not at the mapping validator`);
    if (!d || d.credential !== ctx.credential) fail(`registration ${refOf(r)}'s datum does not name this stake key`);
    if (!r.assets.some((a) => a.policy === policy && a.name === '' && a.quantity === 1n)) fail(`registration ${refOf(r)} does not hold exactly one auth token`);
  }
  const payKeys = new Set<string>();
  for (const u of inputs) {
    const p = baseKeyParts(u.address);
    if (p.kind !== 'base-key') fail(`input ${refOf(u)} is at an address that is ${p.error}`);
    else if (p.stake !== ctx.credential) fail(`input ${refOf(u)} is not at this stake key`);
    else payKeys.add(p.payment);
  }

  // Outputs: rotated cNIGHT (when rotating), then the change; nothing to the validator.
  const outs = body.outputs();
  const outputs: CheckedDeregister['outputs'] = [];
  for (let i = 0; i < outs.len(); i++) {
    const o = outs.get(i);
    outputs.push({ address: bech(o.address()), lovelace: BigInt(o.amount().coin().to_str()), assets: outputAssets(o) });
    if (o.has_script_ref()) fail(`output ${i} carries a reference script`);
    if (o.has_plutus_data() || o.has_data_hash()) fail(`output ${i} carries a datum`);
    if (outputs[i].address === net.mappingValidator) fail(`output ${i} pays the mapping validator`);
    const min = minAdaFor(o, params as CardanoParams);
    if (outputs[i].lovelace < min) fail(`output ${i} holds ${outputs[i].lovelace} lovelace, below its min-ADA of ${min}`);
    if (o.amount().to_bytes().length > params.maxValSize) fail(`output ${i}'s value exceeds the maximum value size`);
  }
  const cnightIn = inputs.filter((u) => hasCnight(net, u));
  if (ctx.rotate) {
    for (const u of ctx.utxos.values()) if (hasCnight(net, u) && !seen.has(refOf(u))) fail(`cNIGHT UTXO ${refOf(u)} is not spent: rotating, every cNIGHT UTXO at the stake key is re-created`);
  } else if (cnightIn.length) fail(`${cnightIn.length} input(s) carry cNIGHT (${cnightIn.map(refOf).join(', ')}), but this was built with --no-rotate`);
  const groups = ctx.rotate ? rotationGroups(net, cnightIn) : [];
  if (outs.len() !== groups.length + 1) fail(`it has ${outs.len()} outputs, not exactly ${groups.length + 1} (${groups.length ? `${groups.length} re-created cNIGHT output(s), then ` : ''}the change)`);
  const changeIx = outs.len() - 1;
  const keyed = (i: number, what: string): void => {
    const p = baseKeyParts(outputs[i].address);
    if (p.kind !== 'base-key') fail(`output ${i} (${what}) pays ${outputs[i].address}, which is ${p.error}`);
    else {
      if (p.networkId !== net.cardanoNetworkId) fail(`output ${i} (${what}) is for another network`);
      if (p.stake !== ctx.credential) fail(`output ${i} (${what}) pays ${outputs[i].address}, whose stake key is not this one`);
      if (!payKeys.has(p.payment)) fail(`output ${i} (${what}) pays ${outputs[i].address}, whose payment key signs none of the inputs`);
    }
  };
  const sameAssets = (x: Asset[], y: Asset[]): boolean => {
    const m = new Map<string, bigint>();
    for (const a of x) m.set(assetKey(a), (m.get(assetKey(a)) ?? 0n) + a.quantity);
    for (const a of y) m.set(assetKey(a), (m.get(assetKey(a)) ?? 0n) - a.quantity);
    return [...m.values()].every((v) => v === 0n);
  };
  groups.forEach((g, i) => {
    if (i >= changeIx) return;
    keyed(i, 're-created cNIGHT');
    if (outputs[i].address !== g.address) fail(`output ${i} re-creates cNIGHT at ${outputs[i].address}, not back at ${g.address}, where ${g.from.map(refOf).join(', ')} held it`);
    if (!sameAssets(outputs[i].assets, sumAssets(g.from))) fail(`output ${i} does not carry exactly the tokens of ${g.from.map(refOf).join(', ')} (cNIGHT out must equal cNIGHT in, per address)`);
  });
  if (outs.len() >= 1) {
    keyed(changeIx, 'change');
    if (ctx.rotate && hasCnight(net, outputs[changeIx])) fail(`the change (output ${changeIx}) carries cNIGHT: rotating, all cNIGHT goes back in the re-created outputs`);
  }

  // Mint: exactly −n of the validator policy, empty name.
  const mint = body.mint();
  const mintJson = mint ? (JSON.parse(mint.to_json()) as [string, Record<string, string>][]) : [];
  const entries = mintJson.flatMap(([p, names]) => Object.entries(names).map(([n, q]) => ({ p, n, q })));
  if (entries.length !== 1 || entries[0].p !== policy || entries[0].n !== '' || entries[0].q !== String(-removed.length)) fail(`the mint is ${JSON.stringify(mintJson)}, not exactly −${removed.length} of ${policy} with an empty name`);

  // Conservation.
  const fee = BigInt(body.fee().to_str());
  const all = [...inputs, ...removed];
  const inLovelace = all.reduce((s, u) => s + u.lovelace, 0n);
  const outLovelace = outputs.reduce((s, o) => s + o.lovelace, 0n);
  if (inLovelace !== outLovelace + fee) fail(`ADA in (${inLovelace}) ≠ ADA out (${outLovelace}) + fee (${fee})`);
  const bag = new Map<string, bigint>();
  for (const u of all) for (const x of u.assets) bag.set(assetKey(x), (bag.get(assetKey(x)) ?? 0n) + x.quantity);
  bag.set(`${policy}.`, (bag.get(`${policy}.`) ?? 0n) - BigInt(removed.length));
  if (bag.get(`${policy}.`) === 0n) bag.delete(`${policy}.`);
  const outBag = new Map<string, bigint>();
  for (const o of outputs) for (const x of o.assets) outBag.set(assetKey(x), (outBag.get(assetKey(x)) ?? 0n) + x.quantity);
  for (const k of new Set([...bag.keys(), ...outBag.keys()])) {
    if ((bag.get(k) ?? 0n) !== (outBag.get(k) ?? 0n)) fail(`token ${k}: ${bag.get(k) ?? 0n} in (less the burn), ${outBag.get(k) ?? 0n} out`);
  }

  // Required signers.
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
  let collateralReturn: CheckedDeregister['collateralReturn'] | undefined;
  if (!ret) fail('it has no collateral return');
  else {
    collateralReturn = { address: bech(ret.address()), lovelace: BigInt(ret.amount().coin().to_str()) };
    if (collateral && collateralReturn.address !== collateral.address) fail(`the collateral return goes to ${collateralReturn.address}, not back to the collateral's address`);
    if (ret.amount().multiasset()?.len()) fail('the collateral return carries tokens');
    if (ret.has_plutus_data() || ret.has_data_hash() || ret.has_script_ref()) fail('the collateral return carries a datum or a script');
    if (collateral && totalColl && collateralReturn.lovelace !== collateral.lovelace - BigInt(totalColl.to_str())) fail('collateral in − collateral return ≠ total collateral');
    if (collateralReturn.lovelace < minAdaFor(ret, params as CardanoParams)) fail('the collateral return is below its min-ADA');
  }

  // Witness set: the script and the redeemers, nothing else.
  const wsRoot = decodeAll(parts.witnessSet);
  const wsKeys: number[] = [];
  for (let i = 0; i < wsRoot.children.length; i += 2) wsKeys.push(Number(wsRoot.children[i].arg));
  if (wsKeys.join(',') !== '5,7') fail(`the witness set has entries [${wsKeys.join(', ')}], not exactly the redeemers (5) and the PlutusV3 script (7)`);
  const scriptEntry = witnessEntry(parts.witnessSet, 7);
  const script = fromHex(MAPPING_SCRIPT[net.key]);
  const expectedEntry = concat(Uint8Array.of(0xd9, 0x01, 0x02, 0x81), encodeHead(2, script.length), script);
  if (scriptEntry && Buffer.compare(Buffer.from(scriptEntry), Buffer.from(expectedEntry)) !== 0) fail('the script entry (7) is not encoded as 258([the mapping script])');
  const scripts = ws.plutus_scripts();
  if (!scripts || scripts.len() !== 1) fail(`the witness set holds ${scripts?.len() ?? 0} Plutus scripts, not exactly one`);
  else if (scripts.get(0).hash().to_hex() !== policy || scripts.get(0).language_version().kind() !== CSL.LanguageKind.PlutusV3) fail("the witness set's script is not the mapping validator's");

  const reds = ws.redeemers();
  const spends: { index: number; units: { mem: bigint; steps: bigint } }[] = [];
  let burn: { mem: bigint; steps: bigint } | undefined;
  const n = refs.length;
  for (let i = 0; i < (reds?.len() ?? 0); i++) {
    const r = reds!.get(i);
    const u = { mem: BigInt(r.ex_units().mem().to_str()), steps: BigInt(r.ex_units().steps().to_str()) };
    const index = Number(r.index().to_str());
    if (r.tag().kind() === CSL.RedeemerTagKind.Spend) {
      if (!removedIndex.includes(index)) fail(`spend redeemer ${i} points at input ${index}, which is not a registration being removed`);
      if (r.data().to_hex() !== SPEND_REDEEMER) fail(`spend redeemer ${i} has data ${r.data().to_hex()}, not ${SPEND_REDEEMER}`);
      const c = spendCeiling(n);
      if (u.mem > c.mem || u.steps > c.steps) fail(`spend redeemer ${i} declares ${u.mem} mem and ${u.steps} steps, above its ceiling (${c.mem}, ${c.steps})`);
      spends.push({ index, units: u });
    } else if (r.tag().kind() === CSL.RedeemerTagKind.Mint && index === 0) {
      if (burn) fail('two mint redeemers');
      if (r.data().to_hex() !== BURN_REDEEMER) fail(`the mint redeemer's data is ${r.data().to_hex()}, not Burn (${BURN_REDEEMER})`);
      const c = burnCeiling(n);
      if (u.mem > c.mem || u.steps > c.steps) fail(`the mint redeemer declares ${u.mem} mem and ${u.steps} steps, above its ceiling (${c.mem}, ${c.steps})`);
      burn = u;
    } else fail(`redeemer ${i} is neither a spend of a removed registration nor the mint`);
  }
  const spendIdx = spends.map((s) => s.index).sort((a, b) => a - b);
  if (spendIdx.join() !== removedIndex.join()) fail(`the spend redeemers point at inputs [${spendIdx.join(', ')}], not exactly the removed registrations [${removedIndex.join(', ')}]`);
  if (!burn) fail('there is no mint redeemer');
  const units: DeregisterUnits = { spends: spends.sort((a, b) => a.index - b.index).map((s) => s.units), burn: burn ?? { mem: 0n, steps: 0n } };
  const total = totalUnits(units);
  if (total.mem > plutus.maxTxExMem || total.steps > plutus.maxTxExSteps) fail(`the declared execution units (${total.mem} mem, ${total.steps} steps) exceed the per-transaction maximum (${plutus.maxTxExMem}, ${plutus.maxTxExSteps})`);
  let sdh = '';
  try {
    sdh = scriptDataHash(parts.witnessSet, plutus.costModelV3);
  } catch (e) {
    fail(`the script data hash cannot be computed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (witnessEntry(parts.witnessSet, 0)) fail('the witness set already holds key witnesses');
  if (body.script_data_hash()?.to_hex() !== sdh) fail(`the script data hash is ${body.script_data_hash()?.to_hex() ?? 'missing'}, not ${sdh}`);

  // TTL, fee, size.
  const ttlBn = body.ttl_bignum();
  const ttl = ttlBn ? Number(ttlBn.to_str()) : 0;
  if (!ttlBn) fail('it has no TTL');
  else if (ctx.tipSlot !== undefined && ttl <= ctx.tipSlot) fail(`the TTL (slot ${ttl}) is not after the chain tip (slot ${ctx.tipSlot})`);
  const signers = [...[...payKeys].sort(), ctx.credential];
  if (witnessEntry(parts.witnessSet, 0)) return { failures, checked };
  const signed = signedSizeAndFee(tx, signers.length, params as CardanoParams & { plutus: PlutusParams }, total);
  if (fee !== signed.fee) fail(`the fee is ${fee} lovelace, not the minimum ${signed.fee} for ${signed.bytes} bytes with ${signers.length} signatures and these execution units`);
  if (signed.bytes > params.maxTxSize) fail(`signed, the transaction is ${signed.bytes} bytes, over the maximum of ${params.maxTxSize}`);

  if (failures.length || !collateral || !collateralReturn || !totalColl) return { failures, checked };
  const txId = CSL.FixedTransaction.from_bytes(tx).transaction_hash().to_hex();
  return {
    failures,
    checked,
    deregister: { txId, signers, fee, ttl, signedBytes: signed.bytes, inputs, removed, outputs, collateral, totalCollateral: BigInt(totalColl.to_str()), collateralReturn, units, scriptDataHash: sdh },
  };
}
