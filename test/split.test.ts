import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { describe, expect, it } from 'vitest';
import { baseAddressOf, baseKeyParts, bech32Encode } from '../src/cardano/address.js';
import { canonicalIssues, concat, decodeAll, fromHex, toHex, txParts } from '../src/cardano/cbor.js';
import { checkSplit, minFeeSigned, refOf } from '../src/cardano/invariants.js';
import { buildSplit, destinationProblem, SplitRefused, starOf } from '../src/cardano/split-tx.js';
import { decideSplit } from '../src/split/facts.js';
import { summaryOf, summaryText, summaryUtxos, textEnvelope } from '../src/split/summary.js';
import {
  contextFor, mutateBody, net, newKey, outputTo, planFor, redirect, revalue, splitFixture, syntheticFacts, totalStar, utxo,
} from './split-helpers.js';

const OPTS = { ttlHours: 24, allowBeforeActive: false };
const built = (d: ReturnType<typeof decideSplit>) => {
  if (d.kind !== 'built') throw new Error(`expected a built split, got ${d.kind}: ${d.kind === 'refused' ? d.reason : d.kind === 'invariant-failed' ? d.result.failures.join('; ') : ''}`);
  return d;
};

describe('split: building from recorded Preview facts', () => {
  const facts = splitFixture('with-ada-only-inputs');
  const d = built(decideSplit(facts, { ...OPTS, layout: planFor(facts, 10) }));
  const tx = d.built.tx;
  const s = d.result.split;

  it('makes N equal cNIGHT outputs and one change output, all to the largest cNIGHT input\'s address', () => {
    expect(s.outputs).toHaveLength(11);
    const carriers = s.outputs.filter((o) => o.star > 0n);
    expect(carriers).toHaveLength(10);
    const sizes = carriers.map((o) => o.star);
    expect(sizes.reduce((a, b) => a + b, 0n)).toBe(totalStar(facts));
    expect(Number(sizes[0] - sizes[sizes.length - 1])).toBeLessThanOrEqual(1);
    const largest = facts.utxos.filter((u) => starOf(net, u) > 0n).sort((a, b) => Number(starOf(net, b) - starOf(net, a)))[0];
    expect(new Set(s.outputs.map((o) => o.address))).toEqual(new Set([largest.address]));
    expect(s.outputs[10].star).toBe(0n);
  });

  it('spends every cNIGHT UTXO, then ADA-only UTXOs largest first, only as many as needed', () => {
    const cnight = facts.utxos.filter((u) => starOf(net, u) > 0n).map(refOf);
    const used = s.inputs.map(refOf);
    for (const r of cnight) expect(used).toContain(r);
    const adaOnly = facts.utxos.filter((u) => !u.assets.length).sort((a, b) => Number(b.lovelace - a.lovelace));
    const usedAda = s.inputs.filter((u) => !u.assets.length);
    expect(usedAda.length).toBeGreaterThan(0);
    expect(usedAda.length).toBeLessThan(adaOnly.length);
    expect(new Set(usedAda.map(refOf))).toEqual(new Set(adaOnly.slice(0, usedAda.length).map(refOf)));
  });

  it('passes every invariant, with the fee at the minimum for the signed size', () => {
    expect(d.result.failures).toEqual([]);
    expect(s.fee).toBe(minFeeSigned(tx.length, s.signers.length, facts.params).fee);
    expect(s.signers).toEqual([...new Set(s.inputs.map((u) => (baseKeyParts(u.address) as { payment: string }).payment))].sort());
  });

  it('is canonical CBOR (CIP-21) with sorted inputs, an empty witness set and a TTL 24 h after the tip', () => {
    expect(canonicalIssues(tx)).toEqual([]);
    const p = txParts(tx);
    expect(toHex(p.witnessSet)).toBe('a0');
    expect(p.auxiliary).toBeUndefined();
    const refs = s.inputs.map((u) => [u.tx, u.ix] as const);
    expect(refs).toEqual([...refs].sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]));
    expect(s.ttl).toBe(facts.params.tipSlot + 24 * 3600);
  });

  it('round-trips to the summary, and the text envelope is what cardano-cli reads', () => {
    const sum = summaryOf(facts, d.built, s, { allowBeforeActive: false, now: new Date(facts.now * 1000) });
    expect(sum.txId).toBe(CSL.FixedTransaction.from_bytes(tx).transaction_hash().to_hex());
    const body = CSL.Transaction.from_bytes(tx).body();
    expect(sum.outputs.map((o) => o.lovelace)).toEqual(Array.from({ length: body.outputs().len() }, (_, i) => body.outputs().get(i).amount().coin().to_str()));
    expect(sum.inputs.map((i) => i.ref)).toEqual(Array.from({ length: body.inputs().len() }, (_, i) => `${body.inputs().get(i).transaction_id().to_hex()}#${body.inputs().get(i).index()}`));
    expect(sum.fee).toBe(body.fee().to_str());
    // assemble re-checks from the summary alone.
    expect(checkSplit(tx, { ...contextFor(facts, 10), utxos: new Map(summaryUtxos(sum).map((u) => [refOf(u), u])) }).failures).toEqual([]);
    const env = JSON.parse(textEnvelope('Unwitnessed Tx ConwayEra', tx)) as { type: string; description: string; cborHex: string };
    expect(env).toEqual({ type: 'Unwitnessed Tx ConwayEra', description: 'Ledger Cddl Format', cborHex: toHex(tx) });
    const text = summaryText(sum, { prefix: 'split', cbor: 'split.cbor.hex', envelope: 'split.tx.json' }).join('\n');
    expect(text).toContain(sum.txId);
    expect(text).toContain('Do not register again.');
    expect(text).toContain('--testnet-magic 2');
    expect(text).toMatch(/cardano-hw-cli transaction witness/);
  });

  it('spreads a surplus over the outputs and says so', () => {
    const plan = planFor(facts, 10, totalStar(facts) / 2n);
    const b = built(decideSplit(facts, { ...OPTS, layout: plan }));
    expect(b.built.surplusStar).toBe(totalStar(facts) - plan.nightStar!);
    const sum = summaryOf(facts, b.built, b.result.split, { allowBeforeActive: false, now: new Date() });
    expect(summaryText(sum, { prefix: 'split', cbor: 'a', envelope: 'b' }).join('\n')).toMatch(/more than the plan's .* spread over the 10 UTXOs/);
  });

  it('consolidates a key whose cNIGHT is in many UTXOs (124 inputs) into the plan\'s count', () => {
    const many = splitFixture('many-cnight-utxos');
    const b = built(decideSplit(many, { ...OPTS, layout: planFor(many, 10) }));
    expect(b.result.split.outputs.filter((o) => o.star > 0n)).toHaveLength(10);
    expect(b.result.split.inputs.length).toBeGreaterThanOrEqual(100);
  });
});

