// deregister --keep's output files: the summary (text for people, JSON for scripts
// and for assemble). docs/drafts/deregister-keep-design.md §5.
import { bech32Encode, dustAddressOf } from '../cardano/address.js';
import { deregisterInvariants, type CheckedDeregister } from '../cardano/deregister-invariants.js';
import { totalUnits, type BuiltDeregister } from '../cardano/deregister-tx.js';
import { refOf, type Asset, type StakeUtxo } from '../cardano/invariants.js';
import type { RegistrationUtxo } from '../cardano/registrations.js';
import { validatorHash } from '../cardano/sizing.js';
import { NETWORKS, waitText, type NetworkKey } from '../networks.js';
import { KIT_VERSION } from '../plan/model.js';
import { registerSigningPaths } from '../register/summary.js';
import { fromBaseUnits, iso } from '../units.js';
import type { DeregisterEvaluated, DeregisterFacts } from './facts.js';

export const DEREGISTER_SUMMARY_FORMAT = 1;

interface AssetJson { policy: string; name: string; quantity: string }
const assetsJson = (as: Asset[]): AssetJson[] => as.map((a) => ({ policy: a.policy, name: a.name, quantity: a.quantity.toString() }));
const unitsJson = (u: { mem: bigint; steps: bigint }) => ({ mem: u.mem.toString(), steps: u.steps.toString() });

export interface DeregisterSummary {
  format: number;
  kind: 'night-sponsor-kit deregister';
  kitVersion: string;
  network: NetworkKey;
  createdAt: string;
  /** Set when the build used simulated inputs (e2e dry build): never sign it. */
  simulated?: string;
  rotate: boolean;
  /** The cNIGHT UTXOs re-created, by "tx#ix". */
  rotated: string[];
  keep: string;
  txId: string;
  stake: string;
  credential: string;
  validator: string;
  authPolicy: string;
  /** Every live registration of the key when this was built, oldest first. */
  registrations: { ref: string; status: 'KEPT' | 'REMOVED'; time: string; dustAddress?: string; dustKey?: string; address: string; lovelace: string; assets: AssetJson[]; datum: string }[];
  /** Validator UTXOs with this key's datum but no auth token: not registrations, not spent. */
  tokenless: string[];
  /** The stake key's inputs (the registrations are listed above). */
  inputs: { ref: string; address: string; lovelace: string; assets: AssetJson[] }[];
  outputs: { index: number; address: string; lovelace: string; assets: AssetJson[] }[];
  returned: string;
  collateral: { ref: string; address: string; lovelace: string };
  totalCollateral: string;
  collateralReturn: { address: string; lovelace: string };
  fee: string;
  scriptFee: string;
  executionUnits: {
    spends: { ref: string; mem: string; steps: string }[];
    burn: { mem: string; steps: string };
    total: { mem: string; steps: string };
    evaluated: { spends: { mem: string; steps: string }[]; burn: { mem: string; steps: string } };
  };
  scriptDataHash: string;
  ttl: { slot: number; time: string };
  signers: string[];
  signedBytes: number;
  params: {
    epoch: number; minFeeA: string; minFeeB: string; coinsPerUtxoByte: string; maxTxSize: number; maxValSize: number; tipSlot: number; source: string;
    plutus: { priceMem: string; priceStep: string; collateralPercent: number; maxCollateralInputs: number; maxTxExMem: string; maxTxExSteps: string; costModelV3: number[] };
  };
  invariants: string[];
}

const dustOf = (net: (typeof NETWORKS)[NetworkKey], dust: string | undefined): string | undefined => {
  if (!dust) return undefined;
  try {
    return dustAddressOf(net, dust);
  } catch {
    return undefined;
  }
};

