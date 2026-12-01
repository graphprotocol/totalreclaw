// scanner-sim: allow
/**
 * `replaces` lookup for memory_save: exists / missing / inactive, digest
 * blobs, pin state, fail-closed decrypt. Run: npx tsx replace-lookup.test.ts
 */
import { strict as assert } from 'node:assert';
import { buildReplaceLookup, type ReplaceLookupDeps } from './replace-lookup.js';
import { gateExplicitSave } from './explicit-gate.js';
import { ConfirmationStore } from './pin-confirm.js';

let n = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); console.log(`ok ${++n} - ${name}`); }
  catch (e) { console.error(`not ok ${++n} - ${name}\n  ${e}`); process.exitCode = 1; }
}

const facts: Record<string, { encryptedBlob: string; isActive: boolean }> = {
  live: { encryptedBlob: '0xlive', isActive: true },
  pinned: { encryptedBlob: 'pinned', isActive: true },
  gone: { encryptedBlob: 'gone', isActive: false },
  digest: { encryptedBlob: 'digest', isActive: true },
  bad: { encryptedBlob: 'bad', isActive: true },
};
const plain: Record<string, string> = { live: 'LIVE', pinned: 'PINNED', digest: 'DIGEST' };
const deps = (over: Partial<ReplaceLookupDeps> = {}): ReplaceLookupDeps => ({
  fetchSubgraphFact: async (id) => facts[id] ?? null,
  decrypt: (hex) => {
    if (!(hex in plain)) throw new Error('cannot decrypt');
    return plain[hex];
  },
  isDigest: (p) => p === 'DIGEST',
  isPinned: (p) => p === 'PINNED',
  ...over,
});
plain['live'] = 'LIVE';

console.log('TAP version 14');
const look = buildReplaceLookup(deps());

await check('active fact → exists, not pinned (0x prefix stripped before decrypt)', async () => {
  assert.deepEqual(await look('live'), { status: 'exists', pinned: false });
});
await check('pinned fact → exists, pinned', async () => {
  assert.deepEqual(await look('pinned'), { status: 'exists', pinned: true });
});
await check('unknown id / another owner (fetch returns null) → missing', async () => {
  assert.deepEqual(await look('nope'), { status: 'missing' });
});
await check('tombstoned fact → inactive', async () => {
  assert.deepEqual(await look('gone'), { status: 'inactive' });
});
await check('digest blob → missing (a digest is not a memory)', async () => {
  assert.deepEqual(await look('digest'), { status: 'missing' });
});
await check('undecryptable blob throws (the gate fails closed)', async () => {
  await assert.rejects(look('bad'));
});
await check('self-hosted: trapdoor hit → exists; no hit → missing', async () => {
  const sh = buildReplaceLookup(deps({ fetchSubgraphFact: undefined, searchSelfHosted: async (id) => (id === 'live' ? 'live' : null) }));
  assert.deepEqual(await sh('live'), { status: 'exists', pinned: false });
  assert.deepEqual(await sh('zzz'), { status: 'missing' });
});
await check('wired through the gate: inactive → the forgotten-or-replaced message; digest → not found', async () => {
  const gateDeps = {
    threshold: 0.85,
    confirmStore: new ConfirmationStore(),
    embed: async () => null,
    loadCandidates: async () => [],
    lookupReplaceTarget: look,
  };
  const r1 = ((await gateExplicitSave(gateDeps, { text: 'x', replaces: 'gone' })) as any).result;
  assert.match(r1.error, /already forgotten or replaced/);
  const r2 = ((await gateExplicitSave(gateDeps, { text: 'x', replaces: 'digest' })) as any).result;
  assert.match(r2.error, /not found/);
});

console.log(`1..${n}`);
