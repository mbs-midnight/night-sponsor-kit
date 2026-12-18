import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { describe, expect, it } from 'vitest';
import { concat, encodeHead, fromHex, toHex, txParts } from '../src/cardano/cbor.js';
import { readWitnesses } from '../src/cardano/witness.js';
import { runAssemble, summaryPathFor } from '../src/commands/assemble.js';
import { decideSplit } from '../src/split/facts.js';
import { summaryOf, textEnvelope } from '../src/split/summary.js';
import { baseAddressOf } from '../src/cardano/address.js';
import { mutateBody, net, newKey, planFor, syntheticFacts, utxo, type Key } from './split-helpers.js';

// Two payment keys sign (one UTXO each); the stake key never does.
const pay1 = newKey();
const pay2 = newKey();
const stake = newKey();
const facts = syntheticFacts(stake, [utxo(pay1, stake, 3_000_000n, 1_000_000_000n), utxo(pay2, stake, 60_000_000n)]);
const plan = planFor(facts, 4);
const d = decideSplit(facts, { plan, ttlHours: 24, allowBeforeActive: false });
if (d.kind !== 'built') throw new Error(`fixture split not built: ${JSON.stringify(d)}`);
const tx = d.built.tx;
const txId = d.result.split.txId;
const summary = summaryOf(facts, d.built, d.result.split, { plan, allowBeforeActive: false, now: new Date(facts.now * 1000) });

const vkeyWitness = (k: Key, id = txId): CSL.Vkeywitness => CSL.make_vkey_witness(CSL.TransactionHash.from_hex(id), k.priv);
/** What a CIP-30 wallet returns from signTx(tx, true): a witness set. */
function cip30(...ws: CSL.Vkeywitness[]): string {
  const set = CSL.TransactionWitnessSet.new();
  const v = CSL.Vkeywitnesses.new();
  for (const w of ws) v.add(w);
  set.set_vkeys(v);
  return set.to_hex();
}
/** What cardano-cli and cardano-hw-cli write: a TxWitness envelope with [0, [vkey, sig]]. */
const cliWitness = (w: CSL.Vkeywitness): string =>
  JSON.stringify({ type: 'TxWitness ConwayEra', description: 'Key Witness ShelleyEra', cborHex: `8200${w.to_hex()}` });
/** A custodian's signed transaction. */
function signedTx(body: Uint8Array, ...ws: CSL.Vkeywitness[]): string {
  const p = txParts(body);
  return toHex(concat(Uint8Array.of(0x84), p.body, fromHex(cip30(...ws)), Uint8Array.of(0xf5, 0xf6)));
}

async function run(files: Record<string, string>, txFile: string, witnesses: string[], opts: { out?: string; force?: boolean; summary?: string } = {}) {
  const written = new Map<string, string>();
  const out: string[] = [];
  const err: string[] = [];
  const all: Record<string, string> = { 'split.summary.json': JSON.stringify(summary), 'split.cbor.hex': toHex(tx), 'split.tx.json': textEnvelope('Unwitnessed Tx ConwayEra', tx), ...files };
  const code = await runAssemble(txFile, witnesses, opts, {
    readFile: (p) => {
      const name = p.split('/').pop()!;
      if (!(name in all)) throw new Error('ENOENT');
      return all[name];
    },
    writeFile: (p, t) => written.set(p.split('/').pop()!, t),
    fileExists: () => false,
    log: (l) => out.push(l),
    error: (l) => err.push(l),
  });
  return { code, written, out: out.join('\n'), err: err.join('\n') };
}

