// register's output files: the summary (text for people, JSON for scripts and
// for assemble). The transaction files are written as for split.
import { bech32Encode, dustAddressOf } from '../cardano/address.js';
import { refOf, type Asset, type StakeUtxo } from '../cardano/invariants.js';
import { registerInvariants, type CheckedRegister } from '../cardano/register-invariants.js';
import type { BuiltRegister } from '../cardano/register-tx.js';
import { validatorHash } from '../cardano/sizing.js';
import { NETWORKS, waitText, type NetworkKey } from '../networks.js';
import { KIT_VERSION } from '../plan/model.js';
import { cliNetwork } from '../split/summary.js';
import { fromBaseUnits, iso } from '../units.js';
import type { Evaluated, RegisterFacts } from './facts.js';
import { NO_REREGISTER } from './facts.js';

export const REGISTER_SUMMARY_FORMAT = 1;

interface AssetJson { policy: string; name: string; quantity: string }
const assetsJson = (as: Asset[]): AssetJson[] => as.map((a) => ({ policy: a.policy, name: a.name, quantity: a.quantity.toString() }));

export interface RegisterSummary {
  format: number;
  kind: 'night-sponsor-kit register';
  kitVersion: string;
  network: NetworkKey;
  createdAt: string;
  /** Set when the build used simulated inputs (e2e dry build): never sign it. */
  simulated?: string;
  /**
   * Built to re-create every cNIGHT UTXO at the stake key (the default), or with --no-rotate.
   * Absent in summaries written before rotation existed: those never rotated.
   */
  rotate?: boolean;
  /** The cNIGHT UTXOs re-created (spent here, the same tokens back at the same address), by "tx#ix". */
  rotated?: string[];
  txId: string;
  stake: string;
  credential: string;
  dustAddress: string;
  dustKey: string;
  datumHex: string;
  validator: string;
  authPolicy: string;
  inputs: { ref: string; address: string; lovelace: string; assets: AssetJson[] }[];
  outputs: { index: number; address: string; lovelace: string; assets: AssetJson[] }[];
  collateral: { ref: string; address: string; lovelace: string };
  totalCollateral: string;
  collateralReturn: { address: string; lovelace: string };
  fee: string;
  scriptFee: string;
  executionUnits: { mem: string; steps: string; evaluated: { mem: string; steps: string } };
  scriptDataHash: string;
  ttl: { slot: number; time: string };
  /** Payment key hashes, then the stake key hash: one witness each. */
  signers: string[];
  signedBytes: number;
  sharedWith: string[];
  history: { type: string; ref: string; time: string }[];
  params: {
    epoch: number; minFeeA: string; minFeeB: string; coinsPerUtxoByte: string; maxTxSize: number; maxValSize: number; tipSlot: number; source: string;
    plutus: { priceMem: string; priceStep: string; collateralPercent: number; maxCollateralInputs: number; maxTxExMem: string; maxTxExSteps: string; costModelV3: number[] };
  };
  invariants: string[];
}

