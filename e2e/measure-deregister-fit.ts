// How many registrations one `deregister --keep` transaction can remove
// (docs/drafts/deregister-keep-design.md §3): size and execution units.
// Builds synthetic deregistrations, with every input fabricated and passed to
// Ogmios as additionalUtxo, and evaluates them through Koios's keyless /ogmios
// endpoint (read-only: nothing is signed or submitted, nothing on chain is
// spent). The scripts are the real validators; the parameters are each
// network's current epoch.
// Usage: npx tsx e2e/measure-deregister-fit.ts <mainnet|preprod> <removed>[:<rotated cNIGHT UTXOs>] ...
import * as CSL from '@emurgo/cardano-serialization-lib-nodejs';
import { concat, txFromParts } from '../src/cardano/cbor.js';
import { cardanoParams, koiosClient } from '../src/cardano/koios.js';
import { MAPPING_SCRIPT } from '../src/cardano/mapping-script.js';
import type { ExUnits } from '../src/cardano/ogmios.js';
import { scriptDataHash } from '../src/cardano/plutus.js';
import { signedSizeAndFee } from '../src/cardano/register-tx.js';
import { minAdaFor, placeholderBaseAddress, registrationDatumHex, validatorHash } from '../src/cardano/sizing.js';
import { NETWORKS, type NetworkKey } from '../src/networks.js';

const net = NETWORKS[process.argv[2] as NetworkKey];
if (!net) throw new Error('first argument: mainnet or preprod');
const cases = process.argv.slice(3).map((c) => { const [r, n] = c.split(':'); return { removed: Number(r), rotated: Number(n ?? 0) }; });

const fetcher = (u: string, i?: RequestInit) => fetch(u, i);
const koios = koiosClient(fetcher, net, process.env);
const params = await cardanoParams(koios);
const plutus = params.plutus!;

const big = (n: bigint) => CSL.BigNum.from_str(n.toString());
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const stakeHash = Buffer.from(fill(28, 0x22)).toString('hex'); // the placeholder base address's stake key
const base = placeholderBaseAddress(net);
const policy = validatorHash(net);
const script = CSL.PlutusScript.new_v3(Buffer.from(MAPPING_SCRIPT[net.key], 'hex'));
const datum = registrationDatumHex(fill(28, 0x22), Uint8Array.from([0x83, ...fill(32, 0x5a)]));
const txid = (tag: number, n: number) => tag.toString(16).padStart(2, '0') + n.toString(16).padStart(62, '0');

