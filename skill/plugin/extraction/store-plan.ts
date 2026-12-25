/**
 * Per-fact write plan for the auto-extraction sink (`storeExtractedFacts`).
 *
 * Pure, with the vault read injected, so every outcome is unit-testable
 * (index.ts boots the plugin on import). The sink calls `planFactWrite`
 * before encrypting anything, then `resolveReplacements` after the entity
 * contradiction resolver has answered.
 *
 * Rule that shapes both: a tombstone is queued only AFTER the replacement
 * that justifies it has passed every check. Before this module an UPDATE with
 * an id queued its tombstone first; a later near-duplicate skip or a
 * contradiction `skip_new` then dropped the replacement and the old fact was
 * lost with nothing stored in its place.
 */

import { ExtractionFailedError } from './extractor.js';
import type { ExtractedFact } from './extractor.js';
import type { DecryptedCandidate } from './consolidation.js';
import { decideStoreTime, type StoreTimeJudge } from './write-gate.js';

export type SkipReason = 'noop' | 'delete_without_id' | 'near_duplicate' | 'pinned_target' | 'target_unreadable';

export type FactPlan =
  /** Write nothing. */
  | { kind: 'skip'; reason: SkipReason; matchId?: string; similarity?: number }
  /** DELETE with an id: tombstone it, store nothing. */
  | { kind: 'delete'; targetId: string }
  /**
   * Store the fact. `replaceId` is the stored fact to tombstone once the
   * replacement has passed every check (UPDATE with an id, or a supersede
   * decision). `inheritImportanceFrom` is set for a supersede decision.
   */
  | { kind: 'store'; replaceId?: string; replaceSource?: 'update' | 'supersede'; inheritedImportance?: number };

export interface PlanDeps {
  /** Candidates for this fact (decrypted, with pin state). May throw: the gate then fails open. */
  loadCandidates: () => Promise<DecryptedCandidate[]>;
  threshold: number;
  /** Run the store-time gate (`STORE_DEDUP_ENABLED`). */
  gateEnabled: boolean;
  /**
   * The caller already ran its own gate AND its own pin check (explicit
   * `memory_save`, which confirms a pinned `replaces` with the user): skip the
   * store-time gate and the pinned-target check.
   */
  skipGate?: boolean;
  /** The same-fact judge for this cycle (omit: the rules decide). */
  judge?: StoreTimeJudge;
  /**
   * Payload id of an id the extractor named, from either id form. Throws for an
   * empty id or another account's id: the id is then dropped (a DELETE is
   * skipped, an UPDATE is planned as an ADD) and nothing is tombstoned.
   */
  normalizeId?: (id: string) => string;
  /**
   * Pin state of a stored fact that is not in the candidate list. `unknown`
   * (no row, another account, unreadable) is never read as "not pinned": a
   * DELETE is skipped and an UPDATE is planned as an ADD.
   */
  lookupTargetPin?: (id: string) => Promise<'pinned' | 'unpinned' | 'unknown'>;
  log?: (msg: string) => void;
}

/**
 * Decide what the sink does with one fact.
 *
 * - NOOP → skip.
 * - DELETE with an id → delete (unless the target is a pinned fact we can see).
 * - DELETE without an id → skip. It used to fall through to the store path,
 *   which stored the text of a fact the extractor meant to delete.
 * - UPDATE with an id → store, replacing that id. Skips the near-duplicate gate
 *   (as in Python): the extractor chose this exact target. A visible pinned
 *   target is not replaced; the fact is then planned as an ADD.
 * - ADD → the store-time gate (`decideStoreTime`): store / skip / supersede.
 */
/** What a log line may say about an error: its name and the HTTP status, never its message. */
export function errLabel(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  const name = err instanceof Error ? err.name : typeof err;
  return typeof status === 'number' ? `${name} http=${status}` : name;
}

/** For a log line about an extraction or store failure: fixed words or the error type, never its text. */
export function failureLabel(err: unknown): string {
  return err instanceof ExtractionFailedError ? String(err.message) : errLabel(err);
}

