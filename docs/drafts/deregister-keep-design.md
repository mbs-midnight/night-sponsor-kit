# Design: `deregister --keep`, one transaction back to exactly one registration

Status: approved 2026-12-18 (decisions in §10, limits measured in §3a); implemented on branch
`deregister-design`. The preprod run with key D is to come (§7). It follows `register-design.md`, whose
machinery it reuses: collateral, the two-step evaluation, the script data hash, the
invariants, the summary, rotation and `assemble`.

`deregister --keep` builds an **unsigned** Conway transaction for a stake key with two or more
live registrations. It removes every registration except the one you name, and by default it
re-creates the key's cNIGHT in the same transaction so Midnight counts it. The kit still never
handles keys, signs or submits.

```
night-sponsor-kit deregister <stake1… | addr1q…> --keep <tx hash>#<index> [--no-rotate]
                             [--network mainnet|preprod] [--ttl-hours 24] [--out deregister]
```

Why it matters: on 2026-12-12, 466 of 3,472 registered mainnet stake keys had two or more live
registrations, and 299 of them held about 28.3 million NIGHT that generated no DUST
(`duplicate-registrations.md`). The most registrations on one key was 13 on mainnet and 44 on
Preview. The cNgD DApp removes one registration per transaction, and rotates the cNIGHT each
time, so a key with k registrations needs k − 1 transactions there.

Sources read for this design:

| Source | Version | What it settles |
|---|---|---|
| midnightntwrk/midnight-reserve-contracts `validators/cnight_generates_dust.ak`, `lib/utils.ak` | `bf22706`, 2026-12-08 (as in register) | What the validator checks on a spend and a burn |
| midnightntwrk/midnight-cnight-to-dust-dapp `src/lib/dustTransactionsUtils.ts` | `41b3f03`, 2026-12-09 (as in register) | What the DApp builds to deregister |
| midnightntwrk/midnight-node `pallets/cnight-observation/src/lib.rs`, `primitives/cnight-observation/src/lib.rs`, `primitives/mainchain-follower/src/db/queries/cnight_observation.rs` | tag `node-2.1.101` | What Midnight does with a deregistration, and in what order |
| `docs/e2e-preview.md` §3–4, `docs/drafts/duplicate-registrations.md` | 2026-12-12 and 13 | A measured removal of a duplicate, with rotation, on Preview |
| `docs/drafts/register-design.md` §6 (results) | 2026-12-18 | Rotation measured on preprod; the preprod wait |

## 1. What the validator checks, and what the DApp builds

**The validator** (`cnight_generates_dust.ak`):
- **Spending a registration** (lines 137–155): the input's datum must decode as
  `DustMappingDatum`; `check_auth` on its credential (for a key: the key hash is a required
  signer, lines 27–38); and **the transaction must burn** under the policy (`minted_quantity
  < 0`). The other path, a withdrawal with zero mint, is `update`'s. The spend redeemer can be
  any data.
- **Burning** (the mint branch with any redeemer other than `Create`, lines 73–98): the mint
  under the policy must be exactly `[("", −n)]`, where **n is the number of inputs at the
  validator's script address**, whoever they belong to.

So one transaction can spend several registrations of one key: one spend redeemer each, one
burn redeemer of −n, and one signature from the stake key. Every validator input must be a
registration that this key can authorize, and the burn must match the count exactly.

**The DApp** (`buildUnregistrationTransaction`, `dustTransactionsUtils.ts` lines 216–302):
- spends **one** registration (`collectFrom([registrationUtxo], Data.void())`, line 279);
- burns 1 with redeemer `Burn` = `Constr1[]` (line 260);
- **spends every cNIGHT UTXO in the wallet** (line 252), with the comment "so all cNIGHT
  rotates", and refuses if the wallet holds none (lines 236–239);
- adds the payment and stake keys as required signers (lines 286–292);
- attaches the script inline. As for registration, Lucid adds collateral and no TTL.

## 2. What Midnight does with it (midnight-node `node-2.1.101`)

- **The mapping.** `handle_registration` (`pallets/cnight-observation/src/lib.rs` lines
  693–737) and `handle_registration_removal` (739–789) only insert and remove entries in the
  pallet's `Mapping`. `unique_dust_key` (685–691) returns the DUST key only if the stake key
  has **exactly one** entry. A removal that goes from two or more to one announces a new
  valid registration (lines 771–777).
