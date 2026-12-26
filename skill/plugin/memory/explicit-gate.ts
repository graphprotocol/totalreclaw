/**
 * Explicit `memory_save` gate, with its I/O injected so it is unit-testable
 * (index.ts boots the plugin on import).
 *
 * Order for one fact (same as MCP `gateExplicitItem`): validate `replaces`
 * (an active fact of this owner; a pinned one goes through the confirmation
 * flow), load the dedup candidates, run core `decideWrite` without the
 * replaced fact among the candidates, and either stop (`already_stored` /
 * `possible_duplicate`) or proceed. The caller stores the new fact and, when
 * `replaceId` is set, tombstones the old one after the new fact has passed
 * every check. A confirmed replacement of a pinned fact is compared with
 * pinned facts alone, and is stored pinned. When a pinned fact with exactly
 * this text is already stored, only the named one is removed.
 */

import { llmErrorLabel } from '../llm/llm-error-label.js';
import type { DecryptedCandidate } from '../extraction/consolidation.js';
import { decideExplicitWrite, gateStop } from '../extraction/write-gate.js';
import { pinConfirmations, pinReplaceConfirmation, type ConfirmationStore } from './pin-confirm.js';
import type { TrMemorySaveResult } from './memory-runtime.js';

export type ReplaceLookup =
  | { status: 'exists'; pinned: boolean }
  | { status: 'missing' }
  | { status: 'inactive' };

export interface ExplicitGateDeps {
  /** Look up the fact `replaces` names. Throws when the lookup itself fails. */
  lookupReplaceTarget: (id: string) => Promise<ReplaceLookup>;
  /** Embedding + LSH buckets of the new text, or null when unavailable. */
  embed: (text: string) => Promise<{ embedding: number[]; lshBuckets: string[] } | null>;
  /** Decrypted vault hits for the new fact. May throw: the gate then fails open (stores). */
  loadCandidates: (
    text: string,
    entities: ReadonlyArray<{ name: string }> | undefined,
    lshBuckets: string[],
    onPartial?: () => void,
  ) => Promise<DecryptedCandidate[]>;
  threshold: number;
  /**
   * Payload id of the id `replaces` names, from either id form in any case.
   * Throws for an empty id or another account's id; the write is then refused
   * before anything is stored. Omit where ids have a single form.
   */
  normalizeId?: (id: string) => string;
  confirmStore?: ConfirmationStore;
  log?: (msg: string) => void;
}

export interface ExplicitGateInput {
  text: string;
  entities?: ReadonlyArray<{ name: string }>;
  force?: boolean;
  replaces?: string;
  confirmToken?: string;
}

export type ExplicitGateOutcome =
  | { kind: 'stop'; result: TrMemorySaveResult }
  /** The new text is already stored pinned: only the named fact is removed. */
  | { kind: 'remove'; replaceId: string }
  /**
   * `pinned`: the new fact takes the place of a pinned one and is stored pinned.
   * `unchecked`: the existing memories could not be read in full.
   */
  | { kind: 'proceed'; replaceId?: string; pinned?: boolean; unchecked?: boolean };

export async function gateExplicitSave(
  deps: ExplicitGateDeps,
  input: ExplicitGateInput,
): Promise<ExplicitGateOutcome> {
  let replaceId: string | undefined;
  let pinned = false;
  // Read before the first await: another sender may write during the lookup.
  const speaker = (deps.confirmStore ?? pinConfirmations).currentSpeaker;

  if (input.replaces) {
    let id = input.replaces;
    if (deps.normalizeId) {
      try {
        id = deps.normalizeId(id);
      } catch (err) {
        deps.log?.(`Replace id refused: ${err instanceof Error ? err.message : String(err)}`);
        return {
          kind: 'stop',
          result: {
            ok: false,
            stored: 0,
            error: `Memory ${input.replaces} is not one of this account's memories; nothing was written. Use an id from a memory_search result.`,
          },
        };
      }
    }
    let lookup: ReplaceLookup;
    try {
      lookup = await deps.lookupReplaceTarget(id);
    } catch (err) {
      deps.log?.(`Replace existence check failed: ${err instanceof Error ? err.message : String(err)}`);
      return {
        kind: 'stop',
        result: {
          ok: false,
          stored: 0,
          error: "Couldn't check whether the memory named by replaces exists or is pinned right now; nothing was written. Try again.",
        },
      };
    }
    if (lookup.status !== 'exists') {
      return {
        kind: 'stop',
        result: {
          ok: false,
          stored: 0,
          error:
            lookup.status === 'inactive'
              ? `Memory ${id} was already forgotten or replaced; nothing was written. Use an id from a memory_search result.`
              : `Memory ${id} not found; nothing was written. Use an id from a memory_search result, or call again without replaces to store it as a new memory.`,
        },
      };
    }
    if (lookup.pinned) {
      const ask = pinReplaceConfirmation(id, input.text, input.confirmToken, deps.confirmStore, speaker);
      if (ask) {
        return {
          kind: 'stop',
          result: {
            ok: true,
            stored: 0,
            action: 'confirmation_required',
            message: ask.message,
            details: { replaces: id, ...ask },
          },
        };
      }
    }
    replaceId = id;
    pinned = lookup.pinned;
  }

  let unchecked = false;
  try {
    const emb = await deps.embed(input.text);
    const candidates = await deps.loadCandidates(input.text, input.entities, emb?.lshBuckets ?? [], () => { unchecked = true; });
    const decision = decideExplicitWrite({
      text: input.text,
      embedding: emb?.embedding ?? null,
      // The user confirmed exactly this text in place of the pinned fact, so a
      // close unpinned one (mostly the note automatic extraction stored
      // meanwhile) does not stop it. It stays: close is not the same fact.
      candidates: pinned ? candidates.filter((c) => c.pinned) : candidates,
      force: input.force,
      excludeId: replaceId,
      threshold: deps.threshold,
    });
    const stop = gateStop(decision);
    // The user said yes to replacing `replaceId` with this text, and it is
    // already there: what is left is the removal (a split batch can lose it).
    if (pinned && replaceId && stop?.action === 'already_stored' && stop.fields.existing_fact_id !== replaceId) {
      return { kind: 'remove', replaceId };
    }
    if (stop) {
      deps.log?.(
        `Explicit write gate: ${stop.action} (existing=${String(stop.fields.existing_fact_id)}, ` +
          `match=${String(stop.fields.match)}, sim=${String(stop.fields.similarity)})`,
      );
      return {
        kind: 'stop',
        result: { ok: true, stored: 0, action: stop.action, message: stop.reason, details: stop.fields },
      };
    }
  } catch (err) {
    // Fail open: a gate failure must not prevent storing the fact.
    if ((err as { name?: string } | null)?.name === 'VaultReadError') unchecked = true;
    deps.log?.(`Explicit write gate failed (proceeding with store): ${llmErrorLabel(err)}`);
  }
  return { kind: 'proceed', replaceId, ...(pinned ? { pinned } : {}), ...(unchecked ? { unchecked } : {}) };
}
