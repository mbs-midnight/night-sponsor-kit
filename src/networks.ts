// Per-network constants. The mapping validator, cNIGHT policy and asset name
// come from midnightntwrk/midnight-node res/<network>/cnight-config.json; a test
// checks them against a recorded copy (test/fixtures/node/). The waits are the
// cNgD DApp's minimums (IndexerSyncBanner.tsx: 2.5 hours on Preview, 12 elsewhere);
// where the kit measured one, `waitMeasured` says so (Preview: docs/e2e-preview.md;
// preprod: docs/drafts/register-design.md §6, results of 2026-12-18).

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
  /** True where the default indexer needs INDEXER_AUTH_HEADER (Demeter: "dmtr-api-key: <key>", one key per network). */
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
    // Two keys, Dec 2026: a rotating removal and a registration first seen 12.26–12.51 h and 12.50–12.75 h after their blocks (15-minute polls; docs/e2e-mainnet.md).
    waitMeasured: 'about 12¼–12¾ h measured on mainnet, Dec 2026',
    // Demeter (beta). The key goes in INDEXER_AUTH_HEADER, never in the URL.
    indexerUrl: 'https://midnight-mainnet.midnight-graphql-m1.dmtr.host/api/v4/graphql',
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
    // Four events (two registrations, a split, a rotating registration), each seen 1.1–1.5 h past the 12 h.
    waitMeasured: '13.1–13.5 h measured on preprod, Dec 2026',
    // Demeter (beta). The key goes in INDEXER_AUTH_HEADER, never in the URL.
    indexerUrl: 'https://midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql',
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
 * The longest DUST key a registration datum carries: the validator and the node
 * accept at most 33 bytes. Most keys are 33 (CBOR head 0x5821); about 0.8 % are
 * 32 or shorter (dustKeyIssue). Min-ADA grows with the datum, so 33 gives the
 * upper bound.
 */
export const DUST_KEY_BYTES = 33;

/** "at least 12 h (13.1–13.5 h measured on preprod, Dec 2026)": the wait, with the kit's measurement for the network, never as an estimate. */
export function waitText(net: NetworkConfig): string {
  return `at least ${net.waitHours} h${net.waitMeasured ? ` (${net.waitMeasured})` : ''}`;
}