- **Only cNIGHT creates and spends reach the ledger.** `apply_observations` (lines 592–680)
  collects ledger events only from `handle_create` and `handle_spend` (lines 627–646). A
  registration or a removal changes the mapping and nothing else.
- **A cNIGHT UTXO is bound to a DUST key when it's created.** `handle_create` (791–826) looks
  up `unique_dust_key` and, if there is one, records the UTXO's owner in `UtxoOwners`
  (line 818). With no unique key it drops the UTXO for good. `handle_spend` (828–864) ends
  generation through `UtxoOwners`, whatever the mapping says by then (line 840).
- **Order within one Cardano transaction:** deregistrations, then registrations, then cNIGHT
  spends, then creates (`ordering_rank`, `primitives/cnight-observation/src/lib.rs`
  433–440). The follower reads a deregistration as the spend of a registration UTXO
  (`get_deregistrations`, `db/queries/cnight_observation.rs` lines 84–135).

What follows for `--keep`:
1. **cNIGHT created while the key had two or more registrations never counts**, whatever
   happens to the registrations later. The fix has to move it. (Measured on Preview: the
   UTXO from the duplicate window "has no output at all", `e2e-preview.md` §4.)
2. **Rotating in the same transaction fixes it in one step.** The removals come first, so the
   key is unique again when the re-created cNIGHT is observed, and it counts from that block.
   **Measured on Preview:** the DApp's remove button took a key from two registrations to
   one and re-created the cNIGHT (`844bcf65#0`); that UTXO generated from the removal's
   block, 18:04:46 (`e2e-preview.md` §4). Rotation in a registration was measured on preprod
   on 2026-12-18 (key C).
3. **From the source, not measured: cNIGHT counted before the key became duplicated keeps
   generating, to the DUST key it was created under, until it's spent.** No removal or extra
   registration stops it, because neither reaches the ledger. Rotation spends it and re-creates it under the kept
   registration's DUST key, so after `--keep` every UTXO generates to one DUST address. This
   is from the source and not measured: every duplicate we've seen was built by the DApp,
   which rotates, and that spends the counted UTXOs.

Point 3 also means `check`'s REGISTRATION FINDING says more than is measured: "no DUST is
generated from any of them" holds for duplicates the DApp made (which is all the duplicates
we've seen), but the source says it wouldn't hold for one made without moving cNIGHT. `check`
will say only the measured part (§8). Point 3 stays in this document, marked as from the
source; it doesn't go into `check`'s output.

## 3. The transaction

| Field | Contents | Why |
|---|---|---|
| Inputs | **Every live registration of the key except `--keep`** (k − 1 of k); rotating: **every cNIGHT UTXO at the stake key**; the collateral UTXO (ADA only, at a payment key that signs) for the fee | The removals; the rotation (§2) |
| Outputs | Rotating: one output per address that held cNIGHT, in address order, with the same tokens, back to that address, with min-ADA; **last** the change, to the collateral UTXO's address, which gets the registrations' locked lovelace back and carries no cNIGHT | Same layout and rules as `register`'s rotation |
| Mint | −(k − 1) of the auth token (policy = script hash, empty name); redeemer `Burn` = `Constr1[]` (`d87a80`) | The burn branch: −n for n validator inputs |
| Redeemers | One spend per removed registration, `Constr0[]` (`d87980`), as the DApp; one mint | Spend redeemers can be any data |
| Script | The validator, inline, once (it serves spend and mint); as `258([script])`, like `register` | No reference script exists (register design §1) |
| Required signers | The stake key only | `check_auth` on each removed datum (all the same key) |
| Collateral, return, total | As `register` | — |
| TTL | Tip + `--ttl-hours`, default 24 h | As `register` and `split` |
| Execution units | Ogmios `evaluateTransaction` through Koios, twice, +5 %, as `register`. Each redeemer has a ceiling of **2× the cost model in §3a for its transaction's input count**, and the total must fit the network's per-transaction maximum | `register`'s fixed ceiling (800,000 mem per redeemer) is too low here: one spend measured up to 1.57 M mem with 343 rotated UTXOs |
| Withdrawals, certificates, reference inputs, metadata | None | — |

### 3a. Limits, measured 2026-12-18

