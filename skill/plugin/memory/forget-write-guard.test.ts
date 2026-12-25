/**
 * Nothing written afterwards brings a forgotten fact back (#934), with the
 * real core and a saved list.
 * Run with: npx tsx memory/forget-write-guard.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedForgottenList } from '../forget/ledger.js';
import { digestStop, forgottenRows, guardedStore, hiddenRows, sendGuarded, writeGuard } from './forget-write-guard.js';
import { groupAndStoreAdaptive } from '../subgraph/batch-sizing.js';
import { RecentWrites, TOMBSTONE_BLOB_HEX } from '../forget/recent-writes.js';
import { maybeInjectDigest, recompileDigest } from '../digest/digest-sync.js';
import { buildDigestClaim } from '../extraction/claims-helper.js';
import { pinConfirmations } from './pin-confirm.js';
import type { ExtractedFact } from '../extraction/extractor.js';

const SCUBA = 'User wants to get a scuba diving certification';
const PIZZA = "User's favourite pizza topping is mushroom";
const list = (...texts: string[]) => {
  const l = new SharedForgottenList(mkdtempSync(join(tmpdir(), 'guard-')), `0x${'ab'.repeat(20)}`, Buffer.alloc(32, 1), () => createRequire(import.meta.url)('@totalreclaw/core'));
  texts.forEach((text, i) => l.add({ id: `f${i}`, text }));
  return l;
};
const fact = (text: string, extra: Record<string, unknown> = {}) =>
  ({ text, type: 'claim', importance: 5, action: 'ADD', ...extra }) as ExtractedFact;

const tests: Array<[string, () => Promise<void> | void]> = [
  ['an automatic write drops the fact, its reason, and cleans a summary', () => {
    const out = writeGuard(list(SCUBA)).screen([
      fact(SCUBA),
      fact(PIZZA, { reasoning: SCUBA }),
      fact(`Planned a trip budget. ${SCUBA}.`, { type: 'summary' }),
    ]);
    assert.deepEqual(out.map((f) => f.text), [PIZZA, 'Planned a trip budget.']);
    assert.equal(out[0].reasoning, undefined);
  }],
  ['a fact forgotten while the batch is built leaves with its tombstone', () => {
    const l = list();
    const guard = writeGuard(l);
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
    assert.doesNotMatch(String(first.details?.next_step), /totalreclaw_/);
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
  // The recompile failed: the next session start tries again.
  await recompileDigest({
    mode: 'template', previousClaimId: null, nowUnixSeconds: 1_760_000_000,
    logger: { info: () => {}, warn: () => {} },
    deps: {
      fetchAllActiveClaimsFn: async () => { throw new Error('down'); },
      llmFn: null, storeDigestClaim: async () => {}, tombstoneDigest: async () => {},
    },
  });
  await run(later);
  assert.equal(recompiles, 2);
}]);

tests.push(['rows that state a forgotten fact are left out', () => {
  const hits = forgottenRows(list(SCUBA))!;
  const row = (text: string) => JSON.stringify({ id: 'r', text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
  // 450 rows: more than one core call of 200.
  const rows = Array.from({ length: 450 }, (_, i) => row(i % 201 === 0 ? SCUBA : PIZZA));
  assert.deepEqual([...hits(rows)], [0, 201, 402]);
  assert.equal(forgottenRows(list()), undefined);
}]);

const sendable = (l: SharedForgottenList, asked: string[] = []) => {
  const guard = writeGuard(l, asked);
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
  const before = sendable(list(SCUBA), ['f0']);
  await sendGuarded({ ...before, submit: async (go) => { go(); return { success: true }; } });
  assert.deepEqual(before.payloads, ['pizza', 'scuba']);
  const l = list();
  const after = sendable(l, []);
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

tests.push(['a forget between the question and the write counts for an explicit save', async () => {
  const l = list('Something else entirely about taxes');
  let sent: string[] = [];
  const store = guardedStore(async (input) => {
    l.add({ id: 'late', text: SCUBA }); // during the duplicate search
    const s = sendable(l, input.askedIds);
    await sendGuarded({ ...s, submit: async (go) => { go(); sent = [...s.payloads]; return { success: true }; } });
    return { ok: true, stored: 1, action: 'stored' };
  }, () => l);
  await store({ text: SCUBA });
  assert.deepEqual(sent, ['pizza']);
}]);

tests.push(['a forget between two UserOps does not lose the other facts', async () => {
  const l = list();
  const guard = writeGuard(l);
  const ids = ['a', 'b', 'c', 'd'];
  const payloads = ids.map((id) => `payload-${id}`);
  const kinds = ids.map(() => 'fact');
  const written = ids.map((id) => ({ id, encryptedBlob: 'aa', timestamp: new Date().toISOString(), decayScore: 1 }));
  ids.forEach((id, i) => guard.queued(id, i, i + 1, fact(id === 'c' ? SCUBA : `User likes the letter ${id}`), null, '{}'));
  const cache = new RecentWrites();
  const landed: string[] = [];
  const result = await sendGuarded({ guard, cache, owner: 'o', payloads, kinds, written, submit: async (beforeSend) => {
    const stored: string[] = [];
    const { results, errors } = await groupAndStoreAdaptive(payloads, async (group: string[]) => {
      beforeSend();
      landed.push(...group);
      stored.push(...group);
      if (landed.length === 1) l.add({ id: 'x', text: SCUBA });
      return group.length;
    }, 1, 1e9, () => 1);
    return { success: errors.length === 0, batchSize: results.reduce((n, r) => n + r, 0), txHash: '0x1', errors, groupResults: [], stored };
  } });
  assert.deepEqual(landed, ['payload-a', 'payload-b', 'payload-d']);
  assert.equal(result?.success, true);
  assert.equal(result?.batchSize, 3);
  assert.deepEqual(cache.entriesFor('o').map((r) => r.id), ['a', 'b', 'd']);
  assert.deepEqual(cache.pendingFor('o'), []);
  assert.deepEqual(payloads, ['payload-a', 'payload-b', 'payload-d']);
}]);

tests.push(['after another error, the unsent rest is not sent again: a row could be stored twice', async () => {
  const l = list();
  const s = sendable(l);
  // A third row, not forgotten: the unsent rest.
  s.guard.queued('o', 2, 3, fact('User likes green tea'), null, '{}');
  s.payloads.push('tea');
  s.kinds.push('fact');
  s.written.push({ ...s.written[0], id: 'o' });
  let calls = 0;
  await sendGuarded({ ...s, submit: async (beforeSend) => {
    calls++;
    beforeSend();
    l.add({ id: 'x', text: SCUBA });
    let stop = '';
    try { beforeSend(); } catch (err) { stop = (err as Error).message; }
    return { success: false, stored: [s.payloads[0]], errors: ['network down', stop], batchSize: 1, txHash: '0x1' };
  } });
  assert.equal(calls, 1);
}]);

tests.push(['a split batch keeps the note of a removal whose answer was lost, or that landed (#1180)', async () => {
  const removal = { id: 'old', encryptedBlob: TOMBSTONE_BLOB_HEX, timestamp: new Date().toISOString(), decayScore: 0 };
  const noted = async (stored: string[], unsure: string[]) => {
    const cache = new RecentWrites();
    await sendGuarded({
      guard: writeGuard(list()), cache, owner: 'o', payloads: ['tombstone'], kinds: ['tombstone'], written: [],
      removals: [{ payload: 'tombstone', record: removal }],
      submit: async (go) => { go(); go(); return { success: false, txHash: '0x1', batchSize: 1, errors: ['x'], stored, unsure }; },
    });
    return cache.mayBeRemoved('o', 'old');
  };
  assert.equal(await noted([], ['tombstone']), true);
  assert.equal(await noted(['tombstone'], []), true);
  assert.equal(await noted(['other'], []), false);
}]);

tests.push(['a session summary is cleaned with its metadata, and only for what its conversation forgot (#934)', () => {
  const real = createRequire(import.meta.url)('@totalreclaw/core');
  let entries: Array<{ strict?: boolean }> = [];
  let blob: any;
  const core = () => new Proxy(real, { get: (t, k) => (k === 'cleanSummary'
    ? (b: string, e: string) => {
      blob = JSON.parse(b); entries = JSON.parse(e);
      return JSON.stringify({ blob: JSON.stringify({ ...blob, metadata: { subtype: 'session_crystal' } }), dropped: ['x'] });
    }
    : t[k]) });
  const summary = { type: 'summary', text: 'Talk about teams', action: 'ADD', crystalMetadata: { subtype: 'session_crystal', key_outcomes: ['x'] } } as any;
  const [kept] = writeGuard(list(SCUBA), [], core, 0).screen([summary]) as any[];
  assert.deepEqual(blob.metadata.key_outcomes, ['x']);
  assert.deepEqual(kept.crystalMetadata, { subtype: 'session_crystal' });
  assert.equal(entries[0].strict, true);
  writeGuard(list(SCUBA), [], core, Date.now() / 1000 + 60).screen([summary]);
  assert.equal(entries[0].strict, undefined);
}]);

tests.push(['the real core drops a mention in text and list for a forget of this conversation only (#934)', () => {
  const summary = {
    type: 'summary', text: 'Talk about teams. There was talk of a peanut allergy.', action: 'ADD',
    crystalMetadata: { subtype: 'session_crystal', key_outcomes: ['Note the peanut allergy', 'Chose a team name'] },
  } as any;
  const l = list('User is allergic to peanuts');
  const screened = (since?: number) => writeGuard(l, [], undefined, since).screen([summary])[0] as any;
  assert.deepEqual(screened(0).text, 'Talk about teams.');
  assert.deepEqual(screened(0).crystalMetadata.key_outcomes, ['Chose a team name']);
  assert.equal(screened(Date.now() / 1000 + 60).text, summary.text);
  assert.equal(screened().text, summary.text);
  // A question about the entry makes it part of the conversation that asks.
  const later = Math.floor(Date.now() / 1000) + 3600;
  const realNow = Date.now;
  Date.now = () => (later + 10) * 1000;
  try { l.askedAbout(['f0']); } finally { Date.now = realNow; }
  assert.equal(screened(later).text, 'Talk about teams.');
}]);

tests.push(['a send with no new forget does not compare the facts again', () => {
  const real = createRequire(import.meta.url)('@totalreclaw/core');
  let calls = 0;
  const counting = () => new Proxy(real, { get: (t, k) => (k === 'checkForgottenWrite' ? (...a: string[]) => { calls++; return t[k](...a); } : t[k]) });
  const l = list('Something else entirely about taxes');
  const guard = writeGuard(l, [], counting);
  const payloads = ['pizza'];
  assert.equal(guard.blocks(fact(PIZZA), null, '{}'), false);
  guard.queued('p', 0, 1, fact(PIZZA), null, '{}');
  calls = 0;
  guard.recheck(payloads, ['fact'], [{ id: 'p' }]);
  guard.stale();
  guard.stale();
  assert.equal(calls, 0);
  l.add({ id: 'x', text: PIZZA });
  assert.equal(guard.stale(), true);
  guard.recheck(payloads, ['fact'], [{ id: 'p' }]);
  assert.deepEqual(payloads, []);
}]);

tests.push(['a forget during a digest compile: the old digest is not stored', async () => {
  const claims = JSON.stringify([SCUBA, PIZZA].map((t) => ({ t, c: 'fact', cf: 1, i: 9, sa: 'test', ea: '2026-01-01T00:00:00Z' })));
  for (const forgets of [false, true]) {
    const l = list();
    const stored: string[] = [];
    const warned: string[] = [];
    await recompileDigest({
      mode: 'template', previousClaimId: null, nowUnixSeconds: 1_760_000_000,
      logger: { info: () => {}, warn: (m: string) => warned.push(m) },
      deps: {
        fetchAllActiveClaimsFn: async () => {
          if (forgets) l.add({ id: 'x', text: SCUBA });
          return claims;
        },
        llmFn: null,
        tombstoneDigest: async () => {},
        storeDigestClaim: async (claim) => { digestStop(() => l, claim)(); stored.push(claim); },
      },
    });
    assert.equal(stored.length, forgets ? 0 : 1, warned.join(' | '));
  }
}]);

tests.push(['a core error hides the row and stops nothing', () => {
  const core = createRequire(import.meta.url)('@totalreclaw/core');
  const real = core.rowsHits;
  core.rowsHits = () => { throw new Error('refused'); };
  try {
    const row = (text: string) => JSON.stringify({ id: 'r', text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
    assert.deepEqual([...forgottenRows(list(SCUBA))!([row(PIZZA), row(SCUBA)])], [1]);
  } finally {
    core.rowsHits = real;
  }
}]);

tests.push(['memory_save says so when the list cannot be read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  writeFileSync(join(dir, `forget-ledger-0x${'ab'.repeat(20)}.sealed`), 'broken');
  const l = new SharedForgottenList(dir, `0x${'ab'.repeat(20)}`, Buffer.alloc(32, 1), () => createRequire(import.meta.url)('@totalreclaw/core'));
  const out = await guardedStore(async () => ({ ok: true, stored: 1 }), () => l)({ text: PIZZA });
  assert.match(String((out.details as { forgotten_check?: string })?.forgotten_check), /cannot be read/);
}]);

tests.push(['search, get and the existing-memories block leave out forgotten and removed rows', () => {
  const writes = new RecentWrites();
  const owner = `0x${'ab'.repeat(20)}`;
  writes.recordTombstone(owner, 'gone');
  const doc = (text: string) => JSON.stringify({ id: 'r', text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
  const rows = [
    { id: 'a', plaintext: doc(SCUBA) },
    { id: `${owner}:gone`, plaintext: doc(PIZZA) }, // the form a V2 subgraph returns
    { id: 'c', plaintext: doc(PIZZA) },
  ];
  assert.deepEqual([...hiddenRows(owner, rows, list(SCUBA), writes)].sort(), [0, 1]);
}]);

tests.push(['the last check sees a forgotten text in the reasoning', () => {
  const l = list();
  const guard = writeGuard(l);
  const fact = { text: PIZZA, type: 'claim', importance: 8, action: 'ADD', reasoning: SCUBA } as never;
  l.add({ id: 'x', text: SCUBA });
  assert.equal(guard.blocks(fact, null, ''), true);
  const l2 = list();
  const queued = writeGuard(l2);
  queued.queued('n', 0, 1, fact, null, '');
  l2.add({ id: 'x', text: SCUBA });
  const payloads: unknown[] = ['p'];
  queued.recheck(payloads, ['fact'], [{ id: 'n' }]);
  assert.deepEqual(payloads, []);
}]);

const factOf = (text: string) => ({ text, type: 'claim', importance: 8, action: 'ADD' }) as ExtractedFact;
const HOME = 'User lives at 12 Elm Street';
const leftAfter = (text: string, embedding: number[]) => {
  const l = list();
  l.add({ id: 'h', text: HOME, embedding: [1, 0] });
  const guard = writeGuard(l);
  const [kept] = guard.screen([factOf(text)]);
  const blocked = !kept || guard.blocks(kept, embedding, '');
  return { blocked, leftOut: guard.leftOut };
};

tests.push(['a new value and another person are stored after a forget', () => {
  for (const text of ['User lives at 40 Oak Road', "User's sister lives at 12 Elm Street"]) {
    assert.deepEqual(leftAfter(text, [1, 0]), { blocked: false, leftOut: 0 }, text);
  }
}]);

// What the rule does today: the words keep a negation, a close vector does not.
tests.push(['a negation of a forgotten fact is left out when its vector is close, and counted', () => {
  const text = 'User no longer lives at 12 Elm Street';
  assert.deepEqual(leftAfter(text, [1, 0]), { blocked: true, leftOut: 1 });
  assert.deepEqual(leftAfter(text, [0, 1]), { blocked: false, leftOut: 0 });
}]);

tests.push(['facts left out before and at the send are counted', () => {
  const l = list(HOME);
  const guard = writeGuard(l);
  assert.equal(guard.screen([factOf(HOME), factOf(PIZZA)]).length, 1);
  guard.queued('p', 0, 1, factOf(PIZZA), null, '');
  l.add({ id: 'late', text: PIZZA });
  guard.recheck(['payload'], ['fact'], [{ id: 'p' }]);
  assert.equal(guard.leftOut, 2);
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
