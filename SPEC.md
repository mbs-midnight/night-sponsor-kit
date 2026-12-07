# night-sponsor-kit v0.1: specification

Status: **draft for review**, 2026-12-06. No code yet.

night-sponsor-kit is an open-source TypeScript/Node CLI that turns a NIGHT
Estimator result into a provisioned DUST sponsor: a Cardano stake key that is
registered once for DUST generation and holds its cNIGHT as N equal UTXOs, each
generating DUST for a Midnight wallet that pays other users' fees.

v0.1 has three commands:

| Command | Reads | Writes | Touches keys |
|---|---|---|---|
| `plan <estimator URL>` | NIGHT Estimator API, Koios protocol parameters | `plan.json` and a printed explanation | no |
| `check <stake address>` | Koios, Midnight indexer | printed findings, exit code, optional `check.json` | no |
| `split <stake address>` | Koios, `plan.json` | an **unsigned** Cardano transaction and a summary | no |

The kit never asks for a seed, mnemonic, signing key or wallet password, and
never signs. It never submits a transaction in v0.1.

## 1. Background

The facts the kit depends on, each with its source. If a source changes, the
source wins and this table is updated.

| # | Fact | Source |
|---|---|---|
| F1 | cNIGHT is registered per Cardano **stake key**. A registration is a UTXO at the mapping validator with inline datum `Constr0[Constr0[bytes28 stake key hash], bytes dust_address]` and one auth NFT (empty asset name). | servicedesk duplicate-registration runbook; `dust-registration-cli/src/lib/contract.ts` |
| F2 | Midnight treats a stake key as registered only while it has **exactly one** live registration. Two or more means no DUST from any of them. | both servicedesk cNIGHT runbooks; `midnight-node/pallets/cnight-observation` |
| F3 | A cNIGHT UTXO generates DUST only if Midnight observes it being **created while its stake key has exactly one registration**. cNIGHT received before registration, or while there were two, never counts until it moves again. | after-registration runbook, Root cause 5 |
| F4 | The cNgD DApp's register transaction spends **every** cNIGHT UTXO in the wallet and returns it in a new UTXO, so it counts. | `dustTransactionsUtils.ts` (`collectFrom(cnightUtxos)`), cited by the runbook; `dust-registration-cli` `build-tx` |
| F5 | Midnight sees a Cardano event about 12 hours after it (Mainnet, Preprod), 2.5 hours on Preview. Registrations and new cNIGHT UTXOs both wait. | docs `guides/manage-dust`, `networks-and-environments`; DApp `IndexerSyncBanner.tsx` |
| F6 | The registration UTXO locks 1.58608 ADA (1,586,080 lovelace), returned when the registration is removed. The DApp asks for at least 2.5 ADA in total; the rest is the fee. | docs `guides/manage-dust`; `dust-registration-cli` `LOVELACE_FOR_REGISTRATION`, `MIN_ADA_FOR_REGISTRATION` |
| F7 | DUST parameters (Mainnet, Preprod and Preview identical as of 2026-09-30): `nightDustRatio` 5,000,000,000 SPECK per STAR (cap 5 DUST per NIGHT), `generationDecayRate` 8,267 SPECK per STAR per second, so time to cap = 604,815 s (about 7 days). Generation is linear. | docs `guides/manage-dust` (`DustParameters`); estimator `parameters.dust` |
| F8 | Each registered NIGHT UTXO backs one DUST coin, and a wallet can have one transaction in flight per DUST coin. The wallet spends the smallest coin first, so the UTXOs should be equal. **Measured for Midnight-native NIGHT; not yet measured for cNIGHT.** | estimator `src/model.js` (concurrency comment, SDK 2.0.1 measurement 2026-12-06) |
| F9 | Spending a generating NIGHT UTXO starts its DUST decaying. The new UTXOs start from zero. | docs `guides/manage-dust` |
| F10 | The indexer's `dustGenerationStatus` reads only the newest generating UTXO for a DUST address; `dustGenerations` aggregates all of them per registration. Neither lists individual cNIGHT UTXOs. The `dustGenerations(dustAddress, startIndex, endIndex)` subscription does, one item per DUST generation output (`value` STAR, `ctime`, `backingNight`). | `midnight-indexer` `schema-v4.graphql`; after-registration runbook, Root cause 6 |
| F11 | Mainnet and Preprod Midnight indexers are served by Blockfrost (header `project_id`) until 2027-01-31. Preview's indexer is public. | this brief; servicedesk `check-dust-registration.mjs` `NETWORKS` |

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

