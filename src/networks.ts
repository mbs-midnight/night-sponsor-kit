// Per-network constants. The mapping validator, cNIGHT policy and asset name
// come from midnightntwrk/midnight-node res/<network>/cnight-config.json; a test
// checks them against a recorded copy (test/fixtures/node/). The waits are the
// cNgD DApp's minimums (IndexerSyncBanner.tsx: 2.5 hours on Preview, 12 elsewhere);
// where the kit measured one, `waitMeasured` says so (docs/e2e-preview.md).

export type NetworkKey = 'mainnet' | 'preprod' | 'preview';
export const NETWORK_KEYS: readonly NetworkKey[] = ['mainnet', 'preprod', 'preview'];

export interface NetworkConfig {
  readonly key: NetworkKey;
  /** Cardano network id in address headers: 1 mainnet, 0 test networks. */
  readonly cardanoNetworkId: 0 | 1;
  readonly koiosUrl: string;
  readonly mappingValidator: string;
  readonly cnightPolicy: string;
  /** Hex asset name of cNIGHT under the policy. */
  readonly cnightAssetName: string;
  /** The least time Midnight takes to see a Cardano event, in hours (the cNgD DApp's figure). */
  readonly waitHours: number;
  /** What this kit measured, for the wording only: e.g. "3.4–3.8 h measured on Preview, Dec 2026" (3.4 h after a registration, 3.6–3.8 h after a split). */
  readonly waitMeasured?: string;
  readonly indexerUrl: string;
  /** True where the default indexer needs INDEXER_AUTH_HEADER (Blockfrost, until 2027-01-31). */
  readonly indexerNeedsAuth: boolean;
  readonly stakeHrp: 'stake' | 'stake_test';
  readonly addrHrp: 'addr' | 'addr_test';
  readonly dustHrp: string;
}

const TESTNET_VALIDATOR = 'addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng';
const TESTNET_CNIGHT = 'd2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1';

export const NETWORKS: Record<NetworkKey, NetworkConfig> = {
  mainnet: {
    key: 'mainnet',
    cardanoNetworkId: 1,
    koiosUrl: 'https://api.koios.rest/api/v1',
    mappingValidator: 'addr1w9e7ft4rrdd4rkdseguxr9hudfxyytm5ckh2qy0yhz7lfeg9lvhq7',
    cnightPolicy: '0691b2fecca1ac4f53cb6dfb00b7013e561d1f34403b957cbb5af1fa',
    cnightAssetName: '4e49474854', // "NIGHT"
    waitHours: 12,
    indexerUrl: 'https://midnight-mainnet.blockfrost.io/api/v0',
    indexerNeedsAuth: true,
    stakeHrp: 'stake',
    addrHrp: 'addr',
    dustHrp: 'mn_dust',
  },
  preprod: {
    key: 'preprod',
    cardanoNetworkId: 0,
    koiosUrl: 'https://preprod.koios.rest/api/v1',
    mappingValidator: TESTNET_VALIDATOR,
    cnightPolicy: TESTNET_CNIGHT,
    cnightAssetName: '',
    waitHours: 12,
    indexerUrl: 'https://midnight-preprod.blockfrost.io/api/v0',
    indexerNeedsAuth: true,
    stakeHrp: 'stake_test',
    addrHrp: 'addr_test',
    dustHrp: 'mn_dust_preprod',
  },
  preview: {
    key: 'preview',
    cardanoNetworkId: 0,
    koiosUrl: 'https://preview.koios.rest/api/v1',
    mappingValidator: TESTNET_VALIDATOR,
    cnightPolicy: TESTNET_CNIGHT,
    cnightAssetName: '',
    waitHours: 2.5,
    waitMeasured: '3.4–3.8 h measured on Preview, Dec 2026',
    indexerUrl: 'https://indexer.preview.midnight.network/api/v4/graphql',
    indexerNeedsAuth: false,
    stakeHrp: 'stake_test',
    addrHrp: 'addr_test',
    dustHrp: 'mn_dust_preview',
  },
};

export function networkOf(key: string | undefined): NetworkConfig {
  const k = (key ?? 'mainnet').toLowerCase();
  if (!(NETWORK_KEYS as readonly string[]).includes(k)) {
    throw new UsageError(`--network is one of ${NETWORK_KEYS.join(', ')}, not "${key}"`);
  }
  return NETWORKS[k as NetworkKey];
}

/** Bad arguments or configuration: exit 1 with the message, no stack. */
export class UsageError extends Error {}

/**
 * The cNgD DApp's registration amounts, from
 * midnightntwrk/midnight-cnight-to-dust-dapp src/config/transactionConstants.ts
 * (last changed in 09b6db9, 2026-01-02).
 */
export const DAPP = {
  source: 'midnight-cnight-to-dust-dapp src/config/transactionConstants.ts@09b6db9',
  lovelaceForRegistration: 1_586_080n,
  minAdaForRegistration: '2.5',
} as const;

/**
 * Length of the DUST key the registration datum carries. The validator accepts
 * at most 33 bytes, and registrations made with the cNgD DApp carry 33 (CBOR
 * head 0x5821; test/fixtures/koios/mainnet-registrations.json). Min-ADA grows
 * with the datum, so 33 gives the upper bound.
 */
export const DUST_KEY_BYTES = 33;

/** "at least 2.5 h (3.4–3.8 h measured on Preview, Dec 2026)" on Preview, "at least 12 h" elsewhere: the wait, never as an estimate. */
export function waitText(net: NetworkConfig): string {
  return `at least ${net.waitHours} h${net.waitMeasured ? ` (${net.waitMeasured})` : ''}`;
}
