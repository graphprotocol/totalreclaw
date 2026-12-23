/**
 * Nothing written afterwards brings a forgotten fact back (#934), with the
 * real core and a saved list.
 * Run with: npx tsx memory/forget-write-guard.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedForgottenList } from './forget-ledger.js';
import { forgottenRow, guardedStore, sendGuarded, writeGuard } from './forget-write-guard.js';
import { RecentWrites } from '../forget/recent-writes.js';
import { PluginHotCache } from './hot-cache-wrapper.js';
import { maybeInjectDigest } from '../digest/digest-sync.js';
import { buildDigestClaim } from '../extraction/claims-helper.js';
import { pinConfirmations } from './pin-confirm.js';
import type { ExtractedFact } from '../extraction/extractor.js';

const SCUBA = 'User wants to get a scuba diving certification';
const PIZZA = "User's favourite pizza topping is mushroom";
const list = (...texts: string[]) => {
  const l = new SharedForgottenList(mkdtempSync(join(tmpdir(), 'guard-')), `0x${'ab'.repeat(20)}`, Buffer.alloc(32, 1));
  texts.forEach((text, i) => l.add({ id: `f${i}`, text }));
  return l;
};
const fact = (text: string, extra: Record<string, unknown> = {}) =>
  ({ text, type: 'claim', importance: 5, action: 'ADD', ...extra }) as ExtractedFact;

const tests: Array<[string, () => Promise<void> | void]> = [
  ['an automatic write drops the fact, its reason, and cleans a summary', () => {
    const out = writeGuard(list(SCUBA), false).screen([
      fact(SCUBA),
      fact(PIZZA, { reasoning: SCUBA }),
      fact(`Planned a trip budget. ${SCUBA}.`, { type: 'summary' }),
    ]);
    assert.deepEqual(out.map((f) => f.text), [PIZZA, 'Planned a trip budget.']);
    assert.equal(out[0].reasoning, undefined);
  }],
  ['a fact forgotten while the batch is built leaves with its tombstone', () => {
    const l = list();
    const guard = writeGuard(l, false);
    const payloads = ['pizza', 'scuba', 'old-scuba'];
    const kinds = ['fact', 'fact', 'tombstone'];
    const written = [{ id: 'p' }, { id: 's' }];
    guard.queued('p', 0, 1, fact(PIZZA), null, '{}');
    guard.queued('s', 1, 3, fact(SCUBA), null, '{}');
    l.add({ id: 'x', text: SCUBA });
    guard.recheck(payloads, kinds, written);
    assert.deepEqual(payloads, ['pizza']);
    assert.deepEqual(kinds, ['fact']);
    assert.deepEqual(written, [{ id: 'p' }]);
  }],
  ['memory_save asks, and a yes counts only in a later turn', async () => {
    const l = list(SCUBA);
    let saves = 0;
    const store = guardedStore(async () => ({ ok: true, stored: ++saves && 1 }), () => l);
    const first = await store({ text: SCUBA });
    assert.equal(first.action, 'confirmation_required', JSON.stringify(first));
    assert.match(String(first.details?.next_step), /memory_save/);
    const token = String(first.details?.confirm_token);
    const sameTurn = await store({ text: SCUBA, confirmToken: token });
    assert.equal(sameTurn.stored, 0);
    assert.equal(saves, 0);
    pinConfirmations.noteUserTurn();
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try {
      const out = await store({ text: SCUBA, confirmToken: String(sameTurn.details?.confirm_token) });
      assert.equal(out.stored, 1, JSON.stringify(out));
      assert.equal(l.size, 0);
    } finally {
      Date.now = realNow;
    }
  }],
];

tests.push(['a digest compiled before a forget is not injected, and one recompile starts', async () => {
  const core = createRequire(import.meta.url)('@totalreclaw/core');
  const compiledAt = new Date().toISOString();
  const claim = buildDigestClaim({ digestJson: core.buildTemplateDigest('[]', 1776000000n), compiledAt });
  let recompiles = 0;
  const run = (forgottenAt: number) => maybeInjectDigest({
    owner: 'o', authKeyHex: 'a', encryptionKey: Buffer.alloc(32), mode: 'on', nowMs: Date.now(),
    loadDeps: {
      searchSubgraph: async () => [{ id: 'd', encryptedBlob: 'aa', timestamp: '1', isActive: true }],
      decryptFromHex: () => claim,
    },
    probeDeps: { searchSubgraphBroadened: async () => [] },
    recompileFn: () => { recompiles++; },
    forgottenAt,
    logger: { info: () => {}, warn: () => {} },
  });
  const later = Date.now() + 60_000;
  const first = await run(later);
  assert.equal(first.state, 'forgot');
  assert.equal(first.promptText, null);
  await run(later);
  assert.equal(recompiles, 1);
}]);

tests.push(['rows that state a forgotten fact are left out, and an older hot cache goes', () => {
  const hit = forgottenRow(list(SCUBA))!;
  const row = (text: string) => JSON.stringify({ id: 'r', text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
  assert.equal(hit(row(SCUBA)), true);
  assert.equal(hit(row(PIZZA)), false);
  assert.equal(forgottenRow(list()), undefined);
  const path = join(mkdtempSync(join(tmpdir(), 'hot-')), 'cache.enc');
  const cache = new PluginHotCache(path, '11'.repeat(32));
  cache.setHotFacts([{ id: 'a', text: SCUBA, importance: 5 }]);
  cache.flush();
  assert.equal(cache.clearIfOlderThan(0), false);
  assert.equal(cache.clearIfOlderThan(Date.now() + 60_000), true);
  assert.deepEqual(cache.getHotFacts(), []);
}]);

const sendable = (l: SharedForgottenList, exempt = false) => {
  const guard = writeGuard(l, exempt);
  const written = [{ id: 'p', encryptedBlob: 'aa', timestamp: new Date().toISOString(), decayScore: 1 }, { id: 's', encryptedBlob: 'bb', timestamp: new Date().toISOString(), decayScore: 1 }];
  guard.queued('p', 0, 1, fact(PIZZA), null, '{}');
  guard.queued('s', 1, 2, fact(SCUBA), null, '{}');
  return { guard, payloads: ['pizza', 'scuba'], kinds: ['fact', 'fact'], written, owner: '0xowner', cache: new RecentWrites() };
};

tests.push(['rows being sent are listed for a forget until the receipt', async () => {
  const s = sendable(list());
  let during: string[] = [];
  await sendGuarded({ ...s, submit: async (beforeSend) => {
    beforeSend();
    during = s.cache.pendingFor(s.owner).map((r) => r.id);
    return { success: true };
  } });
  assert.deepEqual(during, ['p', 's']);
  assert.deepEqual(s.cache.entriesFor(s.owner).map((r) => r.id), ['p', 's']);
  assert.deepEqual(s.cache.pendingFor(s.owner), []);
}]);

tests.push(['a fact forgotten right before the send is taken out, and the rest is sent', async () => {
  const l = list();
  const s = sendable(l);
  const sent: string[][] = [];
  let first = true;
  await sendGuarded({ ...s, submit: async (beforeSend) => {
    if (first) { first = false; l.add({ id: 'x', text: SCUBA }); }
    beforeSend();
    sent.push([...s.payloads]);
    return { success: true };
  } });
  assert.deepEqual(sent, [['pizza']]);
  assert.deepEqual(s.cache.entriesFor(s.owner).map((r) => r.id), ['p']);
}]);

tests.push(['an explicit save is stopped by a forget made after it started, not before', async () => {
  const before = sendable(list(SCUBA), true);
  await sendGuarded({ ...before, submit: async (go) => { go(); return { success: true }; } });
  assert.deepEqual(before.payloads, ['pizza', 'scuba']);
  const l = list();
  const after = sendable(l, true);
  l.add({ id: 'x', text: SCUBA });
  await sendGuarded({ ...after, submit: async (go) => { go(); return { success: true }; } });
  assert.deepEqual(after.payloads, ['pizza']);
}]);

tests.push(['rows of a send without a receipt, or stored in part, stay listed as unsure', async () => {
  for (const result of [{ success: false, txHash: '' }, { success: false, txHash: '0x1', batchSize: 1 }]) {
    const s = sendable(list());
    await sendGuarded({ ...s, submit: async (go) => { go(); return result; } });
    assert.deepEqual(s.cache.pendingFor(s.owner).map((r) => r.id), ['p', 's']);
  }
}]);

tests.push(['memory_save compares the vector too, and waits for the account first', async () => {
  const l = list();
  l.add({ id: 'a', text: SCUBA, embedding: [1, 0] });
  let ready = false;
  const store = guardedStore(async () => ({ ok: true, stored: 1, action: 'stored' }) as any, () => (ready ? l : null), {
    ensureInit: async () => { ready = true; },
    embed: async () => [1, 0],
  });
  const out = await store({ text: 'Wants scuba certification' } as any);
  assert.equal(out.action, 'confirmation_required');
}]);

let failed = 0;
for (const [name, run] of tests) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 400) : err}`);
  }
}
process.exit(failed ? 1 : 0);
