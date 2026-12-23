// split's output files: the summary (text for people, JSON for scripts and for
// assemble) and the cardano-cli text envelopes.
import { baseKeyParts } from '../cardano/address.js';
import { toHex } from '../cardano/cbor.js';
import { INVARIANTS, refOf, type Asset, type CheckedSplit, type StakeUtxo } from '../cardano/invariants.js';
import type { BuiltSplit } from '../cardano/split-tx.js';
import { NETWORKS, waitText, type NetworkKey } from '../networks.js';
import { KIT_VERSION } from '../plan/model.js';
import { fromBaseUnits, iso } from '../units.js';
import type { SplitFacts } from './facts.js';

export const SPLIT_SUMMARY_FORMAT = 1;

interface AssetJson { policy: string; name: string; quantity: string }
const assetsJson = (as: Asset[]): AssetJson[] => as.map((a) => ({ policy: a.policy, name: a.name, quantity: a.quantity.toString() }));

export interface SplitSummary {
  format: number;
  kind: 'night-sponsor-kit split';
  kitVersion: string;
  network: NetworkKey;
  createdAt: string;
  /** The transaction id: blake2b-256 of the body. A device that shows one must show this. */
  txId: string;
  stake: string;
  credential: string;
  registration: string;
  /** The registration's DUST key (datum payload, hex), for assemble's re-check; null if the datum gave none. */
  registrationDust?: string | null;
  allowBeforeActive: boolean;
  /** The layout: the plan's count and NIGHT, or with --into the count asked for and the NIGHT held. */
  plan: { utxoCount: number; nightStar: string };
  /** Set when built with --into N instead of --plan. */
  into?: number;
  sizesStar: string[];
  surplusStar: string;
  inputs: { ref: string; address: string; paymentKey: string; lovelace: string; assets: AssetJson[] }[];
  outputs: { index: number; address: string; lovelace: string; cnightStar: string; assets: AssetJson[] }[];
  fee: string;
  ttl: { slot: number; time: string };
  /** Payment key hashes that must sign, one witness each. The stake key does not sign. */
  signers: string[];
  signedBytes: number;
  params: { epoch: number; minFeeA: string; minFeeB: string; coinsPerUtxoByte: string; maxTxSize: number; maxValSize: number; tipSlot: number; source: string };
  invariants: string[];
}

export function summaryOf(f: SplitFacts, b: BuiltSplit, s: CheckedSplit, o: { into?: number; allowBeforeActive: boolean; now: Date }): SplitSummary {
  const pay = (u: StakeUtxo): string => (baseKeyParts(u.address) as { payment: string }).payment;
  return {
    format: SPLIT_SUMMARY_FORMAT,
    kind: 'night-sponsor-kit split',
    kitVersion: KIT_VERSION,
    network: f.net,
    createdAt: iso(o.now),
    txId: s.txId,
    stake: f.stake,
    credential: f.credential,
    registration: refOf(f.live[0]),
    registrationDust: f.live[0].dust ?? null,
    allowBeforeActive: o.allowBeforeActive,
    plan: { utxoCount: b.sizes.length, nightStar: (b.totalStar - b.surplusStar).toString() },
    ...(o.into !== undefined ? { into: o.into } : {}),
    sizesStar: b.sizes.map(String),
    surplusStar: b.surplusStar.toString(),
    inputs: s.inputs.map((u) => ({ ref: refOf(u), address: u.address, paymentKey: pay(u), lovelace: u.lovelace.toString(), assets: assetsJson(u.assets) })),
    outputs: s.outputs.map((x, index) => ({ index, address: x.address, lovelace: x.lovelace.toString(), cnightStar: x.star.toString(), assets: assetsJson(x.assets) })),
    fee: s.fee.toString(),
    ttl: { slot: s.ttl, time: iso(new Date(b.ttlTime * 1000)) },
    signers: s.signers,
    signedBytes: s.signedBytes,
    params: {
      epoch: f.params.epoch,
      minFeeA: f.params.minFeeA.toString(),
      minFeeB: f.params.minFeeB.toString(),
      coinsPerUtxoByte: f.params.coinsPerUtxoByte.toString(),
      maxTxSize: f.params.maxTxSize,
      maxValSize: f.params.maxValSize,
      tipSlot: f.params.tipSlot,
      source: f.params.source,
    },
    invariants: [...INVARIANTS],
  };
}

/** The summary's inputs back as UTXOs, for assemble's offline re-check. */
export function summaryUtxos(s: SplitSummary): StakeUtxo[] {
  return s.inputs.map((i) => {
    const [tx, ix] = i.ref.split('#');
    return { tx, ix: Number(ix), address: i.address, lovelace: BigInt(i.lovelace), assets: i.assets.map((a) => ({ policy: a.policy, name: a.name, quantity: BigInt(a.quantity) })), time: 0, referenceScript: false };
  });
}

export function textEnvelope(type: 'Unwitnessed Tx ConwayEra' | 'Witnessed Tx ConwayEra', tx: Uint8Array): string {
  return `${JSON.stringify({ type, description: 'Ledger Cddl Format', cborHex: toHex(tx) }, null, 4)}\n`;
}

/** cardano-cli's network flag. */
export const cliNetwork = (net: NetworkKey): string => (net === 'mainnet' ? '--mainnet' : `--testnet-magic ${net === 'preprod' ? 1 : 2}`);

