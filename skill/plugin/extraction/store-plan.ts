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
import { piiDecision } from '../forget/pii-check.js';
import { protectedTargetReason, type ProtectedReason } from '../forget/protected-target.js';

export type SkipReason = 'noop' | 'delete_without_id' | 'near_duplicate' | 'pinned_target' | 'target_unreadable' | 'kept_target';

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

/** What is known of a stored fact an automatic write would replace. */
export interface Target {
  pinned: boolean;
  /** Null when not read. */
  text: string | null;
  source: string | null;
}

/** A target from the loaded candidates, else read by id; `unknown` fails closed. */
async function findTarget(
  id: string,
  list: DecryptedCandidate[] | null,
  deps: PlanDeps,
): Promise<Target | 'unknown'> {
  const hit = list?.find((c) => c.id === id);
  if (hit) return { pinned: !!hit.pinned, text: hit.text, source: hit.source ?? null };
  if (!deps.lookupTargetPin) return { pinned: false, text: null, source: null };
  try {
    const state = await deps.lookupTargetPin(id);
    if (typeof state !== 'string' || state === 'unknown') return state;
    return { pinned: state === 'pinned', text: null, source: null };
  } catch {
    return 'unknown';
  }
}

/** Why automatic memory must not replace `target` with `fact` (protected-target.ts). */
function keptReason(
  fact: ExtractedFact,
  target: { text: string | null; source: string | null },
  relation?: string | null,
): ProtectedReason | null {
  return protectedTargetReason({
    newSource: fact.source,
    newText: fact.text,
    relation,
    targetText: target.text,
    targetSource: target.source,
    textAllowed: (t) => piiDecision(t).decision === 'allow',
  });
}

/**
 * Drop the contradiction resolver's replacements that automatic memory must not
 * make; the new fact is then stored next to the old one. An explicit write
 * (`skipGate`) is left alone.
 */
export async function withoutKeptTargets<T extends ResolverDecisionLike>(
  fact: ExtractedFact,
  decisions: T[],
  deps: PlanDeps,
): Promise<T[]> {
  if (deps.skipGate) return decisions;
  const out: T[] = [];
  for (const d of decisions) {
    if (d.action === 'supersede_existing' && d.existingFactId) {
      const list = await deps.loadCandidates().catch(() => null);
      const target = await findTarget(d.existingFactId, list, deps);
      const reason = target === 'unknown' ? 'target_unreadable'
        : target.pinned ? 'pinned_target' : keptReason(fact, target);
      if (reason) {
        deps.log?.(`Auto-resolve: ${d.existingFactId.slice(0, 10)}… not replaced (reason=${reason})`);
        continue;
      }
    }
    out.push(d);
  }
  return out;
}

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
  lookupTargetPin?: (id: string) => Promise<'pinned' | 'unpinned' | 'unknown' | Target>;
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
  const targetOf = async (id: string): Promise<Target | 'unknown'> =>
    deps.skipGate ? { pinned: false, text: null, source: null } : findTarget(id, await candidates(), deps);

  if (fact.action === 'DELETE') {
    if (!fact.existingFactId) return { kind: 'skip', reason: 'delete_without_id' };
    const target = await targetOf(fact.existingFactId);
    if (target === 'unknown') {
      return { kind: 'skip', reason: 'target_unreadable', matchId: fact.existingFactId };
    }
    if (target.pinned) {
      return { kind: 'skip', reason: 'pinned_target', matchId: fact.existingFactId };
    }
    const reason = deps.skipGate ? null : keptReason(fact, target);
    if (reason) {
      log(`DELETE dropped, the stored memory stays (reason=${reason})`);
      return { kind: 'skip', reason: 'kept_target', matchId: fact.existingFactId };
    }
    return { kind: 'delete', targetId: fact.existingFactId };
  }

  let updateTarget: string | undefined;
  /** A stored fact this one may not replace: by the rules it is not its near duplicate either. */
  let keptId: string | undefined;
  if (fact.action === 'UPDATE' && fact.existingFactId) {
    const target = await targetOf(fact.existingFactId);
    if (target === 'unknown') {
      log(`An UPDATE target could not be read: not replacing it, treating as ADD`);
    } else if (target.pinned) {
      log(`UPDATE target ${fact.existingFactId.slice(0, 10)}… is pinned: not replacing it, treating as ADD`);
    } else {
      const reason = deps.skipGate ? null : keptReason(fact, target);
      if (reason) {
        log(`UPDATE target not replaced (reason=${reason}), treating as ADD`);
        if (reason === 'inferred_source' || reason === 'target_source_unknown') keptId = fact.existingFactId;
      } else {
        updateTarget = fact.existingFactId;
      }
    }
  }
  if (updateTarget) return { kind: 'store', replaceId: updateTarget, replaceSource: 'update' };

  // Without an embedding (no model) core still finds the same text.
  if (!deps.gateEnabled || deps.skipGate) return { kind: 'store' };

  let pool = (await candidates()) ?? [];
  while (pool.length > 0) {
    let decision;
    try {
      decision = await decideStoreTime(
        { text: fact.text, embedding, candidates: pool, threshold: deps.threshold },
        deps.judge,
      );
    } catch (err) {
      log(`Store-time gate failed (proceeding with store): ${errLabel(err)}`);
      break;
    }
    const match = decision.match;
    // An id that was not compared ends the loop: it would never leave the pool.
    if (!match || decision.action === 'store' || !pool.some((c) => c.id === match.id)) break;
    const others = () => pool.filter((c) => c.id !== match.id);
    if (decision.action === 'skip') {
      // As Hermes: of a kept target only an exact copy or a judged repeat drops the new fact.
      const repeat = decision.judged && ['SAME', 'SUBSET'].includes(decision.relation ?? '');
      if (match.id === keptId && !repeat && match.kind !== 'exact') {
        pool = others();
        continue;
      }
      return { kind: 'skip', reason: 'near_duplicate', matchId: match.id, similarity: match.similarity };
    }
    const target = pool.find((c) => c.id === match.id);
    const reason = keptReason(fact, { text: target?.text ?? null, source: target?.source ?? null }, decision.relation);
    if (!reason) {
      return { kind: 'store', replaceId: match.id, replaceSource: 'supersede', inheritedImportance: match.importance };
    }
    log(`Store-time gate: ${match.id.slice(0, 10)}… not replaced (reason=${reason})`);
    if (reason !== 'inferred_source' && reason !== 'target_source_unknown') break;
    keptId = match.id;
    pool = others();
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
