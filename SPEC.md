# night-sponsor-kit v0.1: specification

Status: **reviewed 2026-12-06**; the review's decisions are applied below and
listed in §10. Built in three pull requests: `plan`, then `check`, then `split`
with `assemble`.

night-sponsor-kit is an open-source TypeScript/Node CLI that turns a NIGHT
Estimator result into a provisioned DUST sponsor: a Cardano stake key that is
registered once for DUST generation and holds its cNIGHT as N equal UTXOs, each
generating DUST for a Midnight wallet that pays other users' fees.

v0.1 has four commands:

| Command | Reads | Writes | Touches keys |
|---|---|---|---|
| `plan <estimator URL>` | NIGHT Estimator API, Koios protocol parameters | `plan.json` and a printed explanation | no |
| `check <stake address>` | Koios, Midnight indexer | printed findings, exit code, optional `check.json` | no |
| `split <stake address>` | Koios, `plan.json` | an **unsigned** Cardano transaction and a summary | no |
| `assemble <unsigned tx> <witness set>…` | files only | the signed transaction CBOR | no (combines signatures made elsewhere) |

The kit never asks for a seed, mnemonic, signing key or wallet password, and
never signs. It never submits a transaction in v0.1.

One plan is one sponsor: **one stake key, one registration, one DUST address**,
holding all of the estimator's UTXOs.

## 1. Background

The facts the kit depends on, each with its source. If a source changes, the
source wins and this table is updated.

| # | Fact | Source |
|---|---|---|
| F1 | cNIGHT is registered per Cardano **stake key**. A registration is a UTXO at the mapping validator with inline datum `Constr0[Constr0[bytes28 stake key hash], bytes dust_address]` and one auth NFT (empty asset name). | servicedesk duplicate-registration runbook; `dust-registration-cli/src/lib/contract.ts` |
| F2 | Midnight treats a stake key as registered only while it has **exactly one** live registration. Two or more means no DUST from any of them. | both servicedesk cNIGHT runbooks; `midnight-node/pallets/cnight-observation` |
| F3 | A cNIGHT UTXO generates DUST only if Midnight observes it being **created while its stake key has exactly one registration**. cNIGHT received before registration, or while there were two, never counts until it moves again. Within one Cardano transaction the node handles a registration before cNIGHT spends and creates, so cNIGHT re-created in the registration transaction counts. Removals come first of all, so cNIGHT re-created in the transaction that removes a duplicate counts too (measured on Preview). | after-registration runbook, Root cause 5; midnight-node `node-2.1.101`: `pallets/cnight-observation/src/lib.rs` 791–801 (`handle_create`), 693–737 (`handle_registration`); `primitives/cnight-observation/src/lib.rs` 433–440 (`ordering_rank`) |
| F4 | The cNgD DApp's register transaction spends **every** cNIGHT UTXO in the wallet and returns it in a new UTXO, so it counts. The kit's `register` does the same by default (rotation), returning the cNIGHT to each address it came from. | `dustTransactionsUtils.ts` (`collectFrom(cnightUtxos)`), cited by the runbook; `dust-registration-cli` `build-tx` |
| F5 | Midnight sees a Cardano event about 12 hours after it (Mainnet, Preprod), 2.5 hours on Preview. Registrations and new cNIGHT UTXOs both wait. | docs `guides/manage-dust`, `networks-and-environments`; DApp `IndexerSyncBanner.tsx` |
| F6 | The cNgD DApp locks a constant 1.58608 ADA (1,586,080 lovelace) in the registration UTXO, returned when the registration is removed, and asks for at least 2.5 ADA in total; the rest is the fee. The ledger minimum for that output (33-byte DUST key, 4,310 lovelace/byte) is **1,353,340** lovelace, which is what the leanest live mainnet registrations lock. | docs `guides/manage-dust`; DApp `src/config/transactionConstants.ts`@09b6db9; Koios sample of the mainnet validator, 2026-12-06 (`test/fixtures/koios/mainnet-registrations.json`) |
| F7 | DUST parameters (Mainnet, Preprod and Preview identical as of 2026-09-30): `nightDustRatio` 5,000,000,000 SPECK per STAR (cap 5 DUST per NIGHT), `generationDecayRate` 8,267 SPECK per STAR per second, so time to cap = 604,815 s (about 7 days). Generation is linear. | docs `guides/manage-dust` (`DustParameters`); estimator `parameters.dust` |
| F8 | Each registered NIGHT UTXO backs one DUST coin, and a wallet can have one transaction in flight per DUST coin. The wallet spends the smallest coin first, so the UTXOs should be equal. **Measured for Midnight-native NIGHT, and for cNIGHT on Preview (docs/e2e-preview.md: 10 coins, 10 in flight, the 11th refused).** | estimator `src/model.js` (concurrency comment, SDK 2.0.1 measurement 2026-12-06) |
| F9 | Re-creating cNIGHT on the same DUST address: each new output starts at zero, and the old output decays at the rate the new ones grow. The total stays flat until the old DUST is spent or has decayed, then grows again. Cost: nothing for an idle key at its cap; a key below its cap, or one spending steadily, loses the growth it would have had, up to the old DUST. Only a changed DUST address starts the key's total from zero. **Checked on preprod key D, 2026-12-22: old + new outputs = 2,067.428 − 4.555 (a duplicate's gap) = 2,062.873 DUST.** | midnight-ledger `ledger/src/dust.rs` `DustOutput::updated_value`; docs `guides/manage-dust`; `docs/drafts/deregister-keep-design.md` §7 |
| F10 | The indexer's `dustGenerationStatus` reads only the newest generating UTXO for a DUST address; `dustGenerations` aggregates all of them per registration. Neither lists individual cNIGHT UTXOs. The `dustGenerations(dustAddress, startIndex, endIndex)` subscription does, one item per DUST generation output (`value` STAR, `ctime`, `backingNight`). | `midnight-indexer` `schema-v4.graphql`; after-registration runbook, Root cause 6 |
| F11 | Mainnet and Preprod Midnight indexers are served by Demeter (beta), header `dmtr-api-key`, one key per network; Blockfrost's preprod indexer ends 2026-12-30. Demeter serves the upstream v4 schema except the wallet operations `connect`, `disconnect` and `shieldedTransactions`. Preview's indexer is public. | https://demeter.run/docs/midnight (read 2026-12-21); docs/drafts/demeter-migration.md (checks 1–4 passed on preprod) |

