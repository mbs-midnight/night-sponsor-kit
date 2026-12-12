# Duplicate cNIGHT registrations on Cardano Mainnet

**On 2026-12-12, 466 of 3,472 registered stake keys (13.42 %) have two or more live registrations. 299 of them hold cNIGHT, about 28.3 million NIGHT, and that cNIGHT generates no DUST.**

Five days earlier (2026-12-07) the survey found 467 of 3,373 keys (13.85 %), with 309 holding about 29.0 million NIGHT.

## Confirmed impact

On 2026-12-12 we asked the Mainnet Midnight indexer about a random sample of 20 of the duplicated keys that hold cNIGHT. **All 20 show `registered: false` and zero DUST generation.**

| Sample of 20 keys (2026-12-12 16:55 UTC) | Keys |
|---|---|
| `dustGenerationStatus` says `registered: false` | 20 |
| Registered, but generating nothing | 0 |
| Registered and generating DUST | 0 |
| Zero generation across all of the key's registrations | 20 |
| `dustGenerations` lists any registration for the key | 0 |
| Indexer errors | 0 |

The indexer treats these keys as if they had never registered. That matches the exactly-one rule.

Limits of the sample:

- **20 keys.** That is 20 of the 299 duplicated keys holding cNIGHT that day. It shows that the effect is real, but bounds the rest only loosely: with 0 of 20 generating, the 95 % upper bound on the share of these keys that do generate DUST is about 14 %.
- **One point in time.** The sample and the survey below both ran on 2026-12-12, four minutes apart, and found the same 466 duplicated keys and 299 holding cNIGHT. A key can be repaired or become duplicated at any time.
- **Counts only.** The sample script keeps no keys, addresses, balances or DUST addresses, so this sample cannot be re-checked key by key. Run it again for a new random sample.

## Survey

**Measured 2026-12-12 16:59 UTC** (Cardano Mainnet block 14,320,058, epoch 673). Read-only, Koios only, 17 requests.

| | Count |
|---|---|
| Live registrations at the mapping validator | 4,541 |
| Stake keys with a live registration | 3,472 |
| **Stake keys with 2 or more live registrations** | **466 (13.42 %)** |
| Live registrations held by those keys | 1,535 (34 % of all) |
| **Of those 466 keys, keys that hold cNIGHT** | **299** |
| cNIGHT those 299 keys hold | about 28.3 million NIGHT |

Midnight counts a stake key only while it has exactly one live registration (the cNIGHT→DUST duplicate registrations runbook). So the 299 keys that hold cNIGHT generate no DUST from it now (confirmed above for a sample of 20), and the other 167 will not generate any when they receive cNIGHT. That is about one registered stake key in twelve.

**Live registrations per duplicated key**

| Registrations | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Keys | 238 | 95 | 39 | 36 | 28 | 7 | 6 | 8 | 4 | 1 | 2 | 2 |

**Same wallet or a different one?** For 389 of the 466 keys (83 %), every registration names the same DUST address. Those look like the same registration submitted again, not a switch to another wallet. The other 77 name two or more DUST addresses.