`e2e/measure-deregister-fit.ts` builds synthetic deregistrations, with every input
fabricated and passed to Ogmios as `additionalUtxo`. It evaluates the real validators through
Koios's keyless `/ogmios` endpoint on each network's current parameters: read-only, nothing
signed or submitted. Units are declared +5 %, signed with 2 keys. The registrations sort
after every other input, which is the worst case for the spends (below).

| Network | Removed | Rotated cNIGHT UTXOs (one address) | Signed size | Mem (of the maximum) | Steps (of the maximum) | Fee |
|---|---|---|---|---|---|---|
| mainnet | 1 | 1 | 3,990 B (24 %) | 146 k (0.9 %) | 55 M (0.5 %) | 0.343 ADA |
| mainnet | **12** | 0 | 4,441 B (27 %) | 1.45 M (8.8 %) | 0.59 G (5.9 %) | 0.477 ADA |
| mainnet | **12** | 10 | 4,910 B (30 %) | 2.04 M (12.4 %) | 0.96 G (9.6 %) | 0.558 ADA |
| preprod | **12** | 10 | 4,877 B (30 %) | 2.04 M (11.7 %) | 0.95 G (9.5 %) | 0.556 ADA |
| mainnet | 12 | 100 | 8,167 B (50 %) | 7.34 M (44.5 %) | 4.24 G (42.4 %) | 1.244 ADA |
| mainnet | 12 | 200 | 11,767 B (72 %) | 13.2 M (80.1 %) | 7.89 G (78.9 %) | 2.005 ADA |
| mainnet | 12 | 240 | 13,207 B (81 %) | 15.6 M (94.4 %) | 9.36 G (93.6 %) | 2.310 ADA |
| mainnet | 12 | 343 | 16,928 B (103 %) | 21.6 M (131 %) | 13.1 G (131 %) | refused |
| mainnet | 24 | 10 | 5,571 B (34 %) | 4.61 M (28.0 %) | 2.26 G (22.6 %) | 0.829 ADA |
| mainnet | 43 | 10 | 6,617 B (40 %) | 9.98 M (60.5 %) | 5.13 G (51.3 %) | 1.393 ADA |
| mainnet | 1 | 343 | 16,312 B (99.6 %) | 3.71 M (22.5 %) | 2.17 G (21.7 %) | 1.244 ADA |
| mainnet | 2 | 343 | 16,368 B (99.9 %) | 5.31 M (32.2 %) | 3.16 G (31.6 %) | 1.410 ADA |
| mainnet | 4 | 343 | 16,480 B (100.6 %) | 8.54 M (51.8 %) | 5.13 G (51.3 %) | refused (size) |

- **13 registrations fit: removing 12, the mainnet maximum on 2026-12-12, takes 9–12 % of the
  units budget and 30 % of the size** with up to 10 rotated UTXOs. Preview's 44 (43 removed)
  also fits, at 61 % of the memory.
- **The units, not the size, bind first, and the rotated UTXOs drive them.** Each spend looks
  its own input up in the input list (`must_find`, line 142), and the burn folds over every
  input (lines 76–87). Fitted from the runs above (mainnet, memory):
  - a spend costs about 78,544 mem and 25.07 M steps, plus 4,194 mem and 2.625 M steps per
    position of its input in the sorted list (0-based);
  - the burn costs about 35,088 mem and 11.8 M steps, plus 5,718 mem and 3.28 M steps per
    input;
  - the model gives 15.57 M mem for 12 removed and 240 rotated (15.58 M measured).
  - The builder's per-redeemer ceiling is 2× this model at the transaction's input count
    (`spendCeiling`, `burnCeiling` in `src/cardano/deregister-tx.ts`).
- **The frontier for 12 removals is about 255 rotated cNIGHT UTXOs at one address** (mainnet
  memory, 16.5 M). With fewer removals, size binds first, at `register`'s rotation limit
  (about 340 at one address, about 50 at separate addresses).
- **Over a limit, the evaluation decides; no constant is hard-coded.** The builder evaluates,
  and refuses if the declared total exceeds the network's maximum or the signed size exceeds
  16,384 bytes:
  - rotating: "`--no-rotate`, then `split` once Midnight shows the key registered" (the same
    advice as `register`; without rotation, 12 removals take 8.8 %);
  - without rotation, and still over (it would take about 60 removals, which no key has):
    **as built, it refuses and asks for the key's count to be reported.** Removing in
    several runs needs a way to choose which registrations each run removes, which the
    design didn't specify; it can be added if such a key ever appears.

