// assemble for a registration: key witnesses merged into a witness set that
// holds the script and redeemer, the stake witness required, the online
// re-check, and the offline re-run of register's invariants.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { describe, expect, it } from 'vitest';
import { baseAddressOf } from '../src/cardano/address.js';
import { concat, fromHex, toHex, txParts } from '../src/cardano/cbor.js';
import type { StakeUtxo } from '../src/cardano/invariants.js';
import { paramsFrom, type CardanoParams, type EpochParams, type PlutusParams, type Tip } from '../src/cardano/koios.js';
import { witnessEntry } from '../src/cardano/plutus.js';
import type { CnightUtxo, Registration } from '../src/cardano/registrations.js';
import { runAssemble } from '../src/commands/assemble.js';
import { RemoteError } from '../src/http.js';
import { NETWORKS } from '../src/networks.js';
import { decideRegister, type RegisterFacts } from '../src/register/facts.js';
import { registerSummaryOf } from '../src/register/summary.js';
import { textEnvelope } from '../src/split/summary.js';
import { FIXTURES } from './helpers.js';
import { newKey, type Key } from './split-helpers.js';

const net = NETWORKS.preprod;
const rec = JSON.parse(readFileSync(join(FIXTURES, 'register', 'preprod-epoch-params.json'), 'utf8')) as { tip: Tip; epochParams: EpochParams };
const PARAMS = paramsFrom(rec.tip, rec.epochParams, 'recorded') as CardanoParams & { plutus: PlutusParams };
const NOW = new Date(rec.tip.block_time * 1000);
const DUST = `73${'44'.repeat(32)}`;

const pay = newKey();
const stake = newKey();
const stranger = newKey();
const utxo: StakeUtxo = { tx: 'c1'.repeat(32), ix: 0, address: baseAddressOf(net, pay.hash, stake.hash), lovelace: 10_000_000n, assets: [], time: 1_797_000_000, referenceScript: false };
const facts: RegisterFacts = { net: 'preprod', now: rec.tip.block_time, stake: 'stake_test1-synthetic', credential: stake.hash, dustKey: DUST, live: [], history: [], sharedWith: [], utxos: [utxo], params: PARAMS };
const d = await decideRegister(facts, { ttlHours: 24, rotate: true }, async () => [{ purpose: 'mint', index: 0, mem: 80_108n, steps: 28_929_016n }]);
if (d.kind !== 'built') throw new Error('fixture registration not built');
const tx = d.built.tx;
const txId = d.result.register.txId;
const summary = registerSummaryOf(facts, d.built, d.result.register, d.evaluated, { now: NOW, rotate: true });

const vkey = (k: Key, id = txId): CSL.Vkeywitness => CSL.make_vkey_witness(CSL.TransactionHash.from_hex(id), k.priv);
function cip30(...ws: CSL.Vkeywitness[]): string {
  const set = CSL.TransactionWitnessSet.new();
  const v = CSL.Vkeywitnesses.new();
  for (const w of ws) v.add(w);
  set.set_vkeys(v);
  return set.to_hex();
}
const cli = (w: CSL.Vkeywitness): string => JSON.stringify({ type: 'TxWitness ConwayEra', description: 'Key Witness ShelleyEra', cborHex: `8200${w.to_hex()}` });

interface RunOpts { offline?: boolean; allowSimulated?: boolean; now?: Date; live?: Registration[] | Error; summary?: object; cnight?: CnightUtxo[] | Error }
async function run(files: Record<string, string>, txFile: string, witnesses: string[], o: RunOpts = {}) {
  const written = new Map<string, string>();
  const out: string[] = [];
  const err: string[] = [];
  let liveCalls = 0;
  let cnightCalls = 0;
  const all: Record<string, string> = {
    'register.summary.json': JSON.stringify(o.summary ?? summary),
    'register.cbor.hex': toHex(tx),
    'register.tx.json': textEnvelope('Unwitnessed Tx ConwayEra', tx),
    ...files,
  };
  const code = await runAssemble(txFile, witnesses, { offline: o.offline, allowSimulated: o.allowSimulated }, {
    readFile: (p) => {
      const name = p.split('/').pop()!;
      if (!(name in all)) throw new Error('ENOENT');
      return all[name];
    },
    writeFile: (p, t) => written.set(p.split('/').pop()!, t),
    fileExists: () => false,
    log: (l) => out.push(l),
    error: (l) => err.push(l),
    now: () => o.now ?? NOW,
    live: async (n, credential) => {
      liveCalls++;
      expect(n.key).toBe('preprod');
      expect(credential).toBe(stake.hash);
      if (o.live instanceof Error) throw o.live;
      return o.live ?? [];
    },
    cnight: async (n, stakeAddr) => {
      cnightCalls++;
      expect(n.key).toBe('preprod');
      expect(stakeAddr).toBe((o.summary as { stake?: string } | undefined)?.stake ?? summary.stake);
      if (o.cnight instanceof Error) throw o.cnight;
      return o.cnight ?? [];
    },
  });
  return { code, written, out: out.join('\n'), err: err.join('\n'), liveCalls, cnightCalls };
}

