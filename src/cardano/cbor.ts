// A small CBOR reader: enough to slice a transaction into its parts without
// re-encoding them (so a body keeps its bytes and its id), and to check the
// canonical form CIP-21 asks of a transaction a hardware wallet signs.

export interface Item {
  major: number;
  start: number;
  end: number;
  /** Start of the content after the head (for byte and text strings, the bytes). */
  contentStart: number;
  /** The head's argument: a length, a count, a tag, or an unsigned value. */
  arg: bigint;
  indefinite: boolean;
  /** True when the head used more bytes than its argument needs. */
  nonMinimal: boolean;
  children: Item[];
}

export class CborError extends Error {}

function head(b: Uint8Array, at: number): { info: number; arg: bigint; next: number; nonMinimal: boolean; indefinite: boolean } {
  if (at >= b.length) throw new CborError('CBOR ends early');
  const info = b[at] & 0x1f;
  if (info < 24) return { info, arg: BigInt(info), next: at + 1, nonMinimal: false, indefinite: false };
  if (info === 31) return { info, arg: 0n, next: at + 1, nonMinimal: false, indefinite: true };
  if (info > 27) throw new CborError(`reserved CBOR head 0x${b[at].toString(16)}`);
  const len = 1 << (info - 24);
  if (at + 1 + len > b.length) throw new CborError('CBOR ends early');
  let arg = 0n;
  for (let i = 0; i < len; i++) arg = (arg << 8n) | BigInt(b[at + 1 + i]);
  const min = info === 24 ? 24n : info === 25 ? 0x100n : info === 26 ? 0x10000n : 0x100000000n;
  return { info, arg, next: at + 1 + len, nonMinimal: arg < min, indefinite: false };
}

/** Decode one item at `at`, with its children. */
export function decode(b: Uint8Array, at = 0, depth = 0): Item {
  if (depth > 64) throw new CborError('CBOR nested too deeply');
  const major = b[at] >> 5;
  const h = head(b, at);
  const item: Item = { major, start: at, end: 0, contentStart: h.next, arg: h.arg, indefinite: h.indefinite, nonMinimal: h.nonMinimal, children: [] };
  let p = h.next;
  const until = (count: number | undefined): void => {
    for (let i = 0; count === undefined || i < count; i++) {
      if (count === undefined && b[p] === 0xff) {
        p++;
        return;
      }
      const c = decode(b, p, depth + 1);
      item.children.push(c);
      p = c.end;
    }
  };
  switch (major) {
    case 0:
    case 1:
      if (h.indefinite) throw new CborError('indefinite integer');
      break;
    case 2:
    case 3:
      if (h.indefinite) until(undefined);
      else {
        p += Number(h.arg);
        if (p > b.length) throw new CborError('CBOR ends early');
      }
      break;
    case 4:
      until(h.indefinite ? undefined : Number(h.arg));
      break;
    case 5:
      until(h.indefinite ? undefined : 2 * Number(h.arg));
      break;
    case 6:
      until(1);
      break;
    case 7:
      if (h.indefinite) throw new CborError('unexpected CBOR break');
      break;
  }
  item.end = p;
  return item;
}

/** Decode a whole buffer as one item; trailing bytes are an error. */
export function decodeAll(b: Uint8Array): Item {
  const item = decode(b, 0);
  if (item.end !== b.length) throw new CborError(`${b.length - item.end} bytes after the CBOR item`);
  return item;
}

export const slice = (b: Uint8Array, item: Item): Uint8Array => b.subarray(item.start, item.end);

/** Byte compare, shorter first (RFC 7049 §3.9 canonical key order). */
function canonicalCompare(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * Where the encoding is not canonical in the sense CIP-21 uses (RFC 7049
 * §3.9): minimal heads, definite lengths, map keys sorted and unique.
 */
export function canonicalIssues(b: Uint8Array, item: Item = decodeAll(b), path = '$'): string[] {
  const issues: string[] = [];
  if (item.nonMinimal) issues.push(`${path}: the head is longer than its value needs`);
  if (item.indefinite) issues.push(`${path}: indefinite length`);
  if (item.major === 5) {
    for (let i = 2; i < item.children.length; i += 2) {
      const c = canonicalCompare(slice(b, item.children[i - 2]), slice(b, item.children[i]));
      if (c === 0) issues.push(`${path}: a map key appears twice`);
      else if (c > 0) issues.push(`${path}: map keys are not in canonical order`);
    }
  }
  item.children.forEach((c, i) => issues.push(...canonicalIssues(b, c, `${path}/${item.major === 5 ? (i % 2 ? `v${i >> 1}` : `k${i >> 1}`) : i}`)));
  return issues;
}

/** The four parts of a transaction, as the bytes it carries. */
export interface TxParts {
  body: Uint8Array;
  witnessSet: Uint8Array;
  isValid: boolean;
  /** The auxiliary data, or undefined when it is null. */
  auxiliary: Uint8Array | undefined;
}

export function txParts(tx: Uint8Array): TxParts {
  const root = decodeAll(tx);
  if (root.major !== 4 || root.children.length !== 4) throw new CborError('not a transaction: expected a CBOR array of 4 (body, witnesses, valid, auxiliary data)');
  const [body, wits, valid, aux] = root.children;
  if (body.major !== 5) throw new CborError('the transaction body is not a CBOR map');
  if (wits.major !== 5) throw new CborError('the witness set is not a CBOR map');
  if (valid.major !== 7 || (tx[valid.start] !== 0xf5 && tx[valid.start] !== 0xf4)) throw new CborError('the validity flag is not true or false');
  const isNull = aux.major === 7 && tx[aux.start] === 0xf6;
  return { body: slice(tx, body), witnessSet: slice(tx, wits), isValid: tx[valid.start] === 0xf5, auxiliary: isNull ? undefined : slice(tx, aux) };
}

// ---- Encoding (only what assemble writes) -----------------------------------

export function encodeHead(major: number, n: number | bigint): Uint8Array {
  const v = BigInt(n);
  const m = major << 5;
  if (v < 24n) return Uint8Array.of(m | Number(v));
  if (v < 0x100n) return Uint8Array.of(m | 24, Number(v));
  if (v < 0x10000n) return Uint8Array.of(m | 25, Number(v >> 8n), Number(v & 0xffn));
  if (v < 0x100000000n) return Uint8Array.of(m | 26, ...[24n, 16n, 8n, 0n].map((s) => Number((v >> s) & 0xffn)));
  return Uint8Array.of(m | 27, ...[56n, 48n, 40n, 32n, 24n, 16n, 8n, 0n].map((s) => Number((v >> s) & 0xffn)));
}

export const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(Buffer.concat(parts));

/** A full transaction from its parts, keeping each part's bytes as given. */
export function txFromParts(p: TxParts): Uint8Array {
  return concat(Uint8Array.of(0x84), p.body, p.witnessSet, Uint8Array.of(p.isValid ? 0xf5 : 0xf4), p.auxiliary ?? Uint8Array.of(0xf6));
}

export const fromHex = (h: string): Uint8Array => {
  const s = h.trim().toLowerCase();
  if (!/^([0-9a-f]{2})*$/.test(s)) throw new CborError('not hex');
  return Uint8Array.from(Buffer.from(s, 'hex'));
};
export const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
