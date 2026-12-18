// deregister --keep: the build with its evaluations, refusals, the invariants
// against hand-mutated transactions and contexts, the summary, assemble's
// re-check, and check's duplicate wording (deregister-keep-design.md §4–§8).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { describe, expect, it } from 'vitest';
import { baseAddressOf } from '../src/cardano/address.js';
import { fromHex, toHex, txFromParts, txParts } from '../src/cardano/cbor.js';
import { checkDeregister, type DeregisterContext } from '../src/cardano/deregister-invariants.js';
import { burnCeiling, spendCeiling, totalUnits } from '../src/cardano/deregister-tx.js';
import { refOf, type StakeUtxo } from '../src/cardano/invariants.js';
import { paramsFrom, type CardanoParams, type EpochParams, type PlutusParams, type Tip } from '../src/cardano/koios.js';
import type { Evaluator } from '../src/cardano/ogmios.js';
import { witnessEntry } from '../src/cardano/plutus.js';
import type { CnightUtxo, RegistrationUtxo } from '../src/cardano/registrations.js';
import { registrationDatumHex, validatorHash } from '../src/cardano/sizing.js';
import { runAssemble } from '../src/commands/assemble.js';
import { runDeregister } from '../src/commands/deregister.js';
import { decideDeregister, type DeregisterFacts, type DeregisterOptions } from '../src/deregister/facts.js';
import { deregisterSummaryOf, deregisterSummaryText, type DeregisterSummary } from '../src/deregister/summary.js';
import { NETWORKS } from '../src/networks.js';
import { textEnvelope } from '../src/split/summary.js';
import { FIXTURES } from './helpers.js';
import { newKey, type Key } from './split-helpers.js';

const net = NETWORKS.preprod;
const rec = JSON.parse(readFileSync(join(FIXTURES, 'register', 'preprod-epoch-params.json'), 'utf8')) as { tip: Tip; epochParams: EpochParams };
const PARAMS = paramsFrom(rec.tip, rec.epochParams, 'recorded') as CardanoParams & { plutus: PlutusParams };
const NOW = new Date(rec.tip.block_time * 1000);
const policy = validatorHash(net);
const DUST_A = `73${'44'.repeat(32)}`;
const DUST_B = `73${'45'.repeat(32)}`;

/** Answers like Ogmios: one budget per redeemer the transaction carries, from the measured model (§3a). */
const evaluator = (scale = 1n): Evaluator => async (hex) => {
  const ws = CSL.TransactionWitnessSet.from_bytes(txParts(fromHex(hex)).witnessSet);
  const reds = ws.redeemers()!;
  const n = CSL.TransactionBody.from_bytes(txParts(fromHex(hex)).body).inputs().len();
  return Array.from({ length: reds.len() }, (_, i) => {
    const r = reds.get(i);
    const index = Number(r.index().to_str());
    const spend = r.tag().kind() === CSL.RedeemerTagKind.Spend;
    const mem = spend ? 78_544n + 4_194n * BigInt(index) : 35_088n + 5_718n * BigInt(n);
    const steps = spend ? 25_069_181n + 2_625_477n * BigInt(index) : 11_802_790n + 3_278_205n * BigInt(n);
    return { purpose: spend ? 'spend' : 'mint', index, mem: mem * scale, steps: steps * scale };
  });
};

const pay = newKey();
const stake = newKey();
let n = 0;
const id = (tag: string): string => `${tag}${(++n).toString(16).padStart(64 - tag.length, '0')}`;
const addr = (p: Key = pay, s: Key = stake): string => baseAddressOf(net, p.hash, s.hash);
const ada = (lovelace: bigint, p?: Key): StakeUtxo => ({ tx: id('a'), ix: 0, address: addr(p), lovelace, assets: [], time: 1_797_000_000, referenceScript: false });
const cnight = (star: bigint, p?: Key): StakeUtxo => ({ tx: id('c'), ix: 1, address: addr(p), lovelace: 1_500_000n, assets: [{ policy: net.cnightPolicy, name: net.cnightAssetName, quantity: star }], time: 1_797_000_000, referenceScript: false });
function reg(dust = DUST_A, credential = stake.hash, time = 1_790_000_000): RegistrationUtxo {
  return { tx: id('d'), ix: 0, time, dust, address: net.mappingValidator, lovelace: 1_586_080n, assets: [{ policy, name: '', quantity: 1n }], datum: registrationDatumHex(Buffer.from(credential, 'hex'), Buffer.from(dust, 'hex')) };
}

