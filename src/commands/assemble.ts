// night-sponsor-kit assemble <tx> <witness>… [--out signed] [--offline]
// Combines an unsigned split or registration with witnesses. No keys, no submit.
// Unless --offline, one read of Koios first: for a split, the key must still have
// exactly one live registration and every input unspent; for a registration, no
// live registration (register-design.md §6); for a deregistration, the
// registrations as recorded.
import { resolve } from 'node:path';
import { baseKeyParts, dustAddressOf } from '../cardano/address.js';
import { CborError, toHex, txFromParts, txParts } from '../cardano/cbor.js';
import { checkSplit, minFeeSigned, refOf, type StakeUtxo } from '../cardano/invariants.js';
import { koiosClient, type Ratio } from '../cardano/koios.js';
import { checkDeregister } from '../cardano/deregister-invariants.js';
import { checkRegister } from '../cardano/register-invariants.js';
import { starOf } from '../cardano/split-tx.js';
import { stakeUtxos } from '../split/facts.js';
import { cnightUtxos, liveRegistrations, registrationUtxos, type CnightUtxo, type Registration, type RegistrationUtxo } from '../cardano/registrations.js';
import { DEREGISTER_SUMMARY_FORMAT, type DeregisterSummary } from '../deregister/summary.js';
import { addKeyWitnesses, encodeWitnessSet, keyHashOf, readTx, readWitnesses, txIdOf, verifies, type KeyWitness, type ReadWitnessOptions } from '../cardano/witness.js';
import { RemoteError } from '../http.js';
import { fromBaseUnits } from '../units.js';
import { NETWORKS, UsageError, waitText, type NetworkConfig } from '../networks.js';
import { REGISTER_SUMMARY_FORMAT, type RegisterSummary } from '../register/summary.js';
import { SPLIT_SUMMARY_FORMAT, cliNetwork, summaryUtxos, textEnvelope, type SplitSummary } from '../split/summary.js';
import type { Deps } from './plan.js';

export interface AssembleOptions {
  summary?: string;
  out?: string;
  force?: boolean;
  /** Skip the online re-check of Cardano (prints a warning). */
  offline?: boolean;
  /** Hidden: assemble a SIMULATED register build (the e2e signing dry run). The result is never submittable. */
  allowSimulated?: boolean;
}

export interface AssembleDeps extends Pick<Deps, 'log' | 'error' | 'writeFile' | 'fileExists'>, Partial<Pick<Deps, 'fetcher' | 'env' | 'now'>> {
  readFile: (path: string) => string;
  /** register's online re-check; replaces the Koios read (tests). */
  live?: (net: NetworkConfig, credential: string) => Promise<Registration[]>;
  /** The key's cNIGHT UTXOs now, for a rotating registration's re-check; replaces the Koios read (tests). */
  cnight?: (net: NetworkConfig, stake: string) => Promise<CnightUtxo[]>;
  /** split's online re-check: every UTXO at the stake key now; replaces the Koios read (tests). */
  utxos?: (net: NetworkConfig, stake: string) => Promise<StakeUtxo[]>;
  /** deregister's online re-check: the key's live registrations now; replaces the Koios read (tests). */
  registrations?: (net: NetworkConfig, credential: string) => Promise<{ live: RegistrationUtxo[]; tokenless: string[] }>;
}

/** The summary split or register wrote next to the transaction: split.cbor.hex → split.summary.json. */
export function summaryPathFor(txPath: string): string {
  return txPath.replace(/(\.cbor\.hex|\.tx\.json|\.hex|\.json)$/i, '') + '.summary.json';
}

class Refused extends Error {}

type Reader = (p: string, what: string) => string;

interface Signed {
  tx: Uint8Array;
  notes: string[];
  what: string;
  after: string[];
}

