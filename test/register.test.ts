// register: the vendored script, the script data hash against a recorded DApp
// registration, the build and its two evaluations, refusals, and the
// invariants against hand-mutated transactions (register-design.md §5, §7).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { describe, expect, it } from 'vitest';
import { baseAddressOf, dustAddressOf, dustKeyIssue } from '../src/cardano/address.js';
import { concat, fromHex, txFromParts, txParts } from '../src/cardano/cbor.js';
import { refOf, type StakeUtxo } from '../src/cardano/invariants.js';
import { paramsFrom, ratioOf, type CardanoParams, type PlutusParams, type Tip, type EpochParams } from '../src/cardano/koios.js';
import { MAPPING_SCRIPT } from '../src/cardano/mapping-script.js';
import type { Evaluator } from '../src/cardano/ogmios.js';
import { scriptDataHash, scriptFee, witnessEntry } from '../src/cardano/plutus.js';
import { checkRegister, type RegisterContext } from '../src/cardano/register-invariants.js';
import { REGISTRATION_LOVELACE, signedSizeAndFee } from '../src/cardano/register-tx.js';
import { validatorHash } from '../src/cardano/sizing.js';
import { addKeyWitnesses, dummyWitnesses } from '../src/cardano/witness.js';
import { runRegister } from '../src/commands/register.js';
import { NETWORKS, NETWORK_KEYS } from '../src/networks.js';
import { decideRegister, withMargin, type RegisterFacts } from '../src/register/facts.js';
import { FIXTURES } from './helpers.js';
import { newKey, type Key } from './split-helpers.js';

const net = NETWORKS.preprod;
const rec = JSON.parse(readFileSync(join(FIXTURES, 'register', 'preprod-epoch-params.json'), 'utf8')) as { tip: Tip; epochParams: EpochParams };
const PARAMS = paramsFrom(rec.tip, rec.epochParams, 'recorded') as CardanoParams & { plutus: PlutusParams };
const dapp = JSON.parse(readFileSync(join(FIXTURES, 'register', 'dapp-witness-set.json'), 'utf8')) as { witnessSetHex: string; scriptDataHash: string; costModelV3: number[]; priceMem: number; priceStep: number };

/** What Ogmios answered for the DApp's registrations and for the kit's dry build (register-design.md §3). */
const MEASURED = { mem: 80_108n, steps: 28_929_016n };
const evaluator = (budget = MEASURED): Evaluator => async () => [{ purpose: 'mint', index: 0, ...budget }];
/** A well-formed 33-byte DUST key: length byte 0x73 (32 key bytes follow), then the key. */
const DUST = `73${'44'.repeat(32)}`;
/** Keys from Wallet SDK 2.0.1 (random seeds, offline): 33, 32 and 31 bytes. */
const SDK_KEYS = {
  33: '73fdd0b2b2e2921ba46449a24c3326290550da966ed4be1d29efab9e4e738c3a5a',
  32: '6f3c52489890146f9476382e6dd4d659ae991abe0d6e480309206c51193d3655',
  31: '6bc28a90d70e41648f8f3f6d3b3594c2a8c0919783b38a3a53036e663b2734',
} as const;

let n = 0;
function utxoAt(pay: Key, stake: Key, lovelace: bigint, assets: StakeUtxo['assets'] = []): StakeUtxo {
  n++;
  return { tx: n.toString(16).padStart(64, 'c'), ix: 0, address: baseAddressOf(net, pay.hash, stake.hash), lovelace, assets, time: 1_797_000_000, referenceScript: false };
}

function factsFor(stake: Key, utxos: StakeUtxo[], over: Partial<RegisterFacts> = {}): RegisterFacts {
  return { net: 'preprod', now: rec.tip.block_time, stake: 'stake_test1-synthetic', credential: stake.hash, dustKey: DUST, live: [], history: [], sharedWith: [], utxos, params: PARAMS, ...over };
}

async function built(): Promise<{ tx: Uint8Array; ctx: RegisterContext; pay: Key; stake: Key }> {
  const pay = newKey();
  const stake = newKey();
  const utxos = [utxoAt(pay, stake, 10_000_000n)];
  const d = await decideRegister(factsFor(stake, utxos), { ttlHours: 24 }, evaluator());
  if (d.kind !== 'built') throw new Error(`expected a build: ${JSON.stringify(d.kind === 'refused' ? d.reason : d.result.failures)}`);
  return { tx: d.built.tx, ctx: { net, params: PARAMS, credential: stake.hash, dustKey: DUST, utxos: new Map(utxos.map((u) => [refOf(u), u])), tipSlot: PARAMS.tipSlot }, pay, stake };
}