export async function planFactWrite(
  fact: ExtractedFact,
  embedding: number[] | null,
  deps: PlanDeps,
): Promise<FactPlan> {
  const log = deps.log ?? (() => {});

  if (fact.action === 'NOOP') return { kind: 'skip', reason: 'noop' };

  // Ids from the model become payload ids first (either form, any case).
  if (fact.existingFactId && deps.normalizeId) {
    try {
      fact = { ...fact, existingFactId: deps.normalizeId(fact.existingFactId) };
    } catch (err) {
      log(`Store plan: dropped a memory id that is not one of this account's (${errLabel(err)})`);
      fact = { ...fact, existingFactId: undefined };
    }
  }

  // The vault read is lazy and shared by the pin check and the gate.
  let cached: Promise<DecryptedCandidate[] | null> | null = null;
  const candidates = (): Promise<DecryptedCandidate[] | null> => {
    if (!cached) {
      cached = deps.loadCandidates().catch((err) => {
        // Fail open for the gate: a read failure must not prevent storing.
        log(`Store-time candidate load failed (proceeding): ${errLabel(err)}`);
        return null;
      });
    }
    return cached;
  };
  const targetPinState = async (id: string): Promise<'pinned' | 'unpinned' | 'unknown'> => {
    if (deps.skipGate) return 'unpinned';
    const list = await candidates();
    const hit = list?.find((c) => c.id === id);
    if (hit) return hit.pinned ? 'pinned' : 'unpinned';
    if (!deps.lookupTargetPin) return 'unpinned';
    try {
      return await deps.lookupTargetPin(id);
    } catch {
      return 'unknown';
    }
  };

  if (fact.action === 'DELETE') {
    if (!fact.existingFactId) return { kind: 'skip', reason: 'delete_without_id' };
    const state = await targetPinState(fact.existingFactId);
    if (state === 'pinned') {
      return { kind: 'skip', reason: 'pinned_target', matchId: fact.existingFactId };
    }
    if (state === 'unknown') {
      return { kind: 'skip', reason: 'target_unreadable', matchId: fact.existingFactId };
    }
    return { kind: 'delete', targetId: fact.existingFactId };
  }

  let updateTarget: string | undefined;
  if (fact.action === 'UPDATE' && fact.existingFactId) {
    const state = await targetPinState(fact.existingFactId);
    if (state === 'pinned') {
      log(`UPDATE target ${fact.existingFactId.slice(0, 10)}… is pinned: not replacing it, treating as ADD`);
    } else if (state === 'unknown') {
      log(`An UPDATE target could not be read: not replacing it, treating as ADD`);
    } else {
      updateTarget = fact.existingFactId;
    }
  }
  if (updateTarget) return { kind: 'store', replaceId: updateTarget, replaceSource: 'update' };

  // Without an embedding (no model) core still finds the same text.
  if (!deps.gateEnabled || deps.skipGate) return { kind: 'store' };

  const list = await candidates();
  if (!list || list.length === 0) return { kind: 'store' };

  let decision;
  try {
    decision = await decideStoreTime(
      { text: fact.text, embedding, candidates: list, threshold: deps.threshold },
      deps.judge,
    );
  } catch (err) {
    log(`Store-time gate failed (proceeding with store): ${errLabel(err)}`);
    return { kind: 'store' };
  }

  if (decision.action === 'skip' && decision.match) {
    return { kind: 'skip', reason: 'near_duplicate', matchId: decision.match.id, similarity: decision.match.similarity };
  }
  if (decision.action === 'supersede' && decision.match) {
    return {
      kind: 'store',
      replaceId: decision.match.id,
      replaceSource: 'supersede',
      inheritedImportance: decision.match.importance,
    };
  }
  return { kind: 'store' };
}

export interface ResolverDecisionLike {
  action: 'supersede_existing' | 'skip_new' | 'no_contradiction' | string;
  existingFactId?: string;
}

export interface ResolvedWrite {
  /** The replacement was dropped (a resolver `skip_new`): write nothing, tombstone nothing. */
  dropped: boolean;
  /** Old fact ids to tombstone, de-duplicated, only when not dropped. */
  tombstones: string[];
}

/**
 * Combine the plan's replacement and the contradiction resolver's decisions.
 *
 * - Any `skip_new` drops the replacement AND every tombstone: the plan's own,
 *   and the resolver's `supersede_existing` ones (a later `skip_new` used to
 *   leave earlier tombstones queued for a fact that was never written).
 * - Otherwise: the plan's `replaceId` plus the resolver's supersede ids, once
 *   each. The judge/gate and the resolver therefore never both tombstone the
 *   same old id; `alreadyTombstoned` carries ids queued earlier in the batch.
 */
export function resolveReplacements(
  plan: Extract<FactPlan, { kind: 'store' }>,
  resolver: ResolverDecisionLike[],
  alreadyTombstoned: ReadonlySet<string> = new Set(),
  opts: { explicitReplace?: boolean } = {},
): ResolvedWrite {
  // An explicit `replaces` was decided by the host (and a pinned target was
  // confirmed by the user): the resolver's decisions about the named id are
  // ignored. Auto UPDATEs keep the veto.
  if (opts.explicitReplace && plan.replaceId) {
    const named = plan.replaceId;
    resolver = resolver.filter((d) => d.existingFactId !== named);
  }
  if (resolver.some((d) => d.action === 'skip_new')) return { dropped: true, tombstones: [] };
  const ids: string[] = [];
  const add = (id: string | undefined) => {
    if (id && !ids.includes(id) && !alreadyTombstoned.has(id)) ids.push(id);
  };
  add(plan.replaceId);
  for (const d of resolver) if (d.action === 'supersede_existing') add(d.existingFactId);
  return { dropped: false, tombstones: ids };
}
