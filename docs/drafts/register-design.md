# Design: `register`, an unsigned cNgD registration

Status: reviewed 2026-12-16; the decisions are in §10. Order of work: `register`, then
`deregister --keep`, then `update` after the preprod measurement (§8).

`register` builds an **unsigned** Conway transaction that registers one stake key's DUST
address at the cNIGHT mapping validator. It produces the same on-chain result as the cNgD
DApp's registration, but a custodian, `cardano-cli` or a hardware wallet can sign it. As with
`split`, the kit never handles keys, signs or submits. It reads the chain from Koios, checks
the encoded transaction against invariants, and writes the CBOR, a text envelope and a
summary. `assemble` adds the witnesses.

```
night-sponsor-kit register <stake1… | addr1q…> --dust <mn_dust1…> [--network mainnet|preprod]
                           [--ttl-hours 24] [--out register]
```

Sources read for this design:

| Source | Version | What it settles |
|---|---|---|
| midnightntwrk/midnight-cnight-to-dust-dapp `src/lib/dustTransactionsUtils.ts` | `41b3f03`, 2026-12-09 | What the DApp builds for register, update and deregister |
| midnightntwrk/midnight-reserve-contracts `validators/cnight_generates_dust.ak`, `lib/utils.ak`, `deployed-scripts/{preprod,mainnet}/plutus.json` | `bf22706`, 2026-12-08 | What the validator actually checks; the script bytes and hashes |
| midnightntwrk/midnight-node `primitives/cnight-observation/src/lib.rs`, `primitives/mainchain-follower/src/data_source/cnight_observation.rs` | `a405bb3`, 2026-11-30 | How Midnight reads the registration |
| Recorded registrations: preprod `8b63dd27…`, `34a6cd8f…`, `cac99c34…`; mainnet `a6c305a9…`, `79b881f0…`, `81e40434…`, `bf70484e…` (Koios `tx_info` and `tx_cbor`) | 2026-12-16 | Real sizes, fees, execution units, collateral |
| LedgerHQ/app-cardano `doc/spec_alonzo.md`, `doc/spec_babbage.md` | `cbb0bb0`, 2026-11-12 | What a Ledger device signs and shows |
| cardano-foundation/ledgerjs-hw-app-cardano `src/types/public.ts` | `6b69b00`, 2026-11-25 | Signing modes |
| vacuumlabs/cardano-hw-cli `src/crypto-providers/util.ts` | `6d6ece4`, 2026-11-30 | How cardano-hw-cli picks the signing mode |

## 1. What the DApp builds, and what the validator checks

`buildRegistrationTransaction` (`dustTransactionsUtils.ts` lines 31–172) uses Lucid Evolution:

- **Inputs:** every cNIGHT UTXO in the wallet, which it calls "rotation" (line 94). Lucid
  adds more inputs for the fee.
- **Mint:** +1 of the validator's own policy, with an empty asset name and redeemer
  `Create` = `Constr0[]` (`d87980`) (lines 116–120). The script is attached inline.
- **Validator output:** the mapping validator address, holding 1,586,080 lovelace
  (`LOVELACE_FOR_REGISTRATION`) and the auth token, with the inline datum
  `Constr0[Constr0[stake key hash], DUST key]` (lines 148–155).