describe('split: selection without ADA-only inputs', () => {
  it('uses only the cNIGHT UTXO when it carries enough ADA, and returns other tokens in the change', () => {
    const pay = newKey();
    const stake = newKey();
    const other = { policy: 'cc'.repeat(28), name: '74657374', quantity: 7n };
    const otherName = { policy: net.cnightPolicy, name: '4e49474854', quantity: 5n };
    const f = syntheticFacts(stake, [utxo(pay, stake, 40_000_000n, 1_000_000_000n, [other, otherName]), utxo(pay, stake, 90_000_000n)]);
    const b = built(decideSplit(f, { ...OPTS, layout: planFor(f, 5) }));
    expect(b.result.split.inputs).toHaveLength(1);
    const change = b.result.split.outputs[5];
    expect(change.assets.map((a) => `${a.policy}.${a.name}=${a.quantity}`).sort()).toEqual([`${other.policy}.${other.name}=7`, `${otherName.policy}.${otherName.name}=5`].sort());
  });
});

describe('split: refusals (preconditions)', () => {
  const facts = splitFixture('with-ada-only-inputs');
  const plan = planFor(facts, 10);
  const reason = (d: ReturnType<typeof decideSplit>): string => (d.kind === 'refused' ? d.reason : `not refused: ${d.kind}`);

  it('no live registration', () => {
    expect(reason(decideSplit({ ...facts, live: [] }, { ...OPTS, layout: plan }))).toMatch(/no live registration/);
  });
  it('two live registrations', () => {
    expect(reason(decideSplit({ ...facts, live: [facts.live[0], { ...facts.live[0], ix: 1 }] }, { ...OPTS, layout: plan }))).toMatch(/2 live registrations.*duplicate registrations runbook.*Do not register again/);
  });
  it('Midnight has not picked the registration up, unless --allow-before-active', () => {
    const notYet = { ...facts, midnight: { status: { ...facts.midnight!.status, registered: false } } };
    expect(reason(decideSplit(notYet, { ...OPTS, layout: plan }))).toMatch(/Midnight has not picked up.*Do not register again/);
    const following = { ...facts, midnight: { status: { ...facts.midnight!.status, utxoTxHash: 'ff'.repeat(32) } } };
    expect(reason(decideSplit(following, { ...OPTS, layout: plan }))).toMatch(/Midnight has not picked up/);
    expect(decideSplit({ ...notYet, midnight: undefined }, { ...OPTS, layout: plan, allowBeforeActive: true }).kind).toBe('built');
  });
  it('too little ADA, with the shortfall', () => {
    const poor = splitFixture('too-little-ada');
    expect(reason(decideSplit(poor, { ...OPTS, layout: planFor(poor, 10) }))).toMatch(/not enough ADA at the stake key: the split needs about [\d.]+ ADA more/);
  });
  it('N over the per-transaction limit, with the v0.2 message', () => {
    const pay = newKey();
    const stake = newKey();
    const f = syntheticFacts(stake, [utxo(pay, stake, 2_000_000n, 10_000_000_000n), utxo(pay, stake, 900_000_000_000n)]);
    expect(reason(decideSplit(f, { ...OPTS, layout: planFor(f, 400) }))).toMatch(/400 cNIGHT outputs do not fit one transaction.*at most \d+ do.*v0\.2/);
  });
  it('less cNIGHT than the plan', () => {
    expect(reason(decideSplit(facts, { ...OPTS, layout: planFor(facts, 10, totalStar(facts) + 1n) }))).toMatch(/less than the plan's/);
  });
  it('already split as planned', () => {
    const many = splitFixture('many-cnight-utxos');
    const n = many.utxos.filter((u) => starOf(net, u) > 0n).length;
    expect(reason(decideSplit(many, { ...OPTS, layout: planFor(many, n) }))).toMatch(/already in \d+ equal UTXOs/);
  });
  it('no cNIGHT, cNIGHT behind a script, a TTL out of range', () => {
    const pay = newKey();
    const stake = newKey();
    const f = syntheticFacts(stake, [utxo(pay, stake, 90_000_000n)]);
    expect(reason(decideSplit(f, { ...OPTS, layout: { ...planFor(f, 2, 2n) } }))).toMatch(/holds no cNIGHT/);
    const script = utxo(pay, stake, 5_000_000n, 100n);
    script.address = bech32Encode('addr_test', Buffer.from(`10${'ee'.repeat(28)}${stake.hash}`, 'hex'));
    expect(reason(decideSplit(syntheticFacts(stake, [script, utxo(pay, stake, 90_000_000n, 100n)]), { ...OPTS, layout: planFor(f, 3, 200n) }))).toMatch(/payment part is a script/);
    expect(() => buildSplit({ net, params: f.params, credential: stake.hash, utxos: [utxo(pay, stake, 9n, 9n)], n: 1, ttlHours: 0 })).toThrow(SplitRefused);
  });
});

describe('split SECURITY: --to', () => {
  const pay = newKey();
  const stake = newKey();
  const foreign = newKey();
  const otherStake = newKey();
  const f = syntheticFacts(stake, [utxo(pay, stake, 50_000_000n, 1_000_000_000n)]);
  const plan = planFor(f, 4);
  const refusedFor = (to: string): string => {
    const d = decideSplit(f, { ...OPTS, layout: plan, to });
    return d.kind === 'refused' ? d.reason : `not refused: ${d.kind}`;
  };

  it('refuses a foreign payment key with the right stake key', () => {
    expect(refusedFor(baseAddressOf(net, foreign.hash, stake.hash))).toMatch(/payment key is not one of the keys that sign this split's inputs/);
  });
  it('refuses the right payment key with another stake key', () => {
    expect(refusedFor(baseAddressOf(net, pay.hash, otherStake.hash))).toMatch(/another stake key than the registered one/);
  });
  it('refuses an enterprise address, a script address, a pointer address and another network', () => {
    expect(refusedFor(bech32Encode('addr_test', Buffer.from(`60${pay.hash}`, 'hex')))).toMatch(/enterprise address/);
    expect(refusedFor(bech32Encode('addr_test', Buffer.from(`10${'ee'.repeat(28)}${stake.hash}`, 'hex')))).toMatch(/payment part is a script/);
    expect(refusedFor(bech32Encode('addr_test', Buffer.from(`40${pay.hash}010203`, 'hex')))).toMatch(/pointer address/);
    expect(refusedFor(bech32Encode('addr', Buffer.from(`01${pay.hash}${stake.hash}`, 'hex')))).toMatch(/another Cardano network/);
  });
  it('accepts a --to that satisfies both, and destinationProblem agrees', () => {
    const to = baseAddressOf(net, pay.hash, stake.hash);
    expect(decideSplit(f, { ...OPTS, layout: plan, to }).kind).toBe('built');
    expect(destinationProblem(net, to, stake.hash, new Set([pay.hash]))).toBeUndefined();
    expect(destinationProblem(net, baseAddressOf(net, foreign.hash, stake.hash), stake.hash, new Set([pay.hash]))).toMatch(/payment key/);
  });
});

describe('split SECURITY: a hand-mutated body is refused', () => {
  const pay = newKey();
  const pay2 = newKey();
  const stake = newKey();
  const foreign = newKey();
  const otherStake = newKey();
  const token = { policy: 'cc'.repeat(28), name: '74657374', quantity: 7n };
  const f = syntheticFacts(stake, [utxo(pay, stake, 30_000_000n, 1_000_000_000n, [token]), utxo(pay2, stake, 50_000_000n)]);
  const d = built(decideSplit(f, { ...OPTS, layout: planFor(f, 4) }));
  const tx = d.built.tx;
  const ctx = contextFor(f, 4);
  const failuresOf = (t: Uint8Array): string[] => checkSplit(t, ctx).failures;
  const changeIx = 4;

  it('the unmutated body passes', () => {
    expect(failuresOf(tx)).toEqual([]);
  });

  it('an output to a foreign payment key with the right stake key (ADA balanced)', () => {
    const evil = baseAddressOf(net, foreign.hash, stake.hash);
    const t = mutateBody(tx, (b) => {
      const change = b.outputs[changeIx];
      const v = change.amount();
      v.set_coin(CSL.BigNum.from_str((BigInt(v.coin().to_str()) - 5_000_000n).toString()));
      b.outputs[changeIx] = revalue(change, v);
      b.outputs.push(outputTo(evil, 5_000_000n));
    });
    expect(failuresOf(t).join('\n')).toMatch(/pays .* whose payment key signs none of the inputs/);
  });

  it('a cNIGHT output redirected to a foreign payment key with the right stake key', () => {
    const t = mutateBody(tx, (b) => { b.outputs[0] = redirect(b.outputs[0], baseAddressOf(net, foreign.hash, stake.hash)); });
    expect(failuresOf(t).join('\n')).toMatch(/output 0 pays .* whose payment key signs none of the inputs/);
  });

  it('the wrong stake key, an enterprise address, another network', () => {
    expect(failuresOf(mutateBody(tx, (b) => { b.outputs[1] = redirect(b.outputs[1], baseAddressOf(net, pay.hash, otherStake.hash)); })).join('\n')).toMatch(/output 1 .* stake key is not the registered one/);
    expect(failuresOf(mutateBody(tx, (b) => { b.outputs[2] = redirect(b.outputs[2], bech32Encode('addr_test', Buffer.from(`60${pay.hash}`, 'hex'))); })).join('\n')).toMatch(/output 2 pays .* enterprise address/);
    expect(failuresOf(mutateBody(tx, (b) => { b.outputs[3] = redirect(b.outputs[3], bech32Encode('addr', Buffer.from(`01${pay.hash}${stake.hash}`, 'hex'))); })).join('\n')).toMatch(/output 3 is for another network/);
  });

  it('extra mint, a withdrawal, a certificate, metadata', () => {
    const mint = mutateBody(tx, () => (nb) => {
      const assets = CSL.MintAssets.new_from_entry(CSL.AssetName.new(Buffer.from('x')), CSL.Int.new_i32(1));
      const m = CSL.Mint.new();
      m.insert(CSL.ScriptHash.from_hex(net.cnightPolicy), assets);
      nb.set_mint(m);
    });
    expect(failuresOf(mint).join('\n')).toMatch(/the body has mint/);
    const wd = mutateBody(tx, () => (nb) => {
      const w = CSL.Withdrawals.new();
      w.insert(CSL.RewardAddress.new(0, CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_hex(stake.hash))), CSL.BigNum.from_str('1'));
      nb.set_withdrawals(w);
    });
    expect(failuresOf(wd).join('\n')).toMatch(/the body has withdrawals/);
    const cert = mutateBody(tx, () => (nb) => {
      const c = CSL.Certificates.new();
      c.add(CSL.Certificate.new_stake_deregistration(CSL.StakeDeregistration.new(CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_hex(stake.hash)))));
      nb.set_certs(c);
    });
    expect(failuresOf(cert).join('\n')).toMatch(/the body has certificates/);
    const t = CSL.Transaction.from_bytes(tx);
    const aux = CSL.AuxiliaryData.new();
    const md = CSL.GeneralTransactionMetadata.new();
    md.insert(CSL.BigNum.from_str('674'), CSL.TransactionMetadatum.new_text('hi'));
    aux.set_metadata(md);
    const withMeta = CSL.Transaction.new(t.body(), t.witness_set(), aux).to_bytes();
    expect(failuresOf(withMeta).join('\n')).toMatch(/auxiliary data/);
  });

  it('lost cNIGHT, a lost unrelated token, an unequal split', () => {
    const lost = mutateBody(tx, (b) => {
      const v = b.outputs[0].amount();
      const ma = CSL.MultiAsset.new();
      const as = CSL.Assets.new();
      as.insert(CSL.AssetName.new(new Uint8Array()), CSL.BigNum.from_str('1'));
      ma.insert(CSL.ScriptHash.from_hex(net.cnightPolicy), as);
      b.outputs[0] = revalue(b.outputs[0], CSL.Value.new_with_assets(v.coin(), ma));
    });
    expect(failuresOf(lost).join('\n')).toMatch(/cNIGHT in \(\d+ STAR\) differs from cNIGHT out/);
    const noToken = mutateBody(tx, (b) => { b.outputs[changeIx] = revalue(b.outputs[changeIx], CSL.Value.new(b.outputs[changeIx].amount().coin())); });
    expect(failuresOf(noToken).join('\n')).toMatch(/token cc+\.74657374: 7 in, 0 out/);
    const unequal = mutateBody(tx, (b) => {
      const shift = (o: CSL.TransactionOutput, delta: bigint): CSL.TransactionOutput => {
        const star = BigInt(o.amount().multiasset()!.get_asset(CSL.ScriptHash.from_hex(net.cnightPolicy), CSL.AssetName.new(new Uint8Array())).to_str());
        const ma = CSL.MultiAsset.new();
        const as = CSL.Assets.new();
        as.insert(CSL.AssetName.new(new Uint8Array()), CSL.BigNum.from_str((star + delta).toString()));
        ma.insert(CSL.ScriptHash.from_hex(net.cnightPolicy), as);
        return revalue(o, CSL.Value.new_with_assets(o.amount().coin(), ma));
      };
      b.outputs[0] = shift(b.outputs[0], 1000n);
      b.outputs[1] = shift(b.outputs[1], -1000n);
    });
    expect(failuresOf(unequal).join('\n')).toMatch(/sizes differ by 2000 STAR/);
  });

  it('a fee above the minimum, an unknown input, a datum, required signers, collateral', () => {
    const fee = mutateBody(tx, (b) => {
      b.fee += 1_000_000n;
      const change = b.outputs[changeIx];
      const v = change.amount();
      v.set_coin(CSL.BigNum.from_str((BigInt(v.coin().to_str()) - 1_000_000n).toString()));
      b.outputs[changeIx] = revalue(change, v);
    });
    expect(failuresOf(fee).join('\n')).toMatch(/the fee is \d+ lovelace, not the minimum/);
    const input = mutateBody(tx, (b) => { b.inputs.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex('ee'.repeat(32)), 3)); });
    expect(failuresOf(input).join('\n')).toMatch(/input e+#3 is not one of the stake key's UTXOs/);
    const datum = mutateBody(tx, (b) => {
      const o = CSL.TransactionOutput.new(b.outputs[0].address(), b.outputs[0].amount());
      o.set_plutus_data(CSL.PlutusData.new_integer(CSL.BigInt.from_str('1')));
      b.outputs[0] = o;
    });
    expect(failuresOf(datum).join('\n')).toMatch(/output 0 carries a datum/);
    const signers = mutateBody(tx, () => (nb) => {
      const k = CSL.Ed25519KeyHashes.new();
      k.add(CSL.Ed25519KeyHash.from_hex(foreign.hash));
      nb.set_required_signers(k);
    });
    expect(failuresOf(signers).join('\n')).toMatch(/the body has required signers/);
    const withCollateral = mutateBody(tx, () => (nb) => {
      const c = CSL.TransactionInputs.new();
      c.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex('dd'.repeat(32)), 0));
      nb.set_collateral(c);
    });
    expect(failuresOf(withCollateral).join('\n')).toMatch(/the body has collateral inputs/);
  });

  it('a non-canonical encoding, and a witness set that is not empty', () => {
    // Re-encode the body's input set as an indefinite-length array.
    const p = txParts(tx);
    const body = decodeAll(p.body);
    const inputsItem = body.children[1];
    const arr = inputsItem.major === 6 ? inputsItem.children[0] : inputsItem;
    const before = p.body.subarray(0, arr.start);
    const items = p.body.subarray(arr.contentStart, arr.end);
    const after = p.body.subarray(arr.end);
    const nonCanonicalBody = concat(before, Uint8Array.of(0x9f), items, Uint8Array.of(0xff), after);
    const t = concat(Uint8Array.of(0x84), nonCanonicalBody, p.witnessSet, Uint8Array.of(0xf5, 0xf6));
    expect(failuresOf(t).join('\n')).toMatch(/not canonical CBOR \(CIP-21\).*indefinite length/);
    const withWitness = concat(Uint8Array.of(0x84), p.body, fromHex('a10081825820' + '11'.repeat(32) + '5840' + '22'.repeat(64)), Uint8Array.of(0xf5, 0xf6));
    expect(failuresOf(withWitness).join('\n')).toMatch(/witness set is not empty/);
  });
});

describe('split: CIP-21 canonical form checker', () => {
  it('flags non-minimal heads, unsorted and duplicate map keys', () => {
    expect(canonicalIssues(fromHex('1817'))).toEqual(['$: the head is longer than its value needs']);
    expect(canonicalIssues(fromHex('a201000200'))).toEqual([]);
    expect(canonicalIssues(fromHex('a202000100'))).toEqual(['$: map keys are not in canonical order']);
    expect(canonicalIssues(fromHex('a201000100'))).toEqual(['$: a map key appears twice']);
    expect(canonicalIssues(fromHex('a2410000183000'))).toEqual(['$: map keys are not in canonical order']);
  });
});