export function signingPaths(net: NetworkKey, prefix = 'split', signed = 'signed'): string[] {
  const n = cliNetwork(net);
  return [
    'Sign with one of these. Only the payment keys listed above sign; the stake key does not.',
    `  CIP-30 wallet:   in a page connected to the wallet, \`await api.signTx(<contents of ${prefix}.cbor.hex>, true)\`; save the hex it returns`,
    `                   to a file, run \`night-sponsor-kit assemble ${prefix}.cbor.hex <that file>\`, and submit ${signed}.cbor.hex with \`api.submitTx\`.`,
    `  cardano-cli:     \`cardano-cli conway transaction witness --tx-body-file ${prefix}.tx.json --signing-key-file payment.skey ${n} --out-file payment.witness\``,
    `                   (one per payment key), then \`night-sponsor-kit assemble ${prefix}.tx.json payment.witness\`,`,
    `                   then \`cardano-cli conway transaction submit --tx-file ${signed}.tx.json ${n}\`.`,
    `  cardano-hw-cli:  \`cardano-hw-cli transaction witness --tx-file ${prefix}.tx.json --hw-signing-file payment.hwsfile ${n} --out-file payment.witness\``,
    '                   (Ledger or Trezor), then assemble and submit as for cardano-cli.',
    `  Custodian:       send ${prefix}.cbor.hex and ${prefix}.summary.txt; they return a signed transaction or a witness set for assemble.`,
  ];
}

export function summaryText(s: SplitSummary, files: { prefix: string; cbor: string; envelope: string }): string[] {
  const net = NETWORKS[s.network];
  const ada = (l: string): string => `${fromBaseUnits(BigInt(l), 6)} ADA`;
  const night = (star: string): string => `${fromBaseUnits(BigInt(star), 6)} cNIGHT`;
  const tokens = (as: AssetJson[]): string => {
    const other = as.filter((a) => !(a.policy === net.cnightPolicy && a.name === net.cnightAssetName));
    const c = as.find((a) => a.policy === net.cnightPolicy && a.name === net.cnightAssetName);
    return [c ? night(c.quantity) : '', ...other.map((a) => `${a.quantity} × ${a.policy}.${a.name || '""'}`)].filter(Boolean).join(', ');
  };
  const lines: string[] = [];
  lines.push(`night-sponsor-kit split, ${s.network}, ${s.createdAt}`);
  lines.push('');
  lines.push(`Transaction id: ${s.txId}`);
  lines.push('  A wallet or device that shows the transaction id must show exactly this one.');
  lines.push(`Unsigned: ${files.cbor} (raw CBOR, empty witness set) and ${files.envelope} (Unwitnessed Tx ConwayEra)`);
  lines.push('');
  lines.push(`Stake key ${s.credential} (${s.stake}), registered once in ${s.registration}.`);
  if (s.allowBeforeActive) lines.push('WARNING: built with --allow-before-active. Midnight was not asked whether it has applied the registration, only Cardano: the registration is in a block, and it is the key\'s only one. Splitting before Midnight applies it is measured on preprod (key A, 2026-12-17: a split in a later Cardano block than the registration, made before Midnight applied it, had all 10 UTXOs counted from the split\'s block) and on mainnet (Dec 2026: the same, with 2 UTXOs).');
  lines.push('');
  lines.push(`Inputs (${s.inputs.length}):`);
  for (const i of s.inputs) lines.push(`  ${i.ref}  ${ada(i.lovelace)}${i.assets.length ? ` + ${tokens(i.assets)}` : ''}  at ${i.address}`);
  lines.push('');
  lines.push(`Outputs (${s.outputs.length}), all to the same address:`);
  for (const o of s.outputs) lines.push(`  #${o.index}  ${ada(o.lovelace)}${o.assets.length ? ` + ${tokens(o.assets)}` : ''}  ${o.cnightStar !== '0' ? '' : '(change) '}to ${o.address}`);
  lines.push('');
  const total = s.sizesStar.reduce((a, b) => a + BigInt(b), 0n);
  lines.push(`cNIGHT: ${night(total.toString())} in ${s.sizesStar.length} UTXOs of ${night(s.sizesStar[s.sizesStar.length - 1])}${s.sizesStar[0] !== s.sizesStar[s.sizesStar.length - 1] ? ` to ${night(s.sizesStar[0])}` : ''}.`);
  if (s.into !== undefined) lines.push(`  Built with --into ${s.into}, not a plan: all the cNIGHT the stake key holds, in ${s.into} equal UTXOs.`);
  if (s.surplusStar !== '0') lines.push(`  The stake key holds ${night(s.surplusStar)} more than the plan's ${night(s.plan.nightStar)}; the surplus is spread over the ${s.plan.utxoCount} UTXOs.`);
  lines.push(`Fee: ${ada(s.fee)} (the minimum for ${s.signedBytes} bytes once signed).`);
  lines.push(`Valid until: ${s.ttl.time} (slot ${s.ttl.slot}). Sign and submit before then, or run split again.`);
  lines.push('');
  lines.push(`Signers (${s.signers.length}): the payment key(s) ${s.signers.join(', ')}.`);
  lines.push('');
  lines.push('Checked on the encoded transaction before writing:');
  for (const c of s.invariants) lines.push(`  ok  ${c}`);
  lines.push('');
  lines.push(...signingPaths(s.network, files.prefix));
  lines.push('');
  lines.push(`After it is on chain, run \`night-sponsor-kit check ${s.stake}\`. Midnight sees the new UTXOs ${waitText(net)} after the split's block, and counts their DUST from that block. Do not register again.`);
  return lines;
}
