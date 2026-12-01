// scanner-sim: allow
/**
 * `now_unix` is an i64 in the core bindings, so it must be a BigInt. Two call
 * sites passed a plain number; the core call then threw a TypeError and the
 * plugin silently used its fallback. Pin that the core path runs.
 *
 * Run: npx tsx contradiction-bigint.test.ts
 */
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { buildFeedbackFromDecision, type DecisionLogEntry } from './contradiction-sync.js';

const core: any = createRequire(import.meta.url)('@totalreclaw/core');
let n = 0;
function ok(name: string): void { console.log(`ok ${++n} - ${name}`); }

const comps = { confidence: 1, corroboration: 1, recency: 1, validation: 1, weighted_total: 1 };
const decision = {
  ts: 1, entity_id: 'e', new_claim_id: 'new', existing_claim_id: 'old', similarity: 0.9,
  action: 'supersede_existing', reason: 'new_wins', winner_score: 1, loser_score: 0.5,
  winner_components: comps, loser_components: comps, thresholds: { lower: 0.3, upper: 0.85 }, mode: 'active',
} as unknown as DecisionLogEntry;

// 1. buildFeedbackFromDecision hands the core a BigInt and does not hit the fallback.
{
  const orig = core.buildFeedbackFromDecision;
  const seen: unknown[] = [];
  let threw = false;
  core.buildFeedbackFromDecision = (...args: unknown[]) => {
    seen.push(args[2]);
    try { return orig(...args); } catch (e) { threw = true; throw e; }
  };
  try {
    buildFeedbackFromDecision(decision, 'pin_loser', 1_700_000_000.9);
  } finally {
    core.buildFeedbackFromDecision = orig;
  }
  assert.equal(seen.length, 1, 'core binding was called');
  assert.equal(typeof seen[0], 'bigint', 'now_unix is a BigInt');
  assert.equal(seen[0], 1_700_000_000n, 'floored');
  assert.equal(threw, false, 'the core call did not throw (no silent fallback)');
  ok('buildFeedbackFromDecision: core call gets a BigInt and does not throw');
}

// 2. The binding itself: BigInt works, a plain number throws (why the wrap is needed).
{
  const args = [JSON.stringify(decision), 'pin_loser'] as const;
  assert.doesNotThrow(() => core.buildFeedbackFromDecision(...args, 1_700_000_000n));
  assert.throws(() => core.buildFeedbackFromDecision(...args, 1_700_000_000), TypeError);
  ok('core.buildFeedbackFromDecision: BigInt accepted, Number throws TypeError');
}

// 3. buildDecisionLogEntries (called inside detectAndResolveContradictions).
{
  const actions = JSON.stringify([{ type: 'no_contradiction' }]);
  assert.throws(() => core.buildDecisionLogEntries(actions, '{}', '{}', 'active', 1_700_000_000), TypeError);
  assert.doesNotThrow(() => core.buildDecisionLogEntries(actions, '{}', '{}', 'active', 1_700_000_000n));
  const src = readFileSync(new URL('./contradiction-sync.ts', import.meta.url), 'utf8');
  assert.match(src, /buildDecisionLogEntries\([\s\S]*?BigInt\(Math\.floor\(nowUnixSeconds\)\),\s*\);/);
  assert.doesNotMatch(src, /^\s+Math\.floor\(nowUnixSeconds\),\s*$/m);
  ok('buildDecisionLogEntries: BigInt accepted, call site wraps with BigInt');
}

console.log(`1..${n}`);
