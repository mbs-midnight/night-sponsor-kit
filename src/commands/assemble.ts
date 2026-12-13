// night-sponsor-kit assemble <split.cbor.hex | split.tx.json> <witness>… [--out signed]
// Combines the unsigned split with witnesses. No keys, no network, no submit.
import { resolve } from 'node:path';
import { CborError, toHex, txFromParts, txParts } from '../cardano/cbor.js';
import { checkSplit, minFeeSigned, refOf } from '../cardano/invariants.js';
import { encodeWitnessSet, keyHashOf, readTx, readWitnesses, txIdOf, verifies, type KeyWitness } from '../cardano/witness.js';
import { NETWORKS, UsageError, waitText } from '../networks.js';
import { SPLIT_SUMMARY_FORMAT, cliNetwork, summaryUtxos, textEnvelope, type SplitSummary } from '../split/summary.js';
import type { Deps } from './plan.js';

export interface AssembleOptions {
  summary?: string;
  out?: string;
  force?: boolean;
}

export interface AssembleDeps extends Pick<Deps, 'log' | 'error' | 'writeFile' | 'fileExists'> {
  readFile: (path: string) => string;
}

/** The summary split wrote next to the transaction: split.cbor.hex → split.summary.json. */
export function summaryPathFor(txPath: string): string {
  return txPath.replace(/(\.cbor\.hex|\.tx\.json|\.hex|\.json)$/i, '') + '.summary.json';
}

class Refused extends Error {}

