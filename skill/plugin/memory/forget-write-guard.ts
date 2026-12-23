/**
 * Nothing this plugin writes brings a forgotten fact back (#934, spec section
 * 5). The rules are core's, through the generated `../forget/guard.ts`; the
 * list is the saved one (`forget-ledger.ts`).
 */

import { createRequire } from 'node:module';
import {
  checkWrite, cleanNewSummary, ForgottenGate, mustDrop, type ForgottenList, type GuardCore,
} from '../forget/guard.js';
import { sharedForgottenList, type SharedForgottenList } from './forget-ledger.js';
import { pinConfirmations } from './pin-confirm.js';
import type { TrMemorySaveFn } from './memory-runtime.js';
import type { ExtractedFact } from '../extraction/extractor.js';

const requireWasm = createRequire(import.meta.url);
export const guardCore = () => requireWasm('@totalreclaw/core') as GuardCore;

/** The account's saved list. Hermes on the same machine uses the same file. */
export function forgottenListFor(dir: string, mnemonic: string, encryptionKey: Buffer): SharedForgottenList {
  const eoa = (requireWasm('@totalreclaw/core') as { deriveEoa(m: string): { address: string } })
    .deriveEoa(mnemonic).address;
  return sharedForgottenList(dir, eoa, encryptionKey);
}

/** For a reader of vault rows: true when the row states a forgotten fact. */
export function forgottenRow(list: ForgottenList | null): ((plaintext: string) => boolean) | undefined {
  const entries = list?.entries() ?? [];
  if (entries.length === 0) return undefined;
  const json = JSON.stringify(entries);
  return (plaintext) => guardCore().rowHits(plaintext, json);
}

interface Queued {
  id: string;
  from: number;
  to: number;
  text: string;
  embedding: number[] | null;
  summaryBlob?: string;
}

/**
 * The automatic-write guard of one `storeExtractedFacts` call. `exempt` for an
 * explicit save, which `guardedStore` already asked about.
 */
export function writeGuard(list: ForgottenList | null, exempt: boolean, core: () => GuardCore = guardCore) {
  const queued: Queued[] = [];
  const entries = () => (exempt || !list ? [] : list.entries());

  return {
    /** Before anything is computed from the facts: drop, or clean. */
    screen(facts: ExtractedFact[]): ExtractedFact[] {
      const forgotten = entries();
      if (forgotten.length === 0) return facts;
      const out: ExtractedFact[] = [];
      for (const fact of facts) {
        if (fact.action === 'DELETE') {
          out.push(fact);
        } else if (fact.type === 'summary') {
          const blob = JSON.stringify({
            id: 'new', text: fact.text, type: 'summary', source: 'derived',
            created_at: new Date().toISOString(), schema_version: '1.0',
          });
          const cleaned = cleanNewSummary(core(), blob, forgotten);
          if (!cleaned) continue;
          out.push(cleaned.dropped === 0 ? fact : { ...fact, text: (JSON.parse(cleaned.blob) as { text: string }).text });
        } else if (!checkWrite(core(), fact.text, null, forgotten)) {
          const reason = (fact as { reasoning?: string }).reasoning;
          out.push(reason && checkWrite(core(), reason, null, forgotten)
            ? ({ ...fact, reasoning: undefined } as ExtractedFact)
            : fact);
        }
      }
      return out;
    },

    /** Note which batch payloads `[from, to)` belong to one fact. */
    queued(id: string, from: number, to: number, fact: ExtractedFact, embedding: number[] | null, blob: string): void {
      queued.push({ id, from, to, text: fact.text, embedding, ...(fact.type === 'summary' ? { summaryBlob: blob } : {}) });
    },

    /** Right before a write: true when the fact must not be stored. */
    blocks(fact: ExtractedFact, embedding: number[] | null, blob: string): boolean {
      const forgotten = entries();
      return forgotten.length > 0 && mustDrop(
        core(), { text: fact.text, embedding, ...(fact.type === 'summary' ? { summaryBlob: blob } : {}) }, forgotten,
      );
    },

    /**
     * Again right before the batch is sent: take out what was forgotten
     * meanwhile, with the tombstones queued for its replacement.
     */
    recheck(payloads: unknown[], kinds: unknown[], written: Array<{ id: string }>): void {
      const forgotten = entries();
      if (forgotten.length === 0) return;
      for (let i = queued.length - 1; i >= 0; i--) {
        const q = queued[i];
        if (!mustDrop(core(), q, forgotten)) continue;
        const at = written.findIndex((p) => p.id === q.id);
        if (at >= 0) written.splice(at, 1);
        payloads.splice(q.from, q.to - q.from);
        kinds.splice(q.from, q.to - q.from);
      }
    },
  };
}

/** `memory_save` asks before it brings a forgotten fact back. */
export function guardedStore(store: TrMemorySaveFn, list: () => ForgottenList | null): TrMemorySaveFn {
  const gates = new WeakMap<ForgottenList, ForgottenGate>();
  return async (input) => {
    const forgotten = list();
    if (!forgotten || forgotten.size === 0) return store(input);
    let gate = gates.get(forgotten);
    if (!gate) {
      gate = new ForgottenGate(forgotten, guardCore, pinConfirmations);
      gates.set(forgotten, gate);
    }
    // A yes counts only from a later user turn.
    const token = pinConfirmations.sameTurn(input.confirmToken) ? undefined : input.confirmToken;
    const verdict = gate.check(input.text, null, token, input.reasoning);
    if (verdict.kind === 'stop') {
      const { confirmation_required: asks, ...details } = verdict.result as Record<string, unknown>;
      return {
        ok: true,
        stored: 0,
        action: asks ? 'confirmation_required' : 'skipped',
        message: String(details.message ?? details.reason ?? ''),
        details: {
          ...details,
          ...(asks
            ? {
                confirmation_required: asks,
                next_step: String(details.next_step).replace('totalreclaw_remember', 'memory_save'),
              }
            : {}),
        },
      };
    }
    const result = await store(input);
    if (result.ok && result.stored > 0) {
      gate.stored(input.text, input.reasoning);
      for (const id of verdict.releaseIds) forgotten.remove(id);
    }
    return result;
  };
}