/** Rebuild with an edited body; the witness set stays as it was. */
function editBody(tx: Uint8Array, edit: (b: CSL.TransactionBody) => void): Uint8Array {
  const parts = txParts(tx);
  const body = CSL.TransactionBody.from_bytes(parts.body);
  edit(body);
  return txFromParts({ ...parts, body: body.to_bytes() });
}
const big = (v: bigint): CSL.BigNum => CSL.BigNum.from_str(v.toString());
describe('the vendored mapping script', () => {
  it.each(NETWORK_KEYS)('hashes to the %s validator', (key) => {
    expect(CSL.PlutusScript.new_v3(Buffer.from(MAPPING_SCRIPT[key], 'hex')).hash().to_hex()).toBe(validatorHash(NETWORKS[key]));
  });
});

describe('script data hash and script fee', () => {
  it('recomputes the hash a cNgD DApp registration carries on chain (preprod 8b63dd27…)', () => {
    expect(scriptDataHash(fromHex(dapp.witnessSetHex), dapp.costModelV3)).toBe(dapp.scriptDataHash);
  });
  it('charges the measured units what the DApp paid: 6,709 lovelace', () => {
    expect(scriptFee(MEASURED, { priceMem: ratioOf(dapp.priceMem), priceStep: ratioOf(dapp.priceStep) })).toBe(6_709n);
  });
  it('reads Koios prices exactly', () => {
    expect(ratioOf(0.0577)).toEqual({ num: 577n, den: 10_000n });
    expect(ratioOf(7.21e-5)).toEqual({ num: 721n, den: 10_000_000n });
  });
});

describe('build', () => {
  it('builds the registration with the measured units plus 5 % and passes every invariant', async () => {
    const { tx, ctx, pay, stake } = await built();
    const r = checkRegister(tx, ctx);
    expect(r.failures).toEqual([]);
    const c = r.register!;
    expect(c.units).toEqual(withMargin(MEASURED));
    expect(c.units).toEqual({ mem: 84_114n, steps: 30_375_467n });
    expect(c.outputs[0]).toMatchObject({ address: net.mappingValidator, lovelace: REGISTRATION_LOVELACE });
    expect(c.outputs[0].assets).toEqual([{ policy: validatorHash(net), name: '', quantity: 1n }]);
    expect(c.signers).toEqual([pay.hash, stake.hash]);
    expect(c.totalCollateral).toBe((c.fee * 150n + 99n) / 100n);
    expect(c.ttl).toBe(PARAMS.tipSlot + 24 * 3600);
    const body = CSL.TransactionBody.from_bytes(txParts(tx).body);
    expect(body.required_signers()?.len()).toBe(1);
    expect(body.outputs().get(0).plutus_data()?.to_hex()).toBe(`d8799fd8799f581c${stake.hash}ff5821${DUST}ff`);
  });

  it('signs to the size the fee was computed for', async () => {
    const { tx, ctx } = await built();
    const c = checkRegister(tx, ctx).register!;
    const parts = txParts(tx);
    const signed = txFromParts({ ...parts, witnessSet: addKeyWitnesses(parts.witnessSet, dummyWitnesses(2)) });
    expect(signed.length).toBe(c.signedBytes);
    expect(witnessEntry(txParts(signed).witnessSet, 5)).toEqual(witnessEntry(parts.witnessSet, 5));
    expect(signedSizeAndFee(tx, 2, PARAMS, c.units).fee).toBe(c.fee);
  });

  it('spends a cNIGHT UTXO only when ADA-only ones do not cover it, and returns the cNIGHT in the change', async () => {
    const pay = newKey();
    const stake = newKey();
    const cnight = utxoAt(pay, stake, 5_000_000n, [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: 1_000_000_000n }]);
    const small = utxoAt(pay, stake, 2_500_000n);
    const d = await decideRegister(factsFor(stake, [cnight, small]), { ttlHours: 24 }, evaluator());
    expect(d.kind).toBe('built');
    if (d.kind !== 'built') return;
    expect(d.result.register.inputs.map(refOf).sort()).toEqual([refOf(cnight), refOf(small)].sort());
    expect(d.result.register.outputs[1].assets).toEqual(cnight.assets);
  });
});

