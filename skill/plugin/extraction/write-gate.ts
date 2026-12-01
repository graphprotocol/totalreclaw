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

/**
 * The one store-time decision: candidates in, store / skip / supersede out.
 *
 * SEAM (plan section 7, P3b judge): when core 2.8.0 is published, the judge
 * goes between the plan and the resolve below:
 *
 *   plan = core.planJudgedWrite(text, embedding, candidates)   // pure
 *   verdicts = await judge(plan.pairs)                          // plugin LLM
 *   decision = core.resolveJudgedWrite(text, plan, verdicts)    // pure
 *
 * `resolveJudgedWrite` maps SAME/SUBSET → skip, UPDATE/NEGATION → supersede,
 * RELATED/UNRELATED → store, and falls back to today's rules (this function's
 * `auto` result) when a verdict is missing. A supersede match is never a
 * pinned candidate: the plan only judges unpinned candidates.
 *
 * TODO(plan section 7 / P3b judge): insert the judge call; until then the
 * rules decide and this function never returns `supersede`.
 */
export function decideStoreTime(input: StoreTimeInput): StoreTimeDecision {
  const rules = planStoreTimeWrite(input);
  // (judge goes here)
  // Defence in depth: whatever decides, a pinned fact is never superseded.
  if (rules.action === 'supersede' && rules.match?.pinned) {
    return { action: 'skip', match: rules.match };
  }
  return rules;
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

export function possibleDuplicateText(existingText: string, factId: string, toolName = 'memory_save'): string {
  return (
    `A similar memory is already stored: "${existingText}". ` +
    `If the new text corrects or updates it, call ${toolName} again with replaces="${factId}". ` +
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