export function deregisterSummaryOf(f: DeregisterFacts, b: BuiltDeregister, c: CheckedDeregister, ev: DeregisterEvaluated, o: { now: Date; simulated?: string; keep: string; rotate: boolean }): DeregisterSummary {
  const net = NETWORKS[f.net];
  const p = f.params;
  const pl = p.plutus!;
  const utxoJson = (u: StakeUtxo) => ({ ref: refOf(u), address: u.address, lovelace: u.lovelace.toString(), assets: assetsJson(u.assets) });
  const regJson = (r: RegistrationUtxo) => ({
    ref: refOf(r), status: (refOf(r) === o.keep ? 'KEPT' : 'REMOVED') as 'KEPT' | 'REMOVED', time: iso(new Date(r.time * 1000)),
    ...(dustOf(net, r.dust) ? { dustAddress: dustOf(net, r.dust) } : {}), ...(r.dust ? { dustKey: r.dust } : {}),
    address: r.address, lovelace: r.lovelace.toString(), assets: assetsJson(r.assets), datum: r.datum,
  });
  return {
    format: DEREGISTER_SUMMARY_FORMAT,
    kind: 'night-sponsor-kit deregister',
    kitVersion: KIT_VERSION,
    network: f.net,
    createdAt: iso(o.now),
    ...(o.simulated ? { simulated: o.simulated } : {}),
    rotate: o.rotate,
    rotated: b.rotations.flatMap((r) => r.from.map(refOf)),
    keep: o.keep,
    txId: c.txId,
    stake: f.stake,
    credential: f.credential,
    validator: net.mappingValidator,
    authPolicy: validatorHash(net),
    registrations: f.live.map(regJson),
    tokenless: f.tokenless,
    inputs: c.inputs.map(utxoJson),
    outputs: c.outputs.map((x, index) => ({ index, address: x.address, lovelace: x.lovelace.toString(), assets: assetsJson(x.assets) })),
    returned: b.returned.toString(),
    collateral: { ref: refOf(c.collateral), address: c.collateral.address, lovelace: c.collateral.lovelace.toString() },
    totalCollateral: c.totalCollateral.toString(),
    collateralReturn: { address: c.collateralReturn.address, lovelace: c.collateralReturn.lovelace.toString() },
    fee: c.fee.toString(),
    scriptFee: b.scriptFee.toString(),
    executionUnits: {
      spends: c.removed.map((r, j) => ({ ref: refOf(r), ...unitsJson(c.units.spends[j]) })),
      burn: unitsJson(c.units.burn),
      total: unitsJson(totalUnits(c.units)),
      evaluated: { spends: ev.final.spends.map(unitsJson), burn: unitsJson(ev.final.burn) },
    },
    scriptDataHash: c.scriptDataHash,
    ttl: { slot: c.ttl, time: iso(new Date(b.ttlTime * 1000)) },
    signers: c.signers,
    signedBytes: c.signedBytes,
    params: {
      epoch: p.epoch, minFeeA: p.minFeeA.toString(), minFeeB: p.minFeeB.toString(), coinsPerUtxoByte: p.coinsPerUtxoByte.toString(), maxTxSize: p.maxTxSize, maxValSize: p.maxValSize, tipSlot: p.tipSlot, source: p.source,
      plutus: {
        priceMem: `${pl.priceMem.num}/${pl.priceMem.den}`, priceStep: `${pl.priceStep.num}/${pl.priceStep.den}`, collateralPercent: pl.collateralPercent, maxCollateralInputs: pl.maxCollateralInputs,
        maxTxExMem: pl.maxTxExMem.toString(), maxTxExSteps: pl.maxTxExSteps.toString(), costModelV3: pl.costModelV3,
      },
    },
    invariants: deregisterInvariants(o.rotate),
  };
}

