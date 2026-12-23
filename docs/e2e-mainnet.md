# Measured on Cardano and Midnight mainnet (December 2026)

Two keys holding real funds, run once by hand. The kit built every transaction and
checked it; the person signed each one in 1AM and submitted it with `api.submitTx`.
The kit made no submit calls.

This page gives counts, relative times and rounded fees only. It has no addresses, no
transaction ids and no clock times. Each key's times count from its own first block
in the run, written T0.

## Limits

- Two stake keys, one day, small amounts (75 NIGHT on one key, 10 NIGHT on the other).
- Polled every 15 minutes, so each activation delay is a range, not an exact time.
- Signed only with 1AM. No hardware wallet, cardano-cli or custodian path was used on
  mainnet.
- The ten-at-once test (one DUST coin, so one transaction in flight, per cNIGHT UTXO)
  has not been run on mainnet. It stays measured on Preview only (docs/e2e-preview.md).
- No Midnight-side transaction was made. "Counted" means the Midnight indexer
  reported the output, not that a wallet spent its DUST.

## Result

| Question | Result |
|---|---|
| A rotating removal counts from its own block | Yes. Key 1's one output started at the removal's block time to the second, from zero. |
| A split before Midnight applies the registration counts from the split's block | Yes. Key 2's two outputs started at the split's block time to the second, from zero. |
| The registration's own output, once split | It ran from the registration's block to the split's block, then decayed to zero in the same time again. |
| Midnight's wait on mainnet | Key 1: 12 h 15 m 30 s to 12 h 30 m 40 s after its block. Key 2: 12 h 29 m 43 s to 12 h 44 m 50 s after its registration's block. Together: about 12¼–12¾ h. |
| DUST against the published rate | Exact to the SPECK on both keys (below). |

## Key 1: removing a duplicate

Before the run the key had **4 live registrations** over about 5 months, all to the
same DUST address. Each one re-created the cNIGHT. A key with two or more live
registrations counts as unregistered, so Midnight had counted none of this key's
cNIGHT since its second registration.

`check` said REGISTRATION FINDING. `deregister --keep` on the oldest registration, with
rotation, removed **3** registrations and re-created the cNIGHT (75 NIGHT, one UTXO) in
the same transaction. The one other token in that UTXO came back in full, in the
re-created cNIGHT output.

The first build was refused: the key had no ADA-only UTXO for collateral. The person
sent ADA to the key in a separate UTXO, and the second build went through.

The removal landed at T0. Fee: about **0.36 ADA**.

Right after it landed, `check` showed exactly **1** live registration, and WAIT (not
before T0 + 12 h).

## Key 2: register, then split before Midnight applies it

A fresh key, funded with ADA and 10 NIGHT in separate UTXOs. `check` said not
registered, with no history.

| | Register (rotating) | Split, `--allow-before-active` |
|---|---|---|
| In a block | T0 | T0 + 10 m 27 s (627 s), in a later block |
| Fee | about 0.34 ADA | about 0.18 ADA |
| Result | 1 registration; 10 NIGHT re-created in 1 UTXO | 2 × 5 NIGHT |

The split was built from a hand-made plan file, because `split` took only `--plan`.
This PR adds `split --into N`.

`assemble` re-read Cardano for the removal and the registration. It had no such check
for a split, so the split was checked by hand before signing: both inputs unspent,
exactly one registration. This PR adds that check to `assemble`.

All three transactions together paid about **0.88 ADA** in fees.

## The watch

From 12 h after key 1's block, `check` ran on both keys every 15 minutes. Each key
stopped once Midnight counted what was expected.

| Key 1 poll | Result |
|---|---|
| T0 + 12 h 00 m 11 s | could not run (Koios answered HTTP 504) |
| T0 + 12 h 15 m 30 s | not registered |
| T0 + 12 h 30 m 40 s | **GENERATING**: 1 output |

| Key 2 poll | Result |
|---|---|
| T0 + 11 h 59 m 15 s | not registered |
| T0 + 12 h 14 m 35 s | not registered |
| T0 + 12 h 29 m 43 s | not registered |
| T0 + 12 h 44 m 50 s | **RAMPING**: 3 outputs |

### Activation delay

| | Last poll without it | First poll with it |
|---|---|---|
| Key 1, the removal (T0) | T0 + 12 h 15 m 30 s | T0 + 12 h 30 m 40 s |
| Key 2, the registration (T0) | T0 + 12 h 29 m 43 s | T0 + 12 h 44 m 50 s |
| Key 2, the split (T0 + 627 s) | 12 h 19 m 16 s after the split | 12 h 34 m 23 s after the split |

Key 2's registration and its split's outputs first showed up in the same poll.

### Output start times, from the per-UTXO subscription

| Key | NIGHT | Start (ctime) | End (dtime) | Initial value |
|---|---|---|---|---|
| 1 | 75 | T0, the removal's block | none | 0 |
| 2 | 10 | T0, the registration's block | T0 + 627 s, the split's block | 0 |
| 2 | 5 | T0 + 627 s, the split's block | none | 0 |
| 2 | 5 | T0 + 627 s, the split's block | none | 0 |

### DUST against the formula

Generation is 8,267 SPECK per STAR per second (0.0297612 DUST per NIGHT per hour);
10^6 STAR = 1 NIGHT, 10^15 SPECK = 1 DUST.

- **Key 1**: the indexer reported 27.912285450 DUST, as of T0 + 45,018 s. That is
  75 NIGHT × 8,267 × 45,018 s exactly.
- **Key 2**: the indexer reported 3.740156140 DUST, as of 45,242 s after the split.
  That is the two 5 NIGHT outputs alone: 10 NIGHT × 8,267 × 45,242 s exactly. Each
  reported 1.870078070 DUST, half of that.
- **The short-lived 10 NIGHT output** generated for 627 s (from the registration's
  block to the split's), so 0.051834 DUST. From the split it decayed at the rate it had
  grown (10 NIGHT × 8,267 SPECK per STAR per second), so it reached zero 627 s later, at
  T0 + 1,254 s. When the indexer reported, it added nothing. The indexer listed it as
  decaying, backing NIGHT spent.

Splitting 627 s after registering gave up 0.051834 DUST, all of it the registration
output's growth before the split.

## What the run changed in the kit

- The mainnet wait now prints "at least 12 h (about 12¼–12¾ h measured on mainnet,
  Dec 2026)", next to each testnet's own measurement.
- Splitting before Midnight applies the registration is now described as measured on
  preprod and mainnet in `split` (the refusal, the `--allow-before-active` note and
  summary), its `--help`, `check` (SPLIT next), `plan` (splitSoon), SPEC.md and
  README.md.
- `split --into N`: split all the cNIGHT held into N equal UTXOs without a plan file.
- `assemble` re-reads Cardano for a split, unless `--offline`. It refuses if the key
  no longer has exactly one live registration, if that registration changed and names
  another DUST address, or if an input is already spent. It warns if the key holds
  cNIGHT the split leaves out.

Not changed: "one DUST coin per cNIGHT UTXO" stays measured on Preview only, because
the ten-at-once test was not run here. The lines saying a rotating removal counts from
its block (measured on Preview) were not "not yet on mainnet" lines, so they were left
as they are, though key 1 now shows the same on mainnet.