## 4. Refusals

Read from Koios, as `check` and `register` do, before anything is built:
1. **The key has fewer than two live registrations.** Nothing to remove; for one, the message
   says `deregister --keep` only removes duplicates. (A full `deregister` is out of scope, §9.)
2. **`--keep` is not one of this key's live registrations** (the message lists them, with
   their DUST addresses and block times).
3. **The kept registration's DUST key is malformed** (`dustKeyIssue`, as `register`). The
   node maps it, but the ledger can't build events for it, so nothing would ever generate.
   The message says to keep another one.
4. **A registration with a script credential** in the key's set. The kit can't produce the
   script's withdrawal.
5. **A UTXO at the validator with this key's datum but without the auth token**, if one is
   ever found: it can't be counted as a registration, so the kit leaves it alone and says
   so. It isn't spent, and the burn counts only what's spent.
6. **Rotation** refusals, as for `register`: cNIGHT at a script-payment address; over the
   size or units limit (§3a: `--no-rotate`, then `split` once Midnight shows the key
   registered).
7. **No ADA-only UTXO for collateral and the fee**, at a payment key of this stake key.

**What `--keep` doesn't decide for you.** The kit doesn't pick the registration to keep. The
summary lists each live registration with its DUST address, lock and block time. If they name
different DUST addresses, DUST goes to the kept one's address, and the summary says so in its
first lines.

## 5. Invariants and the summary

Checked on the encoded transaction, as `register` and `split` do, each with a mutation test:
1. The validator inputs are exactly the key's live registrations minus `--keep`; `--keep` is
   not spent and no other validator UTXO is.
2. Each spent validator input carries a datum with this stake key's credential.
3. The mint under the policy is exactly `[("", −n)]` for n validator inputs; nothing else is
   minted or burned.
4. One spend redeemer per validator input (and only for those), and one mint redeemer
   `Constr1[]`.
5. The stake key is the only required signer.
6. No output pays the validator address.
7. Rotation (when on): every cNIGHT UTXO at the stake key is spent; each re-created output
   carries exactly its address's tokens, back to that address; no cNIGHT in the change (the
   `register` rotation invariants, shared).
8. ADA in = ADA out + fee; the change gets the locks back.
9. The script data hash recomputes from the witness set and the epoch's cost model; the fee
   is the minimum for the size and units; size and value limits; canonical CBOR.

**The summary** adds to `register`'s layout:
- each live registration: tx#ix, DUST address, lock, block time, **KEPT** or **REMOVED**;
- ADA returned (the sum of the removed locks);
- rotating: the cNIGHT inputs and the re-created outputs, as in `register`;
- the wait: "Midnight applies the removal at least 12 h after its block (13.1–13.5 h measured
  on preprod, Dec 2026); the re-created cNIGHT counts from that block. `check` says
  GENERATING, SPLIT next or RAMPING when it has.";
- `--no-rotate`: "cNIGHT created while the key had two or more registrations stays uncounted
  until it moves: run `split` once Midnight shows the key registered.";
- the usual "Do not register again."

## 6. Signing and `assemble`

Signers: the payment key(s) of the inputs and the stake key. That's the same as `register`,
and 1AM returned both witnesses from one `signTx(cbor, true)` call there (keys B and C). The
Ledger rules for a Plutus transaction with a stake-key required signer are in the register
design, §6.

`assemble` treats it as it treats a registration: it keeps the script and redeemers byte for
byte, adds the key witnesses, and refuses a missing payment or stake witness. **Online
re-check** (default; `--offline` skips it, with a warning), one Koios read before writing:
- every registration the summary removes is still live, and `--keep` is still live;
- **no new registration** appeared for the key (it would stay live and leave two);
- rotating: no cNIGHT UTXO at the stake key that the summary didn't rotate;
- this transaction isn't already on chain.

## 7. Test plan

**Unit tests**, as for `register`:
- the builder on recorded preprod and mainnet duplicates (Koios `tx_info`, `utxo_info`), with
  2, 3 and 13 registrations, rotating and not;
- the 9 invariants, each with a mutation test;
- the refusals in §4, one test each;
- `assemble`'s re-check: a new registration, a removed one already spent, `--keep` spent,
  cNIGHT outside the rotation;
- the size and units limits, measured, with the refusal text.

