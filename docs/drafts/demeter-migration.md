# Midnight indexer: Blockfrost → Demeter (migration note, draft)

Status: implemented on branch `demeter-migration` (2026-12-21): checks 1–4 passed on preprod against Demeter, and a same-height
comparison with Blockfrost (20 blocks, keys A–D, 67 fields) found no difference. Originally notes only. Source: https://demeter.run/docs/midnight, /docs, /pricing,
/free-tier, /docs/blockfrost (read 2026-12-21). Demeter calls Midnight **beta, no SLA**.
Deadline: Blockfrost's Midnight **preprod** indexer goes away **2026-12-30** (kit first).

## What Demeter offers

| Network | Indexer GraphQL (HTTP) | Subscriptions (WebSocket) |
|---|---|---|
| mainnet | `https://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql` | `wss://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws` |
| preprod | `https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql` | `wss://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws` |
| preview | **not offered**: keep `https://indexer.preview.midnight.network/api/v4/graphql` | the same, `/ws` |

- **Auth:** header `dmtr-api-key: <key>`. Demeter also accepts the key as the first host label; **we never use that**
  (decision 2026-12-21: no key in any URL, so a key can't leak through a hostname in a log, an error or shell history).
  No query parameter. A missing or wrong key gets 401.
- **Keys are per port and per network.** Keys start `midnightgraphql1…`. A port is created in the console
  (console.demeter.run), one each for preprod and mainnet. A GraphQL key doesn't work on the RPC port.
- **WebSocket:** the docs say the header works on the upgrade for clients that can set it, and point clients that can't
  (browser and Node's built-in `WebSocket`) at the key-in-host URL. We use the `ws` package, which can send
  `dmtr-api-key` on the upgrade. Their example sends a bare `{"type":"connection_init"}`; the key in the init payload
  isn't mentioned.
- **Schema:** "the upstream Midnight indexer's v4 API schema … except" `connect`, `disconnect` and
  `shieldedTransactions` (refused with `OPERATION_DISABLED`). Introspection is on. **No indexer release number is
  given**, and none of the DUST names we use appear on the page. They aren't listed as disabled either.
  On preprod, `spoCount`, `spoList`, `stakeDistribution` and `bridgePoolSummary` return empty results.
- **Limits (per key):** Free 300 req/min, 432,000/day, 5 open connections. Query complexity ≤ 200, depth ≤ 15,
  body ≤ 1 MiB, 20 subscriptions per connection. Over the limit: 429 with `Retry-After`; over-rate pushes close
  the socket with code 1008. Counting: 1 unit per HTTP request, per WebSocket operation message, and per pushed result.
  A free project must enroll in the free-tier program within 30 days. Its ports may be removed after 90 days idle.
- **Capacity skew within one request (measured on mainnet, 2026-12-21):** in a single GraphQL request, `block` and
  `dustGenerationStatus` can be resolved on either side of a new block. Seen once in 24 blocks: `block.height` said N
  while `dustGenerationStatus.currentCapacity` for a key below its cap was already one block (exactly 6.0 s of
  generation) ahead. `dustGenerations.registrations[].currentCapacity` never skewed. So don't treat `block` plus status
  in one request as an atomic snapshot. The kit's `check` doesn't (it reports capacity with the time it read it).
- **Not covered by the docs:** CORS for Midnight, key scoping or rotation, regions, the indexer version, and any
  migration page or dates.

## night-sponsor-kit

What we use: `dustGenerationStatus(cardanoRewardAddresses)` with `registered dustAddress nightBalance
generationRate currentCapacity maxCapacity utxoTxHash utxoOutputIndex`, and
`dustGenerations(cardanoRewardAddresses) { registrations { dustAddress valid nightBalance generationRate
maxCapacity currentCapacity utxoTxHash utxoOutputIndex } }`, in one query (`src/midnight/indexer.ts` 87–98).
We also use the `dustGenerations(dustAddress, blockHash, dtimeCutoffHeight)` subscription over
`graphql-transport-ws`, with `DustGenerationsItem { generationMtIndex owner value initialValue ctime backingNight }`,
`DustGenerationDtimeUpdateItem { … newDtime }` and `DustGenerationsProgress { highestIndex }` (lines 194–215).

**Works today with no code change (env only), for preprod before Dec 30:**
```
INDEXER_URL=https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql
INDEXER_AUTH_HEADER=dmtr-api-key: <midnightgraphql1… preprod key>
```
The header parser already accepts `dmtr-api-key` (`[A-Za-z0-9-_]+`), and the value is redacted.

**Per-UTXO subscription:** this is new, because Blockfrost gave us none. It lets `check` and the duplicate-cost watch read
the exact `ctime`/`dtime` and `backingNight` of each UTXO. It needs a code change: Node's built-in `WebSocket` can't send
headers, so today the kit opens the subscription only where no header is needed (`indexer.ts` 26–29). Plan: open it with
the `ws` package, sending the same `INDEXER_AUTH_HEADER` on the upgrade, at `<INDEXER_URL>/ws`
(`wss://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws`). No key in the URL, so `INDEXER_WS_URL` is
needed only for an indexer at a different path.

**To verify before switching (read-only, needs the key):**
1. Introspection: `probeSchema` (`indexer.ts` 115) covers the query names and the subscription's arguments. Also check
   that the fields above and the three subscription item types exist.
2. The combined `dustState` query stays under complexity 200 and depth 15. This is the one new limit that could reject a query we send today.
3. Run `check` on key B and key D with the Demeter key and compare against Blockfrost while both run (until Dec 30):
   the same `currentCapacity`/`generationRate` at the same height. Mainnet DUST capacity is right only on indexer
   4.4.101+ (fee-estimator's ledger-9 brief), and Demeter doesn't state its version.
4. The subscription with the `ws` package and the `dmtr-api-key` header on the upgrade (never key-in-host), over
   `graphql-transport-ws`: ack, items, progress, complete.

**Code and docs to change afterwards (not now):**
- `networks.ts`: the mainnet/preprod `indexerUrl` defaults become Demeter. Fix the "until 2027-01-31" comment, which is wrong for preprod.
- Messages that say Blockfrost / `project_id` / "Midnight project id": `indexer.ts` 2, 20, 25, 46; `networks.ts` 25; `cli.ts` 40, 86; README
  §env (88, 305–307); SPEC 468–469, 558.
- Subscription: add `ws` as a dependency. Open `dustGenerations` with `new WebSocket(url, 'graphql-transport-ws',
  { headers: { [name]: value } })` from `INDEXER_AUTH_HEADER`, and derive the URL as `<INDEXER_URL>/ws` whether or not a
  header is set (today a header turns the subscription off).
- Redaction, as a backstop: route the WebSocket error (`indexer.ts:197`, which prints `hostOf(wsUrl)`) and every message
  through `redact`. Refuse or redact an `INDEXER_URL`/`INDEXER_WS_URL` whose first host label looks like a key
  (`midnightgraphql1…`), so a key pasted into a URL by mistake is never printed.
- Handle 429 and `Retry-After` in `requestJson` (watch scripts poll every 2 to 15 minutes, far below 300/min).

## fee-estimator (mainnet only)

What it uses: `block(offset: { height })` with `height hash timestamp protocolVersion ledgerParameters
transactions { … RegularTransaction { hash fee raw transactionResult { status } contractActions } }`. These are all
plain v4 and none are disabled. `verify_dust_generation.mjs` also uses `dustGenerationStatus` (10 addresses per query).
The browser makes no indexer calls, so CORS doesn't matter.

**Switch = repository settings only** (README "Data source"): secret `INDEXER_URL` =
`https://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql`; variable `INDEXER_AUTH_HEADER` =
`dmtr-api-key`; secret `INDEXER_AUTH_VALUE` = the mainnet key.

**To verify first:** `scripts/refresh/schema.mjs` (one request) and `scripts/preflight.mjs` against Demeter. Check that the block
queries pass the complexity/depth caps, especially `dust_only_probe.mjs`, which aliases 8 `block(offset)` lookups with transactions in one request (the likeliest to hit complexity 200). Check that `ledgerParameters` and `raw`
decode with `ledger-v9`, and that `fee` matches what Blockfrost returns for the same block. Volume is about 765 requests per
weekly run, inside Free. `chain.mjs` already honors `Retry-After`.
**Afterwards:** the `BLOCKFROST_PROJECT_ID` fallback in `scripts/lib/chain.mjs` (line 28) and the README's Blockfrost
mentions become dead. Remove them when the switch is done.
