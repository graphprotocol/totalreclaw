// scanner-sim: allow
/**
 * Same-fact judge in the sink (plan section 4 + P3b): a fake LLM per relation,
 * no answer / junk / timeout, the call and time budget, parallelism, the kill
 * switch, pinned candidates, deferred tombstones, and no fact text in logs.
 * No network, no real LLM.
 *
 * Run: npx tsx same-fact-judge.test.ts
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { JudgeCycle, judgeEnabledFromEnv, DEFAULT_JUDGE_LIMITS, JUDGE_SCHEMA, type JudgeComplete } from './same-fact-judge.js';
import { decideStoreTime } from './write-gate.js';
import { planFactWrite, resolveReplacements } from './store-plan.js';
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

const EMB = [1, 0, 0];
const MID = [0.8, 0.6, 0]; // cosine 0.80 with EMB: judged band (>= 0.64), below the 0.85 rules threshold
const NEW_TEXT = 'user moved to porto last spring';
function cand(id: string, text: string, embedding: number[] | null, over: Partial<DecryptedCandidate> = {}): DecryptedCandidate {
  return { id, text, embedding, importance: 5, decayScore: 1, createdAt: 0, version: 1, source: 'user-inferred', ...over };
}
const OLD = () => [cand('old', 'user lives in lisbon', MID, { importance: 4 })];
const answer = (relation: string): JudgeComplete => async () => JSON.stringify({ relation });
function cycle(complete: JudgeComplete | null, extra: Partial<ConstructorParameters<typeof JudgeCycle>[0]> = {}) {
  const logs: string[] = [];
  const c = new JudgeCycle({ complete, logger: { info: (m) => logs.push(m) }, ...extra });
  return { c, logs };
}
const input = (candidates: DecryptedCandidate[], text = NEW_TEXT) => ({ text, embedding: EMB, candidates, threshold: 0.85 });

console.log('TAP version 14');

// ── a fake LLM per relation ─────────────────────────────────────────────────
const table: Array<[string, string, string | null]> = [
  ['SAME', 'skip', 'old'],
  ['SUBSET', 'skip', 'old'],
  ['UPDATE', 'supersede', 'old'],
  ['NEGATION', 'supersede', 'old'],
  ['RELATED', 'store', null],
  ['UNRELATED', 'store', null],
];
for (const [rel, action, id] of table) {
  await check(`judge says ${rel} → ${action}`, async () => {
    const { c } = cycle(answer(rel));
    const d = await decideStoreTime(input(OLD()), c);
    assert.equal(d.action, action);
    assert.equal(d.match?.id ?? null, id);
    assert.equal(c.stats.judged, 1);
    assert.equal(c.stats.superseded, action === 'supersede' ? 1 : 0);
    assert.equal(c.stats.fallback, 0);
  });
}
await check('SUPERSET with a longer candidate → supersede; a shorter one → skip', async () => {
  const longer = await decideStoreTime(input([cand('old', 'user lives in lisbon', MID)], 'user lives in lisbon portugal near the river with two cats'), cycle(answer('SUPERSET')).c);
  assert.equal(longer.action, 'supersede');
  const shorter = await decideStoreTime(input([cand('old', 'user lives in lisbon portugal near the river with two cats', MID)], 'user lives in lisbon'), cycle(answer('SUPERSET')).c);
  assert.equal(shorter.action, 'skip');
});
// ── why a pair has no answer (#930) ────────────────────────────────────────
for (const [reason, complete, extra] of [
  ['no_llm', null, {}],
  ['max_calls', answer('SAME'), { limits: { maxCalls: 0 } }],
  ['cycle_budget', answer('SAME'), { limits: { cycleBudgetMs: 0 } }],
  ['timeout', () => new Promise<null>(() => {}), { limits: { callTimeoutMs: 5 } }],
  ['timeout', async () => { throw new Error('The operation was aborted due to timeout'); }, {}],
  ['llm_error', async () => { throw new Error('LLM API 500: the friend lives in Faro'); }, {}],
  ['bad_answer', async () => 'no idea', {}],
] as Array<[string, JudgeComplete | null, object]>) {
  await check(`a null answer logs reason=${reason}, ids and time, and no text`, async () => {
    const { c, logs } = cycle(complete, extra);
    await decideStoreTime(input(OLD()), c);
    const line = logs.find((l) => l.includes(`reason=${reason}`));
    assert.ok(line, logs.join(' | '));
    assert.match(line!, /id=old cos=0\.80 ms=\d+/);
    assert.ok(!logs.join(' ').includes('lisbon') && !logs.join(' ').includes('porto') && !logs.join(' ').includes('Faro'));
  });
}
await check('a judged store logs the relation', async () => {
  const { c, logs } = cycle(answer('RELATED'));
  await decideStoreTime(input(OLD()), c);
  assert.ok(logs.some((l) => l.includes('relations=related') || l.includes('relations=RELATED')), logs.join(' | '));
});
await check('judge verdict beats the rules: a 0.9-cosine pair judged UPDATE supersedes, not skips', async () => {
  const d = await decideStoreTime(input([cand('old', 'user lives in lisbon', [0.99, 0.1, 0])]), cycle(answer('UPDATE')).c);
  assert.equal(d.action, 'supersede');
});
await check('judge answer in a code fence / lower case is parsed by core', async () => {
  const d = await decideStoreTime(input(OLD()), cycle(async () => '```json\n{"relation":"update"}\n```').c);
  assert.equal(d.action, 'supersede');
});

// ── no answer: the rules decide ─────────────────────────────────────────────
const closeToo = () => [cand('old', 'user lives in lisbon', [0.99, 0.1, 0], { importance: 4 })]; // rules: skip (near duplicate)
for (const [name, fake] of [
  ['null answer', async () => null],
  ['junk answer', async () => 'I cannot decide'],
  ['wrong key', async () => '{"label":"SAME"}'],
  ['thrown error', async () => { throw new Error('429'); }],
] as Array<[string, JudgeComplete]>) {
  await check(`${name} → rules decide (near duplicate → skip), counted as fallback`, async () => {
    const { c } = cycle(fake);
    const d = await decideStoreTime(input(closeToo()), c);
    assert.equal(d.action, 'skip');
    assert.equal(c.stats.fallback, 1);
    assert.equal(c.stats.judged, 0);
  });
}
await check('no answer on a band pair the rules would store → store', async () => {
  const d = await decideStoreTime(input(OLD()), cycle(async () => null).c);
  assert.equal(d.action, 'store');
});
await check('timeout: a call that never returns is cut at callTimeoutMs → rules decide', async () => {
  const { c } = cycle(() => new Promise<string | null>(() => {}), { limits: { callTimeoutMs: 30 } });
  const t0 = Date.now();
  const d = await decideStoreTime(input(closeToo()), c);
  assert.equal(d.action, 'skip');
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(c.stats.fallback, 1);
});
await check('no LLM configured (complete = null) → rules decide, no calls', async () => {
  const { c } = cycle(null);
  const d = await decideStoreTime(input(closeToo()), c);
  assert.equal(d.action, 'skip');
  assert.equal(c.stats.calls, 0);
});
await check('one pair answers SAME, the other has no answer → SAME wins (skip), judged', async () => {
  let n = 0;
  const two = [cand('a', 'user lives in lisbon', MID), cand('b', 'user lives in faro', [0.7, 0.714, 0])];
  const { c } = cycle(async () => (n++ === 0 ? '{"relation":"SAME"}' : null));
  const d = await decideStoreTime(input(two), c);
  assert.equal(d.action, 'skip');
  assert.equal(c.stats.judged, 1);
});

// ── limits ──────────────────────────────────────────────────────────────────
await check('defaults: 8 s per call, 20 s per cycle, 8 calls, 4 parallel; schema has the seven relations', () => {
  assert.deepEqual(DEFAULT_JUDGE_LIMITS, { callTimeoutMs: 8000, cycleBudgetMs: 20000, maxCalls: 8, maxUpdateChecks: 4, maxParallel: 4 });
  assert.equal((JUDGE_SCHEMA.properties.relation.enum as readonly string[]).length, 7);
});
await check('call cap: at most 8 LLM calls per cycle; later pairs get no answer', async () => {
  let calls = 0;
  const { c } = cycle(async () => { calls++; return '{"relation":"RELATED"}'; });
  const decisions = [];
  for (let i = 0; i < 6; i++) {
    const two = [cand(`a${i}`, `fact a ${i}`, MID), cand(`b${i}`, `fact b ${i}`, [0.7, 0.714, 0])];
    decisions.push(await decideStoreTime(input(two, `new fact ${i}`), c));
  }
  assert.equal(calls, 8);
  assert.equal(c.stats.calls, 8);
  assert.equal(c.stats.judged, 4); // facts 0..3 had both answers; fact 4 and 5 had none
  assert.equal(c.stats.fallback, 2);
});
await check('parallel cap: never more than 4 calls in flight', async () => {
  let inFlight = 0;
  let peak = 0;
  const { c } = cycle(async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight--;
    return '{"relation":"RELATED"}';
  }, { limits: { maxCalls: 100 } });
  const pairs = Array.from({ length: 10 }, (_, i) => ({ fact_id: `p${i}`, text: `t${i}`, similarity: 0.7 }));
  const out = await c.judgePairs('new', pairs);
  assert.equal(out.every((r) => r === 'RELATED'), true);
  assert.equal(peak, 4);
});
await check('cycle budget: after 20 s no new call starts (injected clock)', async () => {
  let t = 1000;
  let calls = 0;
  const { c } = cycle(async () => { calls++; t += 12_000; return '{"relation":"RELATED"}'; }, { now: () => t });
  assert.equal((await c.judgePairs('n', [{ fact_id: 'a', text: 'x', similarity: 0.7 }]))[0], 'RELATED'); // starts at 1000
  assert.equal((await c.judgePairs('n', [{ fact_id: 'b', text: 'y', similarity: 0.7 }]))[0], 'RELATED'); // 12 s in: allowed
  assert.equal((await c.judgePairs('n', [{ fact_id: 'c', text: 'z', similarity: 0.7 }]))[0], null); // 24 s in: over budget
  assert.equal(calls, 2);
});
await check('per-call timeout is capped by what is left of the cycle budget', async () => {
  let t = 0;
  const seen: number[] = [];
  const { c } = cycle(async (_m, o) => { seen.push(o.timeoutMs); t += 15_000; return null; }, { now: () => t });
  await c.judgePairs('n', [{ fact_id: 'a', text: 'x', similarity: 0.7 }]);
  await c.judgePairs('n', [{ fact_id: 'b', text: 'y', similarity: 0.7 }]);
  assert.deepEqual(seen, [8000, 5000]);
});

// ── kill switch ─────────────────────────────────────────────────────────────
await check('kill switch values off | 0 | false | no (any case) turn the judge off; others leave it on', () => {
  const prev = process.env.TOTALRECLAW_SAME_FACT_JUDGE;
  try {
    for (const v of ['off', 'OFF', '0', 'false', 'No', ' no ']) {
      process.env.TOTALRECLAW_SAME_FACT_JUDGE = v;
      assert.equal(judgeEnabledFromEnv(), false, v);
    }
    for (const v of ['on', '1', 'true', 'yes', '']) {
      process.env.TOTALRECLAW_SAME_FACT_JUDGE = v;
      assert.equal(judgeEnabledFromEnv(), true, v);
    }
    delete process.env.TOTALRECLAW_SAME_FACT_JUDGE;
    assert.equal(judgeEnabledFromEnv(), true);
  } finally {
    if (prev === undefined) delete process.env.TOTALRECLAW_SAME_FACT_JUDGE;
    else process.env.TOTALRECLAW_SAME_FACT_JUDGE = prev;
  }
});
await check('kill switch off: no LLM call, the rules decide', async () => {
  let calls = 0;
  const { c } = cycle(async () => { calls++; return '{"relation":"UPDATE"}'; }, { enabled: () => false });
  const d = await decideStoreTime(input(closeToo()), c);
  assert.equal(calls, 0);
  assert.equal(d.action, 'skip'); // rules, not the UPDATE the fake would have said
});

// ── pinned ──────────────────────────────────────────────────────────────────
await check('a pinned candidate is never judged and never superseded', async () => {
  const prompts: string[] = [];
  const { c } = cycle(async (m) => { prompts.push(m.map((x) => x.content).join('\n')); return '{"relation":"UPDATE"}'; });
  const pinnedOnly = [cand('pin', 'user lives in lisbon PINNED-TEXT', MID, { pinned: true })];
  const d1 = await decideStoreTime(input(pinnedOnly), c);
  assert.equal(d1.action, 'store');
  assert.equal(prompts.length, 0);
  const mixed = [cand('pin', 'user lives in lisbon PINNED-TEXT', [0.99, 0.1, 0], { pinned: true }), cand('old', 'user lives in faro', MID)];
  const d2 = await decideStoreTime(input(mixed), c);
  assert.equal(d2.action, 'supersede');
  assert.equal(d2.match?.id, 'old');
  assert.equal(prompts.length, 2); // the relation, then the second question about the UPDATE
  assert.ok(!prompts.join().includes('PINNED-TEXT'));
});

// ── deferred tombstone ──────────────────────────────────────────────────────
const fact = (over: Partial<ExtractedFact> = {}): ExtractedFact =>
  ({ text: NEW_TEXT, type: 'claim', importance: 7, action: 'ADD', confidence: 1, source: 'user-inferred', ...over }) as ExtractedFact;
await check('supersede plan: replaceId set, nothing tombstoned yet; importance inherited', async () => {
  const { c } = cycle(answer('UPDATE'));
  const p = await planFactWrite(fact(), EMB, {
    loadCandidates: async () => OLD(), threshold: 0.85, gateEnabled: true, judge: c,
  });
  assert.deepEqual(p, { kind: 'store', replaceId: 'old', replaceSource: 'supersede', inheritedImportance: 4 });
});
await check('a second question about UPDATE: SEPARATE keeps both, anything else replaces', async () => {
  for (const [reply, expected] of [['{"check":"SEPARATE"}', undefined], ['{"check":"CHANGED"}', 'old'], ['{"check":"COVERED"}', 'old'], ['no idea', 'old']] as const) {
    const asked: string[] = [];
    const { c } = cycle(async (messages) => {
      const second = messages[0].content.includes('check a deletion');
      asked.push(second ? 'check' : 'relation');
      return second ? reply : JSON.stringify({ relation: 'UPDATE' });
    });
    const p = await planFactWrite(fact(), EMB, { loadCandidates: async () => OLD(), threshold: 0.85, gateEnabled: true, judge: c });
    assert.equal(p.kind === 'store' ? p.replaceId : p.kind, expected, reply);
    assert.deepEqual(asked, ['relation', 'check']);
    assert.equal(c.stats.superseded, expected ? 1 : 0);
  }
});
await check('the second question is not asked for NEGATION', async () => {
  const asked: string[] = [];
  const { c } = cycle(async (messages) => { asked.push(messages[0].content); return JSON.stringify({ relation: 'NEGATION' }); });
  await planFactWrite(fact(), EMB, { loadCandidates: async () => OLD(), threshold: 0.85, gateEnabled: true, judge: c });
  assert.equal(asked.length, 1);
});
await check('the second question has its own cap of 4 and the cycle deadline', async () => {
  let asked = 0;
  const { c } = cycle(async () => { asked++; return '{"check":"CHANGED"}'; });
  for (let i = 0; i < 6; i++) await c.areSeparate('a', 'b');
  assert.equal(asked, 4);
  assert.equal(c.stats.calls, 0);
  const junk = cycle(async () => 'no idea');
  await junk.c.areSeparate('a', 'b', 'id-1');
  assert.match(junk.logs.join(), /reason=no_answer id=id-1/);
  let t = 0;
  const late = cycle(async () => { asked++; return '{"check":"SEPARATE"}'; }, { now: () => t });
  assert.equal(await late.c.areSeparate('a', 'b'), true);
  t = 19_600;
  assert.equal(await late.c.areSeparate('c', 'd', 'id-9'), false);
  assert.match(late.logs.join(), /update check not answered reason=deadline id=id-9/);
  assert.equal(await late.c.areSeparate('a', 'b'), true); // remembered for the cycle
  assert.equal(asked, 5);
});
await check('supersede is dropped with the replacement when the contradiction resolver skips it', async () => {
  const plan = { kind: 'store', replaceId: 'old', replaceSource: 'supersede' } as const;
  const r = resolveReplacements(plan, [{ action: 'skip_new', existingFactId: 'other' }]);
  assert.deepEqual(r, { dropped: true, tombstones: [] });
  // and the resolver and the judge never both tombstone the same id
  const r2 = resolveReplacements(plan, [{ action: 'supersede_existing', existingFactId: 'old' }]);
  assert.deepEqual(r2.tombstones, ['old']);
});
await check('index.ts wiring: the tombstone of a resolved replacement is queued after the new fact payload', () => {
  const src = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const factPush = src.indexOf("payloadKinds.push('fact')");
  const tomb = src.indexOf('for (const oldId of resolved.tombstones)');
  assert.ok(factPush > 0 && tomb > factPush, 'tombstones are queued after the fact is pushed');
  const selfHosted = src.indexOf('await apiClient.store(userId, [payload], authKeyHex);');
  assert.ok(selfHosted > 0 && src.indexOf('for (const oldId of resolved.tombstones)', selfHosted) > selfHosted, 'self-hosted: store first, then delete');
  assert.match(src, /judge: opts\?\.judge === false \? undefined : judgeCycle/);
  assert.match(src, /Same-fact judge: judged=\$\{judgeCycle\.stats\.judged\} superseded=\$\{judgeCycle\.stats\.superseded\} fallback=\$\{judgeCycle\.stats\.fallback\}/);
});

await check('imports make no judge calls: import-runtime passes judge:false and the sink honors it', async () => {
  const imp = readFileSync(new URL('../import/import-runtime.ts', import.meta.url), 'utf8');
  assert.match(imp, /_storeExtractedFacts\(facts, logger, sourceOverride, \{ judge: false, onLeftOut \}\)/);
  const idx = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(idx, /judge: opts\?\.judge === false \? undefined : judgeCycle/);
  // and with no judge handed to the plan, no LLM call is made
  let calls = 0;
  const p = await planFactWrite(fact(), EMB, { loadCandidates: async () => OLD(), threshold: 0.85, gateEnabled: true, judge: undefined });
  assert.equal(calls, 0);
  assert.equal(p.kind, 'store'); // band pair, no judge: the rules store it
});

// ── logs ────────────────────────────────────────────────────────────────────
await check('logs carry relation, cosine (2 dp), action and ids, and never fact text', async () => {
  const secretNew = 'SECRET-NEW-FACT-TEXT moved house';
  const secretOld = 'SECRET-OLD-FACT-TEXT lisbon';
  const { c, logs } = cycle(answer('UPDATE'));
  await decideStoreTime(input([cand('old-id-1', secretOld, MID)], secretNew), c);
  await decideStoreTime(input([cand('old-id-2', secretOld, [0.99, 0.1, 0])], secretNew), cycle(async () => null, { logger: { info: (m) => logs.push(m) } }).c);
  assert.ok(logs.length >= 2);
  const joined = logs.join('\n');
  assert.ok(!joined.includes('SECRET-NEW'));
  assert.ok(!joined.includes('SECRET-OLD'));
  assert.match(joined, /action=supersede/); // after the line about the second question
  assert.match(logs[0], /relation=UPDATE/);
  assert.match(logs[0], /ids=old-id-1/);
  assert.match(logs[0], /cos=0\.80/);
});
await check('the prompt (not a log) carries both texts: core builds it', async () => {
  let seen = '';
  const { c } = cycle(async (m) => { seen = m.map((x) => x.content).join('\n'); return '{"relation":"RELATED"}'; });
  await decideStoreTime(input(OLD()), c);
  assert.ok(seen.includes('user lives in lisbon') && seen.includes(NEW_TEXT));
});

console.log(`1..${passed + failed}`);
console.log(`# pass ${passed}`);
console.log(`# fail ${failed}`);