1. **Register once** in the cNgD DApp. This consolidates all cNIGHT into one UTXO.
2. **Wait** until Midnight has observed the registration (`check` says so).
3. **Split** that UTXO into N equal UTXOs at addresses carrying the same stake
   credential. Each new UTXO is created while the key has exactly one
   registration, so each counts (F3).
4. **Wait** until Midnight has observed the split.
5. **Ramp**: each UTXO's DUST grows linearly from zero (F7, F9).

Splitting before registering is wasted: registration merges everything back
into one UTXO (F4). `plan` and `split` say this.

## 2. Survey: what exists and what the kit reuses

| Source | What it does | What the kit takes |
|---|---|---|
| `night-splitter` (`src/cardano/`) | Browser app. Splits cNIGHT into N equal self-sent UTXOs via CIP-30 with `@emurgo/cardano-serialization-lib-browser`: input selection (all NIGHT UTXOs, then ADA-only largest first), per-output min-ADA via `min_ada_for_output`, self-send invariant re-checked on the decoded body. Protocol parameters are **hard-coded**; no validity interval; remainder goes to the last output. | `plan.ts` (selection, `assertSelfOnly`) and the build logic in `tx.ts`, ported to the Node CSL package. Changes: protocol parameters from Koios, inputs from Koios instead of CIP-30, a TTL, remainder spread one STAR at a time, "same stake credential" instead of "same address", output is unsigned CBOR instead of `signTx`. Network table. |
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
night-sponsor-kit plan <estimator URL> [--network mainnet|preprod|preview]
                       [--start <ISO time>] [--out plan.json]
