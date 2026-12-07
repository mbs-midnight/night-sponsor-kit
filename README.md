# night-sponsor-kit

Turn a [NIGHT Estimator](https://night-fee-estimator.vercel.app) result into a
provisioned DUST sponsor on Midnight: a Cardano stake key that is registered
once for DUST generation and holds its cNIGHT as N equal UTXOs, so the
Midnight wallet it generates DUST for can pay fees for N transactions at once.

The kit reads public data and builds unsigned transactions. **It never asks
for a seed, mnemonic, signing key or password, never signs, and never
submits.**

Status: v0.1 in progress. `plan` is here; `check`, `split` and `assemble`
follow. The design is in [SPEC.md](SPEC.md).

> **Unverified for cNIGHT:** that each cNIGHT UTXO backs its own DUST coin, and
> so adds one transaction in flight. It is measured for NIGHT held on Midnight;
> this kit's Preview end-to-end test will measure it for cNIGHT. Until then,
> treat the concurrency gain of splitting cNIGHT as expected, not proven.

## How a sponsor is provisioned

1. **Plan.** `night-sponsor-kit plan <estimator link>` turns the estimate into
   NIGHT to hold, the UTXO count and size, the ADA needed, and a dated
   timeline.
2. **Fund** the stake key with the NIGHT (as cNIGHT) and the ADA.
3. **Register once** in the cNIGHT-generates-DUST (cNgD) DApp. Registration
   moves all your cNIGHT into one UTXO. Never register twice: a second
   registration for the same stake key stops DUST for both.
4. **Wait** about 12 hours (2.5 on Preview) for Midnight to see it. `check`
   tells you when.
5. **Split** soon after: `split` builds an unsigned transaction that turns the
   one UTXO into N equal ones at your own address. Sign it with your wallet,
   hardware wallet or custodian.
6. **Wait** again, then the DUST ramps up. `check` says READY.

## Install

Node 22.12 or later.

```bash
npm install
npm run build
node dist/cli.js --help        # or: npm run cli -- --help
```

## `plan`

```bash
night-sponsor-kit plan 'https://night-fee-estimator.vercel.app/?tx=call_light:300' --network preview
night-sponsor-kit plan 'tx=call_light:300'          # just the query works too
```

Give it the estimator's shareable link after entering your transactions (or
its API URL, or only the query). It prints every figure with where it came
from and writes `plan.json`.

- **One stake key.** All of the estimator's UTXOs (`wallets.utxoCount`) go on
  one stake key, one registration and one DUST address. The estimator's
  `walletCount` is ignored and the plan says why.
- **ADA, computed.** Min-ADA for the registration output and for each cNIGHT
  UTXO from today's Cardano protocol parameters (Koios). The registration lock
  shows both the ledger minimum (1.35334 ADA today) and what the cNgD DApp
  actually locks (1.58608 ADA), and uses the larger. The registration fee is
  an allowance from the DApp's 2.5 ADA guidance, labeled as such.
- **One split transaction.** If the estimate needs more UTXOs than one Cardano
  transaction can carry (about 150), `plan` refuses; a multi-transaction split
  comes in v0.2.
- **READY follows the estimator.** Sized by daily burn: each UTXO must hold its
  share of the worst stretch. Sized by a peak: each UTXO must be at full cap
  (about 7 days). Both times are shown.
- READY means Midnight is generating the DUST. A wallet shows it only on
  wallet SDK 2.x with an indexer on 4.4.101 or later.

Exit codes: 0 plan written; 2 the estimate cannot be provisioned as asked (a
`PLAN FINDING`); 1 could not run.

## Configuration

| Variable | Default | |
|---|---|---|
| `NETWORK` | `mainnet` | or `--network`: `mainnet`, `preprod`, `preview` |
| `ESTIMATOR_URL` | `https://night-fee-estimator.vercel.app` | base for a bare query; any estimator on API version 2 |
| `KOIOS_URL` | Koios for the network | Cardano reads, keyless |
| `KOIOS_TOKEN` | none | optional, for Koios' higher rate limit; never printed |

`check` will add `INDEXER_URL` and `INDEXER_AUTH_HEADER` (Mainnet and Preprod
read the Midnight indexer on Blockfrost until 2027-01-31; Preview's indexer is
public).

## Development

```bash
npm test            # offline, on recorded answers in test/fixtures
npm run typecheck
npm run lint
npm run record      # refresh the fixtures from the public endpoints, then review the diff
```

Registrations recorded from the mapping validator are sanitized: their stake
key hashes and DUST keys are replaced by placeholder bytes of the same length.

## Credits

`check` ports logic from the read-only
[`check-dust-registration.mjs`](https://github.com/midnightntwrk/servicedesk/tree/main/runbooks/cnight-dust-after-registration-runbook)
in midnightntwrk/servicedesk (Apache-2.0); see [NOTICE](NOTICE).

## License

[Apache-2.0](LICENSE)