/** Exit codes: 0 written; 2 refused, with the reason; 1 could not run. */
export function runAssemble(txFile: string, witnessFiles: string[], opts: AssembleOptions, deps: AssembleDeps): number {
  try {
    if (!witnessFiles.length) throw new UsageError('give at least one witness file after the transaction file');
    const read = (p: string, what: string): string => {
      try {
        return deps.readFile(resolve(p));
      } catch (e) {
        throw new UsageError(`could not read ${what} ${p}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const summaryPath = opts.summary ?? summaryPathFor(txFile);
    let summary: SplitSummary;
    try {
      summary = JSON.parse(read(summaryPath, 'the split summary')) as SplitSummary;
    } catch (e) {
      if (e instanceof UsageError) throw new UsageError(`${e.message}. assemble needs the summary split wrote (--summary <file>).`);
      throw new UsageError(`${summaryPath} is not JSON`);
    }
    if (summary.kind !== 'night-sponsor-kit split' || summary.format !== SPLIT_SUMMARY_FORMAT) throw new UsageError(`${summaryPath} is not a night-sponsor-kit split summary (format ${SPLIT_SUMMARY_FORMAT})`);
    const net = NETWORKS[summary.network];
    if (!net) throw new UsageError(`${summaryPath} names an unknown network`);

    const out = opts.out ?? 'signed';
    const outFiles = { cbor: resolve(`${out}.cbor.hex`), envelope: resolve(`${out}.tx.json`) };
    const existing = Object.values(outFiles).filter((f) => deps.fileExists(f));
    if (existing.length && !opts.force) throw new UsageError(`${existing.join(', ')} exist(s). Pass --force to replace, or --out another prefix.`);

    // 1. The body is the one split wrote and checked.
    const tx = readTx(read(txFile, 'the transaction'), txFile);
    const parts = txParts(tx);
    const txId = txIdOf(tx);
    if (txId !== summary.txId) throw new Refused(`${txFile} is not the transaction the summary describes: its id is ${txId}, the summary's is ${summary.txId}. Run split again rather than editing either file.`);
    const unsigned = txFromParts({ ...parts, witnessSet: Uint8Array.of(0xa0) });
    const p = summary.params;
    const params = { minFeeA: BigInt(p.minFeeA), minFeeB: BigInt(p.minFeeB), coinsPerUtxoByte: BigInt(p.coinsPerUtxoByte), maxTxSize: p.maxTxSize, maxValSize: p.maxValSize };
    const check = checkSplit(unsigned, {
      net,
      params,
      credential: summary.credential,
      utxos: new Map(summaryUtxos(summary).map((u) => [refOf(u), u])),
      n: summary.plan.utxoCount,
      planSizes: summary.sizesStar.map((s) => BigInt(s)),
    });
    if (check.failures.length || !check.split) throw new Refused(`the transaction fails split's checks:\n${check.failures.map((f) => `  - ${f}`).join('\n')}`);
    const required = new Set(check.split.signers);

    // 2. Every witness signs this transaction.
    const byKey = new Map<string, KeyWitness>();
    const notes: string[] = [];
    for (const file of witnessFiles) {
      const w = readWitnesses(read(file, 'the witness file'), file);
      if (w.signedTxId && w.signedTxId !== txId) throw new Refused(`${file} is a signed transaction with id ${w.signedTxId}, not ${txId}: it was signed for another body.`);
      if (!w.witnesses.length) throw new Refused(`${file} holds no key witnesses.`);
      for (const k of w.witnesses) {
        const hash = keyHashOf(k.vkey);
        if (!verifies(k, txId)) throw new Refused(`the witness for key ${hash} in ${file} does not sign transaction ${txId}: it is for another transaction, or the signature is bad.`);
        if (!required.has(hash)) {
          notes.push(`left out the witness for key ${hash} from ${file}: this split does not need it, and an extra witness would make the fee too low.`);
          continue;
        }
        byKey.set(hash, k);
      }
    }
    const missing = [...required].filter((h) => !byKey.has(h));
    if (missing.length) {
      const where = summary.inputs.filter((i) => missing.includes(i.paymentKey)).map((i) => `${i.ref} at ${i.address}`);
      throw new Refused(`missing the signature of payment key(s) ${missing.join(', ')}, which spend(s) ${where.join('; ')}. Sign with that key too and pass its witness.`);
    }

    // 3. The signed transaction: the same body bytes, the new witness set.
    const signed = txFromParts({ ...parts, witnessSet: encodeWitnessSet([...byKey.values()]) });
    if (txIdOf(signed) !== txId) throw new Error('the signed transaction id changed; this is a bug');
    const fee = minFeeSigned(unsigned.length, byKey.size, params);
    if (signed.length !== fee.bytes) throw new Error(`the signed size ${signed.length} differs from the size the fee was computed for (${fee.bytes}); this is a bug`);

    deps.writeFile(outFiles.cbor, `${toHex(signed)}\n`);
    deps.writeFile(outFiles.envelope, textEnvelope('Witnessed Tx ConwayEra', signed));
    for (const n of notes) deps.log(`NOTE: ${n}`);
    deps.log(`ASSEMBLED ${txId}: ${byKey.size} of ${required.size} payment-key signature(s), ${signed.length} bytes, valid until ${summary.ttl.time}.`);
    deps.log(`Wrote ${outFiles.cbor} and ${outFiles.envelope}. Nothing was submitted.`);
    deps.log(`Submit with your wallet's submitTx, \`cardano-cli conway transaction submit --tx-file ${out}.tx.json ${cliNetwork(summary.network)}\`, or any submit API.`);
    deps.log(`Then run \`night-sponsor-kit check ${summary.stake}\`. Midnight sees the new UTXOs ${waitText(net)} after the split's block, and counts their DUST from that block. Do not register again.`);
    return 0;
  } catch (e) {
    if (e instanceof Refused) {
      deps.error(`ASSEMBLE REFUSED: ${e.message}`);
      return 2;
    }
    if (e instanceof CborError) {
      deps.error(`ASSEMBLE REFUSED: ${e.message}`);
      return 2;
    }
    if (e instanceof UsageError) {
      deps.error(`could not run: ${e.message}`);
      return 1;
    }
    deps.error(`could not run: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}