```

### Input

`<estimator URL>` is either the API URL
(`…/api/estimate?tx=…`) or a page URL (`…/?tx=…`, the estimator's shareable
link). A page URL is rewritten to `/api/estimate` with the same query string.
The kit refuses an answer whose `apiVersion` is not `"2"` or whose `ok` is
false, and prints the estimator's own `errors` or `error`. Estimator
`warnings` are copied into the plan and printed first.

`--start` dates the timeline (default: now). `--network` selects Cardano
protocol parameters and the wait (default `mainnet`).

### Output: `plan.json`

Every number is an object `{ value, unit, source }`, where `source` is either
`estimator:<JSON path>`, `koios:<endpoint>@epoch <n>`, `constant:<name>`
(with the F-number), or `derived:<formula>`. Example shape:

```json
{
  "kitVersion": "0.1.0",
  "createdAt": "2026-12-06T16:00:00Z",
  "network": "mainnet",
  "estimator": { "url": "…", "apiVersion": "2", "modelVersion": "3.1.0", "commit": "5404c32",
                 "parametersAsOf": { "block": 3767537, "date": "2026-12-06T15:16:30Z" },
                 "warnings": [] },
  "wallets": [
    {
      "index": 0,
      "nightToHold":   { "value": "106.54", "unit": "NIGHT", "source": "estimator:wallets.nightPerWallet" },
      "utxoCount":     { "value": 10,       "unit": "UTXO",  "source": "estimator:wallets.utxoCountPerWallet" },
      "utxoSizeStar":  { "value": ["10654000", "…"], "unit": "STAR", "source": "derived:floor(nightToHold×10^6 / utxoCount), remainder +1 STAR to the first r UTXOs" },
      "ada": { "registrationLock": {…}, "registrationFeeAllowance": {…}, "minAdaPerCnightUtxo": {…},
               "cnightUtxosTotal": {…}, "splitFee": {…}, "changeMinAda": {…}, "total": {…} },
      "readyShareDust": {…},
      "timeline": [ … ]
    }
  ],
  "cardanoParameters": { "epoch": 600, "coinsPerUtxoByte": 4310, "minFeeA": 44, "minFeeB": 155381,
                         "maxTxSize": 16384, "maxValSize": 5000, "source": "koios:/epoch_params" }
}
```

### NIGHT to hold, UTXO count and size

- **NIGHT per wallet**: `estimator.wallets.nightPerWallet`. With
  `walletCount` > 1 the plan has one entry per wallet. Each wallet is its own
  stake key, its own registration and its own DUST address (F1, F2).
- **UTXO count**: `estimator.wallets.utxoCountPerWallet`.
- **UTXO size**: in STAR, integer division with the remainder spread one STAR
  at a time over the first UTXOs, so sizes differ by at most 1 STAR.
- `plan` rounds NIGHT **up** to whole STAR. It warns when
  `estimator.wallets.dustPerUtxoWhenFull < largestFeeDust` (the estimator's
  `utxoTooSmall`).

### ADA needed (computed, not guessed)

Cardano protocol parameters come from Koios `/epoch_params` for the current
epoch. Min-ADA for an output is the Babbage/Conway rule
`(160 + |serialized output|) × coinsPerUtxoByte`, computed with CSL
`min_ada_for_output` on the actual output.

| Line | How it is computed | Today's value (Mainnet, 4,310 lovelace/byte) |
|---|---|---|
| Registration lock | min-ADA of the registration output: validator address, 1 auth NFT under the validator's policy with an empty name, inline datum with a 28-byte stake key hash and a DUST address of the network's length. Cross-checked in a test against the DApp's constant 1,586,080 (F6). If they ever differ, the plan shows both and uses the larger. | 1.58608 ADA (= 368 bytes × 4,310) |
| Registration fee allowance | Not computable without building the script transaction. Uses the DApp's guidance: 2.5 ADA total minus the lock. Labeled as an allowance, not a computation. | 0.91392 ADA |
| Min-ADA per cNIGHT UTXO | min-ADA of a base-address output carrying the planned STAR amount of cNIGHT (policy + asset name of the network). Computed for the largest planned UTXO. | about 1.2 ADA (night-splitter README), exact value from CSL |
| cNIGHT UTXOs total | N × min-ADA per cNIGHT UTXO. This ADA stays locked as long as the UTXOs exist; it is not spent. | |
| Split fee | `minFeeA × size + minFeeB` of a dry-built split transaction with N outputs, one cNIGHT input and one ADA input, plus a margin for extra inputs (CSL computes the real fee at `split` time). | |
| Change min-ADA | min-ADA of one ADA-only change output. | |
| **Total** | Sum. Printed as "ADA to have at the stake key before you start", and separately "ADA locked while the sponsor runs" (registration lock + cNIGHT UTXOs). | |

### Timeline

Dated from `--start`, in UTC, with the wait per network (F5). Each step names
what ends it, so `check` can tell the user where they are.

| Step | Starts | Ends | Ends when (what `check` looks for) |
|---|---|---|---|
| 1. Fund | start | user action | stake key holds `nightToHold` cNIGHT and the ADA total |
| 2. Register once (cNgD DApp) | after 1 | user action | exactly one live registration on Cardano |
| 3. Registration activation | registration's block time | + 12 h (2.5 h Preview) | `dustGenerationStatus.registered = true`, following that registration |
| 4. Split (sign, submit) | after 3 | user action | N equal cNIGHT UTXOs at the stake key, created after the registration |
| 5. Split activation | split's block time | + 12 h (2.5 h Preview) | Midnight's NIGHT count for the DUST address equals the cNIGHT held |
| 6. Ramp to ready | end of 5 | + `readyShareDust ÷ (nightPerUtxo × dustPerNightPerDay)` | every UTXO's DUST ≥ `readyShareDust` |
| 7. Full (informational) | end of 5 | + `timeToCapSeconds` (604,815 s) | every UTXO at cap |

**Ready share per UTXO** (`readyShareDust`):
`max(largestFeeDust, reservoir.usedByWorstStretchDust ÷ utxoCount)`, that is,
enough for its share of the worst stretch the estimator sized for, and never
less than one of the largest fee. Rate per UTXO:
`nightPerUtxo × parameters.dust.dustPerNightPerDay` DUST per day. With today's
example answer (106.54 NIGHT, 10 UTXOs): share = max(0.2029, 13.95 ÷ 10) =
1.395 DUST; rate = 10.654 × 0.71427 = 7.61 DUST/day; ramp ≈ 4.4 h.

The printed plan states that steps 3 and 5 are documented typical waits, not
guarantees, and that the split's own Cardano fee and the ramp start only after
the user acts.

## 4. Command: `check`

```
night-sponsor-kit check <stake1… | addr1q…> [--plan plan.json] [--wallet <index>]
                        [--network …] [--dust <mn_dust…>] [--cardano-only] [--json]