Network constants (from `midnight-node/res/<network>/cnight-config.json`, as
copied into the servicedesk script):

| Network | Mapping validator | cNIGHT policy | Asset name | Wait |
|---|---|---|---|---|
| mainnet | `addr1w9e7ft4rrdd4rkdseguxr9hudfxyytm5ckh2qy0yhz7lfeg9lvhq7` | `0691b2fe…5af1fa` | `4e49474854` | 12 h |
| preprod | `addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng` | `d2dbff62…f68af1` | empty | 12 h |
| preview | same as preprod, on Cardano preview | `d2dbff62…f68af1` | empty | 2.5 h |

A unit test asserts these against a recorded copy of the node's
`cnight-config.json` files, so a change upstream fails CI instead of silently
pointing users at the wrong validator.

### What this means for the order of operations

F3 and F4 together fix the sequence:

1. **Register once**, with `register` (§4a) or in the cNgD DApp. Both re-create the
   cNIGHT already held in the registration transaction, so it counts (F3, F4): the DApp
   into one UTXO, `register` back at each address it came from.
2. **Split** that UTXO into N equal UTXOs at addresses carrying the same stake
   credential, as soon as the registration is in a Cardano block. Each new UTXO is
   created while the key has exactly one registration, so each counts (F3). There is
   no need to wait for Midnight to apply the registration. Midnight reads Cardano in
   order, so it applies the registration before the split's UTXOs, and they count from
   the split's block. This was measured on preprod (key A, 2026-12-17) and on mainnet
   (Dec 2026, docs/e2e-mainnet.md). `split --allow-before-active` does it; `check`
   says SPLIT next.
3. **Wait** once, until Midnight has observed both.
4. **Ramp**: each UTXO's DUST grows linearly from zero (F7, F9).

Splitting before registering is wasted: registration re-creates the cNIGHT anyway
(F4). `plan` and `split` say this.

## 2. Survey: what exists and what the kit reuses

