# night-sponsor-kit web demo: spec (draft, 2026-12-22, approved with changes)

> **This is a demo of the sponsor kit, not a place to register.** To register on mainnet, use the cNgD DApp, after checking that you haven't registered already.

The first screen shows exactly these two sentences, above everything else. They name no commands.

**Status:** the mainnet results are in (docs/e2e-mainnet.md, PR #15); phase 1 is approved to build. Publishing the site needs a separate go-ahead.

**Audience:** commercial people and prospects. It shows what provisioning a DUST sponsor looks like, on real preprod data, without a terminal. No code yet.

**Fixed:**
- **Preprod only.** It is hardcoded, with no network switch, and every screen carries a "Test network (preprod)" label. Mainnet work stays in the CLI.
- **The kit's own code** does every check, build and summary. There is no second implementation.
- **It lives in `demo/`** and is not in the npm package. `files` in package.json ships only `dist/`, README, SPEC, LICENSE and NOTICE.

## Phase 1: a static site, no server

**How the data gets there.** A scheduled GitHub Action, on the same model as the estimator's `refresh.yml`:
- Every 30 min it runs the kit's own `check --json` on the live example wallets. That is all it runs.
- It publishes the results as JSON next to the static site.
- The browser only reads that JSON. No kit code runs in a browser.

**Freshness.**
- Every card shows "checked N min ago", taken from the JSON's own `now`.
- After 90 min it shows a banner: "Data is stale: last checked at HH:MM UTC".
- If a run fails, the previous JSON stays and the banner says the refresh failed.
- GitHub may delay scheduled runs, and it disables them after 60 days without repository activity. A monthly keep-alive commit or a manual run covers that.

**Screens**

1. **Example wallets, one card per stage:**

   | Stage | Source |
   |---|---|
   | Not registered | Live: an operator key holding cNIGHT, never registered |
   | Duplicated | Live: an operator key with two live registrations, made with `e2e/make-duplicate.ts` (testnets only) |
   | Generating | Live: key C |
   | Ramping | **Recorded,** labeled "Recorded on preprod, <date>". A ramping key doesn't stay ramping: it reaches its cap in about 7 days |
   | Ready | Live: key B. Not key A, which is the phase 2 sponsor and spends its DUST |

   - Each card shows `check`'s verdict, its lines in plain language, and the per-UTXO DUST.
   - If a live wallet has left its stage (someone repaired the duplicate, or the ready key spent), its card says so and shows its last snapshot from that stage, with the date. The Action opens an issue.
- **The demo's duplicates were made on purpose with a test script, so the demo says that. It doesn't discuss how duplicates happen on mainnet.** The duplicated example wallet is labeled as made with a test script.

2. **Replay 1: key D, from 2026-12-18.** Key D's duplicates were made on purpose, with a test script, to measure what a duplicate costs. The replay says so on screen. About 90 s in total, at variable speed, with the clock slowing to near real time at each key event:
   - the registration;
   - Midnight applying it, and generation starting;
   - duplicate 1, after which generation stops;
   - duplicate 2;
   - `deregister --keep`;
   - the 551 s gap (4.555 DUST);
   - counting again from the deregister's block, with the old output decaying alongside.

   It plays from recorded `check` JSON and indexer polls, with addresses stripped, committed under `demo/`. A "Replay of recorded preprod data" banner and the true timestamp stay on screen.

3. **Replay 2: the clean 10-coin concurrency run, Preview, 2026-12-13 05:23Z.** Labeled "The sponsor's own transactions, on Preview (not preprod, not user transactions)". From its raw output, `e2e/out/7b-concurrency-clean.json`, which matches the build table in `docs/e2e-preview.md`:
   - 10 coins, all from the split.
   - 10 transactions were built and held at once, each taking a different coin. The 11th was refused because no coin was free.
   - All 10 were submitted together in 18.4 s, and all 10 are in Preview block 519755 (05:23:06Z).

4. **Review screen for register, split and repair** (`deregister --keep`): what you would sign, in plain language, from the kit's own `summary.json`:
   - register for the unregistered key;
   - split for key C;
   - repair for the duplicated key.

   The three summaries are built once with the CLI and committed as fixtures under `demo/`. Each screen is labeled "Example, built <date>". The CBOR is never committed, and nothing is signable.

**Secrets.** The Demeter key is a GitHub Actions secret, used through `--env-file` in the job. Before publishing, the job fails if any output contains the key or the header name. Koios is public. Phase 1 holds no seed.

**Hosting.** Vercel, from `demo/site` as a static site (no build). The Action force-pushes its JSON to the `demo-data` branch, which the page reads from `raw.githubusercontent.com`, so a refresh needs no redeploy; if that can't be read, the page uses the snapshot shipped with the site and says so. Every page is `noindex` until the owner says otherwise.

## Phase 2: the live payoff only

**What the user sees.** The browser makes an ephemeral Midnight key. The user holds no tokens and connects no wallet. They send a transaction and the sponsor pays the fee. Then they send ten at once.

**Start from `midnightntwrk/midnight-examples`, `examples/private-party`** (6f9cd9d, 2026-12-17). Its `docs/SPONSORSHIP.md` and `scripts/sponsor-service.ts` already split the work:
- **The user** proves, balances its own value with `tokenKindsToBalance: ['shielded','unshielded']`, signs and finalizes.
- **The sponsor** then adds only the DUST fee, with `balanceFinalizedTransaction(['dust'])`.
- The sponsor can't change what the transaction does, and never sees the user's private inputs.

**Gate: confirm before designing the rest.**
1. The guest in that example holds NIGHT, because `checkIn` takes an entry fee. `rsvp` moves no value. Confirm on preprod that a key with **zero** tokens of any kind can `rsvp`, with the sponsor paying.
2. Confirm that ten such transactions, from ten ephemeral addresses, go through at once against the sponsor's ten coins.
3. Confirm where the user's proof is made. The browser can't prove on its own, so phase 2 probably needs a hosted proof server as well as the sponsor service.

If any of these fails, stop and rethink phase 2.

**What it then needs (after the gate):**
- **Sponsor:** preprod key A's DUST wallet. Its seed is a secret in the host's secret store, never in the repo, browser, URL or log.
- **Infrastructure:** one small container for the sponsor service, plus the proof server.
- **Abuse limits:** Turnstile, one burst of ten per session, three per IP per day, and a daily DUST budget. Past the budget, the button shows "the sponsor is resting".

## Later, only if someone asks

Connecting a preprod wallet to build, sign and submit register, split or repair through CIP-30. If it ever happens, the screen must say plainly that results take 13–14 h.

## Cost (estimates)

| | Build | Run per month |
|---|---|---|
| Phase 1 | 5–8 dev-days: Action and JSON publishing 1, the three fixture summaries 0.5, front end with cards, freshness and review screen 2–3, two replays 2–3 | About $0: Vercel (static) and GitHub Actions, Demeter at about 4 wallets every 30 min, Koios public. Operator: keep the four live wallets at their stage, about 1 h a month |
| Phase 2 gate | 1–2 dev-days | — |
| Phase 2 after the gate | 6–10 dev-days: sponsor service from private-party 2–4, browser flow with the ephemeral key and the ten-at-once view 2–3, abuse limits and deploy 2–3 | Container and proof server (4–8 GB RAM), about $30–80. Sponsor DUST: free on preprod, regenerates. About 1 h a week of checking |

## If phase 1 must be cut further

1. The ramping card.
2. Variable speed in replay 1: play it at a fixed speed instead.
3. Replay 2.

Keep, whatever is cut: the first-screen notice, the live cards with freshness, replay 1, the review screen built from the real summary, and the test-network label.