describe('assemble', () => {
  it('finds the summary next to the transaction', async () => {
    expect(summaryPathFor('/x/split.cbor.hex')).toBe('/x/split.summary.json');
    expect(summaryPathFor('mine.tx.json')).toBe('mine.summary.json');
  });

  it('needs both payment keys: the split has two signers', async () => {
    expect(d.result.split.signers).toEqual([pay1.hash, pay2.hash].sort());
  });

  for (const [form, make] of [
    ['CIP-30 witness sets', () => ({ 'w1.hex': cip30(vkeyWitness(pay1)), 'w2.hex': cip30(vkeyWitness(pay2)) })],
    ['cardano-cli / cardano-hw-cli witness files', () => ({ 'w1.hex': cliWitness(vkeyWitness(pay1)), 'w2.hex': cliWitness(vkeyWitness(pay2)) })],
    ['a custodian\'s signed transaction plus a witness set', () => ({ 'w1.hex': signedTx(tx, vkeyWitness(pay1)), 'w2.hex': cip30(vkeyWitness(pay2)) })],
  ] as const) {
    it(`right witnesses (${form}) → a signed transaction with the same id`, async () => {
      for (const txFile of ['split.cbor.hex', 'split.tx.json']) {
        const r = await run(make(), txFile, ['w1.hex', 'w2.hex']);
        expect(r.err).toBe('');
        expect(r.code).toBe(0);
        const signed = fromHex(r.written.get('signed.cbor.hex')!);
        const parsed = CSL.Transaction.from_bytes(signed);
        expect(CSL.FixedTransaction.from_bytes(signed).transaction_hash().to_hex()).toBe(txId);
        expect(toHex(txParts(signed).body)).toBe(toHex(txParts(tx).body));
        expect(parsed.witness_set().vkeys()?.len()).toBe(2);
        expect(BigInt(parsed.body().fee().to_str())).toBe(44n * BigInt(signed.length) + 155_381n);
        expect(JSON.parse(r.written.get('signed.tx.json')!).type).toBe('Witnessed Tx ConwayEra');
        expect(r.out).toContain(`ASSEMBLED ${txId}`);
        expect(r.out).toContain('Nothing was submitted.');
      }
    });
  }

  it('one file with both witnesses works too, and a duplicate is merged', async () => {
    const r = await run({ 'both.hex': cip30(vkeyWitness(pay1), vkeyWitness(pay2)), 'again.hex': cip30(vkeyWitness(pay1)) }, 'split.cbor.hex', ['both.hex', 'again.hex']);
    expect(r.code).toBe(0);
  });

  it('refuses a witness for another body', async () => {
    const other = mutateBody(tx, (b) => { b.fee += 1n; });
    const otherId = CSL.FixedTransaction.from_bytes(other).transaction_hash().to_hex();
    const r = await run({ 'w1.hex': cip30(vkeyWitness(pay1, otherId)), 'w2.hex': cip30(vkeyWitness(pay2)) }, 'split.cbor.hex', ['w1.hex', 'w2.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/does not sign transaction .*: it is for another transaction, or the signature is bad/);
    expect(r.written.size).toBe(0);
    const signedOther = await run({ 'w1.hex': signedTx(other, vkeyWitness(pay1, otherId)) }, 'split.cbor.hex', ['w1.hex']);
    expect(signedOther.code).toBe(2);
    expect(signedOther.err).toMatch(/signed transaction with id .* it was signed for another body/);
  });

  it('refuses a bad signature', async () => {
    const w = vkeyWitness(pay1);
    const sig = Buffer.from(w.signature().to_bytes());
    sig[10] ^= 0xff;
    const bad = toHex(concat(Uint8Array.of(0xa1, 0x00, 0x81, 0x82), encodeHead(2, 32), w.vkey().public_key().as_bytes(), encodeHead(2, 64), sig));
    const r = await run({ 'w1.hex': bad, 'w2.hex': cip30(vkeyWitness(pay2)) }, 'split.cbor.hex', ['w1.hex', 'w2.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(new RegExp(`witness for key ${pay1.hash} .* does not sign`));
  });

  it('refuses when a payment key is missing, and names it and its input', async () => {
    const r = await run({ 'w1.hex': cip30(vkeyWitness(pay1)) }, 'split.cbor.hex', ['w1.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(new RegExp(`missing the signature of payment key\\(s\\) ${pay2.hash}, which spend\\(s\\) .*#0 at addr_test1`));
    expect(r.written.size).toBe(0);
  });

  it('refuses a changed body (its id is not the summary\'s), even with valid witnesses for it', async () => {
    const changed = mutateBody(tx, (b) => { b.fee += 1n; });
    const id = CSL.FixedTransaction.from_bytes(changed).transaction_hash().to_hex();
    const r = await run({ 'evil.cbor.hex': toHex(changed), 'w1.hex': cip30(vkeyWitness(pay1, id)), 'w2.hex': cip30(vkeyWitness(pay2, id)) }, 'evil.cbor.hex', ['w1.hex', 'w2.hex'], { summary: 'split.summary.json' });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/is not the transaction the summary describes/);
  });

  it('refuses a body and summary edited together to pay a foreign key: the invariants run again', async () => {
    const foreign = newKey();
    const changed = mutateBody(tx, (b) => {
      b.outputs[0] = CSL.TransactionOutput.new(CSL.Address.from_bech32(baseAddressOf(net, foreign.hash, stake.hash)), b.outputs[0].amount());
    });
    const id = CSL.FixedTransaction.from_bytes(changed).transaction_hash().to_hex();
    const edited = { ...summary, txId: id };
    const r = await run({ 'evil.cbor.hex': toHex(changed), 'evil.summary.json': JSON.stringify(edited), 'w1.hex': cip30(vkeyWitness(pay1, id), vkeyWitness(pay2, id)) }, 'evil.cbor.hex', ['w1.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/fails split's checks:[\s\S]*output 0 pays .* whose payment key signs none of the inputs/);
    expect(r.written.size).toBe(0);
  });

  it('leaves out a valid witness for a key the split does not need, with a note', async () => {
    const r = await run({ 'w.hex': cip30(vkeyWitness(pay1), vkeyWitness(pay2), vkeyWitness(stake)) }, 'split.cbor.hex', ['w.hex']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(new RegExp(`NOTE: left out the witness for key ${stake.hash}`));
    expect(CSL.Transaction.from_bytes(fromHex(r.written.get('signed.cbor.hex')!)).witness_set().vkeys()?.len()).toBe(2);
  });

  it('refuses witness sets with scripts and Byron witnesses, and needs the summary', async () => {
    expect(() => readWitnesses('a10180', 'x')).toThrow(/more than key witnesses/);
    expect(() => readWitnesses(`8201${'80'}`, 'x')).toThrow(/bootstrap/);
    const r = await run({ 'w1.hex': cip30(vkeyWitness(pay1)) }, 'lonely.cbor.hex', ['w1.hex']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/assemble needs the summary split or register wrote/);
  });
});
