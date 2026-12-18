// Reading transactions and key witnesses in the forms signers return them,
// verifying signatures, and writing the witness set. No keys involved.
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { CborError, concat, decodeAll, encodeHead, fromHex, txParts, type Item } from './cbor.js';

export interface KeyWitness {
  vkey: Uint8Array;
  signature: Uint8Array;
  /** Where it came from, for messages. */
  source: string;
}

/** A transaction from a file: raw hex, or a cardano-cli text envelope. */
export function readTx(text: string, name: string): Uint8Array {
  const t = text.trim();
  if (t.startsWith('{')) {
    let env: { type?: string; cborHex?: string };
    try {
      env = JSON.parse(t) as typeof env;
    } catch {
      throw new CborError(`${name} is not JSON or hex`);
    }
    if (!env.cborHex || !/Tx ConwayEra$/.test(env.type ?? '')) throw new CborError(`${name} is a text envelope of type "${env.type}", not a Conway transaction`);
    return fromHex(env.cborHex);
  }
  return fromHex(t);
}

export const txIdOf = (tx: Uint8Array): string => CSL.FixedTransaction.from_bytes(tx).transaction_hash().to_hex();

function vkeyWitnessesOf(b: Uint8Array, set: Item, source: string): KeyWitness[] {
  const list = set.major === 6 && set.arg === 258n ? set.children[0] : set;
  if (list?.major !== 4) throw new CborError(`${source}: the key witnesses are not a list`);
  return list.children.map((w, i) => {
    if (w.major !== 4 || w.children.length !== 2 || w.children.some((c) => c.major !== 2)) throw new CborError(`${source}: key witness ${i} is not [vkey, signature]`);
    const vkey = b.subarray(w.children[0].contentStart, w.children[0].end);
    const signature = b.subarray(w.children[1].contentStart, w.children[1].end);
    if (vkey.length !== 32 || signature.length !== 64) throw new CborError(`${source}: key witness ${i} has a ${vkey.length}-byte key and a ${signature.length}-byte signature`);
    return { vkey: Uint8Array.from(vkey), signature: Uint8Array.from(signature), source };
  });
}

/** Witness-set fields a signed registration carries besides key witnesses: redeemers (5) and PlutusV3 scripts (7). */
const SCRIPT_FIELDS = new Set([5n, 7n]);

export interface ReadWitnessOptions {
  /**
   * register: a signer may return the whole witness set, script and redeemer
   * included. Those fields are ignored (assemble keeps its own bytes); only
   * the key witnesses are read. split refuses them.
   */
  scripts?: boolean;
}

function fromWitnessSet(b: Uint8Array, set: Item, source: string, o: ReadWitnessOptions): KeyWitness[] {
  const out: KeyWitness[] = [];
  for (let i = 0; i < set.children.length; i += 2) {
    const k = set.children[i];
    if (k.major !== 0) throw new CborError(`${source}: the witness set has a key that is not a number`);
    if (k.arg === 0n) out.push(...vkeyWitnessesOf(b, set.children[i + 1], source));
    else if (o.scripts && SCRIPT_FIELDS.has(k.arg)) continue;
    else if (o.scripts) throw new CborError(`${source}: the witness set carries field ${k.arg}; a registration needs only key witnesses, its script and its redeemer`);
    else throw new CborError(`${source}: the witness set carries more than key witnesses (field ${k.arg}); a split needs only payment-key signatures`);
  }
  return out;
}

export type WitnessFile = { witnesses: KeyWitness[]; signedTxId?: string };

/**
 * Key witnesses from a file in any of the forms signers return:
 * a CIP-30 witness set (hex), a cardano-cli or cardano-hw-cli witness file
 * (text envelope, [0, [vkey, sig]]), a bare [vkey, sig], or a whole signed
 * transaction (hex or text envelope), whose transaction id is returned too.
 */