function expectSigned(hex: string): void {
  const signed = fromHex(hex);
  const t = CSL.FixedTransaction.from_bytes(signed);
  expect(t.transaction_hash().to_hex()).toBe(txId);
  const parts = txParts(signed);
  const unsigned = txParts(tx);
  expect(toHex(parts.body)).toBe(toHex(unsigned.body));
  // Witness set: {0: vkeys, 5: redeemers, 7: script}, 5 and 7 byte for byte as register wrote them.
  const ws = CSL.TransactionWitnessSet.from_bytes(parts.witnessSet);
  const keys = Array.from({ length: ws.vkeys()!.len() }, (_, i) => ws.vkeys()!.get(i).vkey().public_key().hash().to_hex()).sort();
  expect(keys).toEqual([pay.hash, stake.hash].sort());
  for (const k of [5, 7]) expect(toHex(witnessEntry(parts.witnessSet, k)!)).toBe(toHex(witnessEntry(unsigned.witnessSet, k)!));
  expect(parts.witnessSet[0]).toBe(0xa3);
  expect(signed.length).toBe(summary.signedBytes);
}

describe('assemble a registration', () => {
  for (const [form, files, list] of [
    ['one CIP-30 witness set with both keys', { 'w.hex': cip30(vkey(pay), vkey(stake)) }, ['w.hex']],
    ['two cardano-cli witness files', { 'payment.witness': cli(vkey(pay)), 'stake.witness': cli(vkey(stake)) }, ['payment.witness', 'stake.witness']],
  ] as const) {
    it(`${form} → the same id, script and redeemer kept, after the online check`, async () => {
      for (const txFile of ['register.cbor.hex', 'register.tx.json']) {
        const r = await run(files, txFile, [...list]);
        expect(r.err).toBe('');
        expect(r.code).toBe(0);
        expect(r.liveCalls).toBe(1);
        expectSigned(r.written.get('signed.cbor.hex')!);
        expect(JSON.parse(r.written.get('signed.tx.json')!).type).toBe('Witnessed Tx ConwayEra');
        expect(r.out).toMatch(/1 payment-key and 1 stake-key signature/);
        expect(r.out).toMatch(/still has no live registration/);
        expect(r.out).toMatch(/Nothing was submitted/);
      }
    });
  }

  it("accepts a wallet's whole signed transaction (script and redeemer included) and keeps its own bytes", async () => {
    const p = txParts(tx);
    const ws = CSL.TransactionWitnessSet.from_bytes(p.witnessSet);
    const v = CSL.Vkeywitnesses.new();
    v.add(vkey(pay));
    v.add(vkey(stake));
    ws.set_vkeys(v);
    const whole = toHex(concat(Uint8Array.of(0x84), p.body, ws.to_bytes(), Uint8Array.of(0xf5, 0xf6)));
    const r = await run({ 'signed-by-wallet.hex': whole }, 'register.cbor.hex', ['signed-by-wallet.hex']);
    expect(r.err).toBe('');
    expectSigned(r.written.get('signed.cbor.hex')!);
  });

  it('refuses without the stake key witness, and names it', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay)) }, 'register.cbor.hex', ['w.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(new RegExp(`missing the signature of the stake key ${stake.hash}`));
    expect(r.written.size).toBe(0);
    expect(r.liveCalls).toBe(0);
  });

  it('refuses without the payment key witness, and names its input', async () => {
    const r = await run({ 'w.hex': cip30(vkey(stake)) }, 'register.cbor.hex', ['w.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(new RegExp(`payment key\\(s\\) ${pay.hash}, which spend\\(s\\) ${utxo.tx}#0`));
    expect(r.written.size).toBe(0);
  });

  it('refuses a witness for another transaction', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake, 'ab'.repeat(32))) }, 'register.cbor.hex', ['w.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/does not sign transaction/);
  });

  it('leaves out a witness the registration does not need, with a note', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake), vkey(stranger)) }, 'register.cbor.hex', ['w.hex']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(new RegExp(`NOTE: left out the witness for key ${stranger.hash}`));
    expectSigned(r.written.get('signed.cbor.hex')!);
  });

  it('refuses when the key got a live registration after register ran: nothing is written', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { live: [{ tx: 'dd'.repeat(32), ix: 0, time: rec.tip.block_time + 60, dust: DUST }] });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/now has a live registration .* would make a duplicate/);
    expect(r.written.size).toBe(0);
  });

  it('refuses when this very registration is already on chain', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { live: [{ tx: txId, ix: 0, time: rec.tip.block_time + 60, dust: DUST }] });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/already on chain\. Do not submit it again/);
  });

  it('cannot run when Koios cannot be read, and points to --offline', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { live: new RemoteError('koios could not be reached') });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/koios could not be reached\. .* pass --offline/);
    expect(r.written.size).toBe(0);
  });

  it('--offline skips the read and warns', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { offline: true });
    expect(r.code).toBe(0);
    expect(r.liveCalls).toBe(0);
    expect(r.out).toMatch(/WARNING: --offline: did not check Cardano preprod/);
    expectSigned(r.written.get('signed.cbor.hex')!);
  });

  it('refuses an expired transaction', async () => {
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { now: new Date(Date.parse(summary.ttl.time) + 1000) });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/expired/);
  });

  it('refuses a simulated build unless the hidden dry-run flag is given', async () => {
    const sim = { ...summary, simulated: 'input x does not exist' };
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { summary: sim });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/SIMULATED build/);
    const dry = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { summary: sim, allowSimulated: true });
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/SIMULATED: .* never submit it/);
  });

  it("re-runs register's invariants against the summary: an edited summary fails them", async () => {
    // Another DUST key in the summary: the datum no longer matches.
    const r1 = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { summary: { ...summary, dustKey: `73${'55'.repeat(32)}` } });
    expect(r1.code).toBe(2);
    expect(r1.err).toMatch(/fails register's checks[\s\S]*datum/);
    // A recorded input worth more: ADA no longer balances.
    const r2 = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { summary: { ...summary, inputs: [{ ...summary.inputs[0], lovelace: '20000000' }] } });
    expect(r2.code).toBe(2);
    expect(r2.err).toMatch(/ADA in/);
    expect(r1.liveCalls + r2.liveCalls).toBe(0);
  });

  it('refuses a transaction that is not the one the summary describes', async () => {
    const other = await decideRegister({ ...facts, dustKey: `73${'55'.repeat(32)}` }, { ttlHours: 24, rotate: true }, async () => [{ purpose: 'mint', index: 0, mem: 80_108n, steps: 28_929_016n }]);
    if (other.kind !== 'built') throw new Error('not built');
    const r = await run({ 'register.cbor.hex': toHex(other.built.tx), 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/is not the transaction the summary describes/);
    expect(r.written.size).toBe(0);
  });
});

