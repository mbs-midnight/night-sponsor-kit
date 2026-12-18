// register: what is read from Cardano (one serializable object, so a recorded
// copy replays offline), and the decision made from it plus the script
// evaluator. register-design.md §3–§5.
import { dustKeyIssue, stakeAddressOf } from '../cardano/address.js';
import { toHex } from '../cardano/cbor.js';
import { refOf, type StakeUtxo } from '../cardano/invariants.js';
import { cardanoParams, type CardanoParams, type KoiosClient, type PlutusParams } from '../cardano/koios.js';
import type { Evaluator, ExUnits } from '../cardano/ogmios.js';
import { checkRegister, UNITS_CEILING, type RegisterResult } from '../cardano/register-invariants.js';
import { buildRegister, RegisterRefused, type BuiltRegister } from '../cardano/register-tx.js';
import { credentialsForDust, liveRegistrations, registrationHistory, type HistoryEvent, type Registration } from '../cardano/registrations.js';
import { NETWORKS, type NetworkKey } from '../networks.js';
import { stakeUtxos } from '../split/facts.js';

export interface RegisterFacts {
  net: NetworkKey;
  /** When the facts were read, Unix seconds. */
  now: number;
  stake: string;
  credential: string;
  /** The DUST key the registration names, hex (at most 33 bytes; dustKeyIssue). */
  dustKey: string;
  live: Registration[];
  /** Registrations made and removed in the key's recent history. */
  history: HistoryEvent[];
  /** Other stake keys registered to this DUST key. */
  sharedWith: string[];
  utxos: StakeUtxo[];
  params: CardanoParams;
}

export interface GatherRegisterInput {
  net: NetworkKey;
  credential: string;
  dustKey: string;
  now: number;
  koios: KoiosClient;
}

export async function gatherRegisterFacts(i: GatherRegisterInput): Promise<RegisterFacts> {
  const net = NETWORKS[i.net];
  const stake = stakeAddressOf(net, i.credential);
  const live = await liveRegistrations(i.koios, net, i.credential);
  const sharedWith = await credentialsForDust(i.koios, net, i.dustKey, i.credential);
  const { events: history } = await registrationHistory(i.koios, net, stake, i.credential);
  const utxos = await stakeUtxos(i.koios, stake);
  const params = await cardanoParams(i.koios);
  return { net: i.net, now: i.now, stake, credential: i.credential, dustKey: i.dustKey, live, history, sharedWith, utxos, params };
}

export interface RegisterOptions {
  ttlHours: number;
  /** Re-create every cNIGHT UTXO in the registration (the default); false with --no-rotate. */
  rotate: boolean;
  /** UTXOs the ledger does not hold, passed to the evaluator (the dry build only). */
  additionalUtxos?: StakeUtxo[];
}

export interface Evaluated {
  /** The first evaluation (placeholder units), and the final one. */
  first: ExUnits;
  final: ExUnits;
}

export type RegisterDecision =
  | { kind: 'refused'; reason: string }
  | { kind: 'invariant-failed'; built: BuiltRegister; result: RegisterResult }
  | { kind: 'built'; built: BuiltRegister; result: RegisterResult & { register: NonNullable<RegisterResult['register']> }; evaluated: Evaluated };

export const NO_REREGISTER = 'Do not register this key anywhere else until this transaction is on chain or has expired.';

/** The 5 % margin over the evaluated budget, rounded up. */
export const withMargin = (u: ExUnits): ExUnits => ({ mem: (u.mem * 105n + 99n) / 100n, steps: (u.steps * 105n + 99n) / 100n });

async function mintBudget(evaluate: Evaluator, tx: Uint8Array, additional: StakeUtxo[] | undefined): Promise<ExUnits> {
  const r = await evaluate(toHex(tx), additional);
  const mints = r.filter((e) => e.purpose === 'mint' && e.index === 0);
  if (r.length !== 1 || mints.length !== 1) throw new RegisterRefused(`the script evaluation returned ${JSON.stringify(r.map((e) => `${e.purpose}#${e.index}`))}, not one budget for the mint`);
  return { mem: mints[0].mem, steps: mints[0].steps };
}

/** Preconditions, the build with two evaluations, and the invariants. */
export async function decideRegister(f: RegisterFacts, o: RegisterOptions, evaluate: Evaluator): Promise<RegisterDecision> {
  const net = NETWORKS[f.net];
  const refused = (reason: string): RegisterDecision => ({ kind: 'refused', reason });

  if (f.live.length) {
    const refs = f.live.map(refOf).join(', ');
    return refused(`this stake key already has ${f.live.length === 1 ? 'a live registration' : `${f.live.length} live registrations`} on Cardano ${f.net} (${refs}). A second one would stop all DUST generation for the key. Run \`night-sponsor-kit check ${f.stake}\` to see its state. Do not register again.`);
  }
  const keyIssue = dustKeyIssue(f.dustKey);
  if (keyIssue) return refused(`${keyIssue}.`);
  const plutus = f.params.plutus;
  if (!plutus) return refused(`Koios returned no Plutus parameters (prices, collateral, PlutusV3 cost model) for epoch ${f.params.epoch}; a registration cannot be built without them.`);
  const params = f.params as CardanoParams & { plutus: PlutusParams };

  const build = (units: ExUnits): BuiltRegister => buildRegister({ net, params, credential: f.credential, dustKey: f.dustKey, utxos: f.utxos, ttlHours: o.ttlHours, units, rotate: o.rotate });
  let built: BuiltRegister;
  let evaluated: Evaluated;
  try {
    const placeholder = build(UNITS_CEILING);
    const first = await mintBudget(evaluate, placeholder.tx, o.additionalUtxos);
    const declared = withMargin(first);
    if (declared.mem > UNITS_CEILING.mem || declared.steps > UNITS_CEILING.steps) {
      return refused(`the script evaluation asks for ${first.mem} mem and ${first.steps} steps, above the kit's ceiling (${UNITS_CEILING.mem}, ${UNITS_CEILING.steps}; 10× the measured budget). The evaluator or the script changed; nothing was built.`);
    }
    built = build(declared);
    const final = await mintBudget(evaluate, built.tx, o.additionalUtxos);
    if (final.mem > declared.mem || final.steps > declared.steps) {
      return refused(`the final transaction needs ${final.mem} mem and ${final.steps} steps, more than the ${declared.mem} and ${declared.steps} it declares. Nothing was built; run register again.`);
    }
    evaluated = { first, final };
  } catch (e) {
    if (e instanceof RegisterRefused) return refused(e.message);
    throw e;
  }

  const utxos = new Map(f.utxos.map((u) => [refOf(u), u]));
  for (const u of o.additionalUtxos ?? []) utxos.set(refOf(u), u);
  const result = checkRegister(built.tx, { net, params, credential: f.credential, dustKey: f.dustKey, utxos, tipSlot: f.params.tipSlot, rotate: o.rotate });
  if (result.failures.length || !result.register) return { kind: 'invariant-failed', built, result };
  return { kind: 'built', built, result: { ...result, register: result.register }, evaluated };
}