```

Read-only. Same contract as the servicedesk script: one line per fact, one
verdict line last, exit 0 (ready), 2 (a finding), 1 (could not run). Wording
is plain and every waiting state says **"Do not register again."**

### Checks, in order

1. **Address.** Parses the stake address or a base address and extracts the
   stake credential. Refuses enterprise, Byron, script-stake and wrong-network
   addresses with the reason (ported from `stakeKeyOf`).
2. **Exactly one live registration** at the mapping validator for this stake
   credential (Koios `address_utxos` with the datum `like` filter, F1).
   - 0: `REGISTRATION FINDING: not registered. Register once in the cNgD DApp.`
     With a recent removal in history, says when and in which transaction.
   - ≥ 2: `REGISTRATION FINDING: N live registrations; Midnight counts none.`
     Points to the duplicate-registration runbook. Does not suggest registering.
   - Registrations on another Cardano network are reported as a hint.
3. **Midnight has picked the registration up** (`dustGenerationStatus`,
   F10). Before the wait has elapsed: `WAIT FINDING: … expect it after
   <time>. Do not register again.` Past 24 h: `ESCALATE FINDING`.
   With `--dust`, checks the DUST address in the datum and on Midnight match it.
4. **Every cNIGHT UTXO created while registered, counted.** From Koios
   `account_utxos`: each cNIGHT UTXO, its block time, and whether that time is
   after the (single) registration's block time. Prints `k of N UTXOs created
   after the registration`. A UTXO created before it, or while two
   registrations were live (from history), is a `NIGHT FINDING` (F3) with
   "move it again, in its own transaction, to an address with this stake key".
   Midnight's view: per-UTXO from the `dustGenerations` subscription if the
   indexer allows it (see open question 3), otherwise the aggregate
   `nightBalance` from `dustGenerations` compared with the cNIGHT held,
   separated into "older than the wait" (must be counted) and "newer" (not
   yet), as the servicedesk script does.
5. **Equal sizes.** Max − min across cNIGHT UTXOs, as STAR and as % of the
   mean. With `--plan`, each UTXO is compared with the planned size and the
   count with the planned count. Tolerance: 1 STAR when matching the plan,
   otherwise 1 % (configurable). An unequal layout is a `LAYOUT note`, not a
   finding, with the reason (the wallet spends the smallest coin first, F8).
6. **Generation rate vs plan.** Midnight's total `generationRate` for the
   DUST address (SPECK/s) vs `planned NIGHT × generationDecayRate`. Reports
   the ratio. With other stake keys registered to the same DUST address
   (`sharedKeys`), says their NIGHT is included.
7. **Estimated ready time.** Per UTXO: `(readyShareDust − current) ÷ rate`,
   from each UTXO's age and rate if per-UTXO data is available, otherwise from
   the aggregate `currentCapacity`, divided evenly, and labeled as an
   estimate. Reports the **latest** UTXO's ready time (the minimum across
   UTXOs governs, as in `dust_budget_monitor`). Without `--plan`, reports
   time to cap instead.

Verdict lines (last line printed): `ADDRESS FINDING`, `REGISTRATION FINDING`,
`WAIT FINDING`, `NIGHT FINDING`, `DUST ADDRESS FINDING`, `ESCALATE FINDING`,
`SPLIT next` (registered and active, cNIGHT still in one UTXO: run `split`),
`RAMPING` (exit 2, with the ready time), `READY` (exit 0).

`currentCapacity` is always described as "DUST generated, before fees", never
as a balance (F10; the wallet's spendable balance is only visible to the
wallet).

`--json` writes the same facts and verdict as JSON for scripts.

## 5. Command: `split`

```
night-sponsor-kit split <stake1… | addr1q…> --plan plan.json [--wallet <index>]
                        [--to <addr1q…>] [--ttl-hours 24] [--out split]
                        [--allow-before-active]