- **Required signers:** the payment key hash and the stake key hash (lines 158–165).
- **What `complete()` adds** (decoded from preprod `8b63dd27…`):
  - collateral, collateral return and total collateral (Lucid's fixed 5 ADA);
  - the script data hash;
  - **no TTL**, so the transaction stays valid until its inputs are spent.

The validator is `cnight_generates_dust.ak`. Its mint `Create` branch (lines 55–72) checks
only these things:

1. Exactly one token is minted under its policy, with an empty name (`utils.ak` line 103).
2. The **first** output paying the validator's script credential holds only ADA plus that one
   token (`is_singleton`, `utils.ak` lines 53–66 and 111–114), and has an inline datum.
3. The datum decodes as `DustMappingDatum`, and the DUST key is at most 33 bytes (line 70).
4. `check_auth` (lines 27–38): for a key credential, the datum's key hash is in
   `extra_signatories`, which is the body's required signers.

**What it does not check:**
- whether the stake key relates to the inputs or to the change;
- whether the stake key already has a registration, so duplicates are allowed (they exist
  on chain; see `duplicate-registrations.md`);
- whether the DUST key is well formed or for the right network.

The "one-shot" input check (`input_linked_mint`, `utils.ak` lines 82–94) passes for any
transaction, because it checks that the first input is among the inputs.

**Rotation is the DApp's choice, not the validator's.** It works on Midnight because the
node orders the events within one Cardano transaction: a deregistration first, then a
registration, then cNIGHT spends, then creates (`ordering_rank`, `lib.rs` lines 433–440, for
runtime `spec_version` ≥ 2,000,000). So cNIGHT outputs created in the registration
transaction count. The older ordering (`lib.rs` lines 398–422) sorts creates by output index,
so it also works if the registration output comes first, as the DApp's does.

Midnight reads the datum in `decode_registration_datum` (`cnight_observation.rs` lines
441–481):
- the credential is a key hash (tag 0) or a script hash (tag 1);
- the DUST key is at most 33 bytes;
- the node derives the reward address from the credential and the Cardano network id.

Every registration on chain attaches the script inline:
- No UTXO at the validator holds a reference script (62 on preprod, 4,625 on mainnet,
  2026-12-16).
- None of the sampled registrations uses a reference input.

Koios cannot search for reference scripts held elsewhere, so this doesn't prove that none
exists anywhere.

| Network | Script hash (= auth token policy) | Script size | Kit's validator address |
|---|---|---|---|
| preprod (and preview) | `7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c` | 3,179 bytes | `addr_test1wplxj…heng` (matches) |
| mainnet | `73e4aea31b5b51d9b0ca386196fc6a4c422f74c5aea011e4b8bdf4e5` | 3,207 bytes | `addr1w9e7ft4…hq7` (matches) |

### 1a. How a key's registrations are identified (why the kit locks 1,586,080)

The review asked for the DApp's exact 1,586,080 lovelace so that a kit registration can never
look "not registered" to a tool that keys on the amount and push the user into a duplicate.
What each reader matches on, checked 2026-12-16:

| Reader | Matches on | Uses the lovelace? |
|---|---|---|
| Midnight node, the cNIGHT observer (`primitives/mainchain-follower/src/db/queries/cnight_observation.rs` lines 37–63) | `tx_out.address` = the validator, `ma_tx_out.ident` = the auth token, `quantity = 1`; then the datum (`decode_registration_datum`) | No |
| Midnight indexer, and anything that asks it (`dustGenerationStatus`; `dust-registration-cli` `src/commands/check-registration.ts` line 40) | What the node applied | No |
| cNgD DApp, server cache (`src/lib/registration-cache.ts` lines 141–162, 185) | Blockfrost `addresses/<validator>/utxos/<auth token>`; the auth token with quantity `'1'`; the datum parsed by `parseDustMappingDatum` | No |
| cNgD DApp, lookup hook (`src/hooks/useRegistrationUtxo.ts` lines 64–80, 125–133) | The same, then **filtered by the connected Midnight wallet's DUST key** (`midnightState.coinPublicKey`, `WalletContext.tsx` line 210) | No |
| This kit's `check` (`src/cardano/registrations.ts` `allRegistrations`) | The validator address, the auth token, the datum | No |

No reader found keys on the amount. Every mainnet registration made with a computed minimum
(279 at 1,353,340, 3 at 1,275,760, 1 at 1,349,030) is seen as registered by all of them.
The kit locks 1,586,080 anyway, as decided: it removes the question for readers we can't
inspect (wallets, explorers, custodians' own tooling), at a cost of 0.23274 ADA that comes
back on deregistration.

**What the search did find:** the DApp's lookup hook filters by the DUST key of the Midnight
wallet that is connected. A key registered to a **different** DUST address (from the kit, a
custodian, or another Midnight wallet) shows as "no registration" in the DApp. That can push
the user to register again, whatever the amount. `register`'s summary therefore says: "The cNgD
DApp shows this registration only when the Midnight wallet holding this DUST address is
connected. If it says 'not registered', run `night-sponsor-kit check`; do not register again."

## 2. The transaction `register` builds

| Body field | Value | Differs from the DApp |
|---|---|---|
| 0 inputs | **Every cNIGHT UTXO at the stake key** (rotation, the default; §10, decision 1), plus ADA-only UTXOs at base addresses with this stake key, largest first, until the lock, the rotation outputs' min-ADA, the fee and the change are covered. cNIGHT is never spent only to cover ADA. With `--no-rotate`, no cNIGHT UTXO is spent. A cNIGHT UTXO at a script-payment base address is refused when rotating (the kit can't produce that witness; `--no-rotate` builds). | The DApp rotates too, into one UTXO; the kit returns the cNIGHT to each address it came from |
| 1 outputs | **#0** the registration: validator address; **exactly 1,586,080 lovelace**, the DApp's `LOVELACE_FOR_REGISTRATION` (refused if the ledger minimum ever rises above it), plus 1 auth token; inline datum `d8799f d8799f 581c <stake key hash> ff 5821 <33-byte DUST key> ff`, 73 bytes. **#1…#k** (rotating) one output per address that held cNIGHT, in address order: the same tokens back, at the same address, with min-ADA. **Last** the change, to the collateral UTXO's address (the largest ADA-only UTXO, which is always also an input); it carries no cNIGHT when rotating. | Same amount as the DApp (§10, decision 6; §1a). Registration output kept first. |
| 2 fee | The minimum for the signed size plus execution units: about 0.33 ADA (`44 × ≈3,900 + 155,381 + 6,709`; the first build in §11 gives the real figure) | — |
| 3 TTL | Tip + `--ttl-hours`, **default 24 h**, as for `split` | The DApp sets none. `assemble`'s online re-check covers a duplicate that appears meanwhile (§4, §6). |
| 9 mint | `{7e69…: {"": 1}}` | — |
| 11 script data hash | blake2b-256 of the redeemers, no datums, and the PlutusV3 language view from the epoch's cost model (Koios `epoch_params.cost_models`) | — |
| 13 collateral | One ADA-only UTXO at a payment key that already signs (it may also be an input) | — |
| 14 required signers | The stake key hash only. The payment key signs anyway because it owns the inputs. | The DApp also lists the payment key hash (§10, decision 2) |
| 16 collateral return | Collateral minus total collateral, to the collateral's own address | — |
| 17 total collateral | ⌈1.5 × fee⌉ ≈ 0.505 ADA (`collateral_percent` 150) | Lucid puts 5 ADA |

Witness set as written, before signing:
- the PlutusV3 script (key 7), its bytes vendored from `deployed-scripts/<network>/plutus.json`
  and checked by a test against the validator address. The list carries the Conway set tag
  258 (`d90102 81 …`), as in the DApp's registrations and as `cardano-cli transaction sign`
  writes it. The first build left the tag out: a transaction signed with `cardano-cli
  transaction sign` directly then came out 3 bytes larger than the fee assumed, 132 lovelace
  short. The invariants now pin the exact bytes of key 7;
- the redeemer (key 5): `Mint`, index 0, `Constr0[]`, with the execution units from §3;
- no key witnesses yet.

The script data hash covers the redeemer encoding, so `assemble` must keep the script and
the redeemer **byte for byte** (§6).

**Size and cost:** about 3,900 bytes once signed by two keys (one fewer required signer and
fewer inputs than the DApp's 4,016-byte two-input transaction). The script is 3,179 of those bytes, about 0.14 ADA of the fee.

**What the signer needs:** 1.58608 ADA locked, plus about 0.34 ADA fee, plus the change's
min-ADA. The summary asks for one ADA-only UTXO of **at least 3 ADA**, which also serves as
collateral. The locked ADA comes back on deregistration.

## 3. Execution units without a node

**Recommendation: Ogmios `evaluateTransaction` through Koios's public `/ogmios` endpoint.
No local evaluator in this version.**

Verified on 2026-12-16:
- Koios answers `evaluateTransaction` on preprod and mainnet without a key.
- Replaying preprod `8b63dd27…` with its spent inputs passed as `additionalUtxo` returned
  `{"purpose": "mint", "memory": 80108, "cpu": 28929016}`. That is exactly the budget
  recorded on chain.
- The DApp's transactions on both networks carry the same budget, with one input or two.

Procedure:
1. Build the transaction with placeholder units.
2. Evaluate it.
3. Set the units to the result plus 5 % (mem and steps rounded up).
4. Recompute the fee and the script data hash, and rebuild.
5. **Evaluate the final transaction again.** Refuse unless each evaluated unit is at most
   the declared one.

The script sees the whole transaction, including the fee, so the second evaluation is what
proves the declared units are enough. The units end up in the redeemer, and so in the script
data hash and the body. A signer therefore signs fixed units, never a later estimate.

What it costs us:

| Cost | Size |
|---|---|
| Calls | Two keyless POSTs per build, about 1 s each |
| Dependency | Koios keeping `/ogmios` open. If it closes, `register` stops with a clear error. Nothing is built with guessed units. |
| Privacy | Koios sees the unsigned body before it is signed. It already sees the stake key, because the kit reads its UTXOs there. |
| Trust | A wrong answer can't steal funds; the invariants still hold. If the units are too low, the node rejects the transaction in phase 2 and the mempool drops it, so no collateral is lost unless a block producer includes it as invalid. If they are too high, the fee goes up, so there is a ceiling: refuse if mem > 800,000 or steps > 300,000,000 (10× the measured budget). |
| Fee impact | Units cost 6,709 lovelace (mem × 0.0577 + steps × 0.0000721); the 5 % margin adds about 335 |

Alternatives considered:
- **A fixed budget.** Some mainnet tools declare 14,000,000 mem and 10,000,000,000 steps
  (`81e40434…`, `bf70484e…`), which pays about 1.86 ADA in fees instead of 0.34. Rejected.
- **Local UPLC evaluation**, e.g. Aiken's `uplc` compiled to WASM, as Lucid uses. It works
  offline and avoids the privacy cost. But it adds a multi-megabyte dependency whose cost
  model must match the node's exactly. Worth adding later as a cross-check, not as the
  source of truth.

## 4. Refusals

`register` refuses, with the reason and exit 2, when:

1. **The stake key already has a live registration.** This is the lock the DApp lacks: any
   validator UTXO with the auth token and a datum for this credential (`liveRegistrations`,
   already used by `check`). The message points to `check`, and never suggests registering
   again.
   - The check is made when building.
   - Koios cannot see the mempool, and a registration submitted elsewhere in the meantime
     would not show. The TTL (24 h by default) bounds that window, and `assemble` checks again.
   - `assemble` re-checks online before writing the signed transaction (§6). The summary
     says: "Do not register this key anywhere else until this transaction is on chain or
     has expired."
2. **The address carries no stake key:** an enterprise or pointer address, or a Byron
   address. The address parser already rejects these (`stakeKeyOf`, `baseKeyParts`).
3. **The stake credential is a script hash.** The validator would demand a withdrawal from
   that script; out of scope.
4. **The DUST address is wrong:**
   - wrong network (`mn_dust` for mainnet, `mn_dust_preprod` for preprod, `mn_dust_preview`
     for preview, through `dustPayloadOf`);
   - not bech32m, or a shielded or unshielded Midnight address;
   - a payload over 33 bytes, or one whose length byte doesn't match its length
     (decision 5). About 0.8 % of genuine wallets have 32- or 31-byte payloads; those are
     accepted.
5. **`--network` doesn't match the address** (testnets share network id 0; `networkForKey`).
6. **Not enough ADA:**
   - no ADA-only UTXO for collateral;
   - inputs can't cover the lock, the fee and the change's min-ADA.
7. **The evaluated units fail the checks in §3.**

Warnings, not refusals:

- **Another stake key is already registered to this DUST address.** This is legitimate,
  for example several wallets feeding one DUST address, but the summary names the other
  keys (`credentialsForDust`).
- **The stake key holds no cNIGHT yet.** Registering first is the right order, because
  cNIGHT received after the registration counts (SPEC F3).
- **The key had registrations that were removed** (`registrationHistory`). Fine; listed for
  the record.

## 5. Invariants and the summary

Same approach as `split`: the checks run on the **encoded** transaction against the UTXOs
read from the chain, and a failure writes nothing. The list printed in the summary:

1. Exactly two outputs:
   - #0 is the mapping validator address of `--network`, holding the computed min-ADA and
     exactly one auth token (policy = validator hash, empty name), with the 73-byte inline
     datum for **this** stake key hash and **this** DUST key, rebuilt byte for byte;
   - #1 is the change, to a base address whose payment key signs an input and whose stake
     key is this one.
2. Mint is exactly +1 of the validator policy, with an empty name. Nothing else is minted
   or burned.
3. Every input is at a base address with this stake key. ADA in = ADA out + fee. Every token
   in the inputs comes back in the change.
4. Required signers = {this stake key hash}.
5. Collateral is one ADA-only UTXO at a signing payment key. Total collateral = ⌈1.5 × fee⌉.
   The collateral return goes to the collateral's address and holds the rest.
6. The witness set holds only the expected PlutusV3 script (its hash = the validator hash)
   and one `Mint` redeemer `Constr0[]` with the declared units, and no key witnesses. The
   script data hash recomputes from that witness set and the epoch's cost model.
7. There are no certificates, withdrawals, metadata, reference inputs, votes, proposals,
   donations or validity start. The TTL is within `--ttl-hours` of the tip.
8. The fee is the minimum for the signed size and units. The transaction fits the maximum
   transaction size and the per-transaction execution limits. Every output holds its
   min-ADA.
9. Canonical CBOR (CIP-21), so that hardware wallets reproduce the same body.

**What the signer should see:** `register.summary.txt` lists what a careful signer compares
against the device or wallet screen.

| Shown | Value |
|---|---|
| Transaction id | Must match exactly. Ledger shows it, because the transaction has an inline datum. |
| Inputs | Each `tx#ix`, with its ADA and tokens |
| Output #0 | The validator address in full; 1.58608 ADA + 1 token `7e69087d….""`; datum 73 bytes, hex in full, with the stake key hash and DUST key marked. Ledger shows only the length and the first bytes. |
| Output #1 | The change address and value |
| Mint | +1 `7e69087d….""` |
| Fee, TTL | The amount, and the time and slot |
| Collateral | The input, the return address and amount, and the total collateral |
| Required signer | The stake key hash, also as `req_signer_vkh1…` (the form Ledger shows) |
| Script data hash | Hex, and `script_data1…` (the form Ledger shows) |
| Witnesses to give | The payment key(s) and **the stake key** |
| DUST address | The bech32m address the datum's key came from |

**Reject the transaction if:**
- the device's transaction id differs from the summary's;
- any output other than the two, or output #0 not at exactly the validator address above;
- the change or the collateral return goes to an address you don't control;
- anything minted other than +1 of `7e69087d…` with an empty name (mainnet `73e4aea3…`), or
  any burn;
- a required signer other than your own stake key;
- any withdrawal, certificate, vote or proposal. On a Ledger device, a stake-key witness
  combined with a certificate or withdrawal is the classic way to misuse that key.
- total collateral above about 1.5× the fee;
- a fee far above about 0.34 ADA;
- a TTL later than the summary's;
- a datum whose stake key hash isn't yours or whose DUST key isn't the one you meant. The
  device can't show it whole, so compare the hex in the summary, which the transaction id
  covers.

## 6. Signing paths and `assemble`

Signing is the same for every path: **payment key(s) and the stake key**, two witnesses in
the usual case.

- **CIP-30** (Lace, Eternl and others): `api.signTx(<register.cbor.hex>, true)`.
  - The wallet adds the stake-key witness because the stake key hash is a required signer.
  - 4,330 of the 4,625 live mainnet registrations lock the DApp's 1,586,080 lovelace. The
    DApp signs through Lucid's `sign.withWallet()`, which is CIP-30 `signTx`, with the stake
    key as a required signer. So CIP-30 wallets do add the stake witness in practice.
  - Then `assemble`, and submit with `api.submitTx`.
- **cardano-cli:**
  ```
  cardano-cli conway transaction witness --tx-body-file register.tx.json --signing-key-file payment.skey …
  cardano-cli conway transaction witness --tx-body-file register.tx.json --signing-key-file stake.skey …
  ```
  Then `assemble register.tx.json payment.witness stake.witness`, and submit.
- **cardano-hw-cli:** `transaction witness --tx-file register.tx.json --hw-signing-file
  payment.hwsfile --hw-signing-file stake.hwsfile`.

  **Does a Ledger device sign a Plutus mint with a stake-key witness? Yes, according to the
  app's spec; not yet tried on a device.**
  - cardano-hw-cli switches to `PLUTUS_TRANSACTION` mode whenever collateral, collateral
    return, total collateral or reference inputs are present (`util.ts` lines 388–393 and
    501–505).
  - Ordinary mode forbids collateral and required signers (`public.ts` lines 1922–1939).
  - In Plutus mode the app allows 1852 payment **and staking** paths, both as required
    signers and as key witnesses (`spec_alonzo.md` lines 111–131). It shows every witness
    and every body element (line 34), and shows total collateral (`spec_babbage.md` line 37).

  Trezor also has a Plutus signing mode. I haven't checked its rules for this design.
- **Custodian:** send `register.cbor.hex` and the summary. Their platform has to support a
  Plutus mint with collateral and a stake-key required signer. That is the most likely
  blocker, and the one to ask about first.

**`assemble` changes:**
- Today `assemble` refuses any witness set with more than key witnesses (`witness.ts`). For
  a register transaction it has to:
  - keep the unsigned witness set's script (key 7) and redeemers (key 5) **byte for byte**;
  - add key witnesses (key 0) from whatever the signers return. A CIP-30 wallet returns a
    witness set with only vkeys; a cardano-cli witness returns one vkey.
- It refuses if a witness is missing for the stake key hash or for an input's payment key,
  if a signature fails, or if the transaction id changes.
- It reruns the §5 invariants offline against the summary's recorded inputs, as it does for
  `split`.
- **New:** for a register summary, `assemble` queries Koios once more and refuses if a live
  registration for the key has appeared. `--offline` skips this, with a warning. This is
  the second half of the lock.
- The summary JSON gets `kind: 'night-sponsor-kit register'`, so `assemble` knows which
  checks to run.

**Built (2026-12-16):** as above. In addition, it refuses an expired transaction, and a
registration that is already on chain ("do not submit it again"). It also refuses a
simulated dry build, except with a hidden flag the e2e script uses. A wallet may return the
whole signed transaction; its script and redeemer are ignored and the kit's own bytes kept.

**Signing dry run** (`e2e/register-sign-dry.sh`, offline):
- `cardano-cli` in Docker, with `--network none` and key A mounted read-only, wrote the
  payment and stake witnesses for the simulated build, using the summary's commands.
- `assemble --offline` merged them.
- The transaction id was unchanged; `cardano-cli transaction txid` agrees for the unsigned,
  the assembled and the `cardano-cli`-signed versions.
- The witness set is `{0: [stake, payment], 5, 7}`, with 5 and 7 byte for byte as built.
- Both signed versions are 3,911 bytes, the size the fee covers.

**Real preprod run, key A (2026-12-17):** `check`, `register` to DUST address A (33-byte key),
cardano-cli witnesses in Docker (offline), `assemble` with its online re-check, then one Koios
`/submittx`.
- Transaction `349b4ac290bd755b451549705cf8a56f790bb9602f8bbe848dbedeab8a2402b7`, in block
  5,540,058 (epoch 332, slot 141831232, 2026-12-17 13:33:52Z); 3,919 bytes, fee 0.334861 ADA.
- The id was the same at every step: the build, cardano-cli on the unsigned and on the signed
  file, the assembled file, and the Koios response.
- The two witness keys hash to the payment key and the stake key; the cNIGHT UTXO was not spent.
- `check` then shows exactly one live registration to DUST address A. Midnight activation
  (≥ 12 h): see the results below.

**Key A split, before activation (2026-12-17; SPEC §9 item 9):** `split --allow-before-active`
with a preprod `call_typical:1000` plan; cardano-cli witness in Docker (offline, payment key
only); `assemble`; one Koios `/submittx`.
- Transaction `4c42f253c8b2c74cff11b9a6d81bde23378f1bf12a095965417aedd8adfec545`, in block
  5,540,349 (epoch 332, slot 141838198), **block time 2026-12-17 15:29:58Z**; 1,311 bytes,
  fee 0.213065 ADA. It spends the pre-registration cNIGHT UTXO (1,000 cNIGHT) and makes 10
  UTXOs of 100 cNIGHT (the plan's 10 × 47.038, with the surplus spread evenly).
- **Expected, from the node source:** Midnight reads Cardano in order, so the registration
  (13:33:52Z) is in the mapping before the split's creates are observed (`handle_create`).
  All 10 UTXOs should count from the split's block, 15:29:58Z, and be visible no earlier than
  2026-12-18 03:29:58Z. The watch should then show key A generating (RAMPING) without
  passing through SPLIT next.

**Real preprod run, key C: rotation (2026-12-17).** A fresh 1AM account funded with tADA and
1,000 tcNIGHT (one UTXO, 15:49:30Z) before any registration; `register` (rotating, the default)
to DUST address C (33-byte key); `api.signTx(cbor, true)`; `assemble` with the online re-check
(no live registration, and no cNIGHT outside the rotation); one Koios `/submittx`.
- Transaction `4b675f6c584d6ff0fc5cdf55796b34a4c543b0a09169c32c6305b1f7d2afb3aa`, in block
  5,540,435 (epoch 332, slot 141839960), **block time 2026-12-17 15:59:20Z**; 4,059 bytes, fee
  0.341021 ADA.
- Inputs: the 10,000 ADA collateral UTXO and the cNIGHT UTXO `5ddaa7d6…30a9#0`. Outputs: the
  registration; `#1` 1,000 cNIGHT re-created at the same address; the change, no cNIGHT.
- 1AM again returned both witnesses (payment `e0d3fc58…`, stake `01b3d763…`) from one
  `signTx` call.
- `check` afterwards: one live registration; the key's only cNIGHT UTXO is `4b675f6c…#1`, created
  in the registration's own block.
- **Expected, from the node source:** the registration is handled before the cNIGHT create in
  the same transaction, so the 1,000 NIGHT counts from 15:59:20Z, visible no earlier than
  2026-12-18 03:59:20Z, with no split. The watch follows key C until Midnight counts it.

**Real preprod run, key B (2026-12-17):** a browser wallet (1AM, CIP-30), `register` to DUST
address B (a 32-byte key: length byte `0x6f`, 31 key bytes), `api.signTx(cbor, true)` in the
browser console, `assemble` on the returned witness set with its online re-check, then one Koios
`/submittx`.
- **1AM returned both witnesses, payment and stake, for a stake-key required signer:** the
  witness set `{0: [2 vkey witnesses]}` hashes to the payment key `87376fc7…` and the stake key
  `a09876fc…`. One `signTx` call with `partialSign = true` is enough; no second call or
  stake-only signing step was needed.
- Transaction `bcd643df93ac7853cb377ed72698bfcd9fce08da4c0e8bb478e12203717f19b4`, in block
  5,540,271 (epoch 332, slot 141836310, 2026-12-17 14:58:30Z); 3,918 bytes, fee 0.334817 ADA.
- The id was the same at the build, in cardano-cli's reading of the signed file, and in the Koios
  response. The datum holds address B's 32-byte payload; the cNIGHT UTXO was not spent.
- `check` then shows exactly one live registration to DUST address B. Midnight activation (no
  earlier than 2026-12-18 02:58:30Z): see the results below. It's the first real check that
  Midnight generates DUST for a short key registered through the kit.

**Results, preprod, night of 2026-12-17 to 18** (`e2e/watch-activation.sh`, `check` every 15 min
from 01:30Z with the preprod indexer; each time is the first poll that showed it, so the event
was in the 15 minutes before):

| Key | Predicted | Observed | Late by |
|---|---|---|---|
| A, registration active | from 01:33:52Z | 03:01:55Z (after 02:46:38Z) | 1.2–1.5 h |
| A, split's 10 UTXOs counted | from 03:29:58Z | 04:48:48Z (after 04:33:35Z), RAMPING | 1.1–1.3 h |
| B, registration active | from 02:58:30Z | 04:18:19Z (after 04:03:03Z), rate 0, SPLIT next | 1.1–1.3 h |
| C, registration active and counted | from 03:59:20Z | 05:19:07Z (after 05:04:01Z) | 1.1–1.3 h |

- **Every prediction about *what* happens held:**
  - Key A, split before activation, never passed through SPLIT next. It went from WAIT to
    RAMPING with all 1,000 NIGHT counted (29.7612 DUST per hour).
  - Key B, the 32-byte DUST key, activated to the right DUST address, with rate 0 and SPLIT
    next, because its only cNIGHT predates the registration (`handle_create`). That's the short
    key confirmed end to end through the kit. It still needs its split.
  - Key C, rotated in the registration, was counted at the same poll that first showed it
    registered: 1,000 NIGHT, 29.7612 DUST per hour, with no split. Rotation works.
- **Counting starts at the block, as the source says.** Generated DUST ÷ rate gives the hour
  generation started: key A 395.9893 ÷ 29.7612 = 13.31 h before 04:48:48Z, which is 15:30:28Z
  (split block 15:29:58Z); key C 396.551456 ÷ 29.7612 = 13.32 h before 05:19:07Z, which is
  15:59:39Z (registration block 15:59:20Z). Both are within a minute of the block, so the
  extra hour is in when Midnight shows the event, not in when it counts from.
- **What missed: the 12 h is a minimum, and preprod ran 1.1–1.5 h past it**, the same for all
  four events. `check` handled it: it stayed at WAIT and said to escalate only 24 h after the block.
  The extra hour was not investigated.
- On this branch, `check` called key C SPLIT next (generating, one UTXO, no plan). The
  GENERATING verdict (merged after this run) says that instead.

## 7. Test plan

Preview is gone (since 2026-12-15), so this runs on **preprod**:
- 12 h minimum wait (the DApp's figure); measured on preprod 2026-12-18 at 13.1–13.5 h;
- the Midnight indexer is Blockfrost-only, so `check` needs `INDEXER_AUTH_HEADER` from your
  environment. I don't handle that value.

The preprod validator is live: 62 live registrations from 60 keys, two of them duplicated,
the newest at 2026-12-16 01:24Z.

**Unit tests (offline, recorded fixtures):**
- The datum, rebuilt byte for byte, equals the one in recorded preprod and mainnet
  registrations.
- The vendored script's hash equals the validator address's credential, for each network.
- **The script data hash recomputes to the on-chain value** for `8b63dd27…`
  (`831d5c1b…85bf`) and a mainnet registration, from the recorded redeemers and that
  epoch's cost model. This catches a wrong language-view encoding before any submission.
- Fee and min-ADA fixpoints, using the recorded protocol parameters.
- The two-step evaluation, with a recorded Ogmios answer; refusal above the ceiling, and
  when the final evaluation exceeds the declared units.
- **Security:** the invariants refuse each of these, both from the builder and from a
  hand-mutated body:
  - another stake key in the datum or the required signers;
  - another DUST key;
  - a second validator output;
  - a mint of 2, or of another policy;
  - a withdrawal or a certificate;
  - change to a foreign payment key;
  - an over-sized total collateral;
  - a foreign script in the witness set;
  - a changed redeemer;
  - a missing TTL.
- Refusals: a live registration; an enterprise address; a script credential; a DUST address
  for preview or mainnet, or of 32 or 34 bytes; no collateral UTXO.
- `assemble`: merges vkeys into a witness set with a script and keeps the transaction id;
  refuses a missing stake witness.

**End-to-end on Cardano preprod, by hand, with fresh throwaway keys:**

You provide the funding: about 10 tADA per key from the faucet, and preprod cNIGHT
(policy `d2dbff62…`) from your existing preprod funds. Both keys are generated with
`cardano-cli` in Docker (`e2e/preprod-keys.sh`) into the git-ignored `e2e/keys/` (mode 700,
`.skey` files mode 600); the script prints only the two base addresses. Signing uses the
same container. Nothing reads the `.skey` files except `cardano-cli transaction witness`.

**Key A, the normal path:**
1. Key A's payment and stake keys and base address come from `e2e/preprod-keys.sh`.
   You fund it with tADA and cNIGHT.
2. `check` says "not registered". Then `plan --network preprod` for a small estimate, about
   5 UTXOs.
3. `register --network preprod --dust <mn_dust_preprod1…>`. Sign with cardano-cli (payment
   and stake), `assemble`, and submit through Koios `/submittx`. You submit, not the kit.
4. Record the transaction's size, fee and units against §2 and §3.
5. `check` until `SPLIT next`. Record the activation delay on preprod.
6. `split`, `assemble`, submit; then `check` through `READY`.
7. Pass:
   - exactly one live registration;
   - the datum equals the DApp's format;
   - every UTXO counted;
   - the generation rate within 1 % of the plan.
8. Try `register` again on key A. It must refuse.

**Key B: SPEC §9 item 9, and the CIP-30 path:**
1. Key B is a fresh browser wallet on preprod that you create and fund. Its keys never
   leave the wallet. (The `cardano-cli` key B from `e2e/preprod-keys.sh` was dropped.)
2. `register`, signed in the wallet with `api.signTx(…, true)`; `assemble` the witness set
   it returns; submit with `api.submitTx`.
3. As soon as the registration is in a Cardano block (Koios shows it), run
   `split --allow-before-active`.
4. Record whether every split UTXO counts, and from when.

   Both transactions are on Cardano before Midnight applies the registration. This settles
   the open question behind `--allow-before-active` with a kit-made registration.

**Hardware wallet, if one is available:** key A's flow, with `cardano-hw-cli` and both
`.hwsfile` files. Record which screens the device shows, against §5.

Record the answers as fixtures, sanitized as before. Write them up in
`docs/e2e-preprod.md`.

## 8. `update` and `deregister` (not built yet)

**`deregister`:**
- Spends the registration UTXO(s). Each needs a `Spending` redeemer, any data; the DApp uses
  `Constr0[]`.
- Burns one auth token per spent registration, with redeemer `Burn` = `Constr1[]`.
- One inline script serves both purposes, so there are two redeemers.
- Required signer: the stake key. There is no validator output. The lock comes back in the
  change.

Validator rules:
- the spend branch requires `check_auth` and a negative mint (lines 137–155);
- the burn branch requires the burned amount to equal **minus the number of validator
  inputs** (lines 73–98).

So one transaction can remove several registrations of the key at once. This makes
`deregister --keep <tx#ix>` a one-transaction fix for a duplicated key: spend all but one,
burn −(k−1), and leave exactly one live registration. After that the key's cNIGHT has to
move again (SPEC F3), so `check` would say `SPLIT next`. Today's
NIGHT FINDING text in `check` would point to it.

Refusals:
- the registration isn't this key's;
- removing every registration while the key still holds cNIGHT, unless `--all` (the summary
  says DUST generation stops and the existing DUST decays).

**`update`** (change the DUST address):
- Spends the registration UTXO with any spend redeemer.
- Pays a new validator output: the same token, the same min-ADA, the datum with the new DUST
  key.
- Mint must be zero.
- Includes a **withdrawal from the script's own reward address**, with redeemer
  `Constr0[]`, which triggers the `Withdrawing` branch (lines 101–135):
  - for each validator input, in input order, the **next** output must be at the validator,
    hold only ADA and the token, and carry a valid datum whose credential signs;
  - the new validator output(s) must therefore come first, in the same order as the
    validator inputs.
- The withdrawal must take the account's whole balance:
  - the script reward addresses are registered and have 0 rewards on both networks
    (`stake_test17plxjz…6fpyz`, `stake179e7ft4…4v3uv`, Koios 2026-12-16), and are
    delegated to no pool;
  - a script that answers `fail` to every certificate except registration (line 159) can
    never be delegated, so the amount is always 0;
  - the kit still reads `account_info` and refuses if it isn't 0.
- Required signers: the old datum's key and the new one's (the same key, for `update`).
- On Midnight this is a deregistration and a registration in one transaction, applied in
  that order.

**The DApp's update rotates cNIGHT** (checked 2026-12-22 at upstream HEAD `f854e6c`).
`buildUpdateTransaction` in `src/lib/dustTransactionsUtils.ts` passes every cNIGHT UTXO
in the wallet to `collectFrom`, with the comment "so all cNIGHT rotates = voiding the dust
production". Register and deregister do the same.

**So an update resets the DUST at the new address, because the address changes.**
- Each rotated cNIGHT UTXO is spent. Its DUST output gets a dtime at the update's block,
  stops growing, and decays at the rate it grew (`DustOutput::updated_value`, midnight-ledger
  `ledger/src/dust.rs`).
- The re-created UTXOs start new outputs for the new DUST address with initialValue 0.
- Re-creating cNIGHT on the same DUST address: each new output starts at zero, and the old
  output decays at the rate the new ones grow. The total stays flat until the old DUST is
  spent or has decayed, then grows again. Cost: nothing for an idle key at its cap; a key
  below its cap, or one spending steadily, loses the growth it would have had, up to the
  old DUST. A duplicate adds its gap on top. Preprod key D shows this. After a rotation
  and a duplicate's 551 s gap, its two outputs held 2,067.428 − 4.555 = 2,062.873 DUST on
  2026-12-22 (`deregister-keep-design.md` §7, "Result").
- An update moves the new outputs to a different address. The old balance stays with the
  old DUST address and the old wallet, and stays spendable there while it decays. It
  empties after (balance ÷ rate). The new address starts at 0, so the new wallet has
  nothing at first. It reaches the old balance when the old one empties, and the cap after
  the full ramp: about 7 days from 0 at 5 DUST per NIGHT.
- An update applies a deregistration and a registration in one block, so there should be
  no gap. Confirm this with the first preprod `update`.

**Still open:** without rotation, would cNIGHT created before the update keep generating,
now to the new address? The DApp's authors seem to think not. Until it's measured, `update`
rotates, like `register` and `deregister --keep`. The old balance stays with the old
address either way.

**`update` must warn before anything is signed** (`--accept-dust-reset` approved
2026-12-22):
- **Summary.** It gives the DUST the old address holds now (the indexer's
  `currentCapacity` for the registration). It says the old wallet can still spend that
  DUST while it decays, and when it is gone. It says the new address starts at 0 and when
  it reaches the cap. For example: "WARNING: updating starts the new DUST address from 0.
  The 3,364.4 DUST at mn_dust_…k3 does not move. The old wallet can spend it while it
  decays, and it is gone by 2026-12-27 (4.7 days at 29.76 DUST/h). mn_dust_…new starts
  at 0 and reaches the 5000 DUST cap about 7 days after Midnight applies the update
  (~13 h after the block)."
- **Below cap, or the indexer can't be read.** It says that too. An unknown balance is
  not zero.
- **Gate.** Without `--accept-dust-reset`, `update` prints the summary and the warning,
  writes nothing to sign, and exits non-zero, as `deregister` does without `--all`.
- **`check`.** No change. After the update it reports the new address as RAMPING from 0.

Both commands share `register`'s machinery: collateral, two-step evaluation, the script data
hash, the summary and `assemble`.

## 9. What changes elsewhere

- **SPEC:**
  - §3 gains `register`;
  - §9 moves item 9 and the end-to-end run to preprod;
  - §10 records the decisions below;
  - the e2e step "register once in the cNgD DApp" becomes "with `register`".
- **README:** "Register with the DApp" becomes "with the DApp or `register`".
- **`check`:** no change. Its verdicts already cover a fresh registration.

## 10. Decisions (review of 2026-12-16)

1. **Rotate existing cNIGHT by default; `--no-rotate` opts out** (revised 2026-12-17,
   option c; it replaces "no rotation by default", whose "the cost is about 12 h of
   generation" was wrong: without a move, existing cNIGHT never counts).
   - **Why:** Midnight counts a cNIGHT UTXO only if its owner is registered when the UTXO
     is created (midnight-node `node-2.1.101`, `pallets/cnight-observation/src/lib.rs`
     lines 791–801, `handle_create`), and a registration never revisits existing UTXOs
     (`handle_registration`, lines 693–737).
   - **Why it works in the same transaction:** within one Cardano transaction the node
     handles the registration (rank 1) before cNIGHT spends (2) and creates (3)
     (`primitives/cnight-observation/src/lib.rs` lines 433–440, `ordering_rank`, for
     runtime `spec_version` ≥ 2,000,000), and `handle_registration` writes the mapping
     that `handle_create` then reads.
   - **Shape:** one output per address that held cNIGHT, carrying exactly the tokens of the
     UTXOs spent from that address (cNIGHT and any other token on them), with min-ADA; the
     cNIGHT never leaves its addresses. Their payment keys sign. The summary JSON records
     `rotate` and the `rotated` refs, and `assemble` re-runs the matching invariants (a
     summary without `rotate`, from before this change, is checked as not rotating).
   - **`--no-rotate`:** two outputs, no cNIGHT input at all; the summary warns that existing
     cNIGHT generates nothing until it moves (run split).
   - **Size limit** (measured with the builder on preprod parameters, 16,384 bytes): 343
     cNIGHT UTXOs at one address (about 36 bytes each), 51 when each is at its own address
     (each also needs an output and a signature). Over it, `register` refuses and says:
     `--no-rotate`, then `split` once the registration is active.
   - **`assemble`'s online re-check** also reads the key's cNIGHT UTXOs and refuses one the
     summary didn't rotate (received after `register` ran): run `register` again.
   - **Measured 2026-12-18 with key C** (cNIGHT held before registering, rotated by
     `register`): it counts from the registration's block (§6, results).
   - **And the split after it** (added 2026-12-22). The split re-creates the cNIGHT again
     on the same DUST address, so each new output starts at zero and the old output decays
     at the rate the new ones grow. The total stays flat until the old DUST is spent or
     has decayed. That costs nothing for an idle key at its cap; a key below its cap, or
     one spending steadily, loses the growth it would have had, up to the old DUST. Until
     it runs out, the old DUST is in one coin (one transaction in flight); the new coins
     carry the concurrency once they have ramped. So the best time to split is right after
     registering, when there's little or no DUST to lose. `plan` and `check` (SPLIT next)
     say so.
   - `register --split plan.json` (rotate straight into the plan's layout) may come later.
2. **Required signers: the stake key only.** The payment key signs anyway for the inputs.
3. **`assemble` re-checks online by default**; `--offline` skips it, with a warning.
4. **Default TTL 24 h**, as for `split`. The `assemble` re-check covers duplicates; 2 h would
   break custodian approval flows.
5. **The DUST key: at most 33 bytes, with a length byte that matches the key** (revised
   2026-12-16; it was "exactly 33 bytes"). The DUST address payload is the ledger's
   SCALE-compact encoding of the DUST public key: a length byte (low bits `11`;
   `(b >> 2) + 4` key bytes follow), then the key little-endian with leading zero bytes
   trimmed. `register` refuses any other payload (`dustKeyIssue`), and the invariants check
   it again. Why the change:
   - 4,000 random wallets (Wallet SDK 2.0.1, offline): 3,969 had 33 bytes, 30 had 32,
     and 1 had 31.
   - Mainnet, live: 4,576 have 33 bytes and 37 have well-formed 32-byte keys; another 12
     are malformed (9 of 32 bytes without a valid prefix, 3 of 16 bytes). On preprod,
     58 have 33 bytes and 2 have 32 bytes without a valid prefix.
   - The node takes any length up to 33 (`DustPublicKeyBytes(BoundedVec<u8, ConstU32<33>>)`,
     `primitives/cnight-observation/src/lib.rs` line 87) and hands the bytes to the ledger.
   - Key B's preprod run uses a 32-byte DUST address, so it covers short keys end to end.
   - **Must pass before PR #8 merges (deferred 2026-12-17; not needed for key A, 33 bytes):**
     5 mainnet registrations with well-formed 32-byte keys, each its key's only live
     registration and holding cNIGHT, all generating on the indexer
     (`e2e/short-keys-select.ts`, then `e2e/short-keys-check.ts` with a mainnet
     `INDEXER_AUTH_HEADER` from `.env.mainnet`).
   - **Run 2026-12-17: not passed; 4 of the 5 picks generate.** The fifth is registered on
     the indexer to the right DUST address, with rate 0. Extended with
     `e2e/short-keys-survey.ts` to every key that fits the rule, plus a 33-byte control
     chosen by the same rule:
     - 32-byte keys: 24 checked, 23 generating, 1 zero rate (the same key);
     - 33-byte control: 20 checked, 20 generating.
   - **The zero-rate key**, in counts and ages only:
     - registration 6,040 h old;
     - one cNIGHT UTXO, created 241.5 h before the registration, under the counted asset
       name;
     - no other registration in the key's newest 100 transactions;
     - the indexer says registered = true, rate 0, nightBalance 0, and its status UTXO is
       the registration;
     - one registration listed, valid.
   - **Cause (midnight-node `node-2.1.101`), found 2026-12-17: timing, not key length or
     address type.**
     - **Midnight counts a cNIGHT UTXO only if the key is registered when the UTXO is
       created.** `pallets/cnight-observation/src/lib.rs` lines 791–801: `handle_create`
       looks the owner up with `get_registration` and drops the UTXO ("No valid dust
       registration") if there is none. `handle_registration` (lines 693–737) only records
       the mapping; it doesn't go back to UTXOs that already exist. The current HEAD has the
       same check (line 833).
     - **Script-payment base addresses are counted.** The follower reads every cNIGHT output
       (`primitives/mainchain-follower/src/db/queries/cnight_observation.rs` lines
       137–186, no address filter). It keeps any base address and takes its stake credential
       (`data_source/cnight_observation.rs` lines 646–651, `BaseAddress::from_address`, which
       accepts all four base types). Only enterprise, pointer and reward addresses are
       skipped.
     - **The 24 short keys fit:** 20 generating keys have all their cNIGHT UTXOs created at or
       after the registration, and 3 have a mix. The zero-rate key is the only one whose
       cNIGHT UTXOs were all created before its registration.
   - **Consequence for `register`** (decided: decision 1 revised to rotate by default):
     - Without rotation, a key whose cNIGHT already exists is registered and generates
       nothing until that cNIGHT moves.
     - The DApp's registration transaction consolidates the cNIGHT (SPEC §3), and so creates
       new UTXOs after the mapping. That is likely why DApp registrations generate at once.
     - Keys A and B on preprod received their cNIGHT before registering, so they should
       show as registered on Midnight with rate 0 until a split.
     - Decision 1's old "the cost is about 12 h of generation" was wrong; decision 1 now
       rotates.
6. **Lock exactly 1,586,080 lovelace**, as the DApp does (§1a). `register` refuses if the
   ledger minimum for the output ever exceeds it, rather than silently locking more.
7. **Order of work:** `register`; then `deregister --keep` (the one-transaction fix for a
   duplicated key); then `update`, after the preprod measurement in §8.
8. **Preprod keys** are generated with `cardano-cli` in Docker into a git-ignored folder,
   `.skey` files mode 600, never printed. The kit itself still never reads them.
