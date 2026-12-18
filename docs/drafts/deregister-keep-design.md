# Design: `deregister --keep`, one transaction back to exactly one registration

Status: draft for review, 2026-12-18. No code yet. It follows `register-design.md`, whose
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
3. **cNIGHT counted before the key became duplicated keeps generating, to the DUST key it was
   created under, until it's spent.** No removal or extra registration stops it, because
   neither reaches the ledger. Rotation spends it and re-creates it under the kept
   registration's DUST key, so after `--keep` every UTXO generates to one DUST address. This
   is from the source and not measured: every duplicate we've seen was built by the DApp,
   which rotates, and that spends the counted UTXOs.

Point 3 also means `check`'s REGISTRATION FINDING overstates the effect: "no DUST is generated
from any of them" holds for duplicates the DApp made (which is all the duplicates we've seen)
but not for one made without moving cNIGHT. The wording is changed in §8; the verdict is not.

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
| Execution units | Ogmios `evaluateTransaction` through Koios, twice, +5 %, as `register`; the 10× ceiling applies to **each** redeemer | k − 1 spends and a burn each run the script |
| Withdrawals, certificates, reference inputs, metadata | None | — |

**Limits.** The size limit and the units limit both grow with k and with the rotated UTXOs.
As for `register`, I'll measure the largest k that fits with the builder on mainnet and
preprod parameters, with and without rotation, and refuse above it with what to do. The
target is the mainnet maximum on 2026-12-12, 13 registrations (12 removed). If it doesn't fit,
the refusal says to run `deregister --keep` again; each run removes as many as fit. The kept
registration stays and the key stays duplicated until the last run, so rotate only in the
last run: an earlier run refuses rotation, with that reason.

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
   size or units limit (`--no-rotate`, then `split` once Midnight shows the key registered).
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

(Key C could be used instead of a fresh key D. It's generating now, so it would also show a
generating key stopping and starting again. But it's the only clean record of rotation at
registration, so I'd rather leave it alone.)

## 8. What changes elsewhere

- **`check`'s REGISTRATION FINDING** points to the fix:
  `night-sponsor-kit deregister <stake> --keep <tx#ix>` (the live registrations are listed
  above it), with the runbook kept as the alternative. Its first sentence becomes: "Midnight
  counts no cNIGHT created while the key has two or more registrations, so no new DUST
  generation starts" (§2, point 3), instead of "no DUST is generated from any of them".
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

## 10. Decisions for review

1. **Rotate by default, with `--no-rotate`**, as in `register`. Rotation is what makes the
   key generate again in one transaction (§2). Recommended.
2. **`--keep` is required; no default.** An alternative is to default to the oldest
   registration when every live one names the same DUST address (389 of the 466 mainnet
   keys). Recommended: required, because naming the registration is the whole decision and
   the summary shows the choice.
3. **Over the limit: refuse, and say to run it again (rotating only in the last run).** The
   alternative is splitting the work into several transactions automatically. Recommended:
   refuse, because each transaction is signed separately anyway. The measurement may show
   13 fits, and then this never fires on today's mainnet.
4. **The preprod test: a fresh key D with two extra DApp registrations** (§7), rather than
   key C.
5. **`check`'s duplicate wording** (§8): the change to "no new DUST generation starts", in
   the same PR.