```

Builds an **unsigned** Conway-era transaction that spends the stake key's
cNIGHT and returns it as N equal outputs to base addresses with the same stake
credential, each with its min-ADA.

### Preconditions (refuses otherwise, with the reason)

- Exactly one live registration for the stake key (same check as `check` step 2).
- Midnight has picked it up (step 3), unless `--allow-before-active` (see
  open question 2).
- The stake key's cNIGHT equals the plan's NIGHT for that wallet (it may be
  more; the surplus goes into the N outputs proportionally, and the summary
  says so; less is refused).
- Enough ADA at the stake key for N × min-ADA + fee + change min-ADA.

### Building

- **Inputs**: every UTXO at the stake key holding cNIGHT, then ADA-only UTXOs
  at the stake key, largest first, until the outputs, fee and change are
  covered (from `night-splitter` `selectInputs`). UTXOs with other tokens are
  used only if they hold cNIGHT. The registration UTXO is never an input (it
  is at the validator, not the stake key).
- **Outputs**: N outputs, sizes from the plan (or recomputed proportionally),
  to `--to` if given, else to the payment address of the largest cNIGHT input.
  `--to` must be a base address whose stake credential equals the registered
  one; an enterprise address (`addr1v…`) is refused (it has no stake key, so
  its cNIGHT would not count).
- **Change**: to the same address as the outputs. Unrelated tokens and
  surplus ADA go there.
- **Validity**: TTL = current slot + `--ttl-hours` (default 24, so
  custodians have time). If the inputs are spent first, the transaction is
  simply invalid.
- **Fee and min-ADA**: from Koios `/epoch_params`, computed by CSL.
- **Invariants checked on the decoded body before writing** (from
  `night-splitter` `assertSelfOnly`, extended): every output's stake
  credential equals the registered one; cNIGHT out = cNIGHT in; N outputs
  carry cNIGHT and their sizes differ by ≤ 1 STAR; no certificates,
  withdrawals, mint, metadata or scripts; the transaction fits `maxTxSize`
  and each output fits `maxValSize`.
- Transaction encoding meets the CIP-21 restrictions (hardware wallets) so
  Ledger and Trezor can sign it.

### Output files

| File | For |
|---|---|
| `split.cbor.hex` | CIP-30 wallets and custodians that take raw CBOR (full transaction, empty witness set) |
| `split.tx.json` | cardano-cli and cardano-hw-cli: text envelope, type `Unwitnessed Tx ConwayEra` |
| `split.summary.txt` | human review: network, stake address, each input (ref, ADA, cNIGHT), each output (address, ADA, cNIGHT), fee, TTL as a date, which payment keys must sign, the invariants checked, and the transaction id (body hash) the signer's screen must show |
| `split.summary.json` | the same, for scripts |

The summary ends with what to do next for each signer type (CIP-30 wallet
that imports a transaction, cardano-cli, cardano-hw-cli, custodian), and:
"After it is on chain, run `check`. The new UTXOs generate DUST from about
12 hours after the split's block. Do not register again."

Only payment-key witnesses are needed. The stake key does not sign a split.

## 6. Data sources and configuration

| Variable | Default | Used for |
|---|---|---|
| `NETWORK` / `--network` | `mainnet` | everything |
| `KOIOS_URL` | `https://{api,preprod,preview}.koios.rest/api/v1` | Cardano reads (keyless) |
| `KOIOS_TOKEN` | none | optional bearer token for Koios' higher rate limit |
| `INDEXER_URL` | Mainnet/Preprod: `https://midnight-{mainnet,preprod}.blockfrost.io/api/v0`; Preview: `https://indexer.preview.midnight.network/api/v4/graphql` | Midnight GraphQL |
| `INDEXER_AUTH_HEADER` | none | e.g. `project_id: <id>` for Blockfrost (until 2027-01-31), or any `Name: value` for a self-hosted or later indexer |
| `ESTIMATOR_URL` | taken from the `plan` argument | |

Secrets only come from the environment, never from arguments, and are
redacted from all output, errors and fixtures (servicedesk `redact`).
`check --cardano-only` runs with no indexer credentials.