| Source | What it does | What the kit takes |
|---|---|---|
| `night-splitter` (`src/cardano/`) | Browser app. Splits cNIGHT into N equal self-sent UTXOs via CIP-30 with `@emurgo/cardano-serialization-lib-browser`: input selection (all NIGHT UTXOs, then ADA-only largest first), per-output min-ADA via `min_ada_for_output`, self-send invariant re-checked on the decoded body. Protocol parameters are **hard-coded**; no validity interval; remainder goes to the last output. | `plan.ts` (selection, `assertSelfOnly`) and the build logic in `tx.ts`, ported to the Node CSL package. Changes: protocol parameters from Koios, inputs from Koios instead of CIP-30, a TTL, remainder spread one STAR at a time, outputs limited to the inputs' payment credentials and the registered stake credential instead of "same address", output is unsigned CBOR instead of `signTx`. Network table. |
| `dust-registration-cli` | Lucid + Blockfrost CLI that **holds a mnemonic** and builds, signs and submits the registration transaction (mint auth NFT, datum to validator, `collectFrom` all cNIGHT). `check-registration` reads `dustGenerationStatus` from an `/api/v3` indexer URL. | Only facts: datum layout, `LOVELACE_FOR_REGISTRATION` = 1,586,080, `MIN_ADA_FOR_REGISTRATION` = 2.5, the validator CBOR (to compute the registration output's min-ADA). Its key handling and registration builder are out of scope. |
| `fee-estimator-2/dust_budget_monitor.py` | Fleet fuel gauge. Polls `dustGenerationStatus` per reward address, computes fill %, net drain from the time derivative of `currentCapacity`, runway, and a min-across-wallets rollup; offline `--plan`. Probes the schema before trusting fields. | The idea of reporting the **minimum** across UTXOs rather than the sum, the schema probe, and the rule that `currentCapacity` is generation before fees, not a balance. The runway/burn logic belongs to a later `watch`. |
| servicedesk `check-dust-registration.mjs` | Read-only, dependency-free diagnosis for one stake key: live registrations at the validator (Koios, datum `like` filter), registration history, cNIGHT held split by age, Midnight's view (`dustGenerationStatus`, `dustGenerations`), other keys sharing the DUST address, then one verdict line (`WAIT`, `REGISTRATION`, `NIGHT`, `ESCALATE`, `DUST ok`) and an exit code. Tested offline against a recorded answer file. Apache-2.0. | The most reuse. `bech32`, `stakeKeyOf`, `parseDatum`, `liveRegistrations`, `history`, `cnightHeld`, `sharedKeys`, the Blockfrost token redaction, and the finding style with "Do not register again". Ported to TypeScript with attribution. Its recorded-fixture test pattern becomes ours. |
| servicedesk after-registration runbook | Symptom table and root causes: 12 h wait, stale DApp view, one registration per key, F3, DApp figures counting only the newest UTXO, ledger 9 reset. | Finding wording and the runbook links each finding points to. |
| servicedesk duplicate-registration runbook | Why duplicates happen (DApp filters by stake key **and** DUST key; chain counts by stake key), Koios diagnostic, remediation (fresh wallet, targeted de-registration, register-once script), the "never re-submit because the screen didn't update" rule. | `check`'s duplicate finding and its guidance. We do not ship its de-registration or register scripts. |
| `midnight-examples/examples/private-party` | Sponsorship reference: user proves, balances `['shielded','unshielded']`, signs and binds; sponsor balances `['dust']` with `balanceFinalizedTransaction`, signs, submits. Demo HTTP service (`POST /sponsor`), no auth. midnight-js 6.0.0, wallet-sdk 2.0.1. | Nothing in v0.1 (sponsoring is out of scope). It is the target the provisioned wallet plugs into; the README links it as "next step". |
| docs `guides/manage-dust` | cNgD DApp registration steps, the 1.58608 ADA lock, 12 h wait, "don't register again while you wait", `dustGenerationStatus` fields and units, `DustParameters` and Mainnet values, wallet-side `state.dust.balance()`. | F5 to F7, units (10^6 STAR per NIGHT, 10^15 SPECK per DUST), the parameter names `plan` prints. |
| NIGHT Estimator `/api/estimate` (API v2, model 3.1.0) | `GET` with `tx=<type>:<per day>` and optional peak/UTXO parameters; returns `recommendedNight`, `wallets.{walletCount, utxoCountPerWallet, utxoCount, nightPerUtxo, dustPerUtxoWhenFull, largestFeeDust}`, `reservoir.usedByWorstStretchDust`, `parameters.dust.{dustPerNightPerDay, timeToCapSeconds}`, `warnings`, `pageUrl`, `commit`. No auth, CORS open. | Consumed read-only. The kit pins `apiVersion: "2"`. |

## 3. Command: `plan`

```
night-sponsor-kit plan <estimator> [--network mainnet|preprod|preview]
                       [--start <ISO time>] [--out plan.json] [--force]
```

### Input

`<estimator>` is the NIGHT Estimator's shareable page link (`…/?tx=…`), its
API URL (`…/api/estimate?tx=…`), or just the query (`tx=call_light:300`). A
page link becomes `/api/estimate` with the same query. A bare query goes to
`ESTIMATOR_URL`, default `https://night-fee-estimator.vercel.app`; any base URL
is accepted (https, or http to localhost). A URL with no `tx=` is refused: it
would size the estimator's default workload, not the user's.

The kit refuses an answer whose `apiVersion` is not `"2"` (exit 1) and passes
on the estimator's own `errors`/`error` when `ok` is false (exit 2). Estimator
`warnings` and `notes` are copied into the plan and printed.

`--start` dates the timeline (default: now). `--network` (or `NETWORK`) picks
the Cardano protocol parameters and the wait. `plan.json` is not overwritten
without `--force`.

### Layout: one stake key

- **N = `wallets.utxoCount`**, the estimator's total across its wallets.
- **NIGHT to hold = `recommendedNight`**, rounded up to whole STAR.
- **UTXO sizes**: integer division, the remainder one STAR each to the first
  UTXOs, so sizes differ by at most 1 STAR and sum exactly.
- **`walletCount` is ignored**, and the plan says why: one stake key registers
  one DUST address, i.e. one Midnight wallet; a wallet can have one
  transaction in flight per DUST coin, so one wallet with N coins has the
  concurrency of W wallets with N/W each. The estimator's
  `utxoCountPerWallet` is one of its inputs, not a chain limit.

### ADA needed (computed, not guessed)

Cardano protocol parameters come from Koios `/tip` and
`/epoch_params?_epoch_no=<current>`. Min-ADA is the ledger rule
`(160 + |serialized output|) × coinsPerUtxoByte`, computed by CSL
`min_ada_for_output` on outputs shaped like the real ones.

| Line | How | Mainnet today |
|---|---|---|
| Registration lock | **Both values shown.** The ledger minimum for the registration output (validator address, 1 auth NFT under the validator's own script hash, the DApp's datum with a 33-byte DUST key), and the DApp's constant. The plan uses the larger, because the DApp locks its constant. If the constant ever falls below the minimum, a warning says the DApp's transaction may fail. | 1.35334 minimum, 1.58608 DApp → 1.58608 ADA |
| Registration fee allowance | The DApp's `MIN_ADA_FOR_REGISTRATION` (2.5 ADA) minus its lock. **Labeled an allowance**, not a computation. | 0.91392 ADA |
| Min-ADA per cNIGHT UTXO | min-ADA of a base-address output carrying the largest planned UTXO of cNIGHT. | ≈ 1.14 ADA (Preview, 10.654 NIGHT) |
| cNIGHT UTXOs total | N × the above; stays locked while the UTXOs exist. | |
| Split fee (estimate) | `minFeeA × size + minFeeB` of a signed split of this shape: N cNIGHT outputs, 3 inputs (the consolidated cNIGHT UTXO and two ADA-only), 1 signer, a change output. `split` computes the exact fee. | |
| Change min-ADA | min-ADA of one ADA-only base-address output. | |
| **Total** | The sum: ADA to have at the stake key before registering. Also printed: ADA locked while the sponsor runs (lock + cNIGHT UTXOs). | |

### Per-transaction limit

`plan` computes the most cNIGHT outputs of the planned size that fit one
signed split of `maxTxSize` bytes (same shape as the fee estimate; about 150
today) and checks the largest output against `maxValSize`. **If N exceeds the
limit, `plan` refuses (exit 2)** and says that a multi-transaction split on the
same stake key comes in v0.2, and how to get under the limit now (fewer, larger
UTXOs in the estimator).

### READY follows the estimator's `sizedBy`

Both times are always computed and shown; `sizedBy` picks which one is READY.

| `sizedBy` | READY when | Why |
|---|---|---|
| `daily burn` | every UTXO ≥ its **share of the worst stretch** | generation keeps up with spending; the reservoir only absorbs the worst stretch |
| anything else (`daily peaks`, `peak size`, `peak day`, or a value the kit doesn't know) | every UTXO at **full cap** | the reservoir must be full when a peak starts |

- Share per UTXO: `max(wallets.largestFeeDust, reservoir.usedByWorstStretchDust ÷ N)`.
- Rate per UTXO: smallest UTXO's NIGHT × `parameters.dust.dustPerNightPerDay`.
- Share time: share ÷ rate. Cap time: `parameters.dust.timeToCapSeconds`.
- A share larger than a UTXO's cap is a warning (fewer, larger UTXOs).

Worked example (`tx=call_light:300`, 106.54 NIGHT, 10 UTXOs, sized by daily
burn): share = max(0.2029, 13.95 ÷ 10) = 1.395 DUST; rate = 10.654 × 0.71427 =
7.61 DUST/day; READY ≈ 4.4 h after the split's block (DUST counts from the block,
and not before the split is active); full cap 7 days.

### Timeline

Earliest dates from `--start`, UTC, with the network's wait (12 h; 2.5 h on
Preview). The heading gives the wait as a minimum, with what the kit measured on
that network (about 12¼–12¾ h on mainnet, 13.1–13.5 h on preprod, 3.4–3.8 h on Preview, Dec 2026).
Each step says what ends it, which is what `check` looks for.

