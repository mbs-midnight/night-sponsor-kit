// deregister --keep: what is read from Cardano (one serializable object, so a
// recorded copy replays offline), and the decision made from it plus the script
// evaluator. docs/drafts/deregister-keep-design.md §3–§5.
import { dustKeyIssue, stakeAddressOf } from '../cardano/address.js';
import { toHex } from '../cardano/cbor.js';
import { checkDeregister, type DeregisterResult } from '../cardano/deregister-invariants.js';
import { buildDeregister, burnCeiling, DeregisterRefused, overLimit, spendCeiling, totalUnits, type BuiltDeregister, type DeregisterUnits } from '../cardano/deregister-tx.js';
import { refOf, type StakeUtxo } from '../cardano/invariants.js';
import { cardanoParams, type CardanoParams, type KoiosClient, type PlutusParams } from '../cardano/koios.js';
import type { Evaluator, ExUnits } from '../cardano/ogmios.js';
import { registrationUtxos, type RegistrationUtxo } from '../cardano/registrations.js';
import { NETWORKS, type NetworkKey } from '../networks.js';
import { withMargin } from '../register/facts.js';
import { stakeUtxos } from '../split/facts.js';

export interface DeregisterFacts {
  net: NetworkKey;
  /** When the facts were read, Unix seconds. */
  now: number;
  stake: string;
  credential: string;
  /** Every live registration of the key, oldest first. */
  live: RegistrationUtxo[];
  /** Validator UTXOs with this key's datum but no auth token: never spent, reported. */
  tokenless: string[];
  utxos: StakeUtxo[];
  params: CardanoParams;
}

export async function gatherDeregisterFacts(i: { net: NetworkKey; credential: string; now: number; koios: KoiosClient }): Promise<DeregisterFacts> {
  const net = NETWORKS[i.net];
  const stake = stakeAddressOf(net, i.credential);
  const { live, tokenless } = await registrationUtxos(i.koios, net, i.credential);
  const utxos = await stakeUtxos(i.koios, stake);
  const params = await cardanoParams(i.koios);
  return { net: i.net, now: i.now, stake, credential: i.credential, live, tokenless, utxos, params };
}

export interface DeregisterOptions {
  /** The registration to keep, "tx#ix". */
  keep: string;
  ttlHours: number;
  rotate: boolean;
  /** UTXOs the ledger does not hold, passed to the evaluator (the dry build only). */
  additionalUtxos?: StakeUtxo[];
}

export interface DeregisterEvaluated {
  first: DeregisterUnits;
  final: DeregisterUnits;
}

export type DeregisterDecision =
  | { kind: 'refused'; reason: string }
  | { kind: 'invariant-failed'; built: BuiltDeregister; result: DeregisterResult }
  | { kind: 'built'; built: BuiltDeregister; result: DeregisterResult & { deregister: NonNullable<DeregisterResult['deregister']> }; evaluated: DeregisterEvaluated };

const fits = (u: ExUnits, c: ExUnits): boolean => u.mem <= c.mem && u.steps <= c.steps;

