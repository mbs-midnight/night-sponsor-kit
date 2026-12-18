**Title:** Registration lock is a hard-coded 1,586,080 lovelace: it fails if `coinsPerUtxoByte` rises, and overpays today

**Risk: registrations fail after a protocol parameter change**

`src/config/transactionConstants.ts` sets `LOVELACE_FOR_REGISTRATION = 1586080n`, and `dustTransactionsUtils.ts` locks exactly that in every registration output. Nothing derives it from the output or from the protocol parameters.

The ledger minimum for the registration output is `(160 + output size) × coinsPerUtxoByte`. The output is the mapping validator address, one auth NFT and the inline datum with a 33-byte DUST key, 154 bytes in all. At today's 4,310 lovelace per byte that is **1,353,340** lovelace. If `coinsPerUtxoByte` rises by more than about 17 % (above 5,051), the constant falls below the minimum. Every registration then fails with `BabbageOutputTooSmallUTxO` until the DApp is redeployed.

**Today: every registration overpays by about 0.23 ADA**

1,586,080 − 1,353,340 = 232,740 lovelace, locked in each registration until it is removed. Other tools already lock the minimum. A Koios sample of the mainnet validator (`addr1w9e7ft4rrdd4rkdseguxr9hudfxyytm5ckh2qy0yhz7lfeg9lvhq7`) on 2026-12-06 shows 1,586,080 (this DApp), 1,353,340 (33-byte key) and 1,275,760 (16-byte key).

**Suggested fix**

Compute the lovelace from the built output and the current protocol parameters, for example with Lucid Evolution's min-ADA calculation. Or keep the constant as a floor: `max(LOVELACE_FOR_REGISTRATION, minAda(output))`. Keep `MIN_ADA_FOR_REGISTRATION` (2.5 ADA) consistent with the result.

**Reproduce**

With `@emurgo/cardano-serialization-lib-nodejs` 17:
1. Build the output: validator address, 0 lovelace plus the auth NFT (policy = the validator's script hash, empty name), `set_plutus_data` with the datum `Constr0[Constr0[bytes28], bytes33]`.
2. Call `min_ada_for_output(output, DataCost.new_coins_per_byte(4310))`.

It returns `1353340`.

---

**Title:** "Not registered" when the connected Midnight wallet is not the registered one: the lookup filters by DUST key, and the DApp then offers to register again

A separate cause of duplicate registrations, independent of the lovelace amount above.
Read at `midnightntwrk/midnight-cnight-to-dust-dapp` commit `41b3f03` (2026-12-09).

**What happens**

1. `src/contexts/WalletContext.tsx` line 210 calls `useRegistrationUtxo(cardanoState.address, midnightState.coinPublicKey)`. Despite its name, `coinPublicKey` holds the connected Midnight wallet's DUST address bytes (lines 539–546: `getDustAddressBytes(dustAddress, networkId)`).
2. `src/hooks/useRegistrationUtxo.ts` lines 126–134: the server returns every registration for the stake key, and the hook keeps only those whose DUST key equals the connected wallet's (`registrations.filter(r => r.dustPKH === dustPKH)`). If none match, it returns "No matching registration UTXO found after dustPKH filter". The fast path after a submission, `searchByTxHash`, filters the same way (line 77).
3. `WalletContext.tsx` lines 828–835: with no registration UTXO, the DApp treats the user as not registered and sends them to `/`. There, `src/components/Onboard.tsx` lines 57–77 builds a new registration for the connected DUST address. Nothing on that path checks for a registration to another DUST address.

So a stake key that is already registered to a **different** DUST address shows as "not registered". The registration might come from another Midnight wallet, a reinstalled wallet with a new seed, a custodian, or another tool. One click on the offered button then makes a second live registration for the same stake key. The Midnight node then stops all DUST generation for that key until one is removed. It does not choose between them.

**Suggested fix**

Decide "registered" by the stake key alone: the server already returns every registration for it.
- **One registration, to another DUST address:** show it as registered, name that DUST address, and offer *change DUST address* (spend the old registration and create the new one in one transaction) instead of *register*.
- **Two or more:** show the existing duplicate warning (`replicateUtxos`) and offer to remove the extras.
- Never offer a plain registration while the stake key has a live one.

**Reproduce**

1. Register a stake key in the DApp with Midnight wallet X.
2. Disconnect X and connect Midnight wallet Y, with the same Cardano wallet.
3. The DApp redirects to the onboarding page and offers to register. `GET /api/dust/registrations/<address>` still returns the registration to X.