| Step | Adds | Ends when |
|---|---|---|
| 1. Fund the stake key | your action | the stake key holds the NIGHT and the ADA total |
| 2. Register once with `register` (or in the cNgD DApp) | your action | exactly one live registration on Cardano |
| 3. Split: sign and submit, once the registration is in a Cardano block | your action | N equal cNIGHT UTXOs at the stake key, in a later block than the registration |
| 4. Registration and split active on Midnight | wait (the only one) | indexer reports registered, following that registration, and counts all the cNIGHT the key holds |
| 5. Ramp to the share | share time, from the split's block | every UTXO ≥ share (READY if sized by daily burn) |
| 6. Full | cap time, from the split's block | every UTXO at cap (READY otherwise) |

### Warnings the plan always prints

- **Split as soon as the registration is in a Cardano block**, with
  `split --allow-before-active`. There is no need to wait for Midnight (measured on
  preprod and mainnet). That is the best time: nothing has been generated yet, so
  the split gives nothing up. Registration re-creates the cNIGHT (`register`: one UTXO per
  address; the DApp: one UTXO). If you split later, it re-creates the cNIGHT again for
  the same DUST address, so F9 applies:
  the total stays flat until the old DUST is spent or has decayed. That costs nothing for an
  idle key at its cap; a key below its cap, or one spending steadily, loses the growth it
  would have had, up to the old DUST. Until it runs out, the old DUST is in the old coins
  (one, after the DApp); the new coins carry the concurrency once they have ramped.
- **One DUST coin per cNIGHT UTXO**: measured on Preview (docs/e2e-preview.md),
  not on Mainnet.
- **READY means Midnight is generating.** A wallet shows the DUST only on
  wallet SDK 2.x with an indexer on 4.4.101 or later.
- **Register exactly once**; if the DApp seems stuck, run `check`.

### `plan.json`

Every figure is `{ value, unit, source }`; `source` starts with `estimator:`,
`derived:`, `constant:` or `allowance:` and names its inputs. Amounts in base
units (lovelace, STAR) are strings. Top level: `format`, `kitVersion`,
`createdAt`, `network`, `start`, `estimator` (URLs, versions, commit,
parameters as-of, `sizedBy`, notes), `layout`, `ada`, `limits`, `ready`,
`timeline`, `warnings`, `cardanoParameters`.

## 4. Command: `check`

```
night-sponsor-kit check <stake1… | addr1q…> [--plan plan.json] [--network …]
                        [--dust <mn_dust…>] [--cardano-only] [--json]
```

Read-only. Same contract as the servicedesk script: one line per fact, one
verdict line last, exit 0 (READY), 2 (a finding or still waiting), 1 (could
not run). Plain wording; every waiting state says **"Do not register again."**

1. **Address.** Stake address or base address → stake credential. Refuses
   enterprise, Byron, script-stake and wrong-network addresses with the reason.
2. **Exactly one live registration** at the mapping validator for the stake
   credential: a validator UTXO that carries the auth token and a registration
   datum naming it. The validator's whole UTXO set is read once with Koios
   `address_info` (about 2 s on mainnet, where a datum-filtered
   `address_utxos` takes most of a minute). 0 → `REGISTRATION FINDING` (register once;
   with a recent removal, says when and where). ≥ 2 → `REGISTRATION FINDING:
   N live registrations`: it says cNIGHT created or moved while the key has two
   or more doesn't count (measured on Preview), points to `deregister --keep`
   with the live registrations listed (the runbook as the alternative), and
   never suggests another registration.
   Registrations on another Cardano network with the same network id
   (Preprod ↔ Preview) are a hint, capped at 15 s.
