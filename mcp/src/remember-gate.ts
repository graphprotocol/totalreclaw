/**
 * Explicit-remember write gate of `totalreclaw_remember`.
 *
 * Rule (same-fact judge plan, section 1): an explicit remember never replaces
 * a stored fact silently. On a close match the tool writes nothing and returns
 * the existing fact; the host decides: `replaces=<id>` updates it, `force=true`
 * keeps both, or it does nothing. The decision itself is core `decideWrite`
 * (modes `explicit` / `exact_only`), the same contract Hermes uses.
 *
 * Result field names follow Hermes `_gate_response` (`already_stored`,
 * `possible_duplicate`, `existing_text`, `match`, `similarity`, `pinned`,
 * `reason`); the existing fact's id is `existing_fact_id` because `fact_id`
 * on an MCP result is the id of the fact that was written.
 */

import { blobIsPinned } from './claims-helper.js';
import { pinConfirmation, type PinConfirmInput } from './pin-confirm.js';

// eslint-disable-next-line @typescript-eslint/no-var-requires
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm(): typeof import('@totalreclaw/core') {
  if (!_wasm) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    _wasm = require('@totalreclaw/core');
  }
  return _wasm!;
}

export type GateMatchKind = 'exact' | 'near_duplicate' | 'contained';

export interface GateCandidate {
  id: string;
  text: string;
  embedding?: number[] | null;
  pinned?: boolean;
  /** The stored fact's v1 source; the automatic path keeps what the user said. */
  source?: string;
}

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

export interface DecideExplicitWriteInput {
  text: string;
  /** Embedding of the new text; null when unavailable (exact match only). */
  embedding: number[] | null;
  candidates: GateCandidate[];
  /** `force=true`: keep both facts, so only an exact duplicate is stopped. */
  force?: boolean;
  /** The fact `replaces` names: left out, so a corrected fact can not bounce off the fact it corrects. */
  excludeId?: string;
  threshold?: number;
}

/** Core `decideWrite`, mode `explicit` (or `exact_only` with `force`). */
export function decideExplicitWrite(input: DecideExplicitWriteInput): GateDecision {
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
    input.force ? 'exact_only' : 'explicit',
    input.threshold,
  );
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { action: parsed.action, match: parsed.match ?? null };
}

const PINNED_NOTE = ' The existing memory is pinned and was not changed.';

/**
 * Result fields for a write the gate stopped. `null` when the gate allows the
 * write (`store`).
 */
export function gateStopResult(
  decision: GateDecision,
  toolName = 'totalreclaw_remember',
): Record<string, unknown> | null {
  const m = decision.match;
  if (decision.action === 'store' || !m) return null;
  const base = {
    success: true,
    fact_id: '',
    stored: false,
    existing_fact_id: m.fact_id,
    existing_text: m.text,
    match: m.kind,
    similarity: Math.round(m.similarity * 1000) / 1000,
    pinned: m.pinned,
  };
  const pinned = m.pinned ? PINNED_NOTE : '';
  if (decision.action === 'skip') {
    return {
      ...base,
      action: 'already_stored',
      already_stored: true,
      reason: 'This memory is already stored. Nothing was written.' + pinned,
    };
  }
  return {
    ...base,
    action: 'possible_duplicate',
    possible_duplicate: true,
    reason:
      'A similar memory is already stored; its text is in existing_text. ' +
      `If the new text corrects or updates it, call ${toolName} again with replaces="${m.fact_id}", ` +
      'then tell the user what you replaced. ' +
      'If it is a separate fact, send this one fact again with force=true. Never use force on a first try. ' +
      'If it says the same thing, do nothing.' +
      pinned,
  };
}

/** Is `action` one of the two results that write nothing and name an existing fact? */
export function isGateStopAction(action: unknown): boolean {
  return action === 'already_stored' || action === 'possible_duplicate';
}

/** `replaces` input: a non-empty string, trimmed; anything else is "not given". */
export function normalizeReplaces(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  return t.length > 0 ? t : undefined;
}

/** Some hosts send a single fact as `text`, the name the `facts[]` items use. */
export function acceptTextAsFact(args: unknown): unknown {
  const input = args as { fact?: unknown; facts?: unknown; text?: unknown } | null | undefined;
  if (typeof input?.text !== 'string' || input.fact !== undefined || input.facts !== undefined) return args;
  return { ...input, fact: input.text };
}

/**
 * Why the arguments of a remember call cannot be followed, or `null`. Without
 * this, one of the two forms would be used, or `replaces` dropped, without a word.
 */
export function rememberInputError(args: unknown): string | null {
  const input = (args ?? {}) as { fact?: unknown; facts?: unknown; replaces?: unknown };
  const facts = Array.isArray(input.facts) ? (input.facts as Array<{ replaces?: unknown } | null>) : [];
  if (facts.length > 0 && typeof input.fact === 'string' && input.fact.trim()) {
    return 'Provide either `fact` or `facts`, not both. Nothing was stored.';
  }
  if ([input, ...facts].some((i) => i?.replaces != null && typeof i.replaces !== 'string')) {
    return '`replaces` must be the id of a stored memory, as text. Nothing was stored.';
  }
  return null;
}

/** `force` input: true only for a real boolean true or the string "true". */
export function normalizeForce(raw: unknown): boolean {
  return raw === true || raw === 'true';
}

/**
 * internal#778 flow for `replaces`: replacing a pinned memory needs the user's
 * yes; the confirm_token is bound to the old id and the new text (like retype),
 * so a token issued for one text is refused for another. `null` when the replace may proceed (not pinned, or a valid
 * confirm_token), else the result fields (nothing is written). Fails closed
 * when the pin state can not be read, like the forget tool.
 */
export function pinnedReplaceResult(
  isPinned: () => boolean,
  replacesId: string,
  newText: string,
  confirm: PinConfirmInput,
): Record<string, unknown> | null {
  let pinned: boolean;
  try {
    pinned = isPinned();
  } catch {
    return {
      success: false,
      fact_id: '',
      action: 'skipped',
      replaces: replacesId,
      error: 'Could not check whether the memory named by replaces is pinned. Nothing was written.',
    };
  }
  if (!pinned) return null;
  const ask = pinConfirmation('replace', `${replacesId}|${newText}`, confirm);
  if (!ask) return null;
  return { success: false, stored: false, fact_id: '', action: 'confirmation_required', replaces: replacesId, ...ask };
}

/** Pin state of an encrypted blob the existence lookup already returned. */
export function blobHexIsPinned(
  fact: { encryptedBlob?: string | null } | null | undefined,
  decryptBlob: (hexEncryptedBlob: string) => string,
): boolean {
  const blob = fact?.encryptedBlob;
  if (!blob) return false;
  return blobIsPinned(decryptBlob(blob.startsWith('0x') ? blob.slice(2) : blob));
}

/** Result for a `replaces` id that is not an active fact of this user. */
export function replacesNotFoundResult(replacesId: string, why: 'missing' | 'inactive'): Record<string, unknown> {
  return {
    success: false,
    fact_id: '',
    action: 'skipped',
    replaces: replacesId,
    error:
      why === 'inactive'
        ? `Memory ${replacesId} was already forgotten or replaced; nothing was written. Use an id from a totalreclaw_recall result.`
        : `Memory ${replacesId} not found; nothing was written. Use an id from a totalreclaw_recall result, or call again without replaces to store it as a new memory.`,
  };
}
