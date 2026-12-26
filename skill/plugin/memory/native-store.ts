// scanner-sim: allow
/**
 * The `memory_save` store closure — extracted from index.ts's `buildRecallDeps`
 * into a pure factory so the TRUTHFULNESS contract (#499) is directly unit
 * testable, not just asserted against a mock in the tool-wrapper tests
 * (#499 review, Finding 2). index.ts injects the three real dependencies
 * (init / paired-check / store) that close over its module singletons; tests
 * inject fakes and drive every branch.
 *
 * The domain defaulting (type→'claim', importance→8, source→'user',
 * action→'ADD', confidence→1.0) lives here — the historic
 * totalreclaw_remember → storeExtractedFacts wiring (regression-guarded by
 * extraction/store-dedup-wiring.test.ts scenario 6). importance 8 is the
 * explicit-remember weight (above auto-extraction's 6-7 so an explicit
 * remember wins a store-time collision).
 */
import type { ExtractedFact } from '../extraction/extractor.js';
import type { TrMemorySaveFn, TrMemorySaveInput, TrMemorySaveResult } from './memory-runtime.js';
import type { ExplicitGateInput, ExplicitGateOutcome } from './explicit-gate.js';

/**
 * The three dependencies the store closure needs, each closing over index.ts's
 * live module state so hot-reload pairing is honored at call time:
 * - `ensureInit`  — resolve the paired-account context (may throw on failure);
 * - `isPaired`    — read the current precondition (encryptionKey/dedupKey/
 *                   authKeyHex/userId/apiClient present AND not needsSetup),
 *                   evaluated AFTER ensureInit so a hot-reload-completed pair
 *                   counts;
 * - `storeFacts`  — the real storeExtractedFacts pipeline; returns the count
 *                   of NEWLY persisted facts (0 on dedup/skip), throws on an
 *                   on-chain/store failure. `skipStoreGate` tells it the
 *                   explicit gate already ran, so the auto gate is skipped.
 * - `gate`        — the explicit write gate (same-fact judge plan, P3c): runs
 *                   before storing, and stops with `already_stored` /
 *                   `possible_duplicate` / `confirmation_required` or an
 *                   error. Optional so a store with no gate keeps the old
 *                   behaviour (tests).
 */
export interface NativeStoreCtx {
  ensureInit: () => Promise<void>;
  isPaired: () => boolean;
  storeFacts: (
    facts: ExtractedFact[],
    opts?: { skipStoreGate?: boolean; askedIds?: string[]; pinned?: boolean; removeOnly?: string },
  ) => Promise<number>;
  gate?: (input: ExplicitGateInput) => Promise<ExplicitGateOutcome>;
}

/**
 * Build the truthful `memory_save` store fn. Return semantics (the whole point
 * of #499 — never report success on a non-persist):
 * - init throws            → `{ ok:false, stored:0, error:'setup incomplete: …' }`
 * - not paired             → `{ ok:false, stored:0, error:'not paired — …' }`
 * - storeFacts throws      → `{ ok:false, stored:0, error:<msg> }`
 * - gate stops             → `{ ok:true,  stored:0, action, message, details }`
 *                            (already_stored / possible_duplicate /
 *                            confirmation_required) or `{ ok:false, … }`
 *                            for a bad `replaces`
 * - storeFacts returns 0   → `{ ok:true,  stored:0 }` (a later check dropped
 *                            the write — agent never says "Saved")
 * - storeFacts returns >=1 → `{ ok:true,  stored:n }`
 */
export function buildNativeStore(ctx: NativeStoreCtx): TrMemorySaveFn {
  return async (input: TrMemorySaveInput): Promise<TrMemorySaveResult> => {
    try {
      await ctx.ensureInit();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, stored: 0, error: `setup incomplete: ${msg}` };
    }

    if (!ctx.isPaired()) {
      return { ok: false, stored: 0, error: 'not paired — complete TotalReclaw setup first' };
    }

    let replaceId: string | undefined;
    let pinned: boolean | undefined;
    let unchecked: boolean | undefined;
    if (ctx.gate) {
      try {
        const outcome = await ctx.gate({
          text: input.text,
          entities: input.entities,
          force: input.force,
          replaces: input.replaces,
          confirmToken: input.confirmToken,
        });
        if (outcome.kind === 'stop') return outcome.result;
        if (outcome.kind === 'remove') {
          await ctx.storeFacts([], { skipStoreGate: true, removeOnly: outcome.replaceId }).catch((e) => {
            const why = e instanceof Error ? e.message : String(e);
            throw new Error(`the new memory was already stored, but removing the old one failed. ${why}`);
          });
          return {
            ok: true,
            stored: 0,
            action: 'replaced',
            message: 'The new memory was already stored. The old one is now removed.',
            details: { replaced_fact_id: outcome.replaceId },
          };
        }
        replaceId = outcome.replaceId;
        pinned = outcome.pinned;
        unchecked = outcome.unchecked;
      } catch (e) {
        // A bad `replaces` must never fall through to a plain store.
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, stored: 0, error: msg };
      }
    } else if (input.replaces) {
      return { ok: false, stored: 0, error: 'replaces is not supported by this store' };
    }

    // `replaces` goes through the sink's UPDATE-with-id path: it skips the
    // near-duplicate gate (the explicit gate already ran) and tombstones the
    // old fact only after the new one has passed every check.
    const fact: ExtractedFact = {
      text: input.text,
      type: input.type ?? 'claim',
      importance: input.importance ?? 8,
      action: replaceId ? 'UPDATE' : 'ADD',
      ...(replaceId ? { existingFactId: replaceId } : {}),
      confidence: 1.0,
      source: 'user',
      ...(input.entities ? { entities: input.entities } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    };

    try {
      const asked = input.askedIds ? { askedIds: input.askedIds } : undefined;
      const pin = pinned ? { pinned } : undefined;
      const stored = await ctx.storeFacts([fact], ctx.gate ? { skipStoreGate: true, ...pin, ...asked } : asked);
      if (!ctx.gate) return { ok: true, stored };
      if (stored > 0) {
        return replaceId
          ? { ok: true, stored, action: 'replaced', details: { replaced_fact_id: replaceId, ...pin }, ...(unchecked ? { duplicate_check: 'not_done' as const } : {}) }
          : {
              ok: true,
              stored,
              action: 'stored',
              ...(unchecked
                ? {
                    duplicate_check: 'not_done' as const,
                    message: 'Saved, but the existing memories could not be read, so it was not checked for duplicates.',
                  }
                : {}),
            };
      }
      return { ok: true, stored: 0, action: 'skipped' };
    } catch (e) {
      // Split batch: the new fact landed and the removal did not.
      if (replaceId && (e as { oldRemains?: boolean }).oldRemains) {
        return {
          ok: true,
          stored: 1,
          action: 'stored',
          message:
            `The new memory is stored${pinned ? ' and pinned' : ''}, but the old memory ${replaceId} was not removed ` +
            'and may still be there. Tell the user. If they want it removed, call memory_save again with the same ' +
            'text and replaces.',
          details: { old_fact_id: replaceId, ...(pinned ? { pinned } : {}) },
        };
      }
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, stored: 0, error: msg };
    }
  };
}