function factsFor(live: RegistrationUtxo[], utxos: StakeUtxo[], over: Partial<DeregisterFacts> = {}): DeregisterFacts {
  return { net: 'preprod', now: rec.tip.block_time, stake: 'stake_test1-synthetic', credential: stake.hash, live, tokenless: [], utxos, params: PARAMS, ...over };
}

async function scenario(o: { regs?: number; cnightUtxos?: number; rotate?: boolean } = {}) {
  const live = Array.from({ length: o.regs ?? 3 }, (_, i) => reg(i === 1 ? DUST_B : DUST_A, stake.hash, 1_790_000_000 + i));
  const utxos = [ada(20_000_000n), ...Array.from({ length: o.cnightUtxos ?? 1 }, () => cnight(1_000_000_000n))];
  const f = factsFor(live, utxos);
  const opts: DeregisterOptions = { keep: refOf(live[0]), ttlHours: 24, rotate: o.rotate ?? true };
  const d = await decideDeregister(f, opts, evaluator());
  if (d.kind !== 'built') throw new Error(`expected a build: ${d.kind === 'refused' ? d.reason : d.result.failures.join('; ')}`);
  const ctx: DeregisterContext = { net, params: PARAMS, credential: stake.hash, keep: opts.keep, registrations: new Map(live.map((r) => [refOf(r), r])), utxos: new Map(utxos.map((u) => [refOf(u), u])), tipSlot: PARAMS.tipSlot, rotate: opts.rotate };
  return { d, f, opts, ctx, live, utxos };
}

function editBody(tx: Uint8Array, edit: (b: CSL.TransactionBody) => void): Uint8Array {
  const parts = txParts(tx);
  const body = CSL.TransactionBody.from_bytes(parts.body);
  edit(body);
  return txFromParts({ ...parts, body: body.to_bytes() });
}

describe('deregister --keep: the build', () => {
  it('removes every registration but the kept one, burns one token each, rotates, and returns the locks', async () => {
    const { d, live } = await scenario();
    const b = d.built;
    expect(b.removed.map(refOf)).toEqual([refOf(live[1]), refOf(live[2])]);
    expect(b.kept).toBe(live[0]);
    const body = CSL.TransactionBody.from_bytes(txParts(b.tx).body);
    expect(JSON.parse(body.mint()!.to_json())).toEqual([[policy, { '': '-2' }]]);
    expect(body.outputs().len()).toBe(2); // the re-created cNIGHT, the change
    expect(b.returned).toBe(2n * 1_586_080n);
    expect(b.change.assets).toEqual([]);
    expect(b.signers).toEqual([pay.hash, stake.hash]);
    const reds = CSL.TransactionWitnessSet.from_bytes(txParts(b.tx).witnessSet).redeemers()!;
    expect(reds.len()).toBe(3);
    expect(d.result.failures).toEqual([]);
    expect(d.evaluated.final.spends).toHaveLength(2);
  });

  it('spend redeemers point at the removed registrations\' positions in the ledger\'s input order', async () => {
    const { d } = await scenario({ cnightUtxos: 3 });
    const reds = CSL.TransactionWitnessSet.from_bytes(txParts(d.built.tx).witnessSet).redeemers()!;
    const spendIx = Array.from({ length: reds.len() }, (_, i) => reds.get(i)).filter((r) => r.tag().kind() === CSL.RedeemerTagKind.Spend).map((r) => Number(r.index().to_str()));
    expect(spendIx).toEqual(d.built.removed.map((r) => d.built.inputs.findIndex((u) => refOf(u) === refOf(r))));
  });

  it('--no-rotate: one output, no cNIGHT spent', async () => {
    const { d, utxos } = await scenario({ rotate: false });
    const body = CSL.TransactionBody.from_bytes(txParts(d.built.tx).body);
    expect(body.outputs().len()).toBe(1);
    expect(d.built.inputs.map(refOf)).not.toContain(refOf(utxos[1]));
  });

  it('the units declared are the evaluation +5 %, within each ceiling', async () => {
    const { d } = await scenario();
    const nIn = d.built.inputs.length;
    d.built.units.spends.forEach((u, j) => {
      expect(u.mem).toBe((d.evaluated.first.spends[j].mem * 105n + 99n) / 100n);
      expect(u.mem <= spendCeiling(nIn).mem).toBe(true);
    });
    expect(d.built.units.burn.mem <= burnCeiling(nIn).mem).toBe(true);
  });
});

