// Picks mainnet registrations with well-formed 32-byte DUST keys whose stake key has
// exactly one live registration, for the indexer generation check (register-design.md
// §10, decision 5). Koios reads only. Writes the picks to the git-ignored e2e/out/;
// prints counts only.
// Usage: npx tsx e2e/short-keys-select.ts [count=5]
import { writeFileSync } from 'node:fs';
import { allRegistrations, cnightUtxos } from '../src/cardano/registrations.js';
import { koiosClient } from '../src/cardano/koios.js';
import { stakeAddressOf } from '../src/cardano/address.js';
import { NETWORKS } from '../src/networks.js';

const want = Number(process.argv[2] ?? 5);
const net = NETWORKS.mainnet;
const regs = await allRegistrations(koiosClient((u, i) => fetch(u, i), net, process.env), net);
const perKey = new Map<string, number>();
for (const r of regs) perKey.set(r.credential, (perKey.get(r.credential) ?? 0) + 1);
const wellFormed32 = regs.filter((r) => r.dust && r.dust.length === 64 && (parseInt(r.dust.slice(0, 2), 16) & 3) === 3 && (parseInt(r.dust.slice(0, 2), 16) >> 2) + 4 === 31);
const single = wellFormed32.filter((r) => perKey.get(r.credential) === 1);
// Keys that hold cNIGHT now (a key without it generates nothing either way), oldest first:
// the longest past Midnight's activation delay.
const koios = koiosClient((u, i) => fetch(u, i), net, process.env);
const holding: typeof single = [];
for (const r of [...single].sort((a, b) => a.time - b.time)) {
  const star = (await cnightUtxos(koios, net, [stakeAddressOf(net, r.credential)])).reduce((t, u) => t + u.star, 0n);
  if (star > 0n) holding.push(r);
}
const picks = holding.slice(0, want);
writeFileSync('e2e/out/short-keys-picks.json', `${JSON.stringify(picks.map((r) => ({ ref: `${r.tx}#${r.ix}`, stake: stakeAddressOf(net, r.credential), dust: r.dust, time: r.time })), null, 2)}\n`);
const dup = wellFormed32.length - single.length;
const youngest = picks.length ? Math.floor((Date.now() / 1000 - Math.max(...picks.map((r) => r.time))) / 3600) : 0;
console.log(`live ${regs.length}; well-formed 32-byte ${wellFormed32.length}; on a key with one live registration ${single.length}; on a duplicated key ${dup}; holding cNIGHT ${holding.length}; picked ${picks.length} (youngest registered ${youngest} h ago) → e2e/out/short-keys-picks.json`);