export function deregisterSummaryText(s: DeregisterSummary, files: { prefix: string; cbor: string; envelope: string }): string[] {
  const net = NETWORKS[s.network];
  const ada = (l: string): string => `${fromBaseUnits(BigInt(l), 6)} ADA`;
  const tokens = (as: AssetJson[]): string =>
    as.map((a) => (a.policy === net.cnightPolicy && a.name === net.cnightAssetName ? `${fromBaseUnits(BigInt(a.quantity), 6)} cNIGHT` : a.policy === s.authPolicy && a.name === '' ? `${a.quantity} auth token` : `${a.quantity} × ${a.policy}.${a.name || '""'}`)).join(', ');
  const val = (l: string, as: AssetJson[]): string => `${ada(l)}${as.length ? ` + ${tokens(as)}` : ''}`;
  const kept = s.registrations.find((r) => r.status === 'KEPT')!;
  const removed = s.registrations.filter((r) => r.status === 'REMOVED');
  const dusts = new Set(s.registrations.map((r) => r.dustAddress ?? r.dustKey ?? '?'));
  const lines: string[] = [];
  if (s.simulated) lines.push(`SIMULATED BUILD, DO NOT SIGN: ${s.simulated}`, '');
  lines.push(`night-sponsor-kit deregister --keep, ${s.network}, ${s.createdAt}`, '');
  lines.push(`Transaction id: ${s.txId}`);
  lines.push('  A wallet or device that shows the transaction id must show exactly this one.');
  lines.push(`Unsigned: ${files.cbor} (raw CBOR; the witness set holds the script and its redeemers, no signatures) and ${files.envelope} (Unwitnessed Tx ConwayEra)`, '');
  lines.push(`Stake key ${s.credential} (${s.stake}) has ${s.registrations.length} live registrations; this removes ${removed.length} and keeps one.`);
  lines.push(`DUST goes to the kept registration's address: ${kept.dustAddress ?? kept.dustKey}`);
  if (dusts.size > 1) lines.push(`NOTE: the registrations name ${dusts.size} different DUST addresses. After this, only the kept one's receives DUST.`);
  lines.push('');
  lines.push('Registrations (checked on Cardano when this was built; assemble checks again):');
  for (const r of s.registrations) lines.push(`  ${r.status === 'KEPT' ? 'KEPT   ' : 'REMOVED'}  ${r.ref}  ${ada(r.lovelace)}  block ${r.time}  DUST ${r.dustAddress ?? r.dustKey ?? '(unreadable)'}`);
  if (s.tokenless.length) lines.push(`NOTE: ${s.tokenless.length} UTXO(s) at the validator carry this key's datum but no auth token (${s.tokenless.join(', ')}). They are not registrations; Midnight ignores them, and this transaction leaves them alone.`);
  lines.push('');
  lines.push(`Inputs (${s.inputs.length + removed.length}):`);
  for (const r of removed) lines.push(`  ${r.ref}  ${val(r.lovelace, r.assets)}  (registration, removed) at the mapping validator`);
  for (const i of s.inputs) lines.push(`  ${i.ref}  ${val(i.lovelace, i.assets)}  at ${i.address}`);
  lines.push('');
  lines.push(`Outputs (${s.outputs.length}):`);
  const change = s.outputs[s.outputs.length - 1];
  for (const o of s.outputs.slice(0, -1)) lines.push(`  #${o.index}  ${val(o.lovelace, o.assets)}  (your cNIGHT, re-created) to ${o.address}`);
  lines.push(`  #${change.index}  ${val(change.lovelace, change.assets)}  (change, with the ${ada(s.returned)} the removed registrations locked) to ${change.address}`);
  lines.push('');
  if (s.rotate && s.rotated.length) {
    lines.push('cNIGHT rotation: Midnight never counts cNIGHT created or moved while the key has two or more registrations. This transaction removes the');
    lines.push(`  duplicates first and re-creates your cNIGHT after them: it spends the ${s.rotated.length} cNIGHT UTXO(s) at this stake key (${s.rotated.join(', ')})`);
    lines.push('  and returns the same tokens, with their min-ADA, to the same address, one output per address. The cNIGHT does not leave your addresses.');
    lines.push('  Midnight counts it once it applies the removal, with DUST from this transaction\'s block, to the kept registration\'s DUST address.');
  } else if (s.rotate) {
    lines.push('cNIGHT rotation: this stake key holds no cNIGHT now, so there is nothing to re-create.');
  } else {
    lines.push('WARNING: built with --no-rotate. cNIGHT created or moved while the key had two or more registrations stays uncounted until it moves:');
    lines.push('  run split once Midnight shows the key registered.');
  }
  lines.push('');
  lines.push(`Mint: −${removed.length} auth token ${s.authPolicy}."" (burned, one per removed registration), redeemer Burn = Constr1[]`);
  lines.push(`Spend redeemers: ${removed.length}, one per removed registration, data Constr0[].`);
  const t = s.executionUnits.total;
  lines.push(`Fee: ${ada(s.fee)}: the minimum for ${s.signedBytes} bytes once signed, plus ${ada(s.scriptFee)} for ${t.mem} mem and ${t.steps} steps`);
  lines.push(`  (${s.executionUnits.spends.length + 1} script runs, each declared 5 % above its evaluation; the transaction may use at most ${s.params.plutus.maxTxExMem} mem and ${s.params.plutus.maxTxExSteps} steps).`);
  lines.push(`Collateral: ${s.collateral.ref} (${ada(s.collateral.lovelace)}). Total collateral ${ada(s.totalCollateral)}, return ${ada(s.collateralReturn.lovelace)} to ${s.collateralReturn.address}.`);
  lines.push('  Collateral is taken only if a script fails on chain; the kit evaluated them twice before writing.');
  lines.push(`Script data hash: ${s.scriptDataHash}`);
  lines.push(`Required signer:  ${s.credential}`);
  lines.push(`                  ${bech32Encode('req_signer_vkh', Buffer.from(s.credential, 'hex'))} (your stake key)`);
  lines.push(`Valid until: ${s.ttl.time} (slot ${s.ttl.slot}). Sign and submit before then, or run deregister again.`, '');
  const pay = s.signers.slice(0, -1);
  lines.push(`Signers (${s.signers.length}): the payment key(s) ${pay.join(', ')} and the stake key ${s.signers[s.signers.length - 1]}.`, '');
  lines.push('Checked on the encoded transaction before writing:');
  for (const c of s.invariants) lines.push(`  ok  ${c}`);
  lines.push('');
  lines.push('Reject it (do not sign) if your wallet or device shows:');
  lines.push('  - a transaction id other than the one above;');
  lines.push(`  - an input at the mapping validator other than the ${removed.length} registration(s) marked REMOVED, or the kept one (${kept.ref}) among the inputs;`);
  lines.push(`  - any output other than these ${s.outputs.length}, or any output to the mapping validator;`);
  if (s.rotated.length) lines.push('  - your cNIGHT going anywhere other than the address it came from, or less of it coming back;');
  lines.push('  - change or a collateral return going to an address you do not control;');
  lines.push(`  - any mint other than −${removed.length} of ${s.authPolicy} with an empty name;`);
  lines.push('  - a required signer other than your own stake key;');
  lines.push('  - any withdrawal, certificate, vote or proposal (with a stake-key signature, those could act on your stake key);');
  lines.push(`  - total collateral above ${ada(s.totalCollateral)}, a fee above ${ada(s.fee)}, or a validity later than ${s.ttl.time}.`);
  lines.push('');
  lines.push(...registerSigningPaths(s.network, files.prefix).map((l) => l.replace('Plutus mint', 'Plutus burn and script spends')));
  lines.push('');
  lines.push('Do not register this key again, and do not remove registrations anywhere else, until this transaction is on chain or has expired.');
  lines.push(`After it is on chain, Midnight applies the removal ${waitText(net)} after its block; \`check\` then shows one registration,`);
  lines.push(`and says GENERATING, SPLIT next or RAMPING once Midnight counts the cNIGHT.${s.rotate ? '' : ' With --no-rotate, the split is what makes your cNIGHT count.'}`);
  return lines;
}
