# Duplicate cNIGHT registrations on Cardano Mainnet

**Measured 2026-12-07 04:03 UTC** (Cardano Mainnet block 14,296,519, epoch 672). Read-only, Koios only, 17 requests.

## Result

| | Count |
|---|---|
| Live registrations at the mapping validator | 4,444 |
| Stake keys with a live registration | 3,373 |
| **Stake keys with 2 or more live registrations** | **467 (13.85 %)** |
| Live registrations held by those keys | 1,538 (35 % of all) |
| **Of those 467 keys, keys that hold cNIGHT** | **309** |
| cNIGHT those 309 keys hold | about 29.0 million NIGHT |

Midnight counts a stake key only while it has exactly one live registration (the cNIGHT→DUST duplicate registrations runbook). So the 309 keys that hold cNIGHT generate no DUST from it now, and the other 158 will not generate any when they receive cNIGHT. That is about one registered stake key in eleven.

**Live registrations per duplicated key**

| Registrations | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Keys | 238 | 96 | 39 | 36 | 28 | 7 | 6 | 8 | 4 | 1 | 2 | 2 |

**Same wallet or a different one?** For 390 of the 467 keys (84 %), every registration names the same DUST address. Those look like the same registration submitted again, not a switch to another wallet. The other 77 name two or more DUST addresses.

**When the keys became duplicated** (the month of each key's second live registration)

| 2026-03 | 2026-04 | 2026-05 | 2026-06 | 2026-07 | 2026-08 | 2026-09 | 2026-10 | 2026-11 |
|---|---|---|---|---|---|---|---|---|
| 8 | 327 | 94 | 18 | 3 | 6 | 4 | 2 | 5 |

Most became duplicated in April and May 2026, but it has not stopped: 5 keys in the last 30 days, 8 in the last 90.

**For comparison, Cardano Preview, same method and same day:** 213 of 2,203 registered stake keys (9.67 %) have 2 or more live registrations, and 207 of them hold test cNIGHT. One key has 44. Only 7 of the 213 name the same DUST address every time.

## Method

1. Read the mapping validator's whole UTXO set with Koios `address_info` (the validator in midnight-node `res/mainnet/cnight-config.json`). Cross-check the count with `credential_utxos` on the validator's script hash. Both gave 4,444.
2. Keep each UTXO that carries the auth token (policy = the validator's script hash) and whose inline datum parses as `Constr0[Constr0[bytes28 stake key hash], bytes DUST key]`. All 4,444 did.
3. Group by stake key hash. A key with two or more such UTXOs has two or more live registrations.
4. For those keys, read the tokens at their stake addresses with Koios `account_assets`, filtered to the cNIGHT policy (`0691b2fecca1ac4f53cb6dfb00b7013e561d1f34403b957cbb5af1fa`), counting only the asset name Midnight counts (`NIGHT`). This covers every address with the stake key.

Limits:

- It counts live registrations on Cardano only. It does not ask the Midnight indexer what it does with each key. The "no DUST" reading rests on the documented exactly-one rule. On Preview, a key with two live registrations and cNIGHT shows as not registered on the Midnight indexer (one key checked).
- A key that had two registrations and has since removed one is not counted. This is today's state, not history.
- The month table dates each key by its second live registration. A key may have had others before that were removed.

Reproduce with `npm run survey:duplicates -- mainnet` in [night-sponsor-kit](https://github.com/mbs-midnight/night-sponsor-kit) (`scripts/survey-duplicates.ts`). It prints counts only.

## What would help

- **The cNgD DApp** could refuse to build a registration while the stake key already has one live, and say so. Most of these duplicates name the same DUST address, so they look like a second attempt by someone who thought the first had failed.
- **Holders affected today** need a repair path that leaves exactly one registration, and a note that cNIGHT UTXOs created while the key was duplicated do not count. They have to be moved again after the repair.
- **`night-sponsor-kit check`** already reports this state as `REGISTRATION FINDING` and points to the duplicates runbook.