/** Every witness must sign txId; witnesses for keys outside `required` are left out with a note. */
function collectWitnesses(files: string[], read: Reader, txId: string, required: Set<string>, what: string, o: ReadWitnessOptions = {}): { byKey: Map<string, KeyWitness>; notes: string[] } {
  const byKey = new Map<string, KeyWitness>();
  const notes: string[] = [];
  for (const file of files) {
    const w = readWitnesses(read(file, 'the witness file'), file, o);
    if (w.signedTxId && w.signedTxId !== txId) throw new Refused(`${file} is a signed transaction with id ${w.signedTxId}, not ${txId}: it was signed for another body.`);
    if (!w.witnesses.length) throw new Refused(`${file} holds no key witnesses.`);
    for (const k of w.witnesses) {
      const hash = keyHashOf(k.vkey);
      if (!verifies(k, txId)) throw new Refused(`the witness for key ${hash} in ${file} does not sign transaction ${txId}: it is for another transaction, or the signature is bad.`);
      if (!required.has(hash)) {
        notes.push(`left out the witness for key ${hash} from ${file}: this ${what} does not need it, and an extra witness would make the fee too low.`);
        continue;
      }
      byKey.set(hash, k);
    }
  }
  return { byKey, notes };
}

/** Exit codes: 0 written; 2 refused, with the reason; 1 could not run. */
export async function runAssemble(txFile: string, witnessFiles: string[], opts: AssembleOptions, deps: AssembleDeps): Promise<number> {
  try {
    if (!witnessFiles.length) throw new UsageError('give at least one witness file after the transaction file');
    const read: Reader = (p, what) => {
      try {
        return deps.readFile(resolve(p));
      } catch (e) {
        throw new UsageError(`could not read ${what} ${p}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const summaryPath = opts.summary ?? summaryPathFor(txFile);
    let summary: SplitSummary | RegisterSummary | DeregisterSummary;
    try {
      summary = JSON.parse(read(summaryPath, 'the summary')) as SplitSummary | RegisterSummary | DeregisterSummary;
    } catch (e) {
      if (e instanceof UsageError) throw new UsageError(`${e.message}. assemble needs the summary split or register wrote (--summary <file>).`);
      throw new UsageError(`${summaryPath} is not JSON`);
    }
    const isSplit = summary.kind === 'night-sponsor-kit split' && summary.format === SPLIT_SUMMARY_FORMAT;
    const isRegister = summary.kind === 'night-sponsor-kit register' && summary.format === REGISTER_SUMMARY_FORMAT;
    const isDeregister = summary.kind === 'night-sponsor-kit deregister' && summary.format === DEREGISTER_SUMMARY_FORMAT;
    if (!isSplit && !isRegister && !isDeregister) throw new UsageError(`${summaryPath} is not a night-sponsor-kit split summary (format ${SPLIT_SUMMARY_FORMAT}), register summary (format ${REGISTER_SUMMARY_FORMAT}) or deregister summary (format ${DEREGISTER_SUMMARY_FORMAT})`);
    const net = NETWORKS[summary.network];
    if (!net) throw new UsageError(`${summaryPath} names an unknown network`);

    const out = opts.out ?? 'signed';
    const outFiles = { cbor: resolve(`${out}.cbor.hex`), envelope: resolve(`${out}.tx.json`) };
    const existing = Object.values(outFiles).filter((f) => deps.fileExists(f));
    if (existing.length && !opts.force) throw new UsageError(`${existing.join(', ')} exist(s). Pass --force to replace, or --out another prefix.`);

    // The body is the one split or register wrote and checked.
    const tx = readTx(read(txFile, 'the transaction'), txFile);
    const txId = txIdOf(tx);
    if (txId !== summary.txId) throw new Refused(`${txFile} is not the transaction the summary describes: its id is ${txId}, the summary's is ${summary.txId}. Run ${isSplit ? 'split' : isRegister ? 'register' : 'deregister'} again rather than editing either file.`);

    const signed = isSplit
      ? await assembleSplit(tx, txId, summary as SplitSummary, net, witnessFiles, read, opts, deps)
      : isRegister
        ? await assembleRegister(tx, txId, summary as RegisterSummary, net, witnessFiles, read, opts, deps)
        : await assembleDeregister(tx, txId, summary as DeregisterSummary, net, witnessFiles, read, opts, deps);

    deps.writeFile(outFiles.cbor, `${toHex(signed.tx)}\n`);
    deps.writeFile(outFiles.envelope, textEnvelope('Witnessed Tx ConwayEra', signed.tx));
    for (const n of signed.notes) deps.log(`NOTE: ${n}`);
    deps.log(`ASSEMBLED ${txId}: ${signed.what}, ${signed.tx.length} bytes, valid until ${summary.ttl.time}.`);
    deps.log(`Wrote ${outFiles.cbor} and ${outFiles.envelope}. Nothing was submitted.`);
    deps.log(`Submit with your wallet's submitTx, \`cardano-cli conway transaction submit --tx-file ${out}.tx.json ${cliNetwork(summary.network)}\`, or any submit API.`);
    for (const l of signed.after) deps.log(l);
    return 0;
  } catch (e) {
    if (e instanceof Refused || e instanceof CborError) {
      deps.error(`ASSEMBLE REFUSED: ${e.message}`);
      return 2;
    }
    if (e instanceof UsageError || e instanceof RemoteError) {
      deps.error(`could not run: ${e.message}`);
      return 1;
    }
    deps.error(`could not run: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}

async function assembleSplit(tx: Uint8Array, txId: string, summary: SplitSummary, net: NetworkConfig, files: string[], read: Reader, opts: AssembleOptions, deps: AssembleDeps): Promise<Signed> {
  const parts = txParts(tx);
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

  const { byKey, notes } = collectWitnesses(files, read, txId, required, 'split');
  const missing = [...required].filter((h) => !byKey.has(h));
  if (missing.length) {
    const where = summary.inputs.filter((i) => missing.includes(i.paymentKey)).map((i) => `${i.ref} at ${i.address}`);
    throw new Refused(`missing the signature of payment key(s) ${missing.join(', ')}, which spend(s) ${where.join('; ')}. Sign with that key too and pass its witness.`);
  }

  const after = await recheckSplit(txId, summary, net, opts, deps);

  // The same body bytes, the new witness set.
  const signed = txFromParts({ ...parts, witnessSet: encodeWitnessSet([...byKey.values()]) });
  if (txIdOf(signed) !== txId) throw new Error('the signed transaction id changed; this is a bug');
  const fee = minFeeSigned(unsigned.length, byKey.size, params);
  if (signed.length !== fee.bytes) throw new Error(`the signed size ${signed.length} differs from the size the fee was computed for (${fee.bytes}); this is a bug`);
  return {
    tx: signed,
    notes,
    what: `${byKey.size} of ${required.size} payment-key signature(s)`,
    after: [...after, `Then run \`night-sponsor-kit check ${summary.stake}\`. Midnight sees the new UTXOs ${waitText(net)} after the split's block, and counts their DUST from that block. Do not register again.`],
  };
}

/** A DUST key as its address, or the hex if it does not encode. */
function dustShown(net: NetworkConfig, key: string): string {
  try {
    return dustAddressOf(net, key);
  } catch {
    return `key ${key}`;
  }
}

/**
 * split's online re-check, one read of Cardano: the key still has exactly one live
 * registration, and every input is unspent (refused otherwise); cNIGHT the split
 * doesn't spend is a warning. Returns the lines to print after writing.
 */
async function recheckSplit(txId: string, summary: SplitSummary, net: NetworkConfig, opts: AssembleOptions, deps: AssembleDeps): Promise<string[]> {
  if (opts.offline) {
    deps.log(`WARNING: --offline: did not check Cardano ${summary.network} since split ran (${summary.createdAt}): that the key still has exactly one live registration, that every input is unspent, and that it holds no cNIGHT the split leaves out. Run \`night-sponsor-kit check ${summary.stake}\` before you submit.`);
    return [];
  }
  let live: Registration[];
  let held: StakeUtxo[];
  try {
    const koios = (): ReturnType<typeof koiosClient> => koiosClient(deps.fetcher ?? ((u, i) => fetch(u, i)), net, deps.env ?? process.env);
    live = deps.live ? await deps.live(net, summary.credential) : await liveRegistrations(koios(), net, summary.credential);
    held = deps.utxos ? await deps.utxos(net, summary.stake) : await stakeUtxos(koios(), summary.stake);
  } catch (e) {
    if (!(e instanceof RemoteError)) throw e;
    throw new UsageError(`${e.message}. assemble reads Cardano once to make sure the key still has exactly one live registration and the split's inputs are unspent. Retry, or pass --offline and run \`night-sponsor-kit check ${summary.stake}\` yourself before you submit.`);
  }
  const heldRefs = new Set(held.map(refOf));
  if (held.some((u) => u.tx === txId)) throw new Refused(`this split (${txId}) is already on chain: its outputs are at the stake key. Do not submit it again. Run \`night-sponsor-kit check ${summary.stake}\`.`);
  if (live.length !== 1) {
    const what = live.length === 0 ? 'no live registration' : `${live.length} live registrations (${live.map(refOf).join(', ')})`;
    throw new Refused(`stake key ${summary.stake} now has ${what} on Cardano ${summary.network}; split ran with exactly one (${summary.registration}). UTXOs made now would not count${live.length > 1 ? ', because Midnight treats a key with duplicates as unregistered' : ''}. Nothing was written. Run \`night-sponsor-kit check ${summary.stake}\`. Do not register again.`);
  }
  const spent = summary.inputs.filter((i) => !heldRefs.has(i.ref));
  if (spent.length) throw new Refused(`input(s) ${spent.map((i) => i.ref).join(', ')} are already spent, so the chain would reject this split. Nothing was written. Run \`night-sponsor-kit check ${summary.stake}\`, then split again.`);

  const after: string[] = [];
  const inputRefs = new Set(summary.inputs.map((i) => i.ref));
  const left = held.filter((u) => starOf(net, u) > 0n && !inputRefs.has(refOf(u)));
  if (left.length) {
    const star = left.reduce((s, u) => s + starOf(net, u), 0n);
    deps.log(`WARNING: stake key ${summary.stake} now holds ${fromBaseUnits(star, 6)} NIGHT in ${left.length} cNIGHT UTXO(s) this split does not spend (${left.map((u) => `${refOf(u)}, ${fromBaseUnits(starOf(net, u), 6)} NIGHT`).join('; ')}), received after split ran. It stays as it is, outside the split's ${summary.plan.utxoCount} UTXOs. To include it, run split again instead of submitting this one.`);
  }
  let regNote = '';
  if (refOf(live[0]) !== summary.registration) {
    // A different single registration: the split still counts, but only for the DUST address it was built for.
    const was = summary.registrationDust ?? undefined;
    const now = live[0].dust;
    const shown = (k: string | undefined): string => (k ? dustShown(net, k) : 'none readable');
    if (!was || !now || was !== now) {
      throw new Refused(`stake key ${summary.stake}'s registration changed since split ran: now ${refOf(live[0])} for DUST address ${shown(now)}, not ${summary.registration} for ${was ? dustShown(net, was) : 'a DUST address the summary does not record'}. ${!was || !now ? 'assemble cannot confirm the DUST address is the same' : 'The split\'s DUST would go to the new address'}. Nothing was written. Run \`night-sponsor-kit check ${summary.stake}\`, then split again if the new registration is the one you want. Do not register again.`);
    }
    regNote = ` (now ${refOf(live[0])}, not ${summary.registration} as when split ran, for the same DUST address ${dustShown(net, now)})`;
  }
  after.push(`Checked Cardano ${summary.network} just now: the key still has exactly one live registration${regNote}, and every input is unspent${left.length ? '' : ', and it holds no cNIGHT the split leaves out'}. Submit soon.`);
  return after;
}

/** The UTXOs a register summary recorded: its inputs (the collateral is always one of them). */
export function registerSummaryUtxos(s: RegisterSummary): StakeUtxo[] {
  return s.inputs.map((i) => {
    const [tx, ix] = i.ref.split('#');
    return { tx, ix: Number(ix), address: i.address, lovelace: BigInt(i.lovelace), assets: i.assets.map((a) => ({ policy: a.policy, name: a.name, quantity: BigInt(a.quantity) })), time: 0, referenceScript: false };
  });
}

/** The registrations a deregister summary recorded, with value and datum. */
export function deregisterSummaryRegistrations(s: DeregisterSummary): RegistrationUtxo[] {
  return s.registrations.map((r) => {
    const [tx, ix] = r.ref.split('#');
    return { tx, ix: Number(ix), time: Math.floor(Date.parse(r.time) / 1000), dust: r.dustKey, address: r.address, lovelace: BigInt(r.lovelace), assets: r.assets.map((a) => ({ policy: a.policy, name: a.name, quantity: BigInt(a.quantity) })), datum: r.datum };
  });
}

/** The summary writes prices as "num/den". */
function fraction(s: string): Ratio {
  const m = /^(\d+)\/(\d+)$/.exec(s);
  if (!m || m[2] === '0') throw new UsageError(`the summary's price "${s}" is not a fraction`);
  return { num: BigInt(m[1]), den: BigInt(m[2]) };
}

const paymentKeyOf = (address: string): string | undefined => {
  const p = baseKeyParts(address);
  return p.kind === 'base-key' ? p.payment : undefined;
};

async function assembleRegister(tx: Uint8Array, txId: string, summary: RegisterSummary, net: NetworkConfig, files: string[], read: Reader, opts: AssembleOptions, deps: AssembleDeps): Promise<Signed> {
  if (summary.simulated && opts.allowSimulated) deps.log(`SIMULATED: ${summary.simulated} The signed result spends an input that does not exist; never submit it.`);
  else if (summary.simulated) throw new Refused(`${txId} is a SIMULATED build (${summary.simulated}). It spends an input that does not exist, so it is never signed for real or submitted. Run register against a funded key.`);
  const parts = txParts(tx);
  const p = summary.params;
  const pl = p.plutus;
  const params = {
    minFeeA: BigInt(p.minFeeA), minFeeB: BigInt(p.minFeeB), coinsPerUtxoByte: BigInt(p.coinsPerUtxoByte), maxTxSize: p.maxTxSize, maxValSize: p.maxValSize,
    plutus: {
      priceMem: fraction(pl.priceMem), priceStep: fraction(pl.priceStep), collateralPercent: pl.collateralPercent, maxCollateralInputs: pl.maxCollateralInputs,
      maxTxExMem: BigInt(pl.maxTxExMem), maxTxExSteps: BigInt(pl.maxTxExSteps), costModelV3: pl.costModelV3,
    },
  };

  // 1. register's invariants, again, offline: the unsigned transaction against the inputs the summary recorded.
  const check = checkRegister(tx, {
    net,
    params,
    credential: summary.credential,
    dustKey: summary.dustKey,
    utxos: new Map(registerSummaryUtxos(summary).map((u) => [refOf(u), u])),
    tipSlot: p.tipSlot,
    // Summaries from before rotation have no field: those registrations never rotated.
    rotate: summary.rotate ?? false,
  });
  if (check.failures.length || !check.register) throw new Refused(`the transaction fails register's checks:\n${check.failures.map((f) => `  - ${f}`).join('\n')}`);
  const reg = check.register;

  // 2. Still valid.
  const now = (deps.now ?? (() => new Date()))();
  if (now.getTime() >= Date.parse(summary.ttl.time)) throw new Refused(`the transaction expired at ${summary.ttl.time} (slot ${summary.ttl.slot}); the chain would reject it. Run register again.`);

  // 3. Witnesses: every payment key that spends an input, and the stake key.
  const { byKey, notes } = collectWitnesses(files, read, txId, new Set(reg.signers), 'registration', { scripts: true });
  const missing: string[] = [];
  if (!byKey.has(summary.credential)) {
    missing.push(`the stake key ${summary.credential} (${summary.stake}): it is the registration's required signer, and the script checks it. Sign with the stake key too (cardano-cli: --signing-key-file stake.skey; a CIP-30 wallet adds it for a transaction that names it as a required signer)`);
  }
  const missingPay = reg.signers.filter((h) => h !== summary.credential && !byKey.has(h));
  if (missingPay.length) {
    const where = summary.inputs.filter((i) => missingPay.includes(paymentKeyOf(i.address) ?? '')).map((i) => `${i.ref} at ${i.address}`);
    missing.push(`payment key(s) ${missingPay.join(', ')}, which spend(s) ${where.join('; ')}`);
  }
  if (missing.length) throw new Refused(`missing the signature of ${missing.join('; and of ')}. Pass every witness; nothing was written.`);

  // 4. Online: the key must still have no live registration (the second half of the lock).
  const after: string[] = [];
  if (opts.offline) {
    deps.log(`WARNING: --offline: did not check Cardano ${summary.network} for a registration made since register ran (${summary.createdAt}). If this key was registered anywhere else meanwhile, submitting this one makes a duplicate, which stops all DUST generation for the key. Run \`night-sponsor-kit check ${summary.stake}\` before you submit.`);
  } else {
    let live: Registration[];
    let heldNow: CnightUtxo[] = [];
    try {
      const koios = (): ReturnType<typeof koiosClient> => koiosClient(deps.fetcher ?? ((u, i) => fetch(u, i)), net, deps.env ?? process.env);
      live = deps.live ? await deps.live(net, summary.credential) : await liveRegistrations(koios(), net, summary.credential);
      if (summary.rotate) heldNow = deps.cnight ? await deps.cnight(net, summary.stake) : await cnightUtxos(koios(), net, [summary.stake]);
    } catch (e) {
      if (!(e instanceof RemoteError)) throw e;
      throw new UsageError(`${e.message}. assemble reads Cardano once to make sure the key still has no live registration${summary.rotate ? ' and no cNIGHT the registration does not re-create' : ''}. Retry, or pass --offline and run \`night-sponsor-kit check ${summary.stake}\` yourself before you submit.`);
    }
    if (live.some((r) => r.tx === txId)) throw new Refused(`this registration (${txId}) is already on chain. Do not submit it again, and do not register again. Run \`night-sponsor-kit check ${summary.stake}\`.`);
    if (live.length) {
      throw new Refused(`stake key ${summary.stake} now has ${live.length === 1 ? 'a live registration' : `${live.length} live registrations`} on Cardano ${summary.network} (${live.map((r) => `${r.tx}#${r.ix}`).join(', ')}), made after register ran. Submitting this one would make a duplicate, which stops all DUST generation for the key. Nothing was written. Run \`night-sponsor-kit check ${summary.stake}\`.`);
    }
    if (summary.rotate) {
      const rotated = new Set(summary.rotated ?? []);
      const missed = heldNow.filter((u) => u.star > 0n && !rotated.has(u.ref));
      if (missed.length) {
        throw new Refused(`stake key ${summary.stake} now holds ${missed.length} cNIGHT UTXO(s) this registration does not re-create (${missed.map((u) => `${u.ref}, ${fromBaseUnits(u.star, 6)} NIGHT`).join('; ')}), received after register ran. Midnight would never count that cNIGHT. Nothing was written. Run \`night-sponsor-kit register\` again: the new build re-creates all of it.`);
      }
    }
    after.push(`Checked Cardano ${summary.network} just now: the key still has no live registration${summary.rotate ? ', and every cNIGHT UTXO it holds is re-created by this registration' : ''}. Submit soon, and do not register it anywhere else until this transaction is on chain or has expired.`);
  }

  // 5. The same body; the script and redeemer bytes kept; the key witnesses added.
  const signed = txFromParts({ ...parts, witnessSet: addKeyWitnesses(parts.witnessSet, [...byKey.values()]) });
  if (txIdOf(signed) !== txId) throw new Error('the signed transaction id changed; this is a bug');
  if (signed.length !== reg.signedBytes) {
    // checkRegister computed signedBytes (and the fee) with placeholder witnesses of the real size.
    throw new Error(`the signed size ${signed.length} differs from the size the fee was computed for (${reg.signedBytes}); this is a bug`);
  }
  // The script data hash covers the redeemer bytes: the unsigned set's entries must end the signed set unchanged.
  const ws = txParts(signed).witnessSet;
  const kept = parts.witnessSet.subarray(1);
  if (Buffer.compare(Buffer.from(ws.subarray(ws.length - kept.length)), Buffer.from(kept)) !== 0) throw new Error('the script or redeemer bytes changed; this is a bug');

  after.push(`Then run \`night-sponsor-kit check ${summary.stake}\`. Midnight applies the registration ${waitText(net)} after its block; \`check\` says SPLIT next when it has. Do not register again.`);
  return { tx: signed, notes, what: `${byKey.size - 1} payment-key and 1 stake-key signature(s)`, after };
}

async function assembleDeregister(tx: Uint8Array, txId: string, summary: DeregisterSummary, net: NetworkConfig, files: string[], read: Reader, opts: AssembleOptions, deps: AssembleDeps): Promise<Signed> {
  if (summary.simulated && opts.allowSimulated) deps.log(`SIMULATED: ${summary.simulated} The signed result spends inputs that do not exist; never submit it.`);
  else if (summary.simulated) throw new Refused(`${txId} is a SIMULATED build (${summary.simulated}). It spends inputs that do not exist, so it is never signed for real or submitted.`);
  const parts = txParts(tx);
  const p = summary.params;
  const pl = p.plutus;
  const params = {
    minFeeA: BigInt(p.minFeeA), minFeeB: BigInt(p.minFeeB), coinsPerUtxoByte: BigInt(p.coinsPerUtxoByte), maxTxSize: p.maxTxSize, maxValSize: p.maxValSize,
    plutus: {
      priceMem: fraction(pl.priceMem), priceStep: fraction(pl.priceStep), collateralPercent: pl.collateralPercent, maxCollateralInputs: pl.maxCollateralInputs,
      maxTxExMem: BigInt(pl.maxTxExMem), maxTxExSteps: BigInt(pl.maxTxExSteps), costModelV3: pl.costModelV3,
    },
  };
  const recorded = deregisterSummaryRegistrations(summary);

  // 1. The invariants again, offline, against what the summary recorded.
  const check = checkDeregister(tx, {
    net, params, credential: summary.credential, keep: summary.keep,
    registrations: new Map(recorded.map((r) => [refOf(r), r])),
    utxos: new Map(registerSummaryUtxos(summary as unknown as RegisterSummary).map((u) => [refOf(u), u])),
    tipSlot: p.tipSlot, rotate: summary.rotate,
  });
  if (check.failures.length || !check.deregister) throw new Refused(`the transaction fails deregister's checks:\n${check.failures.map((f) => `  - ${f}`).join('\n')}`);
  const dereg = check.deregister;

  // 2. Still valid.
  const now = (deps.now ?? (() => new Date()))();
  if (now.getTime() >= Date.parse(summary.ttl.time)) throw new Refused(`the transaction expired at ${summary.ttl.time} (slot ${summary.ttl.slot}); the chain would reject it. Run deregister again.`);

  // 3. Witnesses: every payment key that spends an input, and the stake key.
  const { byKey, notes } = collectWitnesses(files, read, txId, new Set(dereg.signers), 'deregistration', { scripts: true });
  const missing: string[] = [];
  if (!byKey.has(summary.credential)) missing.push(`the stake key ${summary.credential} (${summary.stake}): it is the required signer, and the script checks it for every registration removed. Sign with the stake key too (cardano-cli: --signing-key-file stake.skey; a CIP-30 wallet adds it for a transaction that names it as a required signer)`);
  const missingPay = dereg.signers.filter((h) => h !== summary.credential && !byKey.has(h));
  if (missingPay.length) {
    const where = summary.inputs.filter((i) => missingPay.includes(paymentKeyOf(i.address) ?? '')).map((i) => `${i.ref} at ${i.address}`);
    missing.push(`payment key(s) ${missingPay.join(', ')}, which spend(s) ${where.join('; ')}`);
  }
  if (missing.length) throw new Refused(`missing the signature of ${missing.join('; and of ')}. Pass every witness; nothing was written.`);

  // 4. Online: the key's registrations must be exactly as recorded.
  const after: string[] = [];
  if (opts.offline) {
    deps.log(`WARNING: --offline: did not check Cardano ${summary.network} for registrations made or removed since deregister ran (${summary.createdAt}). A registration made meanwhile would stay live and leave the key duplicated. Run \`night-sponsor-kit check ${summary.stake}\` before you submit.`);
  } else {
    let live: RegistrationUtxo[];
    let heldNow: CnightUtxo[] = [];
    try {
      const koios = (): ReturnType<typeof koiosClient> => koiosClient(deps.fetcher ?? ((u, i) => fetch(u, i)), net, deps.env ?? process.env);
      live = (deps.registrations ? await deps.registrations(net, summary.credential) : await registrationUtxos(koios(), net, summary.credential)).live;
      if (summary.rotate) heldNow = deps.cnight ? await deps.cnight(net, summary.stake) : await cnightUtxos(koios(), net, [summary.stake]);
    } catch (e) {
      if (!(e instanceof RemoteError)) throw e;
      throw new UsageError(`${e.message}. assemble reads Cardano once to make sure the key's registrations are as deregister recorded them. Retry, or pass --offline and run \`night-sponsor-kit check ${summary.stake}\` yourself before you submit.`);
    }
    const nowRefs = new Set(live.map(refOf));
    const removedRefs = summary.registrations.filter((r) => r.status === 'REMOVED').map((r) => r.ref);
    const gone = removedRefs.filter((r) => !nowRefs.has(r));
    if (gone.length === removedRefs.length && nowRefs.has(summary.keep) && nowRefs.size === 1) throw new Refused(`the registrations this transaction removes are already gone, and ${summary.keep} is the key's only registration: this transaction (or another removal) is already on chain. Do not submit it. Run \`night-sponsor-kit check ${summary.stake}\`.`);
    if (!nowRefs.has(summary.keep)) throw new Refused(`the registration to keep, ${summary.keep}, is no longer live: it was removed after deregister ran. Nothing was written. Run \`night-sponsor-kit check ${summary.stake}\`, then deregister again with a live registration to keep.`);
    if (gone.length) throw new Refused(`registration(s) ${gone.join(', ')} were removed after deregister ran, so this transaction would fail. Nothing was written. Run deregister again.`);
    const added = live.filter((r) => !summary.registrations.some((x) => x.ref === refOf(r)));
    if (added.length) throw new Refused(`stake key ${summary.stake} has ${added.length} new registration(s) since deregister ran (${added.map(refOf).join(', ')}). This transaction would leave ${1 + added.length} live, still duplicated. Nothing was written. Run deregister again; do not register again.`);
    if (summary.rotate) {
      const rotated = new Set(summary.rotated);
      const missed = heldNow.filter((u) => u.star > 0n && !rotated.has(u.ref));
      if (missed.length) throw new Refused(`stake key ${summary.stake} now holds ${missed.length} cNIGHT UTXO(s) this transaction does not re-create (${missed.map((u) => `${u.ref}, ${fromBaseUnits(u.star, 6)} NIGHT`).join('; ')}). Midnight would not count that cNIGHT. Nothing was written. Run deregister again: the new build re-creates all of it.`);
    }
    after.push(`Checked Cardano ${summary.network} just now: the key's ${summary.registrations.length} registrations are as recorded${summary.rotate ? ', and every cNIGHT UTXO it holds is re-created by this transaction' : ''}. Submit soon; do not register or remove registrations anywhere else until this transaction is on chain or has expired.`);
  }

  // 5. The same body; the script and redeemer bytes kept; the key witnesses added.
  const signed = txFromParts({ ...parts, witnessSet: addKeyWitnesses(parts.witnessSet, [...byKey.values()]) });
  if (txIdOf(signed) !== txId) throw new Error('the signed transaction id changed; this is a bug');
  if (signed.length !== dereg.signedBytes) throw new Error(`the signed size ${signed.length} differs from the size the fee was computed for (${dereg.signedBytes}); this is a bug`);
  const ws = txParts(signed).witnessSet;
  const kept = parts.witnessSet.subarray(1);
  if (Buffer.compare(Buffer.from(ws.subarray(ws.length - kept.length)), Buffer.from(kept)) !== 0) throw new Error('the script or redeemer bytes changed; this is a bug');
  after.push(`Then run \`night-sponsor-kit check ${summary.stake}\`. Midnight applies the removal ${waitText(net)} after its block; the re-created cNIGHT counts from that block. Do not register again.`);
  return { tx: signed, notes, what: `${byKey.size - 1} payment-key and 1 stake-key signature(s)`, after };
}
