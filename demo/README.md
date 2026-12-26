# Sponsor kit web demo (phase 1)

A static site that shows what provisioning a DUST sponsor looks like, for commercial people and
prospects. Spec: [docs/drafts/demo-spec.md](../docs/drafts/demo-spec.md). Not part of the npm package.

**Not published yet.** It will be hosted on Vercel (settings below). Every page carries
`noindex`, there is a `robots.txt` that disallows everything, and `vercel.json` sends
`X-Robots-Tag: noindex` until the owner says otherwise.

## Hosting on Vercel

A static site: no install, no build, and none of the kit is deployed. Import the repository and set:

| Setting | Value |
|---|---|
| Root Directory | `demo/site` |
| Framework Preset | Other |
| Install Command | override, empty |
| Build Command | override, empty |
| Output Directory | override, `.` |
| Production Branch | `main` (until #17 merges, a preview of `demo-phase1`) |

The `demo-data` branch carries its own `vercel.json` that turns its deployments off.

## Screens

| Page | What it shows | Data |
|---|---|---|
| `index.html` How it works | The idea in three steps, and the estimator's mainnet example | static |
| `ten.html` Ten at once | Ten parts carrying ten transactions; the eleventh waits | `data/replay-ten.json`, recorded on Preview |
| `stages.html` Setup stages | Four wallets checked on a schedule and one recording, one per stage | `data/live.json` (the job), `data/recorded/building-up.json` |
| `wrong.html` When it goes wrong | A wallet registered more than once, and the fix | `data/replay-wrong.json`: times recorded, DUST calculated, two totals read from the wallet |
| `sign.html` What you would sign | Register, split and repair, in plain language | `data/sign-*.json`, from real builds on preprod |

Plain language on every screen; check's verdicts, wallet names and commands appear only under
"Engineer details".

## Data

- **Checked on a schedule**: the job force-pushes `live.json` to the orphan `demo-data` branch, and the
  Setup stages page reads it from `raw.githubusercontent.com`, so a refresh needs no redeploy. If
  that branch can't be read, the page uses the snapshot shipped with the site
  (`site/data/live.json`, committed) and its label says "Snapshot, taken <date and time>"
  instead of "Real wallets on a test network, last checked N h ago". `scripts/refresh.ts` runs the kit's own
  `check --json` on each wallet in `wallets.json` and keeps only counts, amounts and times
  (`scripts/card.ts`). A wallet whose check fails keeps its previous card; each keeps its last card
  from its own stage. The output is refused if it contains an address, a 28- or 32-byte hex value,
  the header name `dmtr-api-key` or any value from the env file.
- **Recorded** (committed): `scripts/record.ts` turns one saved `check --json` into a dated card;
  `scripts/fixtures.ts` turns the kit's summaries and the Preview concurrency run into the review
  and replay files. The same leak scan runs on each, and `test/demo.test.ts` scans every file
  under `site/`.
- Stake addresses are not committed. The job reads them from the secret `DEMO_WALLET_STAKES`,
  and a local run from `demo/wallets.local.json` (git-ignored), both `{"<wallet id>": "<stake address>"}`.
  They are also scanned for in the output.
- The wallets behind the five cards: key E (holds cNIGHT, never registered), key F (registered twice on purpose
  with `e2e/make-duplicate.ts`, 2026-12-23), key C (one part), key A (ten parts; also the
  Building up recording). A wallet with no stake address shows "This wallet is not set up yet".

## Readings for the replays (`readings/`, not served)

- `key-d-wallet-2026-12-23.json`: a read-only sync of the replay wallet's own DUST coins (key D), through
  Blockfrost's preprod indexer with `e2e/midnight/read-dust-preprod.mjs`. Both coins match the ledger
  formula to 0.000001 DUST, including the old coin's decay, which the indexer doesn't report.
- `key-d-wallet-2026-12-26.json`: the same sync three days later. The old coin is gone and the total is growing.

The replay shows both totals (copied into `readings` in `site/data/replay-wrong.json`), worded as "read from the wallet".

## The scheduled job (`.github/workflows/demo.yml`)

Every 3 hours at 17 minutes past (GitHub's delays are worst on the hour and half hour), and by hand. Read-only: Koios and the Midnight indexer.

| Repository setting | What it is |
|---|---|
| variable `DEMO_REFRESH` = `true` | turns the job on |
| secret `DEMETER_PREPROD_KEY` | the Demeter preprod indexer key (the part after `dmtr-api-key: `) |
| secret `DEMO_WALLET_STAKES` | `{"<wallet id>": "<stake address>"}` for the four ids in `wallets.json` |

Each run reads the previous `live.json` from `demo-data` (a failed check keeps its previous card),
checks the wallets, and force-pushes one commit with `live.json` to `demo-data`.

GitHub may delay scheduled runs, and it turns them off after 60 days without activity in the
repository: a monthly commit or a manual run keeps it going. When a wallet leaves its stage, the
job opens an issue.

## Run it locally

```bash
npm run demo                                                      # serves demo/site on localhost:8080 and opens it
npx tsx demo/scripts/refresh.ts --env-file .env.preprod-demeter   # refreshes the shipped snapshot, demo/site/data/live.json
npx vitest run test/demo.test.ts
```

The pages fetch their JSON, so open them through a server, not as files. The refresh reads the
stake addresses from `demo/wallets.local.json`.
