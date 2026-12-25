/**
 * TotalReclaw MCP Server - Near-Duplicate Detection
 *
 * Provides cross-session / cross-vault deduplication of stored facts using
 * cosine similarity on their embeddings. This module handles:
 *
 *   1. Store-time dedup — before writing a new fact, check whether a
 *      near-duplicate already exists in the vault (findNearDuplicate).
 *   2. Supersede logic — when a near-duplicate is found, decide whether
 *      the new fact should replace or be skipped (shouldSupersede).
 *
 * Delegates core computation to `@totalreclaw/core` Rust WASM module:
 * `findNearDuplicate` and `shouldSupersede` call the corresponding core
 * functions directly.
 *
 * The threshold helper remains local (it reads process.env).
 */

// ---------------------------------------------------------------------------
// Lazy-load WASM core (same pattern as claims-helper.ts)
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-var-requires
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm(): typeof import('@totalreclaw/core') {
  if (!_wasm) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    _wasm = require('@totalreclaw/core');
  }
  return _wasm!;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Get the cosine similarity threshold for store-time dedup.
 *
 * Configurable via TOTALRECLAW_STORE_DEDUP_THRESHOLD env var.
 * Must be a number in (0, 1] (core `decideWrite` rejects 0). Falls back to 0.85 if invalid or unset.
 * Affects the rules path (explicit gate, no-LLM / kill-switch / no-answer fallback) and the poller's
 * pinned pre-check; the judged plan/resolve uses core's fixed floors, not this value.
 */
export function getStoreDedupThreshold(): number {
  const envVal = process.env.TOTALRECLAW_STORE_DEDUP_THRESHOLD;
  if (envVal !== undefined) {
    const parsed = parseFloat(envVal);
    if (!isNaN(parsed) && parsed > 0 && parsed <= 1) return parsed;
  }
  return 0.85;
}

/** Maximum candidates to compare against during store-time dedup. */
export const STORE_DEDUP_MAX_CANDIDATES = 200;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A decrypted fact candidate from the vault, with metadata for ranking. */
export interface DecryptedCandidate {
  id: string;
  text: string;
  embedding: number[] | null;
  importance: number;
  decayScore: number;
  createdAt: number;
  version: number;
  /** True when the user pinned this fact (PRD-04 DEP-5): never superseded or tombstoned by dedup. */
  pinned?: boolean;
  /** The stored fact's v1 source; the automatic path keeps what the user said. */
  source?: string;
}

/** A match result from near-duplicate detection. */
export interface NearDuplicateMatch {
  existingFact: DecryptedCandidate;
  similarity: number;
}

// ---------------------------------------------------------------------------
// Store-time dedup
// ---------------------------------------------------------------------------

/**
 * Find the best near-duplicate match for a new fact among existing candidates.
 *
 * Compares the new fact's embedding against all candidates using cosine
 * similarity. Returns the candidate with the highest similarity above the
 * threshold, or null if no match is found.
 *
 * Candidates without embeddings are skipped (fail-safe).
 *
 * @param newFactEmbedding - Embedding vector for the new fact
 * @param candidates       - Existing facts to compare against
 * @param threshold        - Cosine similarity threshold (e.g. 0.85)
 * @returns                - Best match above threshold, or null
 */
export function findNearDuplicate(
  newFactEmbedding: number[],
  candidates: DecryptedCandidate[],
  threshold: number,
): NearDuplicateMatch | null {
  const wasm = getWasm();

  const existing = candidates
    .filter((c) => c.embedding && c.embedding.length > 0)
    .map((c) => ({ id: c.id, embedding: c.embedding! }));

  if (existing.length === 0) return null;

  const bestMatchJs = (wasm as any).findBestNearDuplicate(
    JSON.stringify(newFactEmbedding),
    JSON.stringify(existing),
    threshold,
  );

  if (bestMatchJs == null) return null;

  const bestMatch: { fact_id: string; similarity: number } =
    typeof bestMatchJs === 'string' ? JSON.parse(bestMatchJs) : bestMatchJs;

  const matched = candidates.find((c) => c.id === bestMatch.fact_id);
  if (!matched) return null;

  return { existingFact: matched, similarity: bestMatch.similarity };
}

// ---------------------------------------------------------------------------
// Supersede logic
// ---------------------------------------------------------------------------

/**
 * Decide whether a new fact should supersede an existing near-duplicate.
 *
 * - Higher importance wins.
 * - Equal importance: new fact supersedes (newer is preferred).
 *
 * @param newImportance - Importance score of the new fact
 * @param existingFact  - The existing near-duplicate candidate
 * @returns             - 'supersede' if new fact should replace, 'skip' otherwise
 */
export function shouldSupersede(
  newImportance: number,
  existingFact: DecryptedCandidate,
): 'supersede' | 'skip' {
  const wasm = getWasm();
  return wasm.shouldSupersede(newImportance, existingFact.importance) ? 'supersede' : 'skip';
}

/**
 * Store-time dedup decision for a near-duplicate match (PRD-04 DEP-5).
 *
 * A pinned existing fact is never tombstoned, whether the write is explicit
 * or automatic: the new write is skipped (`skip_pinned`). Otherwise an
 * explicit remember always supersedes, and a batch write follows
 * {@link shouldSupersede}.
 */
export function dedupAction(
  existingFact: DecryptedCandidate,
  newImportance: number,
  isExplicitRemember: boolean,
): 'supersede' | 'skip' | 'skip_pinned' {
  if (existingFact.pinned) return 'skip_pinned';
  if (isExplicitRemember) return 'supersede';
  return shouldSupersede(newImportance, existingFact);
}
