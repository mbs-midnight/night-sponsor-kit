# night-sponsor-kit

Turn a [NIGHT Estimator](https://night-fee-estimator.vercel.app) result into a
provisioned DUST sponsor on Midnight: a Cardano stake key that is registered
once for DUST generation and holds its cNIGHT as N equal UTXOs, so the
Midnight wallet it generates DUST for can pay fees for N transactions at once.

The kit reads public data and builds unsigned transactions. **It never asks
for a seed, mnemonic, signing key or password, never signs, and never
submits.**

Status: v0.1. `plan`, `check`, `split` and `assemble` are here, and the
Preview end-to-end test has passed ([docs/e2e-preview.md](docs/e2e-preview.md)).
`register` is new, tested on Preprod
([docs/drafts/register-design.md](docs/drafts/register-design.md)).
On mainnet, a duplicate removal and a register-then-split were measured on two keys
([docs/e2e-mainnet.md](docs/e2e-mainnet.md)).
The design is in [SPEC.md](SPEC.md).

> **Measured for cNIGHT on Preview:** each cNIGHT UTXO backs its own DUST coin,
> and so adds one transaction in flight. On 2026-12-13, the split's 10 DUST
> coins held 10 transactions in flight at once, and an 11th build was refused
> because no coin was free (an earlier run with 11 coins: 11, then refused). Mainnet runs the same ledger and the same
> cNIGHT observation, but this has not been measured there.

## How a sponsor is provisioned

1. **Plan.** `night-sponsor-kit plan <estimator link>` turns the estimate into
   NIGHT to hold, the UTXO count and size, the ADA needed, and a dated
   timeline.
2. **Fund** the stake key with the NIGHT (as cNIGHT) and the ADA.
3. **Register once**: `night-sponsor-kit register` builds an unsigned
   registration for your wallet, hardware wallet or custodian to sign, or use
   the cNIGHT-generates-DUST (cNgD) DApp. Both re-create the cNIGHT you already
   hold in the registration transaction: Midnight counts a cNIGHT UTXO only if
   it is created after the registration. Never register twice: a second
   registration for the same stake key stops DUST for both.
4. **Split** as soon as the registration is in a Cardano block:
   `split --allow-before-active` builds an unsigned transaction that turns the
   cNIGHT into N equal UTXOs at your own address. Sign it with your wallet,
   hardware wallet or custodian, and `assemble` the signatures. There's no need to
   wait for Midnight first: it applies the registration before the split, and the
   new UTXOs count from the split's block. This was measured on preprod and on
   mainnet. Splitting then gives nothing up, because no DUST has been
   generated yet.
5. **Wait** once, at least 12 hours (2.5 on Preview), for Midnight to see both;
   mainnet measured about 12¼–12¾ h and preprod 13.1–13.5 h in Dec 2026. Then the DUST ramps up, and `check`
   says READY.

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

## `check`

```bash
night-sponsor-kit check stake_test1… --network preview --plan plan.json
night-sponsor-kit check addr1q… --dust mn_dust1…        # mainnet: needs INDEXER_AUTH_HEADER
night-sponsor-kit check stake1… --cardano-only          # Cardano side only, no indexer credentials
```

Read-only. It reads Cardano (Koios) and the Midnight indexer, prints one line
per fact, and ends with one verdict:

| Verdict | Exit | Meaning |
|---|---|---|
| `ADDRESS FINDING` | 2 | the address has no key stake credential, or is for another network |
| `REGISTRATION FINDING` | 2 | no registration, a removed one, one on another network only, or **two or more** (then: do not register again; follow the duplicates runbook) |
| `WAIT FINDING` | 2 | Midnight hasn't seen the registration or the new cNIGHT yet; says when to expect it |
| `ESCALATE FINDING` | 2 | over 24 hours and Midnight still hasn't seen it, or the chains disagree on the DUST address |
| `DUST ADDRESS FINDING` | 2 | DUST goes to another DUST address than `--dust` |
| `NIGHT FINDING` | 2 | no cNIGHT, or cNIGHT Midnight will never count (created before the registration or while two were live) |
| `SPLIT next` | 2 | registered once (in a Cardano block; before Midnight applies it, says to split now with `--allow-before-active`); the cNIGHT isn't in the planned layout yet (or, without `--plan`, it is in one UTXO Midnight doesn't count). Split soon; right after registering is best. The split doesn't lose the DUST generated so far: it decays at the rate the new UTXOs grow, so the total stays flat until it's spent or gone. That costs nothing for an idle key at its cap; below the cap, or spending steadily, it costs the growth you'd have had, up to that DUST. Until it runs out it's one coin (one transaction in flight) |
| `RAMPING` | 2 | every UTXO counted and generating; says when READY is expected |
| `GENERATING` | 0 | no `--plan`, and the key's one cNIGHT UTXO (made in or after the registration, as `register` with rotation or the DApp does) is counted and generating. One UTXO backs one DUST coin: one transaction in flight at a time. Split only if you need more |
| `READY` | 0 | every UTXO counted and at its READY level (with `--plan`, chosen by the estimator's `sizedBy`; without, full cap) |
| `REGISTRATION ok` | 0 | with `--cardano-only`: registered once and holding cNIGHT |

Every waiting state says **do not register again**. The indexer's DUST figures
are what Midnight has generated, before fees; a wallet's spendable balance is
only visible to the wallet, and a wallet shows it only on wallet SDK 2.x with
an indexer on 4.4.101 or later.

`check` reads each DUST generation output through the indexer's `dustGenerations`
subscription and compares them one to one with the cNIGHT UTXOs. The subscription
sends `INDEXER_AUTH_HEADER` on the WebSocket upgrade, so it works on Demeter as on
Preview's public indexer. If the subscription fails, `check` uses the indexer's
totals and says so.

## `register`

```bash
night-sponsor-kit register stake1… --dust mn_dust1… [--no-rotate] [--ttl-hours 24] [--out register]
```

Builds an **unsigned** cNgD registration: the mapping validator's output (exactly
1.58608 ADA, the auth token and the datum for this stake key and DUST address),
the auth token minted with the script attached, one ADA-only collateral UTXO,
and the stake key as the only required signer. It refuses if the key already
has a live registration, and checks every byte before writing (`register.summary.txt`
lists the checks and what a wallet should show).

