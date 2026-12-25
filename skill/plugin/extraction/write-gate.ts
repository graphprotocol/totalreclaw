/**
 * Write gate for the OpenClaw plugin: core `decideWrite` wrappers.
 *
 * Same-fact judge plan (internal docs/plans/2026-12-01-same-fact-judge-impl-plan.md,
 * sections 1 and 7):
 *
 *  - Auto path (the sink, `storeExtractedFacts`): core `decideWrite` in `auto`
 *    mode. Importance no longer decides a replace. Pinned candidates are never
 *    superseded.
 *  - Explicit path (`memory_save`): core `decideWrite` in `explicit` mode (or
 *    `exact_only` with `force`). It never replaces silently; a close match is
 *    returned to the host, which decides (`replaces`, `force`, or nothing).
 *
 * Field names of the explicit results follow MCP `remember-gate.ts` and Hermes
 * `_gate_response` (`already_stored`, `possible_duplicate`, `existing_text`,
 * `match`, `similarity`, `pinned`, `reason`).
 */

import { createRequire } from 'node:module';
import type { DecryptedCandidate } from './consolidation.js';

const requireWasm = createRequire(import.meta.url);
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm(): typeof import('@totalreclaw/core') {
  if (!_wasm) _wasm = requireWasm('@totalreclaw/core');
  return _wasm!;
}

// ---------------------------------------------------------------------------
// Pin state
// ---------------------------------------------------------------------------

/**
 * Is a decrypted blob pinned? Core `isPinnedClaim` first (v1 `pin_status`,
 * v0 `st`), then the raw sentinels. Fails closed on a blob core rejects but
 * that still carries a pin marker; a non-JSON blob cannot carry a pin.
 */