**When the keys became duplicated** (the month of each key's second live registration)

| 2026-03 | 2026-04 | 2026-05 | 2026-06 | 2026-07 | 2026-08 | 2026-09 | 2026-10 | 2026-11 |
|---|---|---|---|---|---|---|---|---|
| 8 | 326 | 94 | 18 | 3 | 6 | 4 | 2 | 5 |

Most became duplicated in April and May 2026, but it has not stopped: 4 keys in the last 30 days, 8 in the last 90, none in the last 7.

**For comparison, Cardano Preview, same method and same day:** 213 of 2,205 registered stake keys (9.66 %) have 2 or more live registrations, and 207 of them hold test cNIGHT. One key has 44. Only 7 of the 213 name the same DUST address every time.

## Reproduction on Preview

On 2026-12-12 a throwaway test wallet got a duplicate through the cNgD DApp on Cardano Preview, in the night-sponsor-kit end-to-end test. Four transactions, in order:

| # | Transaction | Time (UTC) | What it did | Live registrations after |
|---|---|---|---|---|
| 1 | `e47e01605a62ffe06818f0ec2309147e9563424041882a1f907d4a24f7d65e1c` | 17:39:36 | Registered, naming DUST address A (by mistake). Minted the auth token. | 1 |
| 2 | `ca6bca135bb1135139123ded3dd5ce954c7dd8e1ba33b3b7ecaf4fdb86d3ba27` | 17:42:46 | Changed the DUST address to B. Spent registration 1 and created its replacement in the same transaction. No mint or burn. | 1 |
| 3 | `307a89f763a39ea13bb423cc600b2808c5856b68ce6c9c4185239874d5250af8` | 17:43:18 | **A second registration**, naming the same DUST address B, minting a second auth token. Built while registration 2 was live. | **2** |
| 4 | `844bcf65a16f82cf13da6b0439f92920ad34b8efdb418223951e4be2f181c66d` | 18:04:46 | The DApp's remove button for the duplicate. Spent registration 2, the older one, though the tester meant to remove 3; both named B, so the result is the same. Burned one token. | 1 |

- **The update worked.** Transaction 2 replaced the registration, so the key had one registration throughout.
- **The duplicate came 32 seconds later.** Transaction 3 is a separate registration naming the same DUST address, built while a registration was live. The tester can't say which screen submitted it.
- **The DApp detected the duplicate.** Its dashboard showed "Replicate Registrations Detected (1)" with a remove button (in the DApp since 2026-03-26). One click removed it, leaving one registration naming DUST address B.
- **`night-sponsor-kit check`** reported the two-registration state as a `REGISTRATION FINDING` while it lasted. That run is kept as a test fixture.
- **Generation lost while a key is duplicated is not recovered.** Transaction 3 also moved the wallet's 1,000 cNIGHT into a new UTXO. That UTXO generated nothing in the 21 minutes it existed with two live registrations, and the Preview indexer lists no output for it at all. When Midnight picked the key up, about 3.4 hours after the removal, it credited DUST only from the UTXO that transaction 4 created, counted from the removal at 18:04:46. Nothing was backdated over the duplicate window. A holder who removes a duplicate gets generation from the removal on, not for the time the key was duplicated.

This is likely how many of the Mainnet duplicates arose, but not proven. 83 % of duplicated Mainnet keys name the same DUST address in every registration. A second registration, built shortly after a first that succeeded and naming the same DUST address, would leave exactly that pattern.

## Method

### Survey

1. Read the mapping validator's whole UTXO set with Koios `address_info` (the validator in midnight-node `res/mainnet/cnight-config.json`). Cross-check the count with `credential_utxos` on the validator's script hash. Both gave 4,541.
2. Keep each UTXO that carries the auth token (policy = the validator's script hash) and whose inline datum parses as `Constr0[Constr0[bytes28 stake key hash], bytes DUST key]`. All 4,541 did.
3. Group by stake key hash. A key with two or more such UTXOs has two or more live registrations.
4. For those keys, read the tokens at their stake addresses with Koios `account_assets`, filtered to the cNIGHT policy (`0691b2fecca1ac4f53cb6dfb00b7013e561d1f34403b957cbb5af1fa`), counting only the asset name Midnight counts (`NIGHT`). This covers every address with the stake key.

Limits:

- It counts live registrations on Cardano only. It does not ask the Midnight indexer about each key; the sample below does that for 20 of them.
- A key that had two registrations and has since removed one is not counted. This is today's state, not history.
- The month table dates each key by its second live registration. A key may have had others before that were removed.

Reproduce with `npm run survey:duplicates -- mainnet` in [night-sponsor-kit](https://github.com/mbs-midnight/night-sponsor-kit) (`scripts/survey-duplicates.ts`). It prints counts only.

### Indexer sample

1. Find the duplicated keys that hold cNIGHT, as in steps 1 to 4 above, again from Koios (11 requests on 2026-12-12).
2. Pick 20 of them uniformly at random, without replacement, with Node's `crypto.randomInt`.
3. For each key, send one query to the Mainnet Midnight indexer (Blockfrost) asking for `dustGenerationStatus` and `dustGenerations` on its stake address (20 requests).
4. Count the keys whose status says `registered: false`, the keys whose generation rate is zero across the status and every listed registration, and the keys with any registration listed or marked valid.

Reproduce with `npm run sample:duplicate-impact -- mainnet` (`scripts/sample-duplicate-impact.ts`). It needs `INDEXER_AUTH_HEADER="project_id: …"` (a Midnight Mainnet Blockfrost project id) in the environment, and prints counts only. Each run draws a new sample.

On Preview on 2026-12-12, the same script with 5 keys gave 5 `registered: false` with zero generation.

## If you are affected

If your stake key holds cNIGHT and you are not getting the DUST you expect, check whether it has more than one live registration before doing anything else. Run `night-sponsor-kit check` on the stake address, or the read-only [`check-dust-registration.mjs`](https://github.com/midnightntwrk/servicedesk/tree/main/runbooks/cnight-dust-after-registration-runbook) script in midnightntwrk/servicedesk. Either reports two or more live registrations as a registration finding. If so, do not register again, because each new registration adds another one. Follow the [cNIGHT→DUST duplicate registrations runbook](https://github.com/midnightntwrk/servicedesk/blob/main/runbooks/cnight-dust-duplicate-registration-runbook/cnight-dust-duplicate-registration-runbook.md) to get back to exactly one registration. After that, move your cNIGHT once more, because cNIGHT UTXOs created while the key had two or more registrations do not count.

## What would help

- **The cNgD DApp** already detects duplicates after the fact and offers to remove them. It should also refuse to build a registration while the stake key already has one live, and say so. On Preview it built one 32 seconds after a successful update (see the reproduction above). Most Mainnet duplicates name the same DUST address, which fits a second attempt by someone who thought the first had failed.
- **Holders affected today** need a repair path that leaves exactly one registration, and a note that cNIGHT UTXOs created while the key was duplicated do not count. They have to be moved again after the repair.
- **Wallets (Lace, 1AM)** can detect a stake key with more than one live registration and warn the holder, as the cNgD DApp's dashboard already does. That reaches affected holders without anyone needing to identify them, including holders who never open the DApp again.
- **`night-sponsor-kit check`** already reports this state as `REGISTRATION FINDING` and points to the duplicates runbook.
