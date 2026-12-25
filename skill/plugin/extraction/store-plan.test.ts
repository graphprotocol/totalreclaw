// scanner-sim: allow
/**
 * Sink write plan (same-fact judge plan, P3b without the judge call):
 * every outcome of `planFactWrite`, the replacement/tombstone resolution,
 * pinned candidates, and the subgraph stored-count accounting.
 *
 * Run: npx tsx store-plan.test.ts
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { planFactWrite, resolveReplacements, withoutKeptTargets, type PlanDeps, type FactPlan } from './store-plan.js';
import { decideStoreTime, countStoredFacts, blobIsPinned } from './write-gate.js';
import type { DecryptedCandidate } from './consolidation.js';
import type { ExtractedFact } from './extractor.js';

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`ok ${passed + failed + 1} - ${name}`);
    passed++;
  } catch (e) {
    console.error(`not ok ${passed + failed + 1} - ${name}\n  ${e}`);
    failed++;
    process.exitCode = 1;
  }
}

function cand(id: string, text: string, embedding: number[] | null, over: Partial<DecryptedCandidate> = {}): DecryptedCandidate {
  return { id, text, embedding, importance: 5, decayScore: 1, createdAt: 0, version: 1, source: 'user-inferred', ...over };
}
function fact(over: Partial<ExtractedFact> = {}): ExtractedFact {
  return { text: 'user lives in porto', type: 'claim', importance: 8, action: 'ADD', confidence: 1, source: 'user-inferred', ...over } as ExtractedFact;
}
function deps(candidates: DecryptedCandidate[] | Error, over: Partial<PlanDeps> = {}): PlanDeps & { loads: number } {
  const d = {
    loads: 0,
    threshold: 0.85,
    gateEnabled: true,
    loadCandidates: async () => {
      d.loads++;
      if (candidates instanceof Error) throw candidates;
      return candidates;
    },
    ...over,
  };
  return d as PlanDeps & { loads: number };
}
const EMB = [1, 0, 0];
const CLOSE = [0.99, 0.1, 0];
const FAR = [0, 1, 0];

console.log('TAP version 14');

// ── decideStoreTime / auto mode ─────────────────────────────────────────────
await check('auto: close non-pinned candidate → skip, even when the new importance is higher', async () => {
  const d = await decideStoreTime({ text: 'user lives in porto', embedding: EMB, threshold: 0.85, candidates: [cand('old', 'user lives in lisbon', CLOSE, { importance: 2 })] });
  assert.equal(d.action, 'skip');
  assert.equal(d.match?.id, 'old');
});
await check('auto: never returns supersede (importance no longer decides a replace)', async () => {
  for (const imp of [1, 5, 10]) {
    const d = await decideStoreTime({ text: 'new text here', embedding: EMB, threshold: 0.85, candidates: [cand('old', 'old text there', CLOSE, { importance: imp })] });
    assert.notEqual(d.action, 'supersede');
  }
});
await check('auto: far candidate → store', async () => {
  const d = await decideStoreTime({ text: 'x y z', embedding: EMB, threshold: 0.85, candidates: [cand('old', 'a b c', FAR)] });
  assert.equal(d.action, 'store');
});
await check('auto: exact normalized text match → skip without an embedding', async () => {
  const d = await decideStoreTime({ text: 'User Lives in Porto', embedding: null, threshold: 0.85, candidates: [cand('old', 'user lives in porto', null)] });
  assert.equal(d.action, 'skip');
});
await check('auto: a pinned candidate is ignored by the cosine rule → store, never supersede', async () => {
  const d = await decideStoreTime({ text: 'user lives in porto', embedding: EMB, threshold: 0.85, candidates: [cand('pin', 'user lives in lisbon', CLOSE, { pinned: true })] });
  assert.equal(d.action, 'store');
});

// ── planFactWrite outcomes ──────────────────────────────────────────────────
await check('ADD with a near duplicate → skip (near_duplicate) with the match id', async () => {
  const p = await planFactWrite(fact(), EMB, deps([cand('old', 'user lives in lisbon', CLOSE)]));
  assert.equal(p.kind, 'skip');
  assert.equal((p as any).reason, 'near_duplicate');
  assert.equal((p as any).matchId, 'old');
});
await check('ADD with no match → store, no replacement', async () => {
  const p = await planFactWrite(fact(), EMB, deps([cand('old', 'x', FAR)]));
  assert.deepEqual(p, { kind: 'store' });
});
await check('ADD whose only close candidate is pinned → store (pinned fact is never superseded)', async () => {
  const p = await planFactWrite(fact(), EMB, deps([cand('pin', 'user lives in lisbon', CLOSE, { pinned: true, importance: 1 })]));
  assert.deepEqual(p, { kind: 'store' });
});
await check('ADD with no embedding: other words are stored', async () => {
  const p = await planFactWrite(fact(), null, deps([cand('old', 'user lives in lisbon', CLOSE)]));
  assert.deepEqual(p, { kind: 'store' });
});
await check('ADD with no embedding: the same text is skipped', async () => {
  const p = await planFactWrite(fact(), null, deps([cand('old', 'user lives in porto', null)]));
  assert.equal(p.kind, 'skip');
});
await check('gate disabled / skipGate → store, no vault read', async () => {
  const d1 = deps([cand('old', 'user lives in lisbon', CLOSE)], { gateEnabled: false });
  assert.deepEqual(await planFactWrite(fact(), EMB, d1), { kind: 'store' });
  const d2 = deps([cand('old', 'user lives in lisbon', CLOSE)], { skipGate: true });
  assert.deepEqual(await planFactWrite(fact(), EMB, d2), { kind: 'store' });
  assert.equal(d1.loads + d2.loads, 0);
});
await check('candidate load failure fails open → store', async () => {
  const p = await planFactWrite(fact(), EMB, deps(new Error('subgraph down')));
  assert.deepEqual(p, { kind: 'store' });
});
await check('NOOP → skip (noop)', async () => {
  const p = await planFactWrite(fact({ action: 'NOOP' }), EMB, deps([]));
  assert.deepEqual(p, { kind: 'skip', reason: 'noop' });
});
await check('DELETE without an id → skip, not stored', async () => {
  const p = await planFactWrite(fact({ action: 'DELETE' }), EMB, deps([cand('old', 'user lives in porto', CLOSE)]));
  assert.deepEqual(p, { kind: 'skip', reason: 'delete_without_id' });
});
await check('DELETE with an id → delete that id', async () => {
  const p = await planFactWrite(fact({ action: 'DELETE', existingFactId: 'old' }), EMB, deps([cand('old', 'x', FAR)]));
  assert.deepEqual(p, { kind: 'delete', targetId: 'old' });
});
await check('DELETE of a visible pinned fact → skip (pinned_target)', async () => {
  const p = await planFactWrite(fact({ action: 'DELETE', existingFactId: 'pin' }), EMB, deps([cand('pin', 'x', FAR, { pinned: true })]));
  assert.equal(p.kind, 'skip');
  assert.equal((p as any).reason, 'pinned_target');
});
await check('UPDATE with an id skips the near-duplicate gate (even with a close candidate)', async () => {
  const d = deps([cand('other', 'user lives in lisbon', CLOSE), cand('old', 'user lived somewhere', FAR)]);
  const p = await planFactWrite(fact({ action: 'UPDATE', existingFactId: 'old' }), EMB, d);
  assert.deepEqual(p, { kind: 'store', replaceId: 'old', replaceSource: 'update' });
});
await check('UPDATE of a visible pinned fact → not replaced, planned as ADD', async () => {
  const p = await planFactWrite(fact({ action: 'UPDATE', existingFactId: 'pin' }), EMB, deps([cand('pin', 'user lives in lisbon', FAR, { pinned: true })]));
  assert.deepEqual(p, { kind: 'store' });
});
await check('UPDATE without an id behaves as ADD (gate runs)', async () => {
  const p = await planFactWrite(fact({ action: 'UPDATE' }), EMB, deps([cand('old', 'user lives in lisbon', CLOSE)]));
  assert.equal(p.kind, 'skip');
});
await check('skipGate (explicit memory_save) trusts the caller on a pinned target', async () => {
  const p = await planFactWrite(fact({ action: 'UPDATE', existingFactId: 'pin' }), EMB, deps([cand('pin', 'x', FAR, { pinned: true })], { skipGate: true }));
  assert.deepEqual(p, { kind: 'store', replaceId: 'pin', replaceSource: 'update' });
});

// ── tombstone resolution ────────────────────────────────────────────────────
const upd: Extract<FactPlan, { kind: 'store' }> = { kind: 'store', replaceId: 'old', replaceSource: 'update' };
await check('UPDATE-with-id + resolver skip_new → dropped, NO tombstone: the old fact stays active', () => {
  const r = resolveReplacements(upd, [{ action: 'skip_new', existingFactId: 'winner' }]);
  assert.equal(r.dropped, true);
  assert.deepEqual(r.tombstones, []);
});
await check('resolver supersede_existing then skip_new → no tombstones at all (was: earlier one stayed queued)', () => {
  const r = resolveReplacements({ kind: 'store' }, [
    { action: 'supersede_existing', existingFactId: 'a' },
    { action: 'skip_new', existingFactId: 'b' },
  ]);
  assert.equal(r.dropped, true);
  assert.deepEqual(r.tombstones, []);
});
await check('plan replaceId + resolver supersede of the SAME id → tombstoned once', () => {
  const r = resolveReplacements(upd, [{ action: 'supersede_existing', existingFactId: 'old' }, { action: 'supersede_existing', existingFactId: 'x' }]);
  assert.equal(r.dropped, false);
  assert.deepEqual(r.tombstones, ['old', 'x']);
});
await check('ids already tombstoned earlier in the batch are not queued again', () => {
  const r = resolveReplacements(upd, [], new Set(['old']));
  assert.deepEqual(r.tombstones, []);
});
await check('no replacement, no contradiction → nothing to tombstone', () => {
  const r = resolveReplacements({ kind: 'store' }, [{ action: 'no_contradiction' }]);
  assert.deepEqual(r, { dropped: false, tombstones: [] });
});

await check('explicit replaces is not vetoed by a resolver skip_new on the named id; auto UPDATE still is', () => {
  const skipNamed = [{ action: 'skip_new', existingFactId: 'old' }];
  const explicit = resolveReplacements(upd, skipNamed, new Set(), { explicitReplace: true });
  assert.deepEqual(explicit, { dropped: false, tombstones: ['old'] });
  assert.equal(resolveReplacements(upd, skipNamed).dropped, true);
  // a skip_new about a DIFFERENT fact still drops the write
  const other = resolveReplacements(upd, [{ action: 'skip_new', existingFactId: 'someone-else' }], new Set(), { explicitReplace: true });
  assert.equal(other.dropped, true);
  // the resolver's own supersede of the named id is not double-queued
  const both = resolveReplacements(upd, [{ action: 'supersede_existing', existingFactId: 'old' }], new Set(), { explicitReplace: true });
  assert.deepEqual(both.tombstones, ['old']);
});

// ── stored count in subgraph mode ───────────────────────────────────────────
await check('countStoredFacts: batch of 1 fact + 2 tombstones reports 1 stored, not 3', () => {
  assert.equal(countStoredFacts({ success: true, batchSize: 3, factPayloads: 1, tombstonePayloads: 2 }), 1);
});
await check('countStoredFacts: tombstone-only batch reports 0', () => {
  assert.equal(countStoredFacts({ success: true, batchSize: 1, factPayloads: 0, tombstonePayloads: 1 }), 0);
});
await check('countStoredFacts: partial failure is a lower bound, never over-reports', () => {
  assert.equal(countStoredFacts({ success: false, batchSize: 3, factPayloads: 2, tombstonePayloads: 2 }), 1);
  assert.equal(countStoredFacts({ success: false, batchSize: 1, factPayloads: 2, tombstonePayloads: 2 }), 0);
  assert.equal(countStoredFacts({ success: false, batchSize: 99, factPayloads: 2, tombstonePayloads: 0 }), 2);
});

// ── pin state ───────────────────────────────────────────────────────────────
await check('blobIsPinned: v1 pin_status, v0 st, unpinned, junk', () => {
  assert.equal(blobIsPinned(JSON.stringify({ pin_status: 'pinned' })), true);
  assert.equal(blobIsPinned(JSON.stringify({ st: 'p', t: 'x', c: 'fact' })), true);
  assert.equal(blobIsPinned(JSON.stringify({ pin_status: 'unpinned', text: 'x' })), false);
  assert.equal(blobIsPinned('not json'), false);
});

// ── what the user said is not replaced by a note ───────────────────────────
const PICNIC = 'The family picnic is on the first Sunday of May';
const NOTE = 'The next family picnic falls on May 2, 2027';
const said = () => cand('old', PICNIC, CLOSE, { source: 'user' });
const judge = {
  enabled: () => true,
  judgePairs: async () => ['SUPERSET'],
  stats: { judged: 0, superseded: 0, fallback: 0 },
  log: () => {},
};

await check('picnic: the judge says replace, the inferred note is stored next to what the user said', async () => {
  const p = await planFactWrite(fact({ text: NOTE }), EMB, deps([cand('old', PICNIC, [0.8, 0.6, 0], { source: 'user' })], { judge }));
  assert.deepEqual(p, { kind: 'store' });
});

await check('picnic: an inferred UPDATE of it becomes an ADD, and is not dropped as its near duplicate', async () => {
  const p = await planFactWrite(fact({ text: NOTE, action: 'UPDATE', existingFactId: 'old' }), EMB, deps([said()]));
  assert.deepEqual(p, { kind: 'store' });
});

await check('picnic: an exact copy of the kept fact is still skipped', async () => {
  const p = await planFactWrite(fact({ text: PICNIC, action: 'UPDATE', existingFactId: 'old' }), EMB, deps([said()]));
  assert.equal(p.kind, 'skip');
});

await check('an inferred or assistant DELETE of what the user said is dropped', async () => {
  for (const source of ['user-inferred', 'assistant'] as const) {
    const p = await planFactWrite(fact({ source, action: 'DELETE', existingFactId: 'old' }), EMB, deps([said()]));
    assert.deepEqual(p, { kind: 'skip', reason: 'kept_target', matchId: 'old' });
  }
});

await check('the user\'s own UPDATE and DELETE still work', async () => {
  const update = await planFactWrite(fact({ source: 'user', action: 'UPDATE', existingFactId: 'old' }), EMB, deps([said()]));
  assert.deepEqual(update, { kind: 'store', replaceId: 'old', replaceSource: 'update' });
  const del = await planFactWrite(fact({ source: 'user', action: 'DELETE', existingFactId: 'old' }), EMB, deps([said()]));
  assert.deepEqual(del, { kind: 'delete', targetId: 'old' });
});

await check('a target outside the candidates is read once; its source decides', async () => {
  let reads = 0;
  const lookup = (source: string) => async () => { reads++; return { pinned: false, text: PICNIC, source }; };
  const f = () => fact({ action: 'DELETE', existingFactId: 'far' });
  assert.equal((await planFactWrite(f(), EMB, deps([], { lookupTargetPin: lookup('user') }))).kind, 'skip');
  assert.equal((await planFactWrite(f(), EMB, deps([], { lookupTargetPin: lookup('user-inferred') }))).kind, 'delete');
  assert.equal(reads, 2);
});

await check('an explicit memory_save replace is not held back', async () => {
  const p = await planFactWrite(fact({ action: 'UPDATE', existingFactId: 'old' }), EMB, deps([said()], { skipGate: true }));
  assert.deepEqual(p, { kind: 'store', replaceId: 'old', replaceSource: 'update' });
});

await check('the contradiction resolver may not replace what the user said with a note', async () => {
  const decisions = [{ action: 'supersede_existing', existingFactId: 'old' }, { action: 'skip_new', existingFactId: 'other' }];
  assert.deepEqual(await withoutKeptTargets(fact(), decisions, deps([said()])), [decisions[1]]);
  assert.deepEqual(await withoutKeptTargets(fact({ source: 'user' }), decisions, deps([said()])), decisions);
  assert.deepEqual(await withoutKeptTargets(fact(), decisions, deps([said()], { skipGate: true })), decisions);
});

await check('a kept target judged SUPERSET does not drop the new note; SAME does', async () => {
  const run = (relation: string) =>
    planFactWrite(fact({ text: 'short', action: 'UPDATE', existingFactId: 'old' }), EMB,
      deps([said()], { judge: { ...judge, judgePairs: async () => [relation] } }));
  assert.deepEqual(await run('SUPERSET'), { kind: 'store' });
  assert.equal((await run('SAME')).kind, 'skip');
});

await check('second round: what was said is kept, then the older note is replaced', async () => {
  const note = cand('note', PICNIC, [0.8, 0.6, 0]);
  let rounds = 0;
  const p = await planFactWrite(fact({ text: NOTE }), EMB, deps([said(), note], {
    judge: { ...judge, judgePairs: async (_t: string, pairs: unknown[]) => { rounds++; return pairs.map(() => 'UPDATE'); } },
  }));
  assert.equal(rounds, 2);
  assert.equal(p.kind === 'store' && p.replaceId, 'note');
});

await check('the resolver never replaces a pinned memory', async () => {
  const decisions = [{ action: 'supersede_existing', existingFactId: 'pin' }];
  assert.deepEqual(await withoutKeptTargets(fact({ source: 'user' }), decisions, deps([cand('pin', 'x', FAR, { pinned: true })])), []);
});

// ── wiring: index.ts uses the plan, not the old importance rule ─────────────
await check('index.ts wiring: sink uses planFactWrite + countStoredFacts; no shouldSupersede / batchSize count', () => {
  const src = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(src, /planFactWrite\(/);
  assert.match(src, /resolveReplacements\(/);
  assert.match(src, /countStoredFacts\(/);
  assert.doesNotMatch(src, /shouldSupersede\(/);
  assert.doesNotMatch(src, /searchForNearDuplicates/);
  assert.doesNotMatch(src, /stored \+= submitResult\.batchSize/);
});

console.log(`1..${passed + failed}`);
console.log(`# pass ${passed}`);
console.log(`# fail ${failed}`);
