import { describe, expect, it } from 'vitest';
import { NETWORK_KEYS, NETWORKS, networkOf, UsageError, waitText } from '../src/networks.js';
import { fixture } from './helpers.js';

interface NodeConfig {
  addresses: { mapping_validator_address: string; cnight_policy_id: string; cnight_asset_name: string; auth_token_asset_name: string };
}

describe('network constants match midnight-node res/<network>/cnight-config.json', () => {
  for (const key of NETWORK_KEYS) {
    it(key, () => {
      const { addresses } = fixture<never>(`node/${key}-cnight-config.json`) as unknown as NodeConfig;
      const net = NETWORKS[key];
      expect(net.mappingValidator).toBe(addresses.mapping_validator_address);
      expect(net.cnightPolicy).toBe(addresses.cnight_policy_id);
      // The node writes the asset name as text ("NIGHT"); the kit keeps hex.
      expect(net.cnightAssetName).toBe(Buffer.from(addresses.cnight_asset_name, 'utf8').toString('hex'));
      expect(addresses.auth_token_asset_name).toBe('');
    });
  }
});

describe('networkOf', () => {
  it('defaults to mainnet and refuses unknown names', () => {
    expect(networkOf(undefined).key).toBe('mainnet');
    expect(networkOf('Preview').key).toBe('preview');
    expect(() => networkOf('stagenet')).toThrow(UsageError);
  });

  it('Preview waits 2.5 hours, the others 12', () => {
    expect(NETWORKS.preview.waitHours).toBe(2.5);
    expect(NETWORKS.preprod.waitHours).toBe(12);
    expect(NETWORKS.mainnet.waitHours).toBe(12);
  });
});

describe('waitText: the wait for Midnight, per network', () => {
  it('Preview gives the minimum and what the end-to-end measured', () => {
    expect(waitText(NETWORKS.preview)).toBe('at least 2.5 h (3.4–3.8 h measured on Preview, Dec 2026)');
  });
  it('preprod gives the minimum and what the end-to-end measured', () => {
    expect(waitText(NETWORKS.preprod)).toBe('at least 12 h (13.1–13.5 h measured on preprod, Dec 2026)');
  });
  it('mainnet gives its minimum and its own measurement, never a testnet one', () => {
    expect(waitText(NETWORKS.mainnet)).toBe('at least 12 h (about 12¼–12¾ h measured on mainnet, Dec 2026)');
  });
});