export function blobIsPinned(decryptedJson: string): boolean {
  try {
    if (getWasm().isPinnedClaim(decryptedJson)) return true;
  } catch {
    // core cannot parse it as a claim: fall through to the raw sentinels
  }
  try {
    const obj = JSON.parse(decryptedJson) as unknown;
    if (obj === null || typeof obj !== 'object') return false;
    const rec = obj as Record<string, unknown>;
    return rec.pin_status === 'pinned' || rec.st === 'p';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Core decideWrite
// ---------------------------------------------------------------------------

export type GateMatchKind = 'exact' | 'near_duplicate' | 'contained';

export interface GateMatch {
  fact_id: string;
  text: string;
  kind: GateMatchKind;
  similarity: number;
  pinned: boolean;
}

export interface GateDecision {
  action: 'store' | 'skip' | 'confirm';
  match: GateMatch | null;
}

export type GateMode = 'auto' | 'explicit' | 'exact_only';

export interface RawGateInput {
  text: string;
  /** Embedding of the new text; null when unavailable (exact match only). */
  embedding: number[] | null;
  candidates: Array<Pick<DecryptedCandidate, 'id' | 'text' | 'embedding'> & { pinned?: boolean }>;
  mode: GateMode;
  threshold?: number;
  /** Candidate ids to leave out (the fact `replaces` names). */
  excludeId?: string;
}

/** One call into core `decideWrite`. Throws if core throws; callers fail open. */
export function callDecideWrite(input: RawGateInput): GateDecision {
  const candidates = input.candidates
    .filter((c) => c.id !== input.excludeId)
    .map((c) => ({
      id: c.id,
      text: c.text,
      ...(c.embedding && c.embedding.length > 0 ? { embedding: c.embedding } : {}),
      pinned: !!c.pinned,
    }));
  const embeddingJson = input.embedding && input.embedding.length > 0 ? JSON.stringify(input.embedding) : 'null';
  const raw = (getWasm() as any).decideWrite(
    input.text,
    embeddingJson,
    JSON.stringify(candidates),
    input.mode,
    input.threshold,
  );
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { action: parsed.action, match: parsed.match ?? null };
}

// ---------------------------------------------------------------------------
// Auto path: store-time decision (the sink)
// ---------------------------------------------------------------------------

export interface StoreTimeInput {
  text: string;
  embedding: number[] | null;
  candidates: DecryptedCandidate[];
  threshold: number;
}

export interface StoreTimeDecision {
  action: 'store' | 'skip' | 'supersede';
  /** The matched stored fact (skip / supersede). */
  match?: { id: string; text: string; similarity: number; kind: GateMatchKind; pinned: boolean; importance: number };
  /** The same-fact judge decided (not the rules). */
  judged?: boolean;
  /** Its relation, when it decided. */
  relation?: string | null;
}

/**
 * Step 1 of the store-time decision: core `decideWrite`, `auto` mode.
 * `auto` returns only `store` or `skip` (a close match is a silent skip;
 * a pinned candidate is ignored by the cosine rule).
 */
export function planStoreTimeWrite(input: StoreTimeInput): StoreTimeDecision {
  const decision = callDecideWrite({
    text: input.text,
    embedding: input.embedding,
    candidates: input.candidates,
    mode: 'auto',
    threshold: input.threshold,
  });
  if (decision.action !== 'skip' || !decision.match) return { action: 'store' };
  const m = decision.match;
  const existing = input.candidates.find((c) => c.id === m.fact_id);
  return {
    action: 'skip',
    match: {
      id: m.fact_id,
      text: m.text,
      similarity: m.similarity,
      kind: m.kind,
      pinned: m.pinned,
      importance: existing?.importance ?? 0,
    },
  };
}

/** What `decideStoreTime` needs from the judge runner (`JudgeCycle` in same-fact-judge.ts). */
export interface StoreTimeJudge {
  enabled(): boolean;
  /** The second question about an UPDATE. */
  areSeparate?(existing: string, candidate: string, id?: string): Promise<boolean>;
  judgePairs(
    newText: string,
    pairs: Array<{ fact_id: string; text: string; pending?: boolean; similarity: number }>,
  ): Promise<Array<string | null>>;
  stats: { judged: number; superseded: number; fallback: number };
  log(msg: string): void;
}

/**
 * The one store-time decision: candidates in, store / skip / supersede out.
 *
 * Plan (core `planJudgedWrite`: exact match and no-embedding fall to the
 * rules; unpinned candidates at cosine >= 0.64, at most 2, are judged) →
 * judge (plugin LLM, `StoreTimeJudge`) → resolve (core `resolveJudgedWrite`:
 * SAME/SUBSET → skip, UPDATE/NEGATION → supersede, RELATED/UNRELATED → store,
 * a missing answer → today's rules). With no judge, or the kill switch off,
 * or any failure, the rules decide (`planStoreTimeWrite`, core auto mode).
 *
 * A pinned candidate is never judged and never superseded. The plugin has no
 * pending candidates (in-batch dedup is `deduplicateBatch`).
 */
export async function decideStoreTime(input: StoreTimeInput, judge?: StoreTimeJudge): Promise<StoreTimeDecision> {
  const rules = planStoreTimeWrite(input);
  let decision = rules;
  if (judge && judge.enabled() && input.embedding && input.embedding.length > 0) {
    try {
      decision = await judgedDecision(input, rules, judge);
    } catch (err) {
      judge.log(`Same-fact judge failed (rules decide): ${err instanceof Error ? err.name : typeof err}`);
      decision = rules;
    }
  }
  // Defence in depth: whatever decides, a pinned fact is never superseded.
  if (decision.action === 'supersede' && decision.match?.pinned) {
    return { action: 'skip', match: decision.match };
  }
  return decision;
}

async function judgedDecision(
  input: StoreTimeInput,
  rules: StoreTimeDecision,
  judge: StoreTimeJudge,
): Promise<StoreTimeDecision> {
  const core = getWasm() as any;
  const candidates = input.candidates.map((c) => ({
    id: c.id,
    text: c.text,
    ...(c.embedding && c.embedding.length > 0 ? { embedding: c.embedding } : {}),
    pinned: !!c.pinned,
  }));
  const planJson: string = core.planJudgedWrite(input.text, JSON.stringify(input.embedding), JSON.stringify(candidates));
  const plan = JSON.parse(planJson) as {
    kind: 'decided' | 'ask';
    pairs?: Array<{ fact_id: string; text: string; pending: boolean; similarity: number }>;
  };
  // A decided plan needs no LLM call: it is the rules result (exact match, no pair).
  if (plan.kind !== 'ask') return rules;

  const pairs = plan.pairs ?? [];
  const verdicts = await judge.judgePairs(input.text, pairs);
  const resolve = () => JSON.parse(core.resolveJudgedWrite(input.text, planJson, JSON.stringify(verdicts))) as {
    action: 'store' | 'skip' | 'supersede' | 'replace_pending';
    match: { fact_id: string; text: string; similarity: number; pinned: boolean } | null;
    relation: string | null;
    judged: boolean;
  };
  let resolved = resolve();
  // About one UPDATE verdict in four is two separate facts: ask again before a stored fact goes.
  while (resolved.action === 'supersede' && resolved.relation === 'UPDATE' && resolved.match) {
    const i = pairs.findIndex((p) => p.fact_id === resolved.match!.fact_id);
    if (i < 0 || verdicts[i] === 'RELATED') break;
    if (!(await judge.areSeparate?.(pairs[i].text, input.text, pairs[i].fact_id))) break;
    judge.log(`Same-fact judge: two separate facts, both kept id=${pairs[i].fact_id}`);
    verdicts[i] = 'RELATED';
    resolved = resolve();
  }

  if (resolved.judged) judge.stats.judged++;
  else if (verdicts.some((v) => v === null)) judge.stats.fallback++;
  if (resolved.action === 'supersede' && resolved.judged) judge.stats.superseded++;

  const idsOf = pairs.map((p) => p.fact_id).join(',');
  judge.log(
    `Same-fact judge: action=${resolved.action} judged=${resolved.judged} ` +
      `relation=${resolved.relation ?? 'none'} relations=${verdicts.map((v) => v ?? 'none').join(',')} ids=${resolved.match?.fact_id ?? idsOf} ` +
      `cos=${(resolved.match?.similarity ?? pairs[0]?.similarity ?? 0).toFixed(2)}`,
  );

  // The rules decided (a pair had no answer): same result as without the judge.
  if (!resolved.judged) return rules;

  const said = { judged: true, relation: resolved.relation };
  if (resolved.action === 'store') return { action: 'store' };
  if (!resolved.match) return { action: 'store' };
  const existing = input.candidates.find((c) => c.id === resolved.match!.fact_id);
  const match = {
    id: resolved.match.fact_id,
    text: resolved.match.text,
    similarity: resolved.match.similarity,
    kind: 'near_duplicate' as GateMatchKind,
    pinned: !!existing?.pinned,
    importance: existing?.importance ?? 0,
  };
  // replace_pending cannot happen (the plugin has no pending candidates); never tombstone on it.
  if (resolved.action === 'supersede') return { action: 'supersede', match, ...said };
  return { action: 'skip', match, ...said };
}

// ---------------------------------------------------------------------------
// Explicit path: memory_save
// ---------------------------------------------------------------------------

export interface ExplicitGateInput {
  text: string;
  embedding: number[] | null;
  candidates: DecryptedCandidate[];
  /** `force=true`: keep both facts, so only an exact duplicate is stopped. */
  force?: boolean;
  /** The fact `replaces` names: left out so a corrected fact cannot bounce off the fact it corrects. */
  excludeId?: string;
  threshold: number;
}

/** Core `decideWrite`, mode `explicit` (or `exact_only` with `force`). */
export function decideExplicitWrite(input: ExplicitGateInput): GateDecision {
  return callDecideWrite({
    text: input.text,
    embedding: input.embedding,
    candidates: input.candidates,
    mode: input.force ? 'exact_only' : 'explicit',
    threshold: input.threshold,
    excludeId: input.excludeId,
  });
}

const PINNED_NOTE = ' The existing memory is pinned and was not changed.';

export type GateStopAction = 'already_stored' | 'possible_duplicate';

export interface GateStop {
  action: GateStopAction;
  /** The result fields the tool returns (nothing was written). */
  fields: Record<string, unknown>;
  /** Text for the agent to read; also `fields.reason`. */
  reason: string;
}

/** Copy approved in plan section 10 (OpenClaw rows, `<tool>` = `memory_save`). */
export const ALREADY_STORED_TEXT = 'This memory is already stored. Nothing was written.';

// A stored memory quoted inside our own words: one line, and it cannot end the quote.
const quoted = (s: string) => s.replace(/[\s\u0085]+/g, ' ').replace(/"/g, "'").replace(/</g, '&lt;');

export function possibleDuplicateText(existingText: string, factId: string, toolName = 'memory_save'): string {
  return (
    `A similar memory is already stored: "${quoted(existingText)}". ` +
    `If the new text corrects or updates it, call ${toolName} again with replaces="${factId}", ` +
    'then tell the user what you replaced. ' +
    'If it is a separate fact, call again with force=true. ' +
    'If it says the same thing, do nothing.'
  );
}

/** Result for a write the gate stopped; `null` when the gate allows the write. */
export function gateStop(decision: GateDecision, toolName = 'memory_save'): GateStop | null {
  const m = decision.match;
  if (decision.action === 'store' || !m) return null;
  const pinned = m.pinned ? PINNED_NOTE : '';
  const base = {
    existing_fact_id: m.fact_id,
    existing_text: m.text,
    match: m.kind,
    similarity: Math.round(m.similarity * 1000) / 1000,
    pinned: m.pinned,
  };
  if (decision.action === 'skip') {
    const reason = ALREADY_STORED_TEXT + pinned;
    return { action: 'already_stored', reason, fields: { ...base, action: 'already_stored', already_stored: true, reason } };
  }
  const reason = possibleDuplicateText(m.text, m.fact_id, toolName) + pinned;
  return {
    action: 'possible_duplicate',
    reason,
    fields: { ...base, action: 'possible_duplicate', possible_duplicate: true, reason },
  };
}

// ---------------------------------------------------------------------------
// Subgraph batch accounting
// ---------------------------------------------------------------------------

/**
 * Number of FACTS stored by a subgraph batch. `submitFactBatchOnChain`'s
 * `batchSize` counts every payload that landed, tombstones included, so it
 * cannot be reported as the stored count.
 *
 * On full success every fact payload landed. On a partial failure we cannot
 * tell which groups landed, so the count is a lower bound: assume every
 * tombstone landed, leaving `batchSize - tombstones` for facts. It never
 * over-reports.
 */
export function countStoredFacts(args: {
  success: boolean;
  batchSize: number;
  factPayloads: number;
  tombstonePayloads: number;
}): number {
  const { success, batchSize, factPayloads, tombstonePayloads } = args;
  if (success) return factPayloads;
  return Math.max(0, Math.min(factPayloads, batchSize - tombstonePayloads));
}