for (const c of cases) {
  type In = { tx: string; ix: number; kind: 'reg' | 'cnight' | 'ada'; lovelace: bigint };
  const ins: In[] = [
    ...Array.from({ length: c.removed }, (_, n) => ({ tx: txid(0xd0, n), ix: 0, kind: 'reg' as const, lovelace: 1_586_080n })),
    ...Array.from({ length: c.rotated }, (_, n) => ({ tx: txid(0xc0, n), ix: 1, kind: 'cnight' as const, lovelace: 1_200_000n })),
    { tx: txid(0xa0, 0), ix: 0, kind: 'ada', lovelace: 10_000_000_000n },
  ].sort((a, b) => a.tx.localeCompare(b.tx) || a.ix - b.ix);
  const star = 100_000_000n;
  const cnightValue = (lovelace: bigint, units: bigint) => {
    const names = CSL.Assets.new();
    names.insert(CSL.AssetName.new(Buffer.from(net.cnightAssetName, 'hex')), big(units));
    const ma = CSL.MultiAsset.new();
    ma.insert(CSL.ScriptHash.from_hex(net.cnightPolicy), names);
    return CSL.Value.new_with_assets(big(lovelace), ma);
  };
  const rotOut = c.rotated ? CSL.TransactionOutput.new(base, cnightValue(0n, star * BigInt(c.rotated))) : undefined;
  const rotLovelace = rotOut ? minAdaFor(rotOut, params) : 0n;

  const build = (units: ExUnits[], fee: bigint): Uint8Array => {
    const txIns = CSL.TransactionInputs.new();
    for (const u of ins) txIns.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(u.tx), u.ix));
    const outs = CSL.TransactionOutputs.new();
    if (c.rotated) outs.add(CSL.TransactionOutput.new(base, cnightValue(rotLovelace, star * BigInt(c.rotated))));
    const inLovelace = ins.reduce((s, u) => s + u.lovelace, 0n);
    outs.add(CSL.TransactionOutput.new(base, CSL.Value.new(big(inLovelace - rotLovelace - fee))));
    const body = CSL.TransactionBody.new_tx_body(txIns, outs, big(fee));
    body.set_ttl(big(BigInt(params.tipSlot + 86_400)));
    body.set_mint(CSL.Mint.new_from_entry(CSL.ScriptHash.from_hex(policy), CSL.MintAssets.new_from_entry(CSL.AssetName.new(new Uint8Array()), CSL.Int.new_i32(-c.removed))));
    const coll = CSL.TransactionInputs.new();
    const a = ins.find((u) => u.kind === 'ada')!;
    coll.add(CSL.TransactionInput.new(CSL.TransactionHash.from_hex(a.tx), a.ix));
    body.set_collateral(coll);
    const signers = CSL.Ed25519KeyHashes.new();
    signers.add(CSL.Ed25519KeyHash.from_hex(stakeHash));
    body.set_required_signers(signers);
    const totalColl = (fee * BigInt(plutus.collateralPercent) + 99n) / 100n;
    body.set_collateral_return(CSL.TransactionOutput.new(base, CSL.Value.new(big(a.lovelace - totalColl))));
    body.set_total_collateral(big(totalColl));
    const redeemers = CSL.Redeemers.new();
    let r = 0;
    ins.forEach((u, i) => {
      if (u.kind !== 'reg') return;
      const x = units[r++];
      redeemers.add(CSL.Redeemer.new(CSL.RedeemerTag.new_spend(), big(BigInt(i)), CSL.PlutusData.from_hex('d87980'), CSL.ExUnits.new(big(x.mem), big(x.steps))));
    });
    const m = units[r];
    redeemers.add(CSL.Redeemer.new(CSL.RedeemerTag.new_mint(), big(0n), CSL.PlutusData.from_hex('d87a80'), CSL.ExUnits.new(big(m.mem), big(m.steps))));
    const scripts = CSL.PlutusScripts.new();
    scripts.add(script);
    const ws = concat(Uint8Array.of(0xa2, 0x05), redeemers.to_bytes(), Uint8Array.of(0x07, 0xd9, 0x01, 0x02), scripts.to_bytes());
    body.set_script_data_hash(CSL.ScriptDataHash.from_hex(scriptDataHash(ws, plutus.costModelV3)));
    return txFromParts({ body: body.to_bytes(), witnessSet: ws, isValid: true, auxiliary: undefined });
  };

  const placeholder = Array.from({ length: c.removed + 1 }, () => ({ mem: 200_000n, steps: 80_000_000n }));
  const tx0 = build(placeholder, 2_000_000n);
  const additional = ins.map((u) => ({
    transaction: { id: u.tx }, index: u.ix,
    address: u.kind === 'reg' ? net.mappingValidator : base.to_bech32(),
    value: u.kind === 'reg' ? { ada: { lovelace: Number(u.lovelace) }, [policy]: { '': 1 } }
      : u.kind === 'cnight' ? { ada: { lovelace: Number(u.lovelace) }, [net.cnightPolicy]: { [net.cnightAssetName]: Number(star) } }
      : { ada: { lovelace: Number(u.lovelace) } },
    ...(u.kind === 'reg' ? { datum } : {}),
  }));
  // koiosEvaluator takes StakeUtxo[]; this needs inline datums, so post directly.
  const answer = await koios.post<{ result?: { validator: { purpose: string; index: number }; budget: { memory: number; cpu: number } }[]; error?: unknown }>('/ogmios', {
    jsonrpc: '2.0', method: 'evaluateTransaction', params: { transaction: { cbor: Buffer.from(tx0).toString('hex') }, additionalUtxo: additional }, id: null,
  });
  if (!answer.result) { console.log(`${net.key} removed=${c.removed} rotated=${c.rotated}: evaluation failed ${JSON.stringify(answer.error).slice(0, 400)}`); continue; }
  const spends = answer.result.filter((x) => x.validator.purpose === 'spend').sort((a, b) => a.validator.index - b.validator.index);
  const mint = answer.result.find((x) => x.validator.purpose === 'mint')!;
  const declared = [...spends, mint].map((x) => ({ mem: BigInt(Math.ceil(x.budget.memory * 1.05)), steps: BigInt(Math.ceil(x.budget.cpu * 1.05)) }));
  const total = declared.reduce((s, x) => ({ mem: s.mem + x.mem, steps: s.steps + x.steps }), { mem: 0n, steps: 0n });
  let fee = 2_000_000n;
  let est = signedSizeAndFee(build(declared, fee), 2, params, total);
  for (let i = 0; i < 6 && est.fee !== fee; i++) { fee = est.fee; est = signedSizeAndFee(build(declared, fee), 2, params, total); }
  const pct = (a: bigint, b: bigint) => ((Number(a) / Number(b)) * 100).toFixed(1);
  const sMem = spends.map((x) => x.budget.memory);
  const sSteps = spends.map((x) => x.budget.cpu);
  console.log([
    `${net.key} removed=${c.removed} rotated=${c.rotated}:`,
    `${est.bytes} bytes of ${params.maxTxSize} (${pct(BigInt(est.bytes), BigInt(params.maxTxSize))} %);`,
    `units +5 %: mem ${total.mem} of ${plutus.maxTxExMem} (${pct(total.mem, plutus.maxTxExMem)} %), steps ${total.steps} of ${plutus.maxTxExSteps} (${pct(total.steps, plutus.maxTxExSteps)} %);`,
    `per spend mem ${Math.min(...sMem)}–${Math.max(...sMem)} steps ${Math.min(...sSteps)}–${Math.max(...sSteps)}, burn mem ${mint.budget.memory} steps ${mint.budget.cpu};`,
    `fee ${(Number(fee) / 1e6).toFixed(6)} ADA`,
  ].join(' '));
}