The kit probes the indexer schema once (`__type` on `DustGenerationStatus`,
as `dust_budget_monitor` does) and says which checks it had to skip.

## 7. Stack and layout

- Node 22+, TypeScript, ESM, `commander` for the CLI, global `fetch`.
- `@emurgo/cardano-serialization-lib-nodejs` (same library family as
  `night-splitter`) for addresses, min-ADA, fees and the transaction.
- No Midnight SDK dependency in v0.1: Midnight reads are plain GraphQL.
- Vitest for tests. ESLint + `tsc --noEmit`.
- License Apache-2.0 (compatible with the servicedesk script it ports;
  attribution in `NOTICE`).

```
src/
  cli.ts                 commander wiring
  commands/{plan,check,split}.ts
  estimator/client.ts    page URL → API URL, apiVersion pin
  cardano/{koios,address,registration,params,minada,split-tx,invariants}.ts
  midnight/{indexer,schema-probe}.ts
  model/{timeline,ready,units}.ts
  report/{findings,format}.ts
test/
  fixtures/<scenario>/{koios,indexer,estimator}.json
```

## 8. Test plan

### Unit tests (offline, recorded fixtures)

Fixtures are real responses recorded once by a `npm run record` script (from
Koios, the indexer and the estimator), with tokens redacted and addresses of
throwaway wallets only. CI never calls the network.

- `plan`: page URL rewriting; `apiVersion` refusal; NIGHT → STAR rounding and
  remainder spreading (sizes differ by ≤ 1 STAR, sum exact); registration
  min-ADA equals 1,586,080 at 4,310 lovelace/byte; cNIGHT output min-ADA
  against CSL for a range of amounts; fee monotonic in N; timeline dates per
  network; ready-share formula against the worked example above;
  `walletCount` > 1.
- `check`: one fixture per verdict: no registration, removed registration,
  two registrations, registration on another network, waiting, escalate,
  DUST address mismatch, UTXO created before registration, cNIGHT not yet
  counted, `SPLIT next`, unequal layout, `RAMPING`, `READY`, shared DUST
  address. Each asserts the verdict line and exit code. Stake key parsing
  over valid and invalid addresses (ported tests).
- `split`: selection with and without ADA-only inputs; refusal on 0 or 2
  registrations, on enterprise `--to`, on a `--to` with another stake key,
  on too little ADA, on too many outputs for `maxTxSize`; every invariant
  violated once on a hand-mutated body; CBOR decodes back to the summary;
  text envelope parses with the cardano-cli schema; CIP-21 canonical form.
- Constants: network table against recorded `cnight-config.json`.
- No secret in any output: run every command with a fake token and grep.

### End-to-end on Cardano preprod (manual, with a throwaway wallet you provide)

Needs: a preprod Cardano wallet with tNIGHT (cNIGHT on preprod) and test ADA,
a Midnight preprod wallet for the DUST address, and a Blockfrost Midnight
preprod project id in the environment.

1. `plan` against a small estimator answer (for example 10 UTXOs), on `--network preprod`.
2. `check`: expect `REGISTRATION FINDING: not registered`.
3. Register once in the preprod cNgD DApp (you sign).
4. `check` every few hours: expect `WAIT` with a time, then `SPLIT next`.
   Record the actual activation delay.
5. `split`; sign with the CIP-30 wallet (and, if you have one, a hardware
   wallet via cardano-hw-cli, to prove the CIP-21 path); submit.
6. `check`: expect `WAIT`, then `RAMPING` with a ready time, then `READY`.
   Record the split's activation delay and compare ready time with the plan.
7. On the Midnight wallet: confirm N DUST coins exist (answers F8 for
   cNIGHT) and that N transactions can be in flight at once.
8. Record every Koios and indexer answer along the way as fixtures.

Pass: no duplicate registration created, every UTXO counted, sizes equal,
generation rate within 1 % of plan, ready time within the documented waits.

## 9. Out of scope for v0.1

- Building the registration transaction (users register once in the cNgD
  DApp; the kit verifies it).