**Rotation (the default).** Midnight counts a cNIGHT UTXO only if the key is
registered when the UTXO is created, and a registration never goes back to
cNIGHT already held. So `register` spends every cNIGHT UTXO at the stake key and
re-creates it in the same transaction, back at the address it came from (one
output per address); Midnight handles the registration first, so the re-created
cNIGHT counts. Limits:

- about 340 cNIGHT UTXOs fit when they sit at one address, about 50 when each
  sits at its own address (each then needs its own output and signature). Over
  that, `register` refuses and says what to do: `--no-rotate`, then `split` once
  the registration is in a Cardano block;
- cNIGHT at a script-payment address can't be rotated (the kit can't produce a
  script's witness): move it to a key address with this stake key first, or use
  `--no-rotate`.

With `--no-rotate`, no cNIGHT is spent, and the cNIGHT you hold generates no
DUST until it moves (run `split --allow-before-active` once the registration is in a
Cardano block).

**Signing.** The payment key of every input (including each address whose cNIGHT
is re-created) and the **stake key** sign. One CIP-30 `signTx(cbor, true)` call
returned both on Preprod (1AM). Then `assemble`, which reads Cardano once more:
it refuses if the key got a live registration meanwhile, or now holds cNIGHT
the registration doesn't re-create (run `register` again). `--offline` skips that
read, with a warning.

## `deregister --keep`

```bash
night-sponsor-kit deregister stake1… --keep <tx hash>#<index> [--no-rotate] [--ttl-hours 24] [--out deregister]
```

For a stake key with **two or more live registrations**, which Midnight treats as
unregistered. It builds one **unsigned** transaction that removes every
registration except the one you keep (`check` lists them), burns their auth
tokens, and returns their locked ADA in the change. It never removes the last
registration. If the registrations name different DUST addresses, DUST goes to
the kept one's, and the summary says so first.

**Rotation (the default).** cNIGHT created or moved while the key had two or
more registrations doesn't count. Midnight handles the removals before the
cNIGHT in the same transaction, so the re-created cNIGHT counts from this
transaction's block. With `--no-rotate`, run `split` once Midnight shows the key
registered.

**Limits.** Measured on mainnet parameters: removing 12 (the most any key had)
takes about 12 % of the transaction's script budget; with 12 removals, about 255
cNIGHT UTXOs at one address can be rotated. The kit evaluates the real
transaction and refuses over a limit, pointing to `--no-rotate` then `split`.