3. **Midnight has picked it up** (`dustGenerationStatus`). Within the wait:
   `WAIT FINDING … expect it after <time>. Do not register again.` Past 24 h:
   `ESCALATE FINDING`. `--dust` checks the DUST address on both chains.
4. **Every cNIGHT UTXO created while registered, counted.** Koios
   `account_utxos`: each cNIGHT UTXO with its block time, compared with the
   single registration's block time and the history (two live
   registrations at any time in between). Prints `k of N created after the
   registration`. Midnight's side: **per UTXO** from the
   `dustGenerations(dustAddress, blockHash, dtimeCutoffHeight)` subscription
   (graphql-transport-ws, a snapshot at the tip: generation outputs, then
   dtime updates for spent backing NIGHT, then progress, then complete) where
   the indexer serves it without a header, which Preview's public indexer does
   (measured 2026-12-06, about 2 s); otherwise the
   **aggregate** fallback, as the servicedesk script does: `dustGenerations`
   `nightBalance` vs cNIGHT held, split into older than the wait (must be
   counted) and newer (not yet). The output says which method it used.
   Only the asset name Midnight counts is cNIGHT (empty on the test networks,
   `NIGHT` on mainnet); tokens under the policy with another name are a
   `NIGHT note`. With per-UTXO data, `check` also reports whether the
   generating outputs match the cNIGHT UTXOs one to one, which is the
   "one DUST coin per cNIGHT UTXO" measurement.
5. **Equal sizes.** Max − min across the cNIGHT UTXOs; with `--plan`, each
   against the planned size (tolerance 1 STAR) and the count against N.
   Unequal is a `LAYOUT note` with the reason (the wallet spends the smallest
   coin first).
6. **Generation rate vs plan**: Midnight's `generationRate` for the DUST
   address vs planned NIGHT × `generationDecayRate`, as a ratio. Other stake
   keys registered to the same DUST address are named and included.
7. **Ready time**: both the share time and the cap time, per UTXO where
   per-UTXO data exists, else from the aggregate (labeled an estimate); the
   latest UTXO governs. With `--plan`, `sizedBy` picks which one is READY
   (§3). Without `--plan`, READY is full cap.

