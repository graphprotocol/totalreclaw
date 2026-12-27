/**
 * Managed-mode explicit remember: the per-fact decision, with its I/O injected
 * so it can be unit-tested (index.ts boots a server on import).
 *
 * Order for one fact: validate `replaces` (active fact of this owner; pinned
 * goes through the pinned confirmation flow), load the dedup candidates, run
 * core `decideWrite` without the replaced fact among the candidates, and
 * either stop (already_stored / possible_duplicate) or proceed. The caller
 * stores the new fact and, when `replaceId` is set, tombstones the old one
 * (source `mcp_replace`) after the new fact is queued. A confirmed replacement
 * of a pinned fact is compared with pinned facts alone, and is stored pinned.
 */

import { TOO_OLD, refusalIn } from './refused.js';
import { classifyForgetTarget } from '../tools/forget.js';
import {
  blobHexIsPinned,
  decideExplicitWrite,
  gateStopResult,
  pinnedReplaceResult,
  replacesNotFoundResult,
  type GateCandidate,
} from '../remember-gate.js';

type LookedUpFact = { isActive?: boolean; encryptedBlob?: string | null } | null | undefined;

export interface ReplaceTargetDeps {
  /** Existence lookup (forget's: recent-write cache first, then the subgraph). Throws when the lookup itself fails. */
  lookupFact: (id: string) => Promise<LookedUpFact>;
  /** Decrypt a hex blob (no 0x prefix) to its JSON plaintext. */
  decryptBlob: (hexEncryptedBlob: string) => string;
  logError?: (what: string, err: unknown) => void;
}

/**
 * Validate a `replaces` id. `stop` is the per-fact result to report when the
 * write must not go ahead. `pinned`: the named fact is pinned (without a
 * `stop`, the user said yes to replacing it).
 */
export async function checkReplaceTarget(
  deps: ReplaceTargetDeps,
  replacesId: string,
  newText: string,
  confirmToken: unknown,
): Promise<{ stop?: Record<string, unknown>; pinned?: boolean }> {
  let fact: LookedUpFact = null;
  let lookup: 'exists' | 'missing' | 'inactive';
  try {
    lookup = await classifyForgetTarget(async () => {
      fact = await deps.lookupFact(replacesId);
      return fact;
    });
  } catch (err) {
    deps.logError?.('Replace existence check failed', err);
    return {
      stop: {
        success: false,
        fact_id: '',
        action: 'skipped',
        replaces: replacesId,
        error: refusalIn(err)
          ? `Nothing was written. ${TOO_OLD}`
          : "Couldn't check whether the memory named by replaces exists right now; nothing was written. Try again.",
      },
    };
  }
  if (lookup !== 'exists') return { stop: replacesNotFoundResult(replacesId, lookup) };
  let pinned = false;
  const stop = pinnedReplaceResult(
    () => (pinned = blobHexIsPinned(fact, deps.decryptBlob)),
    replacesId,
    newText,
    { token: confirmToken },
  );
  return { stop: stop ?? undefined, pinned };
}

export interface ExplicitItemDeps extends ReplaceTargetDeps {
  /** Decrypted subgraph hits for the new fact. May throw: the gate then fails open (stores). */
  loadCandidates: () => Promise<GateCandidate[]>;
  log?: (line: string) => void;
}

export interface ExplicitItem {
  text: string;
  embedding: number[];
  force: boolean;
  replaces?: string;
}

export type ExplicitItemOutcome =
  | { kind: 'stop'; result: Record<string, unknown> }
  /** `pinned`: the new fact takes the place of a pinned one and is stored pinned. */
  /** `unchecked`: the duplicate check could not read the vault. */
  | { kind: 'proceed'; replaceId?: string; pinned?: boolean; unchecked?: boolean };

export async function gateExplicitItem(
  deps: ExplicitItemDeps,
  item: ExplicitItem,
  confirmToken: unknown,
  threshold: number,
): Promise<ExplicitItemOutcome> {
  let replaceId: string | undefined;
  let pinned = false;
  if (item.replaces) {
    const target = await checkReplaceTarget(deps, item.replaces, item.text, confirmToken);
    if (target.stop) return { kind: 'stop', result: target.stop };
    replaceId = item.replaces;
    pinned = !!target.pinned;
  }

  let unchecked = false;
  try {
    const candidates = await deps.loadCandidates();
    const decision = decideExplicitWrite({
      text: item.text,
      embedding: item.embedding,
      // The user confirmed exactly this text in place of the pinned fact, so a
      // close unpinned one (mostly the note automatic capture stored meanwhile)
      // does not stop it. It stays: close is not the same fact.
      candidates: pinned ? candidates.filter((c) => c.pinned) : candidates,
      force: item.force,
      excludeId: replaceId,
      threshold,
    });
    const stop = gateStopResult(decision);
    if (stop) {
      deps.log?.(
        `Store-time gate: ${String(stop.action)} ` +
          `(existing=${String(stop.existing_fact_id)}, match=${String(stop.match)}, sim=${String(stop.similarity)})`,
      );
      return { kind: 'stop', result: stop };
    }
  } catch (err) {
    // Fail-open: a gate failure must not prevent storing the fact. The answer says so.
    unchecked = true;
    deps.log?.(`Store-time dedup search failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { kind: 'proceed', replaceId, ...(pinned ? { pinned } : {}), ...(unchecked ? { unchecked } : {}) };
}