**Signing and `assemble`.** As for `register`: the payment keys and the stake key
sign. `assemble` reads Cardano once more and refuses if a registration was added
or removed meanwhile, the kept one is gone, or the key holds cNIGHT the
transaction doesn't re-create.

## `split`

```bash
night-sponsor-kit split stake1… --plan plan.json [--to addr1q…] [--ttl-hours 24] [--out split]
night-sponsor-kit split stake1… --into 10 [...]   # no plan: all the cNIGHT held, in 10 equal UTXOs
```

Builds an **unsigned** Conway transaction that spends every cNIGHT UTXO at the
stake key (and ADA-only UTXOs at the same key, largest first, only as many as
needed) and returns the cNIGHT as the plan's N equal UTXOs, each with its
min-ADA, plus one change output. Everything goes to one address: `--to`, or by
default the address of the largest cNIGHT input. Any cNIGHT beyond the plan is
spread over the N UTXOs; any other token comes back in the change.

It refuses, with the reason (exit 2), unless the stake key has exactly one live
registration on chain, Midnight has picked it up (or `--allow-before-active`: then
only Cardano is asked; measured on preprod and mainnet), the key
holds at least the plan's cNIGHT (with `--plan`) and enough ADA, and the N outputs fit one
transaction.

**What it checks on the encoded transaction before writing anything:**

- every output pays a payment key that signs one of the inputs, **and** carries
  the registered stake key. `--to` must satisfy both or `split` refuses; there
  is no override. An enterprise, script or pointer address, an address with
  another stake key, or one with the right stake key but a payment key not
  among the inputs' are all refused;
- cNIGHT out = cNIGHT in, in exactly N outputs of equal size (±1 STAR); every
  other token in the inputs comes back in the change; ADA in = ADA out + fee;
- no certificates, withdrawals, mint, metadata, scripts, collateral, reference
  inputs, required signers, votes or datums;
- the fee is the minimum for the body with its signatures; it fits Cardano's
  size limits; every output holds its min-ADA;
- canonical CBOR as [CIP-21](https://cips.cardano.org/cip/CIP-0021) asks, so
  Ledger and Trezor can sign it.

It writes four files:

| File | For |
|---|---|
| `split.cbor.hex` | CIP-30 wallets and custodians that take raw CBOR (the whole transaction, empty witness set) |
| `split.tx.json` | cardano-cli and cardano-hw-cli (`Unwitnessed Tx ConwayEra` text envelope) |
| `split.summary.txt` | review before signing: inputs, outputs, fee, expiry, which payment keys sign, the checks, and the **transaction id** a device that shows one must show |
| `split.summary.json` | the same for scripts; `assemble` needs it |

Only payment keys sign a split; the stake key does not. The transaction is
valid for `--ttl-hours` (24 by default, for custodians who sign later).

## `assemble`

```bash
night-sponsor-kit assemble split.cbor.hex <witness>… [--out signed] [--offline]
night-sponsor-kit assemble register.cbor.hex <witness>… [--offline]
```

Combines the unsigned split or registration with the signatures into
`signed.cbor.hex` and `signed.tx.json` (`Witnessed Tx ConwayEra`). It takes any
mix of CIP-30 witness sets, cardano-cli or cardano-hw-cli witness files, and
signed transactions. It needs no keys, and **does not submit**. It reads Cardano
once unless `--offline`. For a registration, see `register`. For a split, it refuses
if the stake key no longer has exactly one live registration, if that registration
changed since `split` and names another DUST address, or if an input is already
spent; and it warns if the key now holds cNIGHT the split doesn't spend (that cNIGHT
stays as it is).

It refuses (exit 2) a transaction whose id is not the one in
`split.summary.json`, re-runs the split's checks on it, and refuses a witness
that does not verify against that id (one made for another transaction, or a
bad signature). It names any payment key whose signature is missing. A valid
witness for a key the split does not need is left out, with a note, because it
would make the fee too low.

### Signing paths

Replace the network flag with `--testnet-magic 2` on Preview or
`--testnet-magic 1` on Preprod.

**CIP-30 wallet** (browser). In the console of a page connected to the wallet
(through its CIP-30 `enable()`), or in your own page:

