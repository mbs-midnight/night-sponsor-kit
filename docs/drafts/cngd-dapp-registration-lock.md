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