export function registerSummaryOf(f: RegisterFacts, b: BuiltRegister, c: CheckedRegister, ev: Evaluated, o: { now: Date; simulated?: string; rotate: boolean }): RegisterSummary {
  const net = NETWORKS[f.net];
  const p = f.params;
  const pl = p.plutus!;
  const utxoJson = (u: StakeUtxo) => ({ ref: refOf(u), address: u.address, lovelace: u.lovelace.toString(), assets: assetsJson(u.assets) });
  return {
    format: REGISTER_SUMMARY_FORMAT,
    kind: 'night-sponsor-kit register',
    kitVersion: KIT_VERSION,
    network: f.net,
    createdAt: iso(o.now),
    ...(o.simulated ? { simulated: o.simulated } : {}),
    rotate: o.rotate,
    rotated: b.rotations.flatMap((r) => r.from.map(refOf)),
    txId: c.txId,
    stake: f.stake,
    credential: f.credential,
    dustAddress: dustAddressOf(net, f.dustKey),
    dustKey: f.dustKey,
    datumHex: b.datumHex,
    validator: net.mappingValidator,
    authPolicy: validatorHash(net),
    inputs: c.inputs.map(utxoJson),
    outputs: c.outputs.map((x, index) => ({ index, address: x.address, lovelace: x.lovelace.toString(), assets: assetsJson(x.assets) })),
    collateral: { ref: refOf(c.collateral), address: c.collateral.address, lovelace: c.collateral.lovelace.toString() },
    totalCollateral: c.totalCollateral.toString(),
    collateralReturn: { address: c.collateralReturn.address, lovelace: c.collateralReturn.lovelace.toString() },
    fee: c.fee.toString(),
    scriptFee: b.scriptFee.toString(),
    executionUnits: { mem: c.units.mem.toString(), steps: c.units.steps.toString(), evaluated: { mem: ev.final.mem.toString(), steps: ev.final.steps.toString() } },
    scriptDataHash: c.scriptDataHash,
    ttl: { slot: c.ttl, time: iso(new Date(b.ttlTime * 1000)) },
    signers: c.signers,
    signedBytes: c.signedBytes,
    sharedWith: f.sharedWith,
    history: f.history.map((h) => ({ type: h.type, ref: h.ref, time: iso(new Date(h.time * 1000)) })),
    params: {
      epoch: p.epoch, minFeeA: p.minFeeA.toString(), minFeeB: p.minFeeB.toString(), coinsPerUtxoByte: p.coinsPerUtxoByte.toString(), maxTxSize: p.maxTxSize, maxValSize: p.maxValSize, tipSlot: p.tipSlot, source: p.source,
      plutus: {
        priceMem: `${pl.priceMem.num}/${pl.priceMem.den}`, priceStep: `${pl.priceStep.num}/${pl.priceStep.den}`, collateralPercent: pl.collateralPercent, maxCollateralInputs: pl.maxCollateralInputs,
        maxTxExMem: pl.maxTxExMem.toString(), maxTxExSteps: pl.maxTxExSteps.toString(), costModelV3: pl.costModelV3,
      },
    },
    invariants: registerInvariants(o.rotate),
  };
}

export function registerSigningPaths(net: NetworkKey, prefix = 'register', signed = 'signed'): string[] {
  const n = cliNetwork(net);
  return [
    'Sign with one of these. The payment key(s) AND the stake key sign: one witness each.',
    `  CIP-30 wallet:   in a page connected to the wallet, \`await api.signTx(<contents of ${prefix}.cbor.hex>, true)\`; save the hex it returns`,
    `                   to a file, run \`night-sponsor-kit assemble ${prefix}.cbor.hex <that file>\`, and submit ${signed}.cbor.hex with \`api.submitTx\`.`,
    `  cardano-cli:     \`cardano-cli conway transaction witness --tx-body-file ${prefix}.tx.json --signing-key-file payment.skey ${n} --out-file payment.witness\``,
    `                   and the same with \`--signing-key-file stake.skey --out-file stake.witness\`; then`,
    `                   \`night-sponsor-kit assemble ${prefix}.tx.json payment.witness stake.witness\`, then`,
    `                   \`cardano-cli conway transaction submit --tx-file ${signed}.tx.json ${n}\`.`,
    `  cardano-hw-cli:  \`cardano-hw-cli transaction witness --tx-file ${prefix}.tx.json --hw-signing-file payment.hwsfile --hw-signing-file stake.hwsfile ${n} --out-file payment.witness --out-file stake.witness\``,
    '                   (Ledger: Plutus signing mode, chosen automatically), then assemble and submit as for cardano-cli.',
    `  Custodian:       send ${prefix}.cbor.hex and ${prefix}.summary.txt. Their platform must sign a Plutus mint with collateral and the stake key as a required signer.`,
  ];
}