/** The evaluator's budgets, one per removed registration (in input order) and the burn. */
async function budgets(evaluate: Evaluator, b: BuiltDeregister, additional: StakeUtxo[] | undefined): Promise<DeregisterUnits> {
  const r = await evaluate(toHex(b.tx), additional);
  const spendIx = b.removed.map((reg) => b.inputs.findIndex((u) => refOf(u) === refOf(reg)));
  const spends = spendIx.map((ix) => r.find((e) => e.purpose === 'spend' && e.index === ix));
  const burn = r.filter((e) => e.purpose === 'mint' && e.index === 0);
  if (spends.some((s) => !s) || burn.length !== 1 || r.length !== spendIx.length + 1) {
    throw new DeregisterRefused(`the script evaluation returned ${JSON.stringify(r.map((e) => `${e.purpose}#${e.index}`))}, not one budget per removed registration (inputs ${spendIx.join(', ')}) and one for the burn`);
  }
  return { spends: spends.map((s) => ({ mem: s!.mem, steps: s!.steps })), burn: { mem: burn[0].mem, steps: burn[0].steps } };
}

/** Preconditions, the build with two evaluations, and the invariants. */
export async function decideDeregister(f: DeregisterFacts, o: DeregisterOptions, evaluate: Evaluator): Promise<DeregisterDecision> {
  const net = NETWORKS[f.net];
  const refused = (reason: string): DeregisterDecision => ({ kind: 'refused', reason });
  const listing = f.live.map((r) => `${refOf(r)} (block ${new Date(r.time * 1000).toISOString().replace('.000Z', 'Z')})`).join(', ');

  if (f.live.length === 0) return refused(`this stake key has no live registration on Cardano ${f.net}; there is nothing to remove. Run \`night-sponsor-kit check ${f.stake}\`.`);
  if (f.live.length === 1) return refused(`this stake key has exactly one live registration (${listing}), which is what Midnight needs. \`deregister --keep\` only removes duplicates; it never removes the last registration.`);
  const kept = f.live.find((r) => refOf(r) === o.keep);
  if (!kept) return refused(`--keep ${o.keep} is not one of this key's ${f.live.length} live registrations: ${listing}. Name one of them.`);
  const keyIssue = kept.dust === undefined ? 'its datum carries no DUST key the kit can read' : dustKeyIssue(kept.dust);
  if (keyIssue) return refused(`the registration --keep names (${o.keep}) has a malformed DUST key: ${keyIssue}. Midnight maps it, but nothing would ever generate DUST to it. Keep another one.`);
  const plutus = f.params.plutus;
  if (!plutus) return refused(`Koios returned no Plutus parameters for epoch ${f.params.epoch}; a deregistration cannot be built without them.`);
  const params = f.params as CardanoParams & { plutus: PlutusParams };

  const build = (units?: DeregisterUnits): BuiltDeregister => buildDeregister({ net, params, credential: f.credential, keep: o.keep, registrations: f.live, utxos: f.utxos, ttlHours: o.ttlHours, rotate: o.rotate, units });
  let built: BuiltDeregister;
  let evaluated: DeregisterEvaluated;
  try {
    const placeholder = build();
    const n = placeholder.inputs.length;
    const first = await budgets(evaluate, placeholder, o.additionalUtxos);
    const declared: DeregisterUnits = { spends: first.spends.map(withMargin), burn: withMargin(first.burn) };
    const over = [...declared.spends.map((u) => !fits(u, spendCeiling(n))), !fits(declared.burn, burnCeiling(n))].some(Boolean);
    if (over) return refused(`the script evaluation asks for more than the kit's ceilings (2× the measured cost for ${n} inputs): ${JSON.stringify({ spends: first.spends.map((u) => `${u.mem}/${u.steps}`), burn: `${first.burn.mem}/${first.burn.steps}` })}. The evaluator or the script changed; nothing was built.`);
    const total = totalUnits(declared);
    if (total.mem > plutus.maxTxExMem || total.steps > plutus.maxTxExSteps) {
      return refused(overLimit(`its scripts need ${total.mem} mem and ${total.steps} steps (5 % margin), over the per-transaction maximum (${plutus.maxTxExMem}, ${plutus.maxTxExSteps})`, placeholder.removed.length, placeholder.rotations.flatMap((r) => r.from).length, placeholder.rotations.length));
    }
    built = build(declared);
    const final = await budgets(evaluate, built, o.additionalUtxos);
    const short = final.spends.some((u, j) => !fits(u, declared.spends[j])) || !fits(final.burn, declared.burn);
    if (short) return refused('the final transaction needs more execution units than it declares. Nothing was built; run deregister again.');
    evaluated = { first, final };
  } catch (e) {
    if (e instanceof DeregisterRefused) return refused(e.message);
    throw e;
  }

  const utxos = new Map(f.utxos.map((u) => [refOf(u), u]));
  for (const u of o.additionalUtxos ?? []) if (u.address !== net.mappingValidator) utxos.set(refOf(u), u);
  const result = checkDeregister(built.tx, { net, params, credential: f.credential, keep: o.keep, registrations: new Map(f.live.map((r) => [refOf(r), r])), utxos, tipSlot: f.params.tipSlot, rotate: o.rotate });
  if (result.failures.length || !result.deregister) return { kind: 'invariant-failed', built, result };
  return { kind: 'built', built, result: { ...result, deregister: result.deregister }, evaluated };
}