describe('assemble a rotating registration (decision 1)', () => {
  const pay2 = newKey();
  const cnightAt2: StakeUtxo = { tx: 'c2'.repeat(32), ix: 1, address: baseAddressOf(net, pay2.hash, stake.hash), lovelace: 1_500_000n, assets: [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: 250_000_000n }], time: 1_797_000_000, referenceScript: false };
  const rf: RegisterFacts = { ...facts, utxos: [utxo, cnightAt2] };

  it('needs the payment key that spends the cNIGHT too, and re-checks the rotation from the summary', async () => {
    const rd = await decideRegister(rf, { ttlHours: 24, rotate: true }, async () => [{ purpose: 'mint', index: 0, mem: 80_108n, steps: 28_929_016n }]);
    if (rd.kind !== 'built') throw new Error('not built');
    const rid = rd.result.register.txId;
    const rs = registerSummaryOf(rf, rd.built, rd.result.register, rd.evaluated, { now: NOW, rotate: true });
    expect(rs.rotated).toEqual([`${cnightAt2.tx}#1`]);
    expect(rs.outputs).toHaveLength(3);
    const files = { 'register.cbor.hex': toHex(rd.built.tx) };
    const missing = await run({ ...files, 'w.hex': cip30(vkey(pay, rid), vkey(stake, rid)) }, 'register.cbor.hex', ['w.hex'], { summary: rs });
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(new RegExp(`payment key\\(s\\) ${pay2.hash}`));
    const ok = await run({ ...files, 'w.hex': cip30(vkey(pay, rid), vkey(pay2, rid), vkey(stake, rid)) }, 'register.cbor.hex', ['w.hex'], { summary: rs });
    expect(ok.err).toBe('');
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/2 payment-key and 1 stake-key signature/);
    // The summary edited to say --no-rotate: the rotated transaction fails that check.
    const edited = await run({ ...files, 'w.hex': cip30(vkey(pay, rid), vkey(pay2, rid), vkey(stake, rid)) }, 'register.cbor.hex', ['w.hex'], { summary: { ...rs, rotate: false } });
    expect(edited.code).toBe(2);
    expect(edited.err).toMatch(/built with --no-rotate/);
  });

  it('a summary written before rotation existed (no rotate field) is checked as not rotating, and reads no cNIGHT', async () => {
    const { rotate: _r, rotated: _x, ...old } = summary;
    const r = await run({ 'w.hex': cip30(vkey(pay), vkey(stake)) }, 'register.cbor.hex', ['w.hex'], { summary: old });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(r.cnightCalls).toBe(0);
  });

  describe('the online re-check: cNIGHT received after register ran', () => {
    const build = async () => {
      const rd = await decideRegister(rf, { ttlHours: 24, rotate: true }, async () => [{ purpose: 'mint', index: 0, mem: 80_108n, steps: 28_929_016n }]);
      if (rd.kind !== 'built') throw new Error('not built');
      const rid = rd.result.register.txId;
      const rs = registerSummaryOf(rf, rd.built, rd.result.register, rd.evaluated, { now: NOW, rotate: true });
      const files = { 'register.cbor.hex': toHex(rd.built.tx), 'w.hex': cip30(vkey(pay, rid), vkey(pay2, rid), vkey(stake, rid)) };
      return { rs, files };
    };
    const held = (ref: string, star: bigint): CnightUtxo => ({ ref, address: cnightAt2.address, time: 1_797_000_000, star, otherNameStar: 0n });

    it('passes when every cNIGHT UTXO the key holds is re-created, and says so', async () => {
      const { rs, files } = await build();
      const r = await run(files, 'register.cbor.hex', ['w.hex'], { summary: rs, cnight: [held(`${cnightAt2.tx}#1`, 250_000_000n)] });
      expect(r.err).toBe('');
      expect(r.code).toBe(0);
      expect(r.cnightCalls).toBe(1);
      expect(r.out).toMatch(/every cNIGHT UTXO it holds is re-created by this registration/);
    });

    it('refuses a cNIGHT UTXO the registration does not re-create, says to run register again, and writes nothing', async () => {
      const { rs, files } = await build();
      const late = held(`${'d4'.repeat(32)}#0`, 40_000_000n);
      const r = await run(files, 'register.cbor.hex', ['w.hex'], { summary: rs, cnight: [held(`${cnightAt2.tx}#1`, 250_000_000n), late] });
      expect(r.code).toBe(2);
      expect(r.err).toMatch(new RegExp(`1 cNIGHT UTXO\\(s\\) this registration does not re-create \\(${late.ref}, 40 NIGHT\\)`));
      expect(r.err).toMatch(/Run `night-sponsor-kit register` again/);
      expect(r.written.size).toBe(0);
    });

    it('ignores tokens under the cNIGHT policy with another asset name (Midnight does not count them)', async () => {
      const { rs, files } = await build();
      const r = await run(files, 'register.cbor.hex', ['w.hex'], { summary: rs, cnight: [held(`${cnightAt2.tx}#1`, 250_000_000n), { ...held(`${'d5'.repeat(32)}#0`, 0n), otherNameStar: 5n }] });
      expect(r.code).toBe(0);
    });

    it('cannot run when the cNIGHT read fails, and points to --offline', async () => {
      const { rs, files } = await build();
      const r = await run(files, 'register.cbor.hex', ['w.hex'], { summary: rs, cnight: new RemoteError('koios could not be reached') });
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/no cNIGHT the registration does not re-create.*--offline/s);
    });
  });
});