- `watch` (continuous monitoring, runway, alerts).
- Sponsoring (the private-party pattern); the README links to it.
- NIGHT held natively on Midnight (registered with a Midnight transaction).
- Signing, submitting, or holding keys of any kind.
- De-registration or duplicate repair (the kit points to the runbook).

## 10. Open questions

1. **Does each cNIGHT UTXO back its own DUST coin?** The estimator measured
   one coin per NIGHT UTXO for Midnight-native NIGHT, and says cNIGHT is not
   yet measured (F8). The whole point of `split` rests on it. Proposal: make
   it step 7 of the preprod end-to-end, and say "unverified for cNIGHT" in
   the README until then.
2. **Can the split go right after the registration, without waiting 12 h?**
   F3 is about Midnight observing the UTXO while the key has one
   registration; Midnight processes Cardano blocks in order, so a split in a
   later block than the registration should count, and both would activate
   about 12 h after the registration, saving ~12 h. Not documented or
   measured. v0.1 waits by default; `--allow-before-active` exists only if
   you want it, and the preprod run could measure it.
3. **Per-UTXO view on Midnight.** The aggregate queries do not list cNIGHT
   UTXOs (F10). The `dustGenerations(dustAddress, startIndex, endIndex)`
   subscription does, but needs a WebSocket and index ranges, and I don't
   know whether Blockfrost serves subscriptions. Fallback is the
   servicedesk-style aggregate comparison. Acceptable for v0.1?
4. **`walletCount` > 1.** The estimator can recommend several sponsoring
   wallets. Each needs its own stake key, registration and DUST address.
   Proposal: `plan` writes one section per wallet; `check` and `split` take
   `--wallet <i>`. Or: v0.1 refuses `walletCount` > 1 and tells the user to
   raise `utxoCountPerWallet` in the estimator.
5. **Which "ready" do you want on the timeline?** Proposed: each UTXO holds
   its share of the estimator's worst stretch (≥ one largest fee). The
   alternative is full cap (~7 days), which matches the estimator's
   full-reservoir assumption for peak sizing. The plan can show both; which
   one drives `READY`?
6. **Registration fee.** Only the 2.5 ADA total from the DApp is documented;
   the fee itself depends on the DApp's Plutus transaction. Is an allowance
   (0.91392 ADA) good enough, or should `plan` evaluate a dry registration
   transaction (needs the validator script and execution units)?
7. **The 1.58608 constant.** The DApp appears to lock a fixed 1,586,080
   lovelace rather than computing min-ADA. If `coinsPerUtxoByte` rises, the
   DApp's constant could be below the ledger minimum. `plan` will show both;
   worth an issue on the DApp repo?
8. **How many outputs fit one transaction?** About 16 KB and per-output size
   limits put the ceiling around 100 to 150 cNIGHT outputs. Proposal: refuse
   above the computed limit in v0.1; a multi-transaction split (each must
   still happen while registered) would be v0.2.
9. **Signing and submitting helpers.** CIP-30 `signTx` returns only a witness
   set, and many wallets can't import raw CBOR. Should v0.1 include an
   `assemble` command (unsigned tx + witness sets → signed tx; still no keys)
   and/or a local one-page CIP-30 signer, or only document the cardano-cli,
   cardano-hw-cli and custodian paths?
10. **Spare cNIGHT and other addresses.** If the stake key holds cNIGHT across
    several base addresses (HD wallets), should outputs go to one address
    (`--to`, default the largest input's) or round-robin across them?
11. **Decay of the consolidated UTXO.** The split spends the registration's
    consolidated UTXO, so whatever DUST it generated during step 3 decays
    (F9). With the default order that is up to ~0 DUST (it only starts
    generating when Midnight sees the registration), but if the user waits
    days before splitting, they lose it. `plan` and `check` say "split soon
    after activation"; is that enough?
12. **Repo naming and estimator naming.** The brief says "NIGHT Estimator";
    the API lives at `night-fee-estimator.vercel.app` (repo
    `mbs-midnight/fee-estimator`). The kit will call it "the NIGHT Estimator"
    and accept any base URL. OK?
13. **Ledger 9 caveats.** Wallets showing DUST need wallet SDK 2.x and an
    indexer on 4.4.101+. The kit never reads wallet balances, but `check`'s
    "READY" might be read as "the wallet will see it". Add a line saying so?