describe('DUST keys shorter than 33 bytes (decision 5)', () => {
  it('dustKeyIssue accepts the SDK keys of 33, 32 and 31 bytes', () => {
    for (const k of Object.values(SDK_KEYS)) expect(dustKeyIssue(k)).toBeUndefined();
  });
  it.each([32, 31] as const)('a %d-byte key builds, passes every invariant, and its datum carries the key as given', async (len) => {
    const pay = newKey();
    const stake = newKey();
    const utxos = [utxoAt(pay, stake, 10_000_000n)];
    const d = await decideRegister(factsFor(stake, utxos, { dustKey: SDK_KEYS[len] }), { ttlHours: 24 }, evaluator());
    if (d.kind !== 'built') throw new Error(JSON.stringify(d.kind === 'refused' ? d.reason : d.result.failures));
    expect(d.built.datumHex).toBe(`d8799fd8799f581c${stake.hash}ff58${len.toString(16)}${SDK_KEYS[len]}ff`);
    const out = CSL.Transaction.from_bytes(d.built.tx).body().outputs().get(0);
    expect(BigInt(out.amount().coin().to_str())).toBe(REGISTRATION_LOVELACE);
  });
});

describe('refusals', () => {
  it('refuses a stake key that already has a live registration', async () => {
    const stake = newKey();
    const d = await decideRegister(factsFor(stake, [utxoAt(newKey(), stake, 10_000_000n)], { live: [{ tx: 'ab'.repeat(32), ix: 0, time: 1, dust: DUST }] }), { ttlHours: 24 }, evaluator());
    expect(d).toMatchObject({ kind: 'refused' });
    expect(d.kind === 'refused' && d.reason).toMatch(/already has a live registration.*Do not register again/);
  });
  it('refuses without an ADA-only UTXO for collateral', async () => {
    const pay = newKey();
    const stake = newKey();
    const d = await decideRegister(factsFor(stake, [utxoAt(pay, stake, 50_000_000n, [{ policy: net.cnightPolicy, name: '', quantity: 5n }])]), { ttlHours: 24 }, evaluator());
    expect(d.kind === 'refused' && d.reason).toMatch(/no ADA-only UTXO/);
  });
  it('refuses when the ADA does not cover the lock, the fee and the change', async () => {
    const pay = newKey();
    const stake = newKey();
    const d = await decideRegister(factsFor(stake, [utxoAt(pay, stake, 2_000_000n)]), { ttlHours: 24 }, evaluator());
    expect(d.kind === 'refused' && d.reason).toMatch(/not enough ADA/);
  });
  it('refuses an evaluation above the ceiling', async () => {
    const stake = newKey();
    const d = await decideRegister(factsFor(stake, [utxoAt(newKey(), stake, 10_000_000n)]), { ttlHours: 24 }, evaluator({ mem: 900_000n, steps: 1n }));
    expect(d.kind === 'refused' && d.reason).toMatch(/above the kit's ceiling/);
  });
  it('refuses when the final evaluation needs more than the declared units', async () => {
    const stake = newKey();
    let calls = 0;
    const growing: Evaluator = async () => [{ purpose: 'mint', index: 0, mem: calls++ ? 200_000n : MEASURED.mem, steps: MEASURED.steps }];
    const d = await decideRegister(factsFor(stake, [utxoAt(newKey(), stake, 10_000_000n)]), { ttlHours: 24 }, growing);
    expect(d.kind === 'refused' && d.reason).toMatch(/more than the .* it declares/);
  });
  it('refuses an evaluation with other scripts in it', async () => {
    const stake = newKey();
    const two: Evaluator = async () => [{ purpose: 'mint', index: 0, ...MEASURED }, { purpose: 'spend', index: 0, ...MEASURED }];
    const d = await decideRegister(factsFor(stake, [utxoAt(newKey(), stake, 10_000_000n)]), { ttlHours: 24 }, two);
    expect(d.kind === 'refused' && d.reason).toMatch(/not one budget for the mint/);
  });
});

describe('the command refuses bad addresses before reading anything', () => {
  const deps = () => {
    const errors: string[] = [];
    return {
      errors,
      d: {
        fetcher: async () => { throw new Error('no network in this test'); },
        env: {}, now: () => new Date(0), log: () => {}, error: (l: string) => errors.push(l), writeFile: () => {}, fileExists: () => false, readFile: () => '',
      },
    };
  };
  const stake = 'stake_test1uq982wzwfscew07xsdhc0c7mfk4wdf4ksluzvd88k0yfjvcstpjtj';
  it('an enterprise address', async () => {
    const { errors, d } = deps();
    expect(await runRegister('addr_test1vz4sk0uyd58nc94syzjxv7awzv02crnkwc7pz4080l79gqqns0e0r', { network: 'preprod', dust: dustAddressOf(net, DUST) }, d)).toBe(1);
    expect(errors.join()).toMatch(/enterprise address|checksum/);
  });
  it('a DUST address for another network', async () => {
    const { errors, d } = deps();
    expect(await runRegister(stake, { network: 'preprod', dust: dustAddressOf(NETWORKS.mainnet, DUST) }, d)).toBe(1);
    expect(errors.join()).toMatch(/is for mainnet, not preprod/);
  });
  it.each([
    ['34 bytes', `77${'44'.repeat(33)}`, /at most 33/],
    ['33 bytes without a length byte', '44'.repeat(33), /not the length byte/],
    ['a length byte for 31 key bytes on 32', `6f${'44'.repeat(32)}`, /says 31 key bytes follow, but 32 do/],
    ['a length byte for 32 key bytes on 31', `73${'44'.repeat(31)}`, /says 32 key bytes follow, but 31 do/],
  ])('a DUST key of %s', async (_what, payload, msg) => {
    const { errors, d } = deps();
    expect(await runRegister(stake, { network: 'preprod', dust: dustAddressOf(net, payload) }, d)).toBe(1);
    expect(errors.join()).toMatch(msg);
  });
});

describe('invariants refuse a mutated transaction', () => {
  const failuresOf = async (mutate: (tx: Uint8Array, k: { pay: Key; stake: Key }) => Uint8Array): Promise<string> => {
    const { tx, ctx, pay, stake } = await built();
    return checkRegister(mutate(tx, { pay, stake }), ctx).failures.join('\n');
  };
  const replaceOutputs = (tx: Uint8Array, edit: (outs: CSL.TransactionOutput[]) => CSL.TransactionOutput[]): Uint8Array => {
    const parts = txParts(tx);
    const b = CSL.TransactionBody.from_bytes(parts.body);
    const outs = b.outputs();
    const list = CSL.TransactionOutputs.new();
    for (const o of edit(Array.from({ length: outs.len() }, (_, i) => outs.get(i)))) list.add(o);
    const nb = CSL.TransactionBody.new_tx_body(b.inputs(), list, b.fee());
    nb.set_ttl(b.ttl_bignum()!);
    nb.set_mint(b.mint()!);
    nb.set_script_data_hash(b.script_data_hash()!);
    nb.set_collateral(b.collateral()!);
    nb.set_required_signers(b.required_signers()!);
    nb.set_collateral_return(b.collateral_return()!);
    nb.set_total_collateral(b.total_collateral()!);
    return txFromParts({ ...parts, body: nb.to_bytes() });
  };
  const withDatum = (o: CSL.TransactionOutput, hex: string): CSL.TransactionOutput => {
    const c = CSL.TransactionOutput.new(o.address(), o.amount());
    c.set_plutus_data(CSL.PlutusData.from_hex(hex));
    return c;
  };

  it('another stake key in the datum', async () => {
    const other = newKey();
    expect(await failuresOf((tx) => replaceOutputs(tx, ([reg, ch]) => [withDatum(reg, `d8799fd8799f581c${other.hash}ff5821${DUST}ff`), ch]))).toMatch(/datum is not the registration for stake key/);
  });
  it('another DUST key in the datum', async () => {
    expect(await failuresOf((tx, { stake }) => replaceOutputs(tx, ([reg, ch]) => [withDatum(reg, `d8799fd8799f581c${stake.hash}ff5821${'55'.repeat(33)}ff`), ch]))).toMatch(/datum is not the registration/);
  });
  it('a second validator output', async () => {
    expect(await failuresOf((tx) => replaceOutputs(tx, (outs) => [...outs, outs[0]]))).toMatch(/3 outputs, not exactly two/);
  });
  it('change to a foreign payment key', async () => {
    expect(await failuresOf((tx, { stake }) => replaceOutputs(tx, ([reg, ch]) => [reg, CSL.TransactionOutput.new(CSL.Address.from_bech32(baseAddressOf(net, newKey().hash, stake.hash)), ch.amount())]))).toMatch(/payment key signs none of the inputs/);
  });
  it('more lovelace locked than the DApp amount', async () => {
    expect(await failuresOf((tx) => replaceOutputs(tx, ([reg, ch]) => {
      const v = reg.amount();
      v.set_coin(big(REGISTRATION_LOVELACE + 1n));
      const r = CSL.TransactionOutput.new(reg.address(), v);
      r.set_plutus_data(reg.plutus_data()!);
      return [r, ch];
    }))).toMatch(/not exactly 1586080/);
  });
  it('an extra required signer', async () => {
    expect(await failuresOf((tx, { stake }) => editBody(tx, (b) => {
      const s = CSL.Ed25519KeyHashes.new();
      s.add(CSL.Ed25519KeyHash.from_hex(stake.hash));
      s.add(CSL.Ed25519KeyHash.from_hex(newKey().hash));
      b.set_required_signers(s);
    }))).toMatch(/required signers are \[.*,.*\], not exactly this stake key/);
  });
  it('a withdrawal', async () => {
    expect(await failuresOf((tx, { stake }) => editBody(tx, (b) => {
      const w = CSL.Withdrawals.new();
      w.insert(CSL.RewardAddress.new(0, CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_hex(stake.hash))), big(0n));
      b.set_withdrawals(w);
    }))).toMatch(/the body has withdrawals/);
  });
  it('a certificate', async () => {
    expect(await failuresOf((tx, { stake }) => editBody(tx, (b) => {
      const c = CSL.Certificates.new();
      c.add(CSL.Certificate.new_stake_deregistration(CSL.StakeDeregistration.new(CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_hex(stake.hash)))));
      b.set_certs(c);
    }))).toMatch(/the body has certificates/);
  });
  it('a mint of 2', async () => {
    expect(await failuresOf((tx) => editBody(tx, (b) => {
      b.set_mint(CSL.Mint.new_from_entry(CSL.ScriptHash.from_hex(validatorHash(net)), CSL.MintAssets.new_from_entry(CSL.AssetName.new(new Uint8Array()), CSL.Int.new_i32(2))));
    }))).toMatch(/not exactly \+1/);
  });
  it('an over-sized total collateral', async () => {
    expect(await failuresOf((tx) => editBody(tx, (b) => b.set_total_collateral(big(5_000_000n))))).toMatch(/total collateral is 5000000/);
  });
  it('no TTL', async () => {
    expect(await failuresOf((tx) => {
      const parts = txParts(tx);
      const b = CSL.TransactionBody.from_bytes(parts.body);
      const json = JSON.parse(b.to_json()) as Record<string, unknown>;
      json.ttl = null;
      return txFromParts({ ...parts, body: CSL.TransactionBody.from_json(JSON.stringify(json)).to_bytes() });
    })).toMatch(/no TTL/);
  });
  it('a changed redeemer', async () => {
    expect(await failuresOf((tx) => {
      const parts = txParts(tx);
      const reds = CSL.Redeemers.new();
      reds.add(CSL.Redeemer.new(CSL.RedeemerTag.new_mint(), big(0n), CSL.PlutusData.from_hex('d87a80'), CSL.ExUnits.new(big(84_114n), big(30_375_467n))));
      const ws = concat(Uint8Array.of(0xa2, 0x05), reds.to_bytes(), Uint8Array.of(0x07), witnessEntry(parts.witnessSet, 7)!);
      return txFromParts({ ...parts, witnessSet: ws });
    })).toMatch(/redeemer data is d87a80[\s\S]*script data hash is/);
  });
  it('a foreign script', async () => {
    expect(await failuresOf((tx) => {
      const parts = txParts(tx);
      const scripts = CSL.PlutusScripts.new();
      scripts.add(CSL.PlutusScript.new_v3(Buffer.from(MAPPING_SCRIPT.mainnet, 'hex')));
      return txFromParts({ ...parts, witnessSet: concat(Uint8Array.of(0xa2, 0x05), witnessEntry(parts.witnessSet, 5)!, Uint8Array.of(0x07), scripts.to_bytes()) });
    })).toMatch(/script is not the mapping validator's/);
  });
  it('the script list without its set tag (3 bytes smaller than the fee assumes for a cardano-cli re-encoding)', async () => {
    expect(await failuresOf((tx) => {
      const parts = txParts(tx);
      const scripts = CSL.PlutusScripts.new();
      scripts.add(CSL.PlutusScript.new_v3(Buffer.from(MAPPING_SCRIPT.preprod, 'hex')));
      return txFromParts({ ...parts, witnessSet: concat(Uint8Array.of(0xa2, 0x05), witnessEntry(parts.witnessSet, 5)!, Uint8Array.of(0x07), scripts.to_bytes()) });
    })).toMatch(/script entry \(7\) is not encoded as 258/);
  });
  it('a key witness already in the unsigned set', async () => {
    expect(await failuresOf((tx) => {
      const parts = txParts(tx);
      return txFromParts({ ...parts, witnessSet: addKeyWitnesses(parts.witnessSet, dummyWitnesses(1)) });
    })).toMatch(/witness set has entries \[0, 5, 7\]/);
  });
});