**Preprod, end to end.** The kit can't make a duplicate (`register` refuses), so the
duplicates come from the cNgD DApp, the way they arise in the wild: it misses an existing
registration when a different Midnight wallet is connected (`cngd-dapp-registration-lock.md`)
and offers to register again.
**The preprod DApp, confirmed 2026-12-18:** `https://midnight-dust-preprod.nethermind.dev/`
(`https://dust.preprod.midnight.network` answers 410, "decommissioned", and points there).
- Its `/api/runtime-config` says `CARDANO_NET: "Preprod"`, with the cNIGHT policy
  `d2dbff62…f68af1` and an empty asset name, as the kit has.
- Its JS bundle (`_next/static/chunks/531-9acd8a48fd0d0563.js`) carries two validators and
  picks one with `"Mainnet" === CARDANO_NET ? <mainnet> : <the other>`. The other is
  **byte for byte the `compiledCode` of `cnight_generates_dust.else`** in
  midnight-reserve-contracts `deployed-scripts/preprod/plutus.json` at `bf22706`: 3,179 bytes,
  PlutusV3, hash `7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c`, the kit's
  preprod validator. The mainnet one hashes to `73e4aea3…f4e5`, also the kit's.

1. **Key D**, a fresh 1AM account funded with tADA and tcNIGHT: `register` with the kit
   (rotating). Wait until `check` says GENERATING.
2. In the cNgD DApp on preprod, connect a different Midnight wallet and register the same
   stake key **twice more**, so it holds three registrations. Then two are removed in one
   transaction, which tests the −2 burn.
3. `check`: REGISTRATION FINDING, 3 live registrations.
4. `deregister --keep <the kit's registration>`; sign with 1AM; `assemble` with the
   re-check; one Koios `/submittx` (with your approval at the time).

Expected, from §2:
- When the DApp registers again it rotates, which spends key D's counted UTXO. The
  re-created cNIGHT isn't counted, so Midnight shows the key unregistered and generating
  nothing.
- After `--keep`: one live registration on Cardano; Midnight shows it registered again 13 h
  or so after the block; the re-created cNIGHT counts **from the `--keep` block**; `check` says
  GENERATING (one UTXO, no plan). DUST ÷ rate gives the start, as on 2026-12-18.
- The removed locks come back in the change.

**Result, measured 2026-12-21 to 22.** The two DApp registrations were replaced by
`e2e/make-duplicate.ts` (the DApp lists only Lace), which builds the same transaction.
Both were sent to throwaway Midnight wallets. All times below are Cardano block times.

| | Transaction | Block | Time |
|---|---|---|---|
| Duplicate 1 | `769e56dd…6b41` | 5556162 | 15:31:40Z |
| Duplicate 2 | `d0bf6b7d…18a1` | 5556173 | 15:35:14Z |
| `deregister --keep` | `ae2ec04c…700b` | 5556194 | 15:40:51Z |

Key D's per-UTXO subscription (`dustGenerations` on Demeter, block 3943700) shows:
- **(a) Generation from `b1391f7d…#1` stopped at duplicate 1's block.** That output has
  ctime 1797617018 (the registration) and dtime **1797867100**, which is 15:31:40Z.
- **(b) Nothing counted in between.** No output has a ctime between duplicate 1's block and
  the deregister's. The cNIGHT that duplicates 1 and 2 re-created was never counted.
- **(c) Counting restarted at the deregister's block.** The one generating output has
  ctime **1797867651**, which is 15:40:51Z, with initialValue 0. It is backed by the
  re-created `ae2ec04c…#0`.

The gap is **551 s**, 9 min 11 s of Cardano time. At 8,267 SPECK per STAR per second on
1000 NIGHT, that is **4.555 DUST of generation lost**. That is what the duplicate itself
added, removed within minutes. The rotation has its own cost, below.