export function readWitnesses(text: string, source: string, o: ReadWitnessOptions = {}): WitnessFile {
  const t = text.trim();
  let bytes: Uint8Array;
  if (t.startsWith('{')) {
    let env: { type?: string; cborHex?: string };
    try {
      env = JSON.parse(t) as typeof env;
    } catch {
      throw new CborError(`${source} is not JSON or hex`);
    }
    if (!env.cborHex) throw new CborError(`${source} is a JSON file without cborHex`);
    bytes = fromHex(env.cborHex);
  } else {
    bytes = fromHex(t);
  }
  const root = decodeAll(bytes);
  if (root.major === 5) return { witnesses: fromWitnessSet(bytes, root, source, o) };
  if (root.major === 4 && root.children.length === 4 && root.children[0].major === 5) {
    const parts = txParts(bytes);
    const ws = decodeAll(parts.witnessSet);
    return { witnesses: fromWitnessSet(parts.witnessSet, ws, source, o), signedTxId: txIdOf(bytes) };
  }
  if (root.major === 4 && root.children.length === 2 && root.children[0].major === 0) {
    if (root.children[0].arg !== 0n) throw new CborError(`${source} is a bootstrap (Byron) witness; assemble needs Shelley key witnesses`);
    return { witnesses: vkeyWitnessesOf(bytes, { ...root, children: [root.children[1]] }, source) };
  }
  if (root.major === 4 && root.children.length === 2 && root.children[0].major === 2) {
    return { witnesses: vkeyWitnessesOf(bytes, { ...root, children: [root] }, source) };
  }
  throw new CborError(`${source} is not a witness set, a witness file or a signed transaction`);
}

export const keyHashOf = (vkey: Uint8Array): string => CSL.PublicKey.from_bytes(vkey).hash().to_hex();

export function verifies(w: KeyWitness, txId: string): boolean {
  try {
    return CSL.PublicKey.from_bytes(w.vkey).verify(fromHex(txId), CSL.Ed25519Signature.from_bytes(w.signature));
  } catch {
    return false;
  }
}

/** The witness-set entry 0: 258([[vkey, sig], …]), keys in byte order. */
function keyWitnessEntry(ws: KeyWitness[]): Uint8Array {
  const sorted = [...ws].sort((a, b) => Buffer.compare(Buffer.from(a.vkey), Buffer.from(b.vkey)));
  const items = sorted.map((w) => concat(Uint8Array.of(0x82), encodeHead(2, 32), w.vkey, encodeHead(2, 64), w.signature));
  return concat(Uint8Array.of(0x00), Uint8Array.of(0xd9, 0x01, 0x02), encodeHead(4, items.length), ...items);
}

/** The witness set {0: 258([[vkey, sig], …])}, keys in byte order. */
export function encodeWitnessSet(ws: KeyWitness[]): Uint8Array {
  return concat(Uint8Array.of(0xa1), keyWitnessEntry(ws));
}

/**
 * Adds key witnesses to a witness set that holds other things (register's
 * script and redeemer), keeping every existing entry byte for byte: the script
 * data hash in the body covers the redeemer bytes. Key 0 sorts first, so the
 * result stays canonical.
 */
export function addKeyWitnesses(witnessSet: Uint8Array, ws: KeyWitness[]): Uint8Array {
  const root = decodeAll(witnessSet);
  if (root.major !== 5) throw new CborError('the witness set is not a CBOR map');
  const entries: Uint8Array[] = [];
  for (let i = 0; i < root.children.length; i += 2) {
    const k = root.children[i];
    if (k.major === 0 && k.arg === 0n) throw new CborError('the witness set already holds key witnesses');
    entries.push(witnessSet.subarray(k.start, root.children[i + 1].end));
  }
  if (!ws.length) return Uint8Array.from(witnessSet);
  return concat(encodeHead(5, entries.length + 1), keyWitnessEntry(ws), ...entries);
}

/** Placeholder witnesses of the real size, for fee estimates. */
export const dummyWitnesses = (k: number): KeyWitness[] =>
  Array.from({ length: k }, (_, i) => ({ vkey: new Uint8Array(32).fill(i + 1), signature: new Uint8Array(64), source: 'size estimate' }));
