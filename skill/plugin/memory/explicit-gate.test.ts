// scanner-sim: allow
/**
 * Explicit `memory_save` gate (same-fact judge plan, P3c): already_stored,
 * possible_duplicate (verbatim copy), stored, force, and `replaces`
 * (pinned, unknown, near duplicate of the named fact).
 *
 * Run: npx tsx explicit-gate.test.ts
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { gateExplicitSave, type ExplicitGateDeps, type ReplaceLookup } from './explicit-gate.js';
import { ConfirmationStore, CONFIRM_TOKEN_MIN_AGE_MS } from './pin-confirm.js';
import { buildNativeStore } from './native-store.js';
import type { DecryptedCandidate } from '../extraction/consolidation.js';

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
  return { id, text, embedding, importance: 5, decayScore: 1, createdAt: 0, version: 1, ...over };
}
const EMB = [1, 0, 0];
const CLOSE = [0.99, 0.1, 0];
const FAR = [0, 1, 0];

let clockNow = 1_000_000;
function mkDeps(candidates: DecryptedCandidate[], lookups: Record<string, ReplaceLookup> = {}, over: Partial<ExplicitGateDeps> = {}) {
  const calls = { lookups: [] as string[], loads: 0 };
  const deps: ExplicitGateDeps = {
    threshold: 0.85,
    confirmStore: new ConfirmationStore(() => clockNow),
    embed: async () => ({ embedding: EMB, lshBuckets: [] }),
    loadCandidates: async () => {
      calls.loads++;
      return candidates;
    },
    lookupReplaceTarget: async (id) => {
      calls.lookups.push(id);
      return lookups[id] ?? { status: 'missing' };
    },
    ...over,
  };
  return { deps, calls };
}

console.log('TAP version 14');

await check('exact restatement → already_stored with the approved text; nothing written', async () => {
  const { deps } = mkDeps([cand('old', 'user lives in porto', null)]);
  const o = await gateExplicitSave(deps, { text: 'User lives in Porto' });
  assert.equal(o.kind, 'stop');
  const r = (o as any).result;
  assert.equal(r.ok, true);
  assert.equal(r.stored, 0);
  assert.equal(r.action, 'already_stored');
  assert.equal(r.message, 'This memory is already stored. Nothing was written.');
  assert.equal(r.details.already_stored, true);
  assert.equal(r.details.existing_fact_id, 'old');
});

await check('close match → possible_duplicate with the approved text, the id and the existing text', async () => {
  const { deps } = mkDeps([cand('old', 'user lives in lisbon', CLOSE)]);
  const o = await gateExplicitSave(deps, { text: 'user lives in porto' });
  const r = (o as any).result;
  assert.equal(o.kind, 'stop');
  assert.equal(r.action, 'possible_duplicate');
  assert.equal(
    r.message,
    'A similar memory is already stored: "user lives in lisbon". ' +
      'If the new text corrects or updates it, call memory_save again with replaces="old", then tell the user what you replaced. ' +
      'If it is a separate fact, call again with force=true. ' +
      'If it says the same thing, do nothing.',
  );
  assert.equal(r.details.possible_duplicate, true);
  assert.equal(r.details.existing_text, 'user lives in lisbon');
  assert.equal(r.details.pinned, false);
  assert.equal(typeof r.details.similarity, 'number');
});

await check('close match to a pinned fact → possible_duplicate with the pinned note', async () => {
  const { deps } = mkDeps([cand('pin', 'user lives in lisbon', CLOSE, { pinned: true })]);
  const r = ((await gateExplicitSave(deps, { text: 'user lives in porto' })) as any).result;
  assert.equal(r.action, 'possible_duplicate');
  assert.equal(r.details.pinned, true);
  assert.match(r.message, /The existing memory is pinned and was not changed\.$/);
});

await check('no match → proceed (stored)', async () => {
  const { deps } = mkDeps([cand('old', 'something else', FAR)]);
  assert.deepEqual(await gateExplicitSave(deps, { text: 'user lives in porto' }), { kind: 'proceed', replaceId: undefined });
});

await check('force=true keeps both: a close match proceeds; an exact duplicate is still stopped', async () => {
  const { deps } = mkDeps([cand('old', 'user lives in lisbon', CLOSE)]);
  assert.deepEqual(await gateExplicitSave(deps, { text: 'user lives in porto', force: true }), { kind: 'proceed', replaceId: undefined });
  const { deps: d2 } = mkDeps([cand('old', 'user lives in porto', EMB)]);
  const o = await gateExplicitSave(d2, { text: 'user lives in porto', force: true });
  assert.equal((o as any).result.action, 'already_stored');
});

await check('no embedding → exact match only (a close non-exact candidate proceeds)', async () => {
  const { deps } = mkDeps([cand('old', 'user lives in lisbon', CLOSE)], {}, { embed: async () => null });
  assert.equal((await gateExplicitSave(deps, { text: 'user lives in porto' })).kind, 'proceed');
});

await check('gate failure (candidate load throws) fails open → proceed', async () => {
  const { deps } = mkDeps([], {}, { loadCandidates: async () => { throw new Error('boom'); } });
  assert.equal((await gateExplicitSave(deps, { text: 'x' })).kind, 'proceed');
});

await check('a failed or partial read of the candidates is reported as not checked', async () => {
  const failed = mkDeps([], {}, { loadCandidates: async () => { throw Object.assign(new Error('x'), { name: 'VaultReadError' }); } });
  assert.equal(((await gateExplicitSave(failed.deps, { text: 'x' })) as any).unchecked, true);
  const partial = mkDeps([], {}, { loadCandidates: async (_t, _e, _l, onPartial) => { onPartial?.(); return []; } });
  assert.equal(((await gateExplicitSave(partial.deps, { text: 'x' })) as any).unchecked, true);
});

await check('replaces: unknown id → ok:false, nothing written, no candidate load', async () => {
  const { deps, calls } = mkDeps([]);
  const r = ((await gateExplicitSave(deps, { text: 'x', replaces: 'nope' })) as any).result;
  assert.equal(r.ok, false);
  assert.equal(r.stored, 0);
  assert.match(r.error, /^Memory nope not found; nothing was written\./);
  assert.equal(calls.loads, 0);
});

await check("replaces: another owner's id reads as missing (lookup is owner-scoped) → ok:false", async () => {
  const { deps } = mkDeps([], { theirs: { status: 'missing' } });
  const r = ((await gateExplicitSave(deps, { text: 'x', replaces: 'theirs' })) as any).result;
  assert.equal(r.ok, false);
});

await check('replaces: inactive id → ok:false with the forgotten-or-replaced text', async () => {
  const { deps } = mkDeps([], { gone: { status: 'inactive' } });
  const r = ((await gateExplicitSave(deps, { text: 'x', replaces: 'gone' })) as any).result;
  assert.equal(r.ok, false);
  assert.match(r.error, /already forgotten or replaced/);
});

await check('replaces: lookup failure fails closed (ok:false), never a plain store', async () => {
  const { deps } = mkDeps([], {}, { lookupReplaceTarget: async () => { throw new Error('net'); } });
  const r = ((await gateExplicitSave(deps, { text: 'x', replaces: 'a' })) as any).result;
  assert.equal(r.ok, false);
  assert.match(r.error, /nothing was written/);
});

await check('replaces: a near duplicate of the NAMED fact proceeds (the fact it corrects does not bounce it)', async () => {
  const { deps } = mkDeps([cand('old', 'user lives in lisbon', CLOSE)], { old: { status: 'exists', pinned: false } });
  assert.deepEqual(await gateExplicitSave(deps, { text: 'user lives in porto', replaces: 'old' }), { kind: 'proceed', replaceId: 'old' });
});

await check('replaces: another close fact (not the named one) still stops with possible_duplicate', async () => {
  const { deps } = mkDeps(
    [cand('old', 'user lives in lisbon', FAR), cand('other', 'user lives in porto area', CLOSE)],
    { old: { status: 'exists', pinned: false } },
  );
  const o = await gateExplicitSave(deps, { text: 'user lives in porto', replaces: 'old' });
  assert.equal((o as any).result.action, 'possible_duplicate');
  assert.equal((o as any).result.details.existing_fact_id, 'other');
});

await check('replaces: pinned → confirmation_required with the MCP text; then a valid token proceeds', async () => {
  const { deps } = mkDeps([], { pin: { status: 'exists', pinned: true } });
  const o1 = await gateExplicitSave(deps, { text: 'x', replaces: 'pin' });
  const r1 = (o1 as any).result;
  assert.equal(o1.kind, 'stop');
  assert.equal(r1.action, 'confirmation_required');
  assert.equal(r1.message, 'This memory was not stored yet. This memory is pinned. Replace it anyway?');
  assert.equal(r1.details.replaces, 'pin');
  assert.equal(r1.details.confirmation_required, 'pinned_replace');
  const token = r1.details.confirm_token as string;
  assert.ok(token);
  // too soon
  const soon = await gateExplicitSave(deps, { text: 'x', replaces: 'pin', confirmToken: token });
  assert.equal((soon as any).result.action, 'confirmation_required');
  // after the minimum age, with the same arguments
  clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
  deps.confirmStore!.noteUserTurn();
  const { deps: d2 } = mkDeps([], { pin: { status: 'exists', pinned: true } }, { confirmStore: deps.confirmStore });
  const token2 = ((await gateExplicitSave(d2, { text: 'x', replaces: 'pin' })) as any).result.details.confirm_token as string;
  clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
  d2.confirmStore!.noteUserTurn();
  assert.deepEqual(await gateExplicitSave(d2, { text: 'x', replaces: 'pin', confirmToken: token2 }), { kind: 'proceed', replaceId: 'pin', pinned: true });
  // single use
  assert.equal((await gateExplicitSave(d2, { text: 'x', replaces: 'pin', confirmToken: token2 })).kind, 'stop');
});

await check('replaces: pinned → the token counts only after a new message of the one who was asked', async () => {
  const store = new ConfirmationStore(() => clockNow);
  store.noteUserTurn('a');
  const { deps } = mkDeps([], { pin: { status: 'exists', pinned: true } }, { confirmStore: store });
  const ask = async (confirmToken?: string) =>
    (await gateExplicitSave(deps, { text: 'x', replaces: 'pin', confirmToken })) as any;
  const token = (await ask()).result.details.confirm_token as string;
  clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
  assert.equal((await ask(token)).result.action, 'confirmation_required');
  store.noteUserTurn('b');
  assert.equal((await ask(token)).result.action, 'confirmation_required');
  store.noteUserTurn('a');
  assert.deepEqual(await ask(token), { kind: 'proceed', replaceId: 'pin', pinned: true });
});

await check('replaces: the question stays with the sender of the call, also when another writes during the lookup', async () => {
  const store = new ConfirmationStore(() => clockNow);
  store.noteUserTurn('a');
  const { deps } = mkDeps([], {}, {
    confirmStore: store,
    lookupReplaceTarget: async () => { store.noteUserTurn('b'); return { status: 'exists', pinned: true }; },
  });
  const o = (await gateExplicitSave(deps, { text: 'x', replaces: 'pin' })) as any;
  assert.equal(store.speakerOf(o.result.details.confirm_token), 'a');
});

await check('replaces: a token issued for text A is refused for text B (bound to id and text)', async () => {
  const store = new ConfirmationStore(() => clockNow);
  const { deps } = mkDeps([], { a: { status: 'exists', pinned: true } }, { confirmStore: store });
  const tokenA = ((await gateExplicitSave(deps, { text: 'text A', replaces: 'a' })) as any).result.details.confirm_token as string;
  clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
  store.noteUserTurn();
  const b = await gateExplicitSave(deps, { text: 'text B', replaces: 'a', confirmToken: tokenA });
  assert.equal(b.kind, 'stop');
  assert.equal((b as any).result.action, 'confirmation_required');
  // the refused redeem did not consume it; with the same text it works
  assert.deepEqual(await gateExplicitSave(deps, { text: 'text A', replaces: 'a', confirmToken: tokenA }), { kind: 'proceed', replaceId: 'a', pinned: true });
});

await check('replaces: a token issued for another fact is refused', async () => {
  const store = new ConfirmationStore(() => clockNow);
  const { deps } = mkDeps([], { a: { status: 'exists', pinned: true }, b: { status: 'exists', pinned: true } }, { confirmStore: store });
  const tokenA = ((await gateExplicitSave(deps, { text: 'x', replaces: 'a' })) as any).result.details.confirm_token as string;
  clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
  const o = await gateExplicitSave(deps, { text: 'x', replaces: 'b', confirmToken: tokenA });
  assert.equal(o.kind, 'stop');
  assert.equal((o as any).result.action, 'confirmation_required');
});

// ── wired through the store closure ─────────────────────────────────────────
function storeCtx(deps: ExplicitGateDeps, sink: { facts: any[]; opts: any[]; ret: number }) {
  return {
    ensureInit: async () => {},
    isPaired: () => true,
    storeFacts: async (facts: any[], opts?: any) => {
      sink.facts.push(...facts);
      sink.opts.push(opts);
      return sink.ret;
    },
    gate: (input: any) => gateExplicitSave(deps, input),
  };
}

await check('store closure: stored → action stored, sink called with skipStoreGate and an ADD', async () => {
  const sink = { facts: [] as any[], opts: [] as any[], ret: 1 };
  const { deps } = mkDeps([]);
  const r = await buildNativeStore(storeCtx(deps, sink))({ text: 'user lives in porto' });
  assert.deepEqual(r, { ok: true, stored: 1, action: 'stored' });
  assert.equal(sink.facts[0].action, 'ADD');
  assert.deepEqual(sink.opts[0], { skipStoreGate: true });
});

await check('store closure: a gate stop never reaches the sink', async () => {
  const sink = { facts: [] as any[], opts: [] as any[], ret: 1 };
  const { deps } = mkDeps([cand('old', 'user lives in lisbon', CLOSE)]);
  const r = await buildNativeStore(storeCtx(deps, sink))({ text: 'user lives in porto' });
  assert.equal(r.action, 'possible_duplicate');
  assert.equal(r.stored, 0);
  assert.equal(sink.facts.length, 0);
});

await check('store closure: replaces → sink gets UPDATE with existingFactId; result replaced + replaced_fact_id', async () => {
  const sink = { facts: [] as any[], opts: [] as any[], ret: 1 };
  const { deps } = mkDeps([cand('old', 'user lives in lisbon', CLOSE)], { old: { status: 'exists', pinned: false } });
  const r = await buildNativeStore(storeCtx(deps, sink))({ text: 'user lives in porto', replaces: 'old' });
  assert.deepEqual(r, { ok: true, stored: 1, action: 'replaced', details: { replaced_fact_id: 'old' } });
  assert.equal(sink.facts[0].action, 'UPDATE');
  assert.equal(sink.facts[0].existingFactId, 'old');
});

await check('store closure: replaces but the sink dropped the write (stored 0) → skipped, never "replaced"', async () => {
  const sink = { facts: [] as any[], opts: [] as any[], ret: 0 };
  const { deps } = mkDeps([], { old: { status: 'exists', pinned: false } });
  const r = await buildNativeStore(storeCtx(deps, sink))({ text: 'user lives in porto', replaces: 'old' });
  assert.deepEqual(r, { ok: true, stored: 0, action: 'skipped' });
});

await check('store closure: unknown replaces → ok:false and the sink is not called', async () => {
  const sink = { facts: [] as any[], opts: [] as any[], ret: 1 };
  const { deps } = mkDeps([]);
  const r = await buildNativeStore(storeCtx(deps, sink))({ text: 'x', replaces: 'nope' });
  assert.equal(r.ok, false);
  assert.equal(sink.facts.length, 0);
});

await check('store closure without a gate: replaces is refused, plain store unchanged', async () => {
  const noGate = { ensureInit: async () => {}, isPaired: () => true, storeFacts: async () => 1 };
  const r1 = await buildNativeStore(noGate)({ text: 'x' });
  assert.deepEqual(r1, { ok: true, stored: 1 });
  const r2 = await buildNativeStore(noGate)({ text: 'x', replaces: 'a' });
  assert.equal(r2.ok, false);
});

// Shared with the MCP server: tests/parity/fixtures/replace-pinned-v1.json.
const SHARED = JSON.parse(readFileSync(new URL('../../../tests/parity/fixtures/replace-pinned-v1.json', import.meta.url), 'utf8'));
for (const c of SHARED.cases) {
  await check(`shared: ${c.name}`, async () => {
    const store = new ConfirmationStore(() => clockNow);
    const { deps } = mkDeps(
      [cand('old', 'User lives in Lisbon', [1, 0.05, 0]), ...c.others.map((o: any) => cand(o.id, o.text, o.embedding, { pinned: o.pinned }))],
      { old: { status: 'exists', pinned: c.oldPinned } },
      { confirmStore: store, threshold: SHARED.threshold, embed: async () => ({ embedding: SHARED.embedding, lshBuckets: [] }) },
    );
    const call = async (confirmToken?: string) =>
      (await gateExplicitSave(deps, { text: SHARED.text, replaces: 'old', confirmToken })) as any;
    let out = await call();
    if (c.oldPinned) {
      assert.equal(out.result.action, 'confirmation_required');
      clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
      store.noteUserTurn();
      out = await call(out.result.details.confirm_token);
    }
    if (c.expect.action === 'store') {
      assert.deepEqual(out, { kind: 'proceed', replaceId: 'old', ...(c.expect.pinned ? { pinned: true } : {}) });
    } else {
      assert.equal(out.result.action, c.expect.action);
      assert.equal(out.result.details.existing_fact_id, c.expect.existing);
    }
  });
}

await check('a confirmed replacement of a pinned fact is stored pinned, and the answer says so', async () => {
  let asked: any;
  const out = await buildNativeStore({
    ensureInit: async () => {},
    isPaired: () => true,
    storeFacts: async (_facts, opts) => { asked = opts; return 1; },
    gate: async () => ({ kind: 'proceed', replaceId: 'old', pinned: true }),
  })({ text: 'User lives in Porto', replaces: 'old' });
  assert.deepEqual(asked, { skipStoreGate: true, pinned: true });
  assert.deepEqual(out, { ok: true, stored: 1, action: 'replaced', details: { replaced_fact_id: 'old', pinned: true } });
  const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(index, /pinStatus: opts\?\.pinned \? 'pinned' : undefined,/);
});

await check('a lost removal: the answer says so, and a second yes removes the old one', async () => {
  const gate = (others: DecryptedCandidate[]) => {
    const store = new ConfirmationStore(() => clockNow);
    const { deps } = mkDeps(others, { old: { status: 'exists', pinned: true } }, { confirmStore: store });
    return { store, gate: (i: any) => gateExplicitSave(deps, i) };
  };
  const call = async (g: ReturnType<typeof gate>, storeFacts: any) => {
    const save = buildNativeStore({ ensureInit: async () => {}, isPaired: () => true, storeFacts, gate: g.gate });
    const input = { text: 'User lives in Porto', replaces: 'old' };
    const asked = (await save(input)) as any;
    clockNow += CONFIRM_TOKEN_MIN_AGE_MS + 1;
    g.store.noteUserTurn();
    return save({ ...input, confirmToken: asked.details.confirm_token });
  };

  const lost = await call(gate([]), async () => { throw Object.assign(new Error('partly failed'), { oldRemains: true }); });
  assert.equal(lost.ok, true);
  assert.equal(lost.stored, 1);
  assert.match(lost.message!, /stored and pinned, but the old memory old was not removed/);

  let asked: any;
  const again = await call(
    gate([cand('new', 'User lives in Porto', [1, 0, 0], { pinned: true })]),
    async (facts: unknown[], opts: unknown) => { asked = [facts, opts]; return 0; },
  );
  assert.deepEqual(asked, [[], { skipStoreGate: true, removeOnly: 'old' }]);
  assert.equal(again.action, 'replaced');
  assert.deepEqual(again.details, { replaced_fact_id: 'old' });
});

console.log(`1..${passed + failed}`);
console.log(`# pass ${passed}`);
console.log(`# fail ${failed}`);