**What re-creating the cNIGHT costs.** (Corrected 2026-12-22. This paragraph first said the
rotation reset the key's DUST to 0, then that the gap was the only cost. Neither is right.)
Re-creating cNIGHT on the same DUST address works like this:
- Each new output starts at zero.
- The old output decays at the rate the new ones grow: `value × generation_decay_rate`
  (`DustOutput::updated_value`, midnight-ledger `ledger/src/dust.rs`).
- The total stays flat until the old DUST is spent or has decayed, then grows again.

The cost depends on the key:
- **An idle key at its cap:** nothing.
- **A key below its cap, or one spending steadily:** it loses the growth it would have had,
  up to the old DUST.
- **A duplicate** adds its gap on top.

Key D was idle and below its cap. Its old output stopped at 2,067.428 DUST at its dtime, so
for the 2.9 days the old output takes to empty, the total holds at 2,067.428 − 4.555 instead
of growing toward the cap. That growth, up to 2,067.4 DUST, is the rotation's cost. The
4.555 DUST is the duplicate's.

Checked read-only on key D at block 3947175 (2026-12-22T15:17:36Z), from the indexer's
ctime, dtime and value for each output:

| Output | ctime | dtime | Value now |
|---|---|---|---|
| old, `b1391f7d…#1` | 1797617018 | 1797867100 | 1,360.136 DUST |
| new, `ae2ec04c…#0` | 1797867651 | — | 702.736 DUST |
| **total** | | | **2,062.873 DUST** = 2,067.428 − 4.555 |

- The indexer's `currentCapacity` for the registration is 702.736335 DUST. That is the new
  output's value by the same formula, to the SPECK.
- The indexer doesn't report a decaying output's value, so the old output's figure comes
  from the formula, not an observation.
- The old output is empty at 2026-12-24T12:59:42Z. The new one then holds 2,062.873 and
  the total grows again.
- Until then the old DUST is in one coin (one transaction in flight); the new coin carries
  the generation.
- Only a changed DUST address starts the key's total from zero (register design §8,
  `update`).

The indexer polls every 2 minutes (`e2e/dup-cost-poll.ts`, on Blockfrost) agree:
- registered with 2,455.48 DUST at 04:34:17Z on Dec 22;
- unregistered with 0 from 04:36:17Z to 04:44:21Z;
- registered again from 04:46:21Z, at 389.50 DUST;
- at 08:58:11Z, 514.30 DUST, which ÷ rate is a start within 30 s of 15:40:51Z (the indexer
  computes at its own tip).

That puts Midnight's lag at about 13 h 04 min this time. `check` after the deregister says
GENERATING: 1 live registration, the 1000 NIGHT counted, 1 decaying output.

(Key C could be used instead of a fresh key D. It's generating now, so it would also show a
generating key stopping and starting again. But it's the only clean record of rotation at
registration, so I'd rather leave it alone.)

## 8. What changes elsewhere

- **`check`'s REGISTRATION FINDING** points to the fix:
  `night-sponsor-kit deregister <stake> --keep <tx#ix>` (the live registrations are listed
  above it), with the runbook kept as the alternative. Its first sentence says only what was
  measured: "cNIGHT created or moved while the key has two or more live registrations doesn't
  count." That replaces "no DUST is generated from any of them". §2 point 3 (counted cNIGHT
  keeps generating until spent) stays in this document, as from the source, and isn't in
  `check`'s output.
- **`check`'s NIGHT FINDING** for cNIGHT created in a duplicate window, now with one
  registration: unchanged ("run split again"). `--keep`'s rotation is what makes it rare.
- **SPEC:** a §4b for `deregister --keep`; F3 gains the removal case; the out-of-scope list
  loses it.
- **README:** a `deregister --keep` section next to `register`.
- **The duplicate-registrations note:** the fix is one kit transaction, not k − 1 DApp ones.

## 9. Out of scope

- **A full `deregister` (`--all`).** By §2 point 3, removing the last registration doesn't
  stop cNIGHT that already counts; only spending it does. The DApp therefore rotates, "voiding
  the dust production" (`dustTransactionsUtils.ts` line 231). A full deregistration needs its
  own design (what the user expects to stop, and when) and isn't needed to fix duplicates.
- **`update`** (change the DUST address), as in register design §8.

## 10. Decisions (review of 2026-12-18)

1. **Rotate by default, with `--no-rotate`**, as in `register`. Agreed.
2. **`--keep` is required; no default.** Agreed.
3. **Over a limit: refuse and say what to do; no automatic splitting into several
   transactions.** Agreed. The measurement (§3a) shows 12 removals fit, so this fires only for
   a key with about 255 or more cNIGHT UTXOs (rotating) or about 60 removals (not).
4. **The preprod test: a fresh key D**, with two extra registrations from the cNgD DApp on
   preprod, now confirmed (§7). Agreed.
5. **`check`'s duplicate wording**, in the same PR, saying only the measured part (§8). Agreed.
