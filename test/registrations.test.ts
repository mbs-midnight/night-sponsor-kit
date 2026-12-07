import { describe, expect, it } from 'vitest';
import type { KoiosClient } from '../src/cardano/koios.js';
import { credentialsForDust, liveRegistrations } from '../src/cardano/registrations.js';
import { registrationDatumHex, validatorHash } from '../src/cardano/sizing.js';
import { NETWORKS } from '../src/networks.js';

const net = NETWORKS.mainnet;
const cred = (b: string): string => b.repeat(28);
const dust = (b: string): string => b.repeat(33);
const row = (tx: string, c: string, d: string, auth = true) => ({
  tx_hash: tx.repeat(32), tx_index: 0, block_time: 1_790_000_000 + tx.charCodeAt(0),
  inline_datum: { bytes: registrationDatumHex(Buffer.from(c, 'hex'), Buffer.from(d, 'hex')) },
  asset_list: auth ? [{ policy_id: validatorHash(net), asset_name: '', quantity: '1' }] : [{ policy_id: 'ee'.repeat(28), asset_name: '', quantity: '1' }],
});

function fakeKoios(rows: unknown[]): KoiosClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    base: 'fake',
    calls,
    get: async () => { throw new Error('unexpected GET'); },
    post: async <T>(path: string): Promise<T> => {
      calls.push(path);
      if (path !== '/address_info') throw new Error(`unexpected ${path}`);
      return [{ utxo_set: rows }] as T;
    },
  };
}

describe('registrations at the mapping validator', () => {
  it('counts only UTXOs that carry the auth token, and reads the validator once', async () => {
    const k = fakeKoios([row('a1', cred('11'), dust('d1')), row('b2', cred('11'), dust('d1')), row('c3', cred('22'), dust('d1')), row('e4', cred('33'), dust('d1'), false)]);
    expect(await liveRegistrations(k, net, cred('11'))).toHaveLength(2);
    expect(await liveRegistrations(k, net, cred('33'))).toHaveLength(0);
    expect(await credentialsForDust(k, net, dust('d1'), cred('11'))).toEqual([cred('22')]);
    expect(k.calls).toEqual(['/address_info']);
  });
});
