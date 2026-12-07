import { describe, expect, it } from 'vitest';
import { bech32Decode, bech32Encode, dustAddressOf, dustPayloadOf, networkForKey, stakeAddressOf, stakeKeyOf } from '../src/cardano/address.js';
import { parseDatum } from '../src/cardano/registrations.js';
import { registrationDatumHex } from '../src/cardano/sizing.js';
import { NETWORKS } from '../src/networks.js';

// Public addresses from the servicedesk script's tests.
const MAINNET = 'stake1uxv0zkpvpw48r72pxl3fuwmr8ype3yme45adk4jhthynejq5k9nk5';
const TESTNET = 'stake_test1uq4hpm9qnaxpq8kgf8u8famp3pq5awph5982g7j6e2qtdqqnnwpdj';
const MAINNET_DUST = 'mn_dust1ww2znd5hr8naxeakujwfw4mtt2fh7adrace88tefa0gev8f87qwpclxj768';
const SCRIPT_STAKE = bech32Encode('stake', Uint8Array.from([0xf1, ...bech32Decode(MAINNET)!.bytes.slice(1)]));

describe('stakeKeyOf', () => {
  it('reads the stake credential from a stake address and from a base address', () => {
    const k = stakeKeyOf(MAINNET);
    expect(k.error).toBeUndefined();
    if (k.error !== undefined) return;
    expect(k.mainnet).toBe(true);
    expect(stakeAddressOf(NETWORKS.mainnet, k.credential)).toBe(MAINNET);
    // A base address built from any payment key and this stake key carries the same credential.
    const base = bech32Encode('addr', Uint8Array.from([0x01, ...new Uint8Array(28).fill(7), ...Buffer.from(k.credential, 'hex')]));
    expect(stakeKeyOf(base)).toEqual({ mainnet: true, credential: k.credential });
  });

  it('reads a testnet stake address as not mainnet', () => {
    const k = stakeKeyOf(TESTNET);
    expect(k.error === undefined && !k.mainnet).toBe(true);
  });

  const refused: [string, string, RegExp][] = [
    ['an enterprise address', 'addr1w9e7ft4rrdd4rkdseguxr9hudfxyytm5ckh2qy0yhz7lfeg9lvhq7', /enterprise address/],
    ['a Midnight address', 'mn_addr1ykuv8pkm79dqr98kn8arz7fg2fjrmjuf58cfzq6pxf2560mjdmxs5aw45s', /Midnight address/],
    ['a Byron address', 'DdzFFzCqrhsjZHKn8Y9Txr4B9PaEtYcYp8TGa4gQTfJfjvuNLqvB', /Byron address/],
    ['one changed character', `${MAINNET.slice(0, -1)}q`, /checksum is wrong/],
    ['mixed case', `S${MAINNET.slice(1)}`, /checksum is wrong/],
    ['a script stake address', SCRIPT_STAKE, /stake address is a script/],
    ['whitespace', `${MAINNET.slice(0, 20)} ${MAINNET.slice(20)}`, /whitespace/],
  ];
  for (const [name, addr, why] of refused) {
    it(`refuses ${name}`, () => {
      const k = stakeKeyOf(addr);
      expect(k.error).toMatch(why);
    });
  }
});

describe('networkForKey', () => {
  it('fixes the network from a mainnet key and asks for one for a testnet key', () => {
    expect(networkForKey({ mainnet: true }, undefined).net).toBe('mainnet');
    expect(networkForKey({ mainnet: true }, 'preprod').error).toMatch(/Mainnet address, not preprod/);
    expect(networkForKey({ mainnet: false }, 'mainnet').error).toMatch(/testnet address/);
    expect(networkForKey({ mainnet: false }, undefined).usage).toMatch(/add --network preprod or --network preview/);
    expect(networkForKey({ mainnet: false }, 'preview').net).toBe('preview');
    expect(networkForKey({ mainnet: false }, 'devnet').usage).toMatch(/not "devnet"/);
  });
});

describe('DUST addresses', () => {
  it('round-trips a DUST address and checks its network', () => {
    const d = dustPayloadOf(MAINNET_DUST, NETWORKS.mainnet);
    expect(d.error).toBeUndefined();
    if (d.error !== undefined) return;
    expect(dustAddressOf(NETWORKS.mainnet, d.payload)).toBe(MAINNET_DUST);
    expect(dustPayloadOf(MAINNET_DUST, NETWORKS.preprod).error).toMatch(/is for mainnet, not preprod/);
    expect(dustPayloadOf('mn_addr1ykuv8pkm79dqr98kn8arz7fg2fjrmjuf58cfzq6pxf2560mjdmxs5aw45s', NETWORKS.mainnet).error).toMatch(/not a DUST address/);
    expect(dustPayloadOf(`${MAINNET_DUST.slice(0, -1)}q`, NETWORKS.mainnet).error).toMatch(/checksum is wrong/);
  });
});

describe('parseDatum', () => {
  it('reads what registrationDatumHex writes, for long and short DUST keys', () => {
    for (const len of [33, 16]) {
      const cred = new Uint8Array(28).fill(0x5a);
      const key = new Uint8Array(len).fill(0x6b);
      expect(parseDatum(registrationDatumHex(cred, key))).toEqual({ credential: '5a'.repeat(28), dust: '6b'.repeat(len) });
    }
    expect(parseDatum('d87980')).toBeUndefined();
    expect(parseDatum(undefined)).toBeUndefined();
  });
});