export function registerSummaryText(s: RegisterSummary, files: { prefix: string; cbor: string; envelope: string }): string[] {
  const net = NETWORKS[s.network];
  const ada = (l: string): string => `${fromBaseUnits(BigInt(l), 6)} ADA`;
  const tokens = (as: AssetJson[]): string =>
    as.map((a) => (a.policy === net.cnightPolicy && a.name === net.cnightAssetName ? `${fromBaseUnits(BigInt(a.quantity), 6)} cNIGHT` : a.policy === s.authPolicy && a.name === '' ? `${a.quantity} auth token ${a.policy}.""` : `${a.quantity} × ${a.policy}.${a.name || '""'}`)).join(', ');
  const val = (l: string, as: AssetJson[]): string => `${ada(l)}${as.length ? ` + ${tokens(as)}` : ''}`;
  const lines: string[] = [];
  if (s.simulated) {
    lines.push(`SIMULATED BUILD, DO NOT SIGN: ${s.simulated}`);
    lines.push('');
  }
  lines.push(`night-sponsor-kit register, ${s.network}, ${s.createdAt}`);
  lines.push('');
  lines.push(`Transaction id: ${s.txId}`);
  lines.push('  A wallet or device that shows the transaction id must show exactly this one.');
  lines.push(`Unsigned: ${files.cbor} (raw CBOR; the witness set holds the script and its redeemer, no signatures) and ${files.envelope} (Unwitnessed Tx ConwayEra)`);
  lines.push('');
  lines.push(`Registers stake key ${s.credential} (${s.stake})`);
  lines.push(`to DUST address  ${s.dustAddress}`);
  lines.push(`  (DUST key ${s.dustKey}).`);
  lines.push('It has no live registration now (checked on Cardano when this was built; assemble checks again).');
  if (s.sharedWith.length) lines.push(`NOTE: ${s.sharedWith.length} other stake key(s) already register this DUST address (${s.sharedWith.join(', ')}). That is allowed; DUST from all of them goes to one address.`);
  const removed = s.history.filter((h) => h.type === 'removed');
  if (removed.length) lines.push(`NOTE: this key had ${removed.length} registration(s) that were removed (${removed.map((h) => `${h.ref} at ${h.time}`).join('; ')}).`);
  lines.push('');
  lines.push(`Inputs (${s.inputs.length}):`);
  for (const i of s.inputs) lines.push(`  ${i.ref}  ${val(i.lovelace, i.assets)}  at ${i.address}`);
  lines.push('');
  lines.push(`Outputs (${s.outputs.length}):`);
  const reg = s.outputs[0];
  const change = s.outputs.length > 1 ? s.outputs[s.outputs.length - 1] : undefined;
  const recreated = s.outputs.slice(1, -1);
  lines.push(`  #0  ${val(reg.lovelace, reg.assets)}  to the mapping validator ${reg.address}`);
  lines.push(`      inline datum, ${s.datumHex.length / 2} bytes: ${s.datumHex}`);
  lines.push(`        = Constr0[Constr0[stake key hash ${s.credential}], DUST key ${s.dustKey}]`);
  for (const o of recreated) lines.push(`  #${o.index}  ${val(o.lovelace, o.assets)}  (your cNIGHT, re-created) to ${o.address}`);
  if (change) lines.push(`  #${change.index}  ${val(change.lovelace, change.assets)}  (change) to ${change.address}`);
  lines.push('');
  const rotated = s.rotated ?? [];
  if (s.rotate && rotated.length) {
    lines.push(`cNIGHT rotation: Midnight counts a cNIGHT UTXO only if it is created after the registration; this transaction re-creates yours in the same transaction, after the registration.`);
    lines.push(`  It spends the ${rotated.length} cNIGHT UTXO(s) at this stake key (${rotated.join(', ')}) and returns the same tokens, with their min-ADA, to the same address: one output per address.`);
    lines.push('  The cNIGHT does not leave your addresses. Midnight counts it once it applies the registration, with DUST from this transaction\'s block.');
    lines.push('');
  } else if (s.rotate) {
    lines.push('cNIGHT rotation: this stake key holds no cNIGHT now, so there is nothing to re-create. cNIGHT sent to it after this registration counts.');
    lines.push('');
  } else if (s.rotate === false) {
    lines.push('WARNING: built with --no-rotate. The cNIGHT this stake key already holds stays where it is, and Midnight never counts a cNIGHT UTXO created');
    lines.push('  before the registration: it generates no DUST until it moves. Run split --allow-before-active once the registration is in a Cardano block.');
    lines.push('');
  }
  lines.push(`Mint: +1 auth token ${s.authPolicy}."" (the validator's own policy), redeemer Create = Constr0[]`);
  lines.push(`Fee: ${ada(s.fee)}: the minimum for ${s.signedBytes} bytes once signed, plus ${ada(s.scriptFee)} for ${s.executionUnits.mem} mem and ${s.executionUnits.steps} steps`);
  lines.push(`  (evaluated: ${s.executionUnits.evaluated.mem} mem, ${s.executionUnits.evaluated.steps} steps; declared 5 % above).`);
  lines.push(`Collateral: ${s.collateral.ref} (${ada(s.collateral.lovelace)}). Total collateral ${ada(s.totalCollateral)}, return ${ada(s.collateralReturn.lovelace)} to ${s.collateralReturn.address}.`);
  lines.push('  Collateral is taken only if the script fails on chain; the kit evaluated it twice before writing.');
  lines.push(`Script data hash: ${s.scriptDataHash}`);
  lines.push(`                  ${bech32Encode('script_data', Buffer.from(s.scriptDataHash, 'hex'))}`);
  lines.push(`Required signer:  ${s.credential}`);
  lines.push(`                  ${bech32Encode('req_signer_vkh', Buffer.from(s.credential, 'hex'))} (your stake key)`);
  lines.push(`Valid until: ${s.ttl.time} (slot ${s.ttl.slot}). Sign and submit before then, or run register again.`);
  lines.push('');
  const pay = s.signers.slice(0, -1);
  lines.push(`Signers (${s.signers.length}): the payment key(s) ${pay.join(', ')} and the stake key ${s.signers[s.signers.length - 1]}.`);
  lines.push('');
  lines.push('Checked on the encoded transaction before writing:');
  for (const c of s.invariants) lines.push(`  ok  ${c}`);
  lines.push('');
  lines.push('Reject it (do not sign) if your wallet or device shows:');
  lines.push('  - a transaction id other than the one above;');
  lines.push(`  - any output other than these ${s.outputs.length === 2 ? 'two' : s.outputs.length}, or output #0 not at exactly ${reg.address};`);
  if (recreated.length) lines.push('  - your cNIGHT going anywhere other than the address it came from, or less of it coming back;');
  lines.push('  - change or a collateral return going to an address you do not control;');
  lines.push(`  - any mint other than +1 of ${s.authPolicy} with an empty name, or any burn;`);
  lines.push('  - a required signer other than your own stake key;');
  lines.push('  - any withdrawal, certificate, vote or proposal (with a stake-key signature, those could act on your stake key);');
  lines.push(`  - total collateral above ${ada(s.totalCollateral)}, a fee above ${ada(s.fee)}, or a validity later than ${s.ttl.time};`);
  lines.push('  - a datum other than the hex above (a Ledger device shows its length and first bytes; the transaction id covers all of it).');
  lines.push('');
  lines.push(...registerSigningPaths(s.network, files.prefix));
  lines.push('');
  lines.push(`${NO_REREGISTER}`);
  lines.push('The cNgD DApp shows this registration only when the Midnight wallet holding this DUST address is connected. If it says "not registered",');
  lines.push(`run \`night-sponsor-kit check ${s.stake}\`; do not register again.`);
  lines.push(`After it is on chain, Midnight applies it ${waitText(net)} after its block; \`check\` says SPLIT next when it has. Then run split.`);
  if (s.rotate === false) lines.push('With --no-rotate, the split is what makes your existing cNIGHT count.');
  return lines;
}