Verdicts, last line: `ADDRESS FINDING`, `REGISTRATION FINDING`, `WAIT
FINDING`, `NIGHT FINDING`, `DUST ADDRESS FINDING`, `ESCALATE FINDING`,
`SPLIT next` (active, cNIGHT still in one UTXO; also says what the split gives up, by
F9: the DUST generated so far decays at the rate the new UTXOs grow, and by when; nothing
for an idle key at its cap, else the growth it would have had, up to that DUST; one coin
until it runs out; "now is the best time to split" if nothing has been generated), `RAMPING` (with the READY
time), `READY` ("Midnight is generating for every UTXO; a wallet shows it on
wallet SDK 2.x with an indexer on 4.4.101+").

`currentCapacity` is always "DUST generated, before fees", never a balance.
`--json` writes the facts and verdict for scripts. Exit 0 is `READY`, or with
`--cardano-only` `REGISTRATION ok` (registered once and holding cNIGHT).

Fixtures: `npm run record:check` surveys the live registrations at the Preview
mapping validator, records a real key in each state it finds, and sanitizes
the facts (every identifier mapped consistently). States no live key shows
are derived from a recorded fixture by one stated change and marked
`derived`.

## 4a. Command: `register`

```
night-sponsor-kit register <stake1… | addr1q…> --dust <mn_dust1…> [--no-rotate]
                           [--ttl-hours 24] [--out register]
```

Builds an **unsigned** cNgD registration, as the DApp's: the mapping validator's
output (exactly 1,586,080 lovelace, the auth token, the inline datum), +1 auth token
minted with the script attached, one ADA-only collateral UTXO, the stake key as the
only required signer. Design, invariants and the preprod runs:
`docs/drafts/register-design.md`.

- Refuses if the key has a live registration, or the DUST address is malformed
  (a DUST key of up to 33 bytes whose length byte matches).
- **Rotation, the default** (F3): every cNIGHT UTXO at the stake key is spent and
  re-created in the same transaction, one output per address, back where it came
  from. About 340 cNIGHT UTXOs fit at one address, about 50 at separate addresses;
  over that, and for cNIGHT at a script-payment address, it refuses and points to
  `--no-rotate` then `split`.
- `--no-rotate`: no cNIGHT is spent; the summary warns that the cNIGHT held
  generates nothing until it moves.
- `assemble` on a registration re-checks Cardano once (no live registration; no
  cNIGHT the registration doesn't re-create), unless `--offline`.

## 4b. Command: `deregister --keep`

```
night-sponsor-kit deregister <stake1… | addr1q…> --keep <tx>#<ix> [--no-rotate]
                             [--ttl-hours 24] [--out deregister]
```

Builds an **unsigned** transaction that removes every live registration of the
stake key except the one named, in one transaction: one spend per removed
registration, −n auth tokens burned, the locks back in the change, one ADA-only
collateral UTXO, the stake key as the only required signer. Design, measured
limits and decisions: `docs/drafts/deregister-keep-design.md`.

- Refuses with fewer than two live registrations (it never removes the last),
  a `--keep` that isn't live (listing the live ones), or a kept registration
  whose DUST key is malformed.
- **Rotation, the default** (F3): the removals come first in Midnight's order,
  so cNIGHT re-created in the same transaction counts. Measured on Preview with
  the DApp's removal. `--no-rotate` leaves the cNIGHT, and the summary says to
  run `split` once Midnight shows the key registered.
- Limits are decided by the real evaluation, not a constant: 12 removals (the
  mainnet maximum, 13 registrations) take about 12 % of the units budget with
  10 rotated UTXOs; for 12 removals about 255 rotated UTXOs at one address fit.
  Over a limit it refuses and points to `--no-rotate` then `split`.
- `assemble` on a deregistration re-checks Cardano once: the registrations are as
  recorded (none added, none gone, the kept one live) and no cNIGHT the
  transaction doesn't re-create, unless `--offline`.

## 5. Command: `split`

```
night-sponsor-kit split <stake1… | addr1q…> (--plan plan.json | --into N) [--to <addr1q…>]
                        [--ttl-hours 24] [--out split] [--allow-before-active]
```

Builds an **unsigned** Conway-era transaction that spends the stake key's
cNIGHT and returns it as N equal outputs (N from the plan, or `--into N`: all the
cNIGHT held, with no plan file; the summary says which), each with its min-ADA, to one base
address the same keys control.

### Preconditions (refused otherwise, with the reason)

- Exactly one live registration for the stake key.
- Midnight has picked it up, unless `--allow-before-active`, which skips asking
  Midnight. The registration still has to be in a Cardano block, and the only one for
  the key (the two points above). The flag is shown in `--help`, and `split` prints a
  note with the result. Measured on preprod (key A, 2026-12-17): a split in a later
  block than the registration, made before Midnight applied it, had all 10 UTXOs
  counted from the split's block (docs/drafts/register-design.md §6). Measured on
  mainnet (Dec 2026): the same, with 2 UTXOs (docs/e2e-mainnet.md). `check` and `plan` recommend it; without the flag, `split`
  refuses and says to add it.
- With `--plan`, the stake key's cNIGHT ≥ the plan's NIGHT (any surplus is spread
  proportionally and the summary says so). `--plan` and `--into` exclude each other.
- N ≤ the per-transaction limit, recomputed on the real inputs (else the v0.2
  message, as in `plan`).
- Enough ADA at the stake key for the outputs, the fee and the change.
- Not already split: if the key's cNIGHT is already in N UTXOs within 1 STAR of
  each other, all made after the registration, there is nothing to do.
- Every cNIGHT UTXO is key-locked (a base address with a key payment part) and
  carries no reference script (which would raise the fee); otherwise move it
  first.

### Destination

One address: `--to`, defaulting to the address of the largest cNIGHT input.
No round-robin.

### Invariants (security)

Checked on the decoded body before anything is written. A failure is a bug or
an attack, and the kit writes nothing.

1. **Every output's payment credential is one of the payment credentials of
   the transaction's own inputs.** Nothing can pay a key the signer does not
   already control.
2. **Every output's stake credential is the registered one** (base address,
   key stake credential).
3. `--to` must satisfy 1 and 2, or `split` refuses. **No override in v0.1.**
   An enterprise address (`addr1v…`), a pointer or script address, an address
   with another stake key, or an address with the right stake key but a
   payment key not among the inputs' are all refused.
4. cNIGHT out = cNIGHT in; exactly N outputs carry cNIGHT and their sizes
   differ by ≤ 1 STAR (or match the plan); every other asset in the inputs
   comes back in the change.
5. No certificates, withdrawals, mint, metadata, scripts, collateral,
   reference inputs, required signers or votes.
6. Fits `maxTxSize`; each output fits `maxValSize`; fee = the CSL minimum for
   the body plus the planned witnesses.

### Building

Inputs: every cNIGHT UTXO at the stake key, then ADA-only UTXOs at the stake
key largest first (from `night-splitter`). Change to the destination address.
TTL = tip slot + `--ttl-hours` (default 24, at most 720, for custodians).
Protocol parameters from Koios. Encoding meets CIP-21 so Ledger and Trezor can
sign: definite lengths, minimal heads, canonical map order, inputs sorted, the
input set under tag 258 (Conway). The fee assumes the witness set `assemble`
writes (one key witness per distinct payment key, under tag 258), so the
signed transaction's fee is exactly the minimum.

Exit codes: 0 written; 2 a precondition refused, with the reason; 1 could not
run, or an invariant failed (nothing written). Existing output files need
`--force`.

### Output files

| File | For |
|---|---|
| `split.cbor.hex` | CIP-30 wallets and custodians that take raw CBOR (full transaction, empty witness set) |
| `split.tx.json` | cardano-cli / cardano-hw-cli text envelope, `Unwitnessed Tx ConwayEra` |
| `split.summary.txt` | human review: inputs, outputs, fee, TTL as a date, which payment keys sign, invariants checked, the transaction id the signer's screen must show |
| `split.summary.json` | the same, for scripts |

Only payment-key witnesses are needed; the stake key does not sign a split.
The summary ends with the signing paths (below) and: "After it is on chain,
run `check`. The new UTXOs count at least 12 hours (2.5 on Preview) after the
split's block. Do not register again." Where the kit measured the wait, the
summaries say so: "at least 12 h (about 12¼–12¾ h measured on mainnet, Dec 2026)", and
13.1–13.5 h on preprod, 3.4–3.8 h on Preview.

## 6. Command: `assemble`

```
night-sponsor-kit assemble <split.cbor.hex | split.tx.json> <witness>… [--out signed] [--offline]
night-sponsor-kit assemble <register.cbor.hex | register.tx.json> <witness>… [--out signed] [--offline]
```

For a registration, the summary is `register.summary.json`, the stake key must
sign as well, the script and redeemer bytes are kept exactly, and Cardano is read
once before writing (§4a).


Combines the unsigned transaction with one or more witness sets (CIP-30
`signTx(tx, true)` output as hex, cardano-cli/cardano-hw-cli witness files, or
a custodian's witness set) into the signed transaction: `signed.cbor.hex` and a
`signed.tx.json` text envelope. No keys, **no submit**. It checks
that the body is byte-identical to the one `split` wrote (by transaction id),
that every witness verifies against that id, and that the payment keys the
inputs need are all present; it reports any missing. It reads the signer list
and the inputs from `split.summary.json` (beside the transaction, or
`--summary`), and re-runs the invariants offline against those inputs. A valid
witness for a key the split does not need is dropped with a note (it would
make the fee too low). The signed transaction keeps the body's bytes exactly.

Then it reads Cardano once, unless `--offline` (which prints a warning to run
`check` before submitting), and:

- refuses if the stake key no longer has exactly one live registration (a split
  made then would not count);
- if that one registration is not the one `split` saw, goes ahead with a note only
  if it names the same DUST address (the summary records it), and refuses otherwise;
- refuses if any input is already spent (the transaction would fail), and says so
  if the split itself is already on chain;
- warns, without refusing, if the key now holds cNIGHT UTXOs the split doesn't
  spend: they stay as they are, outside the split's N.

### Signing paths (documented in the README)

- **CIP-30 wallet**: a few lines in the browser console or the user's own page
  call `api.signTx(cbor, true)`; `assemble` the returned witness set; submit
  with the wallet's `submitTx` or any submit API.
- **cardano-cli**: `transaction witness` (or `sign`) with the payment signing
  key, then `assemble` (or `transaction assemble`), then `transaction submit`.
- **cardano-hw-cli** (Ledger, Trezor): `transaction witness --hw-signing-file`
  on `split.tx.json`, then `assemble`, then submit.
- **Custodian**: give them `split.cbor.hex` and `split.summary.txt`; they
  return a signed transaction or a witness set for `assemble`.

## 7. Data sources and configuration

| Variable | Default | Used for |
|---|---|---|
| `NETWORK` / `--network` | `mainnet` | everything |
| `ESTIMATOR_URL` | `https://night-fee-estimator.vercel.app` | base for a bare estimator query |
| `KOIOS_URL` | `https://{api,preprod,preview}.koios.rest/api/v1` | Cardano reads (keyless) |
| `KOIOS_TOKEN` | none | optional bearer token for Koios' higher rate limit |
| `INDEXER_URL` | Mainnet/Preprod: `https://midnight-{mainnet,preprod}.midnight-graphql-m1.dmtr.host/api/v4/graphql`; Preview: `https://indexer.preview.midnight.network/api/v4/graphql` | Midnight GraphQL; refused if it carries a key |
| `INDEXER_AUTH_HEADER` | none | `Name: value`, e.g. `dmtr-api-key: <key>` for Demeter; also sent on the subscription's WebSocket upgrade |
| `INDEXER_WS_URL` | `INDEXER_URL` + `/ws` | the `dustGenerations` subscription endpoint |

A 429 from Koios or the indexer is retried after its `Retry-After` (seconds or an HTTP date; at most 3
retries, each wait at most 60 s; without the header, 2 s). A longer wait, or a fourth 429, fails with a
message saying the service is limiting requests.

Secrets come only from the environment, never arguments, and are redacted
from all output, errors and fixtures. `check --cardano-only` needs no indexer
credentials. The kit probes the indexer schema once and says which checks it
skipped.

## 8. Stack and layout

Node 22.12+, TypeScript 6.0, ESM, `commander`, global `fetch`,
`@emurgo/cardano-serialization-lib-nodejs` 17. No Midnight SDK in v0.1
(plain GraphQL). Vitest, ESLint, `tsc --noEmit`. Apache-2.0; the servicedesk
port is credited in `NOTICE`.

```
src/
  cli.ts                     commander wiring
  commands/{plan,check,split,assemble}.ts
  estimator/client.ts        URL resolution, API version pin
  cardano/{koios,sizing,address,registrations,cbor,split-tx,invariants,witness}.ts
  split/{facts,summary}.ts    split's chain reads, decision and output files
  midnight/{indexer,schema-probe}.ts
  plan/{model,report}.ts
  networks.ts units.ts http.ts
scripts/record-fixtures.ts   refreshes test/fixtures from public endpoints
scripts/record-{check,split}-fixtures.ts   records sanitized Preview keys
test/fixtures/{estimator,koios,node,check,split}/
```

## 9. Test plan

### Unit tests (offline, recorded fixtures)

Fixtures are real answers recorded by `npm run record` from keyless public
endpoints. Third parties' registrations are sanitized (stake key hash and DUST
key replaced by placeholder bytes of the same length). CI never calls the
network.

- `plan` (this PR): URL resolution; API version pin; estimator errors; STAR
  rounding and remainder spreading; registration min-ADA equals what the
  leanest live mainnet registrations lock, for each DUST key length seen;
  auth NFT policy = validator script hash; datum rebuilt byte for byte; min-ADA
  is the fixpoint of the ledger rule; fee = `minFeeA × size + minFeeB`; the
  per-transaction limit is exactly the largest N that fits; READY by
  `sizedBy` for daily burn, peak size and peak day; several wallets mapped to
  one stake key; 200 UTXOs refused with the v0.2 message; UTXOs too small;
  timeline on mainnet and Preview; network constants against the node's
  `cnight-config.json`; no secret in output.
- `check`: one fixture per verdict (none, removed, two, other network,
  waiting, escalate, DUST address mismatch, UTXO before registration, not yet
  counted, `SPLIT next`, unequal layout, `RAMPING` by share and by cap,
  `READY`, shared DUST address); per-UTXO and aggregate paths; stake key
  parsing (ported tests).
- `split`: selection with and without ADA-only inputs; refusal on 0 or 2
  registrations, too little ADA, N over the limit. **Security**: an output
  with a foreign payment key and the right stake key is refused **both via
  `--to` and via a hand-mutated body**; likewise the wrong stake key, an
  enterprise address, extra mint, a withdrawal, a certificate, metadata, lost
  cNIGHT, a lost unrelated token. CBOR round-trips to the summary; the text
  envelope parses; CIP-21 canonical form.
- `assemble`: right witnesses → signed tx with the same id; a witness for
  another body, a bad signature, a missing payment key, and a changed body
  are each refused.

### End-to-end on Cardano and Midnight **Preview** (manual, throwaway wallet you provide)

Public indexer, no credentials, 2.5 h waits.

1. `plan` on `--network preview` for a small estimate (about 10 UTXOs).
2. `check`: not registered.
3. Register once in the Preview cNgD DApp.
4. `check` until `SPLIT next`; record the real activation delay.
5. `split`; sign with a CIP-30 wallet (and a hardware wallet if available);
   `assemble`; submit.
6. `check` through `WAIT`, `RAMPING`, `READY`; record the split's activation
   delay; compare the READY time with the plan.
7. Midnight wallet: N DUST coins exist, and N transactions can be in flight
   at once. **This settles "one DUST coin per cNIGHT UTXO"**: passed on
   2026-12-13 (docs/e2e-preview.md).
8. Try the per-UTXO `dustGenerations` subscription on the public indexer.
9. Once, with a second throwaway key: `split --allow-before-active` right
   after the registration lands on Cardano, and record whether every UTXO
   counts. **Done on preprod (key A, 2026-12-17): all 10 counted from the split's
   block.** Done on mainnet (Dec 2026, 2 UTXOs, docs/e2e-mainnet.md): both counted
   from the split's block.
10. Record the answers as fixtures.

Pass: no duplicate registration, every UTXO counted, sizes equal, generation
rate within 1 % of plan, READY within the documented waits.

Preprod stays in the network table; Mainnet and Preprod need
`INDEXER_AUTH_HEADER` for Demeter.

## 10. Decisions from the review (2026-12-06)

| # | Question | Decision |
|---|---|---|
| — | `split` invariant | Outputs pay only payment credentials of the transaction's own inputs **and** the registered stake credential; `--to` must satisfy both, no override in v0.1; tests via `--to` and a mutated body. |
| — | End-to-end network | Preview (public indexer, 2.5 h waits). Preprod stays in the table. |
| — | `walletCount` | One stake key per plan: N = `utxoCount`; `walletCount` ignored, with the reason printed. Over the per-transaction limit: refuse, multi-transaction split in v0.2. |
| — | READY | Follows `sizedBy`: daily burn → share of the worst stretch; anything peak-related → full cap. Both times shown. |
| 1 | One DUST coin per cNIGHT UTXO? | Yes, measured in the Preview end-to-end on 2026-12-13 (docs/e2e-preview.md). |
| 2 | Split before activation? | Yes, once the registration is in a Cardano block (revised 2026-12-22). Measured on preprod (key A) and on mainnet (Dec 2026). `plan` has one wait; `check` says SPLIT next before activation, with `split --allow-before-active`. `split` still asks Midnight unless given the flag, which is shown in `--help`. |
| 3 | Per-UTXO view | Aggregate fallback for v0.1; use the subscription where it works, tried on Preview's public indexer. |
| 4, 5 | | Answered above. |
| 6 | Registration fee | Allowance, labeled as one. |
| 7 | 1.58608 constant | Show both values. Issue text drafted in `docs/drafts/cngd-dapp-registration-lock.md`, not filed. |
| 8 | Outputs per transaction | Refuse above the computed limit. |
| 9 | Signing helpers | `assemble` command; no signer page; document cardano-cli, cardano-hw-cli and custodian paths. |
| 10 | Destination | One address: `--to`, default the largest cNIGHT input's address. |
| 11 | Decay of the consolidated UTXO | Warn in `plan` and `check`: split as soon as the registration is in a Cardano block (revised 2026-12-22; was "after activation"). What the split gives up is per F9 (corrected 2026-12-22: the old DUST decays as the new grows; it is not lost outright). |
| 12 | Naming | "the NIGHT Estimator", default `https://night-fee-estimator.vercel.app`, any base URL. |
| 13 | What READY means | Midnight is generating; a wallet sees it only on wallet SDK 2.x with an indexer on 4.4.101+. |
| 14 | Build the registration (added 2026-12-16) | `register`, with decisions in `docs/drafts/register-design.md` §10: stake key the only required signer; `assemble` re-checks online by default; TTL 24 h; DUST keys up to 33 bytes whose length byte matches; rotation by default, `--no-rotate` to opt out (revised 2026-12-17, after the node source showed pre-registration cNIGHT never counts). |

## 11. Out of scope for v0.1

- `watch`, sponsoring (the private-party pattern), NIGHT held natively on
  Midnight, removing a key's last registration (`deregister --keep` repairs
  duplicates only), multi-transaction splits (v0.2).
- Signing, submitting, or holding keys of any kind.
