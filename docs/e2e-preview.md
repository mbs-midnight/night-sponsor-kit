# End-to-end on Cardano and Midnight Preview (2026-12-12/13)

SPEC §9, run once by hand with a throwaway wallet: a CIP-30 wallet on Cardano Preview
for the stake key, and a throwaway Midnight seed for the DUST address. Every Koios and
indexer response was recorded (`e2e/record.mjs`, git-ignored raw files); the checks the
tests replay are sanitized fixtures in `test/fixtures/check/e2e-preview-*.json`.

The kit built and checked; the person signed and submitted on Cardano. The Midnight-side
transactions in step 7 were built by the e2e harness (`e2e/midnight/`, wallet SDK 2.0.1,
`ledger-v9` 1.0.2, proof server 9.0.2), not by the kit.

All times are UTC.

## Result

| SPEC §9 pass condition | Result |
|---|---|
| No duplicate registration | One duplicate, made by the tester through the cNgD DApp and removed after 21 minutes (below); one registration from 18:04:46 on. |
| Every UTXO counted | Yes: Midnight counted all 10 split UTXOs, each by reference. |
| Sizes equal | Yes: 10 × 100 cNIGHT (the plan's 10 UTXOs; the 529.62 cNIGHT above the plan spread evenly). |
| Generation rate within 1 % of plan | Exact: 0.7142688 DUST per NIGHT per day, Mainnet's figure. |
| READY within the documented waits | READY at 03:27:23Z, the second predicted from the split's block (step 6). |
| One DUST coin per cNIGHT UTXO (open question 1) | Yes, on Preview, with wallet SDK 2.0.1 (the SDK excludes coins held by built transactions). Not yet measured on Mainnet or with other wallets. |

## Steps

### 1. plan

`plan --network preview` on `call_typical:1000` (estimator API v2, model 3.1.0, sized
by daily burn): 470.38 NIGHT in 10 UTXOs of 47.038, READY at the share of the worst
stretch (13.327 DUST per UTXO). The wallet held 1,000 cNIGHT.

### 2. check: not registered

17:23:11Z: `REGISTRATION FINDING: this stake key has no registration on Cardano preview`.

### 3. Register in the cNgD DApp

Four Cardano transactions; the second registration was a tester's mistake through the
DApp, which built it while the first was live (written up in the duplicate-registrations
note):

| # | Transaction | Block time | What it did | Live |
|---|---|---|---|---|
| 1 | `e47e0160…` | 17:39:36 | Registered, naming the wrong DUST address | 1 |
| 2 | `ca6bca13…` | 17:42:46 | Changed the DUST address | 1 |
| 3 | `307a89f7…` | 17:43:18 | A second registration, same DUST address | **2** |
| 4 | `844bcf65…` | 18:04:46 | The DApp's remove button | 1 |

### 4. check until `SPLIT next`: activation delay

The watch ran every 10 minutes from 18:05Z. Midnight first showed the key registered
between **21:27:13Z and 21:37:18Z**:

- **3 h 22 m – 3 h 33 m after the removal** (18:04:46), the moment the key again had
  exactly one registration;
- 3 h 44 m – 3 h 54 m after the surviving registration (17:43:18).

Generation was backdated to the cNIGHT UTXO's Cardano block time: the output for
`844bcf65#0` has ctime 18:04:46. The cNIGHT UTXO created by transaction 3 (the
duplicate window) has no output at all: the 21 minutes with two registrations generated
nothing, and nothing was recovered after the removal. By contrast, the cNIGHT UTXO
created by transaction 2 (`ca6bca13#1`), which existed for 32 s with one registration
live, did generate: its output runs from ctime 17:42:46 to dtime 17:43:18, 32 s at
8,267,000,000,000 SPECK/s, or 0.264544 DUST.

### 5. split, sign, assemble, submit

- `split` built `23a43ba30c615baa24fc7536186fdf3eecdec0aea8e38c8ba392823a7894e3eb`:
  one input (`844bcf65#0`, 1,000 cNIGHT), 10 outputs of 100 cNIGHT and 1.13784 ADA,
  change 9,987.459971 ADA with no cNIGHT; fee 0.211481 ADA for 1,275 bytes; every
  invariant in the summary passed.
- Signed in the CIP-30 wallet, which returned a witness set; `assemble` attached the witness and
  kept the id. No hardware wallet was used.
- Submitted; in Cardano Preview block 4952922 at **22:58:42Z**.

### 6. check through WAIT, RAMPING, READY

| Check | Time | Verdict |
|---|---|---|
| 6-watch-001 … 015 | 23:02 – 01:24 | WAIT: the 10 UTXOs are recent; not before 01:28:42Z |
| 6-watch-016 … 022 | 01:34 – 02:35 | WAIT: later than the minimum; escalate only after 22:58:42Z the next day |
| 6-watch-023 | 02:45:20 | RAMPING, READY expected 03:27:23Z |
| 6-watch-027 | 03:25:49 | RAMPING (0.0 h) |
| 6-watch-028 | 03:35:56 | READY |

- **Split activation delay: 3 h 36 m 30 s – 3 h 46 m 38 s after its block** (between
  6-watch-022 and -023).
- Every new output's ctime is **22:58:42**, the split's block, and the spent
  `844bcf65#0` output's dtime is the same second: Midnight counts both from the Cardano
  block, however late it sees it.
- **READY: predicted 03:27:22Z and 03:27:23Z, actual 03:27:23Z ± about 12 s.**
  03:27:22Z is the split's block plus the plan's share time (13.327 DUST at
  2.97612 DUST/h per UTXO, 4.478 h), the rule this PR gives plan; 03:27:23Z is check's
  ETA at every RAMPING check. The `plan.json` made for this run, before that fix, put
  READY at 07:44:25Z (see "What the run changed in the kit"). Each UTXO's DUST grows linearly from 22:58:42 at the measured rate, so it
  reaches 13.327 DUST at the predicted second; the 10-minute polls bracket it
  (03:25:49 RAMPING, 03:35:56 READY).
- **Generation rate:** 826,700,000,000 SPECK/s per 100-NIGHT UTXO (2.97612 DUST/h),
  8,267,000,000,000 SPECK/s for the 1,000 NIGHT = **0.7142688 DUST per NIGHT per day**.
  The indexer's balance per UTXO was 11.224933 DUST at 02:45:20 (13,578 s) and
  13.734794 DUST at 03:35:56 (16,614 s), within 12–13 s of the time since the block (the
  indexer's lag). 1 DUST = 10^15 SPECK.

### 7. Concurrency: one transaction in flight per DUST coin

The harness lists every DUST coin by its Cardano cNIGHT UTXO (the coin's backingNight
is `blake2b-256("asset_create" ‖ txid ‖ u16 index)`), builds DUST-only transactions one
by one and holds each (built, proved, not submitted) until a build is refused, then
submits them all. A pass needs: N builds held, each on a different coin; build N+1
refused because no coin is free (`InsufficientFundsError` for dust, with no free coin
holding value); all N in blocks. Any other refusal (prover, sync, fee) fails.

#### 11 coins (2026-12-13 04:10Z): PASS

The plan was the clean case (exactly the 10 split coins). The 844bcf65 coin, decaying
since the split, still held 30.89 DUST at the 04:10Z cut-off, so the run used N = the
actual count, 11.

Coins before the run (04:10:02Z): `23a43ba3…#0`–`#9`, 15.31 DUST each, generating
2.97612 DUST/h; `844bcf65…#0`, 30.89 DUST, decaying.

| Build | Coin taken |
|---|---|
| 1 | `23a43ba3…#0` |
| 2 | `23a43ba3…#1` |
| 3 | `23a43ba3…#9` |
| 4 | `23a43ba3…#2` |
| 5 | `23a43ba3…#6` |
| 6 | `23a43ba3…#4` |
| 7 | `23a43ba3…#3` |
| 8 | `23a43ba3…#7` |
| 9 | `23a43ba3…#5` |
| 10 | `23a43ba3…#8` |
| 11 | `844bcf65…#0` |
| 12 | refused: `Insufficient Funds: could not balance dust` (`InsufficientFundsError`, token type dust, inside Effect's `FiberFailureImpl`), 0 free coins with value |

Builds took 0.4–0.9 s each. All 11 were submitted together (16.9 s) and all 11 are in
Midnight Preview block 519026 (04:10:12Z):
`00d62005…`, `009e775c…`, `0074d652…`, `009ff22e…`, `0045aab9…`, `00da470e…`,
`00b9570b…`, `00a1d240…`, `0031795a…`, `000c96de…`, `00913648…`.
After the run, 0 pending and each split coin re-created with its value less the fee.

#### 10 coins, the clean case (2026-12-13 05:23Z): PASS

Run unattended from 05:15Z with no other transaction from this wallet in between, and
allowed to start only with exactly 10 coins holding value, all from the split. The
wallet synced in 470 s. At 05:22:56Z the clean case held at the first look: the 10 split
coins held 18.90 DUST each, generating 2.97612 DUST/h, and the 844bcf65 coin no longer
appeared.

| Build | Coin taken |
|---|---|
| 1 | `23a43ba3…#3` |
| 2 | `23a43ba3…#0` |
| 3 | `23a43ba3…#1` |
| 4 | `23a43ba3…#4` |
| 5 | `23a43ba3…#2` |
| 6 | `23a43ba3…#7` |
| 7 | `23a43ba3…#8` |
| 8 | `23a43ba3…#9` |
| 9 | `23a43ba3…#6` |
| 10 | `23a43ba3…#5` |
| 11 | refused: `Insufficient Funds: could not balance dust` (`InsufficientFundsError`, token type dust, inside `FiberFailureImpl`), 0 free coins with value |

Builds took 0.4–0.5 s each. All 10 were submitted together (18.4 s) and all 10 are in
Midnight Preview block 519755 (05:23:06Z):
`00f93004…`, `0095168a…`, `00ce3c2e…`, `00498fa5…`, `00e8c8f2…`, `007ef57a…`,
`004f7bc5…`, `00a6ea6c…`, `00d60da6…`, `00cf78a5…`.
After the run, 0 pending.

#### Before the proof

The two test transactions below also spent the 844bcf65 coin, which kept it holding value past the 03:55Z estimate.

- Smoke test (one DUST-only transaction): `007ed1975faeb89d644db873b1321f9136509f6abc01f85f35385d5b001126d0a2`, 23:33Z.
- Rehearsal with N = 1 (00:18Z): build 1 took `844bcf65#0`, build 2 was refused with
  the same error and 0 free coins; `00831bcfcf50443eb9fe7b67303fa171c66c1cc4886519ead0bbc43c707ce336c8`
  in block 516713. It found a bug in the harness: the refusal is wrapped in Effect's
  `FiberFailure`, and `isInsufficientDustForFeeError` (a first registration's error) is
  the wrong test, so the run was scored as a fee failure. The classifier now unwraps
  the error and checks `InsufficientFundsError('dust')`.

## What the run changed in the kit

- **check said `SPLIT next` after the split**: it compared the UTXOs with the plan's
  sizes and missed the surplus spread. It now accepts the split's own layout.
- **check then said READY too early**: it matched the spent UTXO's still-generating
  output by amount. It now pairs Midnight's outputs with cNIGHT UTXOs by reference
  (backingNight = the UTXO's txid#index hash, midnight-node `node-2.1.101`), with
  amount and creation time only as a fallback that it names.
- **Waits after a duplicate count from the last time the key had exactly one
  registration**, not from the surviving registration.
- **Activation waits are minimums**: "at least 2.5 h (3.4–3.8 h measured on Preview,
  Dec 2026)" on Preview, "at least 12 h" on Mainnet. Preprod, measured later
  (2026-12-18): "at least 12 h (13.1–13.5 h measured on preprod, Dec 2026)".
- **DUST counts from the split's block, never before the split is active**: plan's
  timeline puts READY at the later of the share time and the wait, and check's ETA counts
  from the UTXO's block. (The `plan.json` made for this run predates that fix and put READY
  at 07:44:25Z; the 03:27:22Z prediction in step 6 applies the fixed rule.)

## Also

- SPEC §9 item 8: the per-UTXO `dustGenerations` subscription works on Preview's public
  indexer, with backingNight on every output; check used it throughout.
- Not run: item 9 (`split --allow-before-active` with a second key), and a hardware
  wallet signature.