describe('deregister --keep: refusals', () => {
  const live3 = [reg(), reg(), reg()];
  const utxos = [ada(20_000_000n), cnight(1_000_000_000n)];
  const decide = (f: DeregisterFacts, o: Partial<DeregisterOptions> = {}, ev = evaluator()) => decideDeregister(f, { keep: refOf(f.live[0] ?? live3[0]), ttlHours: 24, rotate: true, ...o }, ev);
  const reason = async (p: ReturnType<typeof decide>) => {
    const d = await p;
    if (d.kind !== 'refused') throw new Error(`expected a refusal, got ${d.kind}`);
    return d.reason;
  };
  it('no live registration', async () => expect(await reason(decide(factsFor([], utxos)))).toMatch(/no live registration/));
  it('exactly one: never removes the last', async () => expect(await reason(decide(factsFor([live3[0]], utxos)))).toMatch(/exactly one live registration.*never removes the last/));
  it('--keep not live, listing the live ones', async () => {
    const r = await reason(decide(factsFor(live3, utxos), { keep: `${'f'.repeat(64)}#0` }));
    expect(r).toMatch(/is not one of this key's 3 live registrations/);
    for (const x of live3) expect(r).toContain(refOf(x));
  });
  it('the kept registration\'s DUST key is malformed', async () => {
    const bad = reg('ff0011');
    expect(await reason(decide(factsFor([bad, live3[1]], utxos), { keep: refOf(bad) }))).toMatch(/malformed DUST key.*Keep another one/);
  });
  it('no ADA-only UTXO for collateral', async () => expect(await reason(decide(factsFor(live3, [cnight(1_000_000_000n)])))).toMatch(/no ADA-only UTXO/));
  it('a script returns more than the ceiling', async () => expect(await reason(decide(factsFor(live3, utxos), {}, evaluator(3n)))).toMatch(/more than the kit's ceilings/));
  it('over the per-transaction units: --no-rotate, then split', async () => {
    const tight = { ...PARAMS, plutus: { ...PARAMS.plutus, maxTxExMem: 200_000n } };
    expect(await reason(decide(factsFor(live3, utxos, { params: tight })))).toMatch(/over the per-transaction maximum.*--no-rotate.*split/);
  });
  it('cNIGHT at a script-payment address when rotating', async () => {
    const scriptAddr = CSL.BaseAddress.new(0, CSL.Credential.from_scripthash(CSL.ScriptHash.from_hex('ab'.repeat(28))), CSL.Credential.from_keyhash(CSL.Ed25519KeyHash.from_hex(stake.hash))).to_address().to_bech32('addr_test');
    const atScript: StakeUtxo = { ...cnight(5n), address: scriptAddr };
    expect(await reason(decide(factsFor(live3, [...utxos, atScript])))).toMatch(/script-payment address/);
  });
});

describe('deregister --keep: the invariants catch a mutated transaction or context', async () => {
  const { d, ctx, live, utxos } = await scenario();
  const tx = d.built.tx;
  const fails = (t: Uint8Array, c: DeregisterContext = ctx) => checkDeregister(t, c).failures.join('\n');
  it('the unmutated build passes', () => expect(fails(tx)).toBe(''));
  it('--keep names a registration the transaction spends', () => expect(fails(tx, { ...ctx, keep: refOf(live[1]) })).toMatch(/spends the registration --keep names[\s\S]*is not spent/));
  it('a live registration left unspent', () => {
    const extra = reg();
    expect(fails(tx, { ...ctx, registrations: new Map([...ctx.registrations, [refOf(extra), extra]]) })).toMatch(/is not spent: every live registration except --keep/);
  });
  it('a spent registration whose datum names another key', () => {
    const other = { ...live[1], datum: registrationDatumHex(Buffer.from(newKey().hash, 'hex'), Buffer.from(DUST_A, 'hex')) };
    expect(fails(tx, { ...ctx, registrations: new Map([...ctx.registrations, [refOf(other), other]]) })).toMatch(/datum does not name this stake key/);
  });
  it('a burn of the wrong amount', () => {
    const mint = CSL.Mint.new_from_entry(CSL.ScriptHash.from_hex(policy), CSL.MintAssets.new_from_entry(CSL.AssetName.new(new Uint8Array()), CSL.Int.new_i32(-1)));
    expect(fails(editBody(tx, (body) => body.set_mint(mint)))).toMatch(/not exactly −2/);
  });
  it('another required signer', () => expect(fails(editBody(tx, (b) => { const s = CSL.Ed25519KeyHashes.new(); s.add(CSL.Ed25519KeyHash.from_hex(newKey().hash)); b.set_required_signers(s); }))).toMatch(/required signers/));
  it('a cNIGHT UTXO not rotated', () => {
    const more = cnight(7n);
    expect(fails(tx, { ...ctx, utxos: new Map([...ctx.utxos, [refOf(more), more]]) })).toMatch(/is not spent: rotating/);
  });
  it('a fee that is not the minimum for the size and units', () => expect(fails(tx, { ...ctx, params: { ...ctx.params, minFeeB: ctx.params.minFeeB + 1n } })).toMatch(/not the minimum/));
  it('the mint redeemer changed from Burn to Create', () => {
    const parts = txParts(tx);
    const hex = toHex(parts.witnessSet);
    const t2 = txFromParts({ ...parts, witnessSet: fromHex(hex.replace('d87a80', 'd87980')) });
    expect(fails(t2)).toMatch(/not Burn/);
  });
  it('a TTL at or before the tip', () => expect(fails(tx, { ...ctx, tipSlot: d.built.ttlSlot })).toMatch(/TTL/));
  it('an input that is not one of the key\'s UTXOs', () => expect(fails(tx, { ...ctx, utxos: new Map([...ctx.utxos].filter(([k]) => k !== refOf(utxos[0]))) })).toMatch(/neither one of the stake key's UTXOs/));
  it('total units are the sum of every redeemer', () => {
    const t = totalUnits(d.built.units);
    expect(t.mem).toBe(d.built.units.spends.reduce((s, u) => s + u.mem, 0n) + d.built.units.burn.mem);
  });
});

describe('deregister --keep: the summary', async () => {
  const { d, f, opts } = await scenario();
  const s = deregisterSummaryOf(f, d.built, d.result.deregister, d.evaluated, { now: NOW, keep: opts.keep, rotate: true });
  const text = deregisterSummaryText(s, { prefix: 'deregister', cbor: 'deregister.cbor.hex', envelope: 'deregister.tx.json' }).join('\n');
  it('marks KEPT and REMOVED, names the kept DUST address, and says the DUST addresses differ', () => {
    expect(s.registrations.map((r) => r.status)).toEqual(['KEPT', 'REMOVED', 'REMOVED']);
    expect(text).toMatch(/KEPT {5}d0/);
    expect(text).toMatch(/DUST goes to the kept registration's address/);
    expect(text).toMatch(/name 2 different DUST addresses/);
    expect(text).toMatch(/Mint: −2 auth token/);
    expect(text).toMatch(/with the 3\.17216 ADA the removed registrations locked/);
  });
  it('explains rotation with the measured wording only', () => {
    expect(text).toMatch(/never counts cNIGHT created or moved while the key has two or more registrations/);
    expect(text).not.toMatch(/keeps generating/);
  });
});

describe('deregister --keep: the command', () => {
  it('writes the four files, and refuses without --keep', async () => {
    const { f, live } = await scenario();
    const written = new Map<string, string>();
    const base = { log: () => {}, error: (l: string) => errs.push(l), writeFile: (p: string, t: string) => void written.set(p.split('/').pop()!, t), fileExists: () => false, now: () => NOW, env: {}, fetcher: async () => { throw new Error('no network in tests'); }, readFile: () => '' };
    const errs: string[] = [];
    const deps = { ...base, gather: async () => f, evaluate: evaluator() } as unknown as Parameters<typeof runDeregister>[2];
    const a = addr();
    expect(await runDeregister(a, { network: 'preprod', keep: refOf(live[0]) }, deps)).toBe(0);
    expect([...written.keys()].sort()).toEqual(['deregister.cbor.hex', 'deregister.summary.json', 'deregister.summary.txt', 'deregister.tx.json']);
    expect(await runDeregister(a, { network: 'preprod' }, deps)).toBe(1);
    expect(errs.join('\n')).toMatch(/--keep <tx hash>#<index> is required/);
  });
});

describe('assemble a deregistration', async () => {
  const { d, f, opts, live } = await scenario();
  const summary: DeregisterSummary = deregisterSummaryOf(f, d.built, d.result.deregister, d.evaluated, { now: NOW, keep: opts.keep, rotate: true });
  const txId = summary.txId;
  const vkey = (k: Key): CSL.Vkeywitness => CSL.make_vkey_witness(CSL.TransactionHash.from_hex(txId), k.priv);
  const cip30 = (...ws: CSL.Vkeywitness[]): string => {
    const set = CSL.TransactionWitnessSet.new();
    const v = CSL.Vkeywitnesses.new();
    for (const w of ws) v.add(w);
    set.set_vkeys(v);
    return set.to_hex();
  };
  async function run(witness: string, o: { live?: RegistrationUtxo[]; cnight?: CnightUtxo[]; offline?: boolean } = {}) {
    const written = new Map<string, string>();
    const out: string[] = [];
    const err: string[] = [];
    const files: Record<string, string> = { 'deregister.summary.json': JSON.stringify(summary), 'deregister.cbor.hex': toHex(d.built.tx), 'deregister.tx.json': textEnvelope('Unwitnessed Tx ConwayEra', d.built.tx), 'w.hex': witness };
    const code = await runAssemble('deregister.cbor.hex', ['w.hex'], { offline: o.offline }, {
      readFile: (p) => { const k = p.split('/').pop()!; if (!(k in files)) throw new Error('ENOENT'); return files[k]; },
      writeFile: (p, t) => written.set(p.split('/').pop()!, t),
      fileExists: () => false,
      log: (l) => out.push(l),
      error: (l) => err.push(l),
      now: () => NOW,
      registrations: async () => ({ live: o.live ?? live, tokenless: [] }),
      cnight: async () => o.cnight ?? [{ ref: summary.rotated[0], star: 1_000_000_000n } as CnightUtxo],
    });
    return { code, written, out: out.join('\n'), err: err.join('\n') };
  }
  it('both witnesses → signed, same id, script and redeemers kept', async () => {
    const r = await run(cip30(vkey(pay), vkey(stake)));
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const signed = fromHex(r.written.get('signed.cbor.hex')!.trim());
    expect(CSL.FixedTransaction.from_bytes(signed).transaction_hash().to_hex()).toBe(txId);
    for (const k of [5, 7]) expect(toHex(witnessEntry(txParts(signed).witnessSet, k)!)).toBe(toHex(witnessEntry(txParts(d.built.tx).witnessSet, k)!));
    expect(signed.length).toBe(summary.signedBytes);
    expect(r.out).toMatch(/registrations are as recorded/);
  });
  it('refuses without the stake witness', async () => expect((await run(cip30(vkey(pay)))).err).toMatch(/missing the signature of the stake key/));
  it('refuses a registration made since', async () => {
    const r = await run(cip30(vkey(pay), vkey(stake)), { live: [...live, reg()] });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/1 new registration\(s\) since deregister ran/);
  });
  it('refuses when the kept registration is gone', async () => expect((await run(cip30(vkey(pay), vkey(stake)), { live: live.slice(1) })).err).toMatch(/registration to keep.*is no longer live/));
  it('refuses when a removed one is already gone', async () => expect((await run(cip30(vkey(pay), vkey(stake)), { live: [live[0], live[1]] })).err).toMatch(/were removed after deregister ran/));
  it('says it is already on chain when only the kept one is left', async () => expect((await run(cip30(vkey(pay), vkey(stake)), { live: [live[0]] })).err).toMatch(/already on chain/));
  it('refuses cNIGHT the transaction does not re-create', async () => {
    const r = await run(cip30(vkey(pay), vkey(stake)), { cnight: [{ ref: summary.rotated[0], star: 1n } as CnightUtxo, { ref: `${'9'.repeat(64)}#0`, star: 5n } as CnightUtxo] });
    expect(r.err).toMatch(/does not re-create/);
  });
  it('--offline warns and skips the read', async () => {
    const r = await run(cip30(vkey(pay), vkey(stake)), { offline: true, live: [] });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/WARNING: --offline/);
  });
});
