# Draft issue for midnightntwrk/midnight-cnight-to-dust-dapp (not filed)

Status: draft. Not filed; the maintainer of night-sponsor-kit decides whether to.

---

**Title:** Registration locks a fixed 1.58608 ADA instead of the ledger minimum for its output

**What happens**

`src/config/transactionConstants.ts` (last changed in 09b6db9, 2026-01-02) sets

```ts
export const LOVELACE_FOR_REGISTRATION = 1586080n;
```

and `dustTransactionsUtils.ts` pays exactly that to the mapping validator in
every registration. The value is not derived from the output or from the
protocol parameters.

**What the ledger requires**

The registration output is: the mapping validator's enterprise script address,
one auth NFT (policy = the validator's script hash, empty asset name), and the
inline datum `Constr0[Constr0[bytes28 stake key hash], bytes dust_address]`.
With a 33-byte DUST key the serialized output is 154 bytes, so at today's
`coinsPerUtxoByte` of 4,310 the minimum is (160 + 154) × 4,310 =
**1,353,340 lovelace**. The constant is 368 × 4,310, about 0.23 ADA more.

Live registrations at the mainnet validator (`addr1w9e7ft4rrdd4rkdseguxr9hudfxyytm5ckh2qy0yhz7lfeg9lvhq7`),
sampled through Koios on 2026-12-06, lock 1,586,080 (this DApp), 1,353,340
(the minimum, 33-byte key) and 1,275,760 (the minimum for a 16-byte key),
so other registration tools already compute it.

**Why it matters**

1. Every registration locks about 0.23 ADA more than it needs to, until it is
   removed.
2. The constant does not follow the protocol parameter. If
   `coinsPerUtxoByte` rises by more than about 17 %, the constant falls below
   the minimum and every registration transaction fails with
   `BabbageOutputTooSmallUTxO` until the DApp is redeployed.
3. Tools that tell users how much ADA they need (for example night-sponsor-kit's
   `plan`) have to hard-code the DApp's constant rather than compute it.

**Suggested fix**

Compute the lovelace for the registration output from the protocol
parameters, for example with Lucid Evolution's min-ADA calculation on the
built output, or keep the constant as a floor and use
`max(LOVELACE_FOR_REGISTRATION, minAda(output))`. Keep `MIN_ADA_FOR_REGISTRATION`
(2.5 ADA) in step with whatever is locked plus the fee.

**How to reproduce the numbers**

With `@emurgo/cardano-serialization-lib-nodejs` 17: build a
`TransactionOutput` to the validator address with a `Value` of 0 lovelace plus
the auth NFT, `set_plutus_data` with the datum above, and call
`min_ada_for_output(output, DataCost.new_coins_per_byte(4310))`. It returns
1353340. night-sponsor-kit's `test/sizing.test.ts` checks this against the
recorded mainnet sample.