```js
const witnessSet = await api.signTx('<contents of split.cbor.hex>', true);
// save witnessSet to wallet.witness, then: night-sponsor-kit assemble split.cbor.hex wallet.witness
await api.submitTx('<contents of signed.cbor.hex>');
```

**cardano-cli**, with the payment signing key on an offline machine:

```bash
cardano-cli conway transaction witness --tx-body-file split.tx.json \
  --signing-key-file payment.skey --mainnet --out-file payment.witness
night-sponsor-kit assemble split.tx.json payment.witness
cardano-cli conway transaction submit --tx-file signed.tx.json --mainnet
```

One witness per payment key in the summary's signer list.

**cardano-hw-cli** (Ledger, Trezor):

```bash
cardano-hw-cli transaction witness --tx-file split.tx.json \
  --hw-signing-file payment.hwsfile --mainnet --out-file payment.witness
night-sponsor-kit assemble split.tx.json payment.witness
```

Then submit `signed.tx.json` with cardano-cli or any submit API. Check that the
device's transaction details match `split.summary.txt`.

**Custodian.** Send `split.cbor.hex` and `split.summary.txt`. They return either a
signed transaction or a witness set; pass it to `assemble`, which checks it
against the summary before you submit.

After the split is on chain, run `check`. Midnight sees the new UTXOs at least
12 hours (2.5 on Preview) after the split's block, and counts their DUST from that
block. Do not register again.

## Configuration

| Variable | Default | |
|---|---|---|
| `NETWORK` | `mainnet` | or `--network`: `mainnet`, `preprod`, `preview` |
| `ESTIMATOR_URL` | `https://night-fee-estimator.vercel.app` | base for a bare query; any estimator on API version 2 |
| `KOIOS_URL` | Koios for the network | Cardano reads, keyless |
| `KOIOS_TOKEN` | none | optional, for Koios' higher rate limit; never printed |
| `INDEXER_URL` | the network's Midnight indexer | Preview's is public; Mainnet and Preprod are on Demeter (`https://midnight-{mainnet,preprod}.midnight-graphql-m1.dmtr.host/api/v4/graphql`). Never put a key in it: the kit refuses a URL that carries one |
| `INDEXER_AUTH_HEADER` | none | `Name: value`, e.g. `dmtr-api-key: <Midnight GraphQL key>` for Demeter (one key per network); sent on requests and on the subscription's upgrade; never printed |
| `INDEXER_WS_URL` | `INDEXER_URL` + `/ws` | the subscription endpoint, if the indexer serves it elsewhere |

## Test cNIGHT on Cardano Preview

The **tcNIGHT Token Faucet** (Nethermind), https://midnight-faucet.nethermind.dev/,
mints test cNIGHT on Cardano Preview or Preprod (policy `d2dbff62…`, empty
asset name) straight to a Cardano address, up to 1,000 tcNIGHT per request,
behind a captcha. Give it a **base address** (`addr_test1q…`) of the wallet that
will register: an enterprise address (`addr_test1v…`) has no stake key, and its
cNIGHT never counts. Preview ADA comes from the Cardano testnet faucet.

The test policy also carries a `NIGHT`-named asset; Midnight Preview counts only
the empty-name one, and `check` says so if a key holds the other.

## Development

```bash
npm test            # offline, on recorded answers in test/fixtures
npm run typecheck
npm run lint
npm run record      # refresh the plan fixtures from the public endpoints, then review the diff
npm run record:check  # record check fixtures on Preview (real keys, sanitized)
npm run record:split  # record split fixtures on Preview (real keys, sanitized)
```

Fixtures recorded from other people's keys are sanitized: stake key hashes,
DUST keys, transaction hashes and addresses are replaced by placeholders,
consistently, so a credential still matches its addresses. `check` fixtures
are `recorded` (a real Preview key in that state) or `derived` (a recorded one
with one stated change, for states no live key showed when recording). The
`split` security tests also use keys generated in the test, so `assemble`
can check real signatures; the kit itself never sees a key.

## Credits

`check` ports logic from the read-only
[`check-dust-registration.mjs`](https://github.com/midnightntwrk/servicedesk/tree/main/runbooks/cnight-dust-after-registration-runbook)
in midnightntwrk/servicedesk (Apache-2.0); see [NOTICE](NOTICE).

## License

[Apache-2.0](LICENSE)
