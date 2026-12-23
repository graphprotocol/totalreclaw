/**
 * Nothing this plugin writes brings a forgotten fact back (#934, spec section
 * 5). The rules are core's, through the generated `../forget/guard.ts`; the
 * list is the saved one (`forget-ledger.ts`).
 */

import { createRequire } from 'node:module';
import {
  checkWrite, cleanNewSummary, ForgottenGate, mustDrop, type ForgottenEntry, type ForgottenList, type GuardCore,
} from '../forget/guard.js';
import { MemoryBeingForgottenError, submitTracked, type RecentWriteInput, type RecentWrites } from '../forget/recent-writes.js';
import { submitOutcome } from '../forget/submit-outcome.js';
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

/** Without the vectors, for checks that compare no vector: far cheaper for core to read. */
const words = (entries: ForgottenEntry[]) => entries.map(({ embedding: _, ...e }) => e);

/** For a reader of vault rows: true when the row states a forgotten fact. */
export function forgottenRow(list: ForgottenList | null): ((plaintext: string) => boolean) | undefined {
  const entries = list?.entries() ?? [];
  if (entries.length === 0) return undefined;
  const json = JSON.stringify(words(entries));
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
 * explicit save, which `guardedStore` already asked about: for it, only what
 * was forgotten since counts.
 */
export function writeGuard(list: ForgottenList | null, exempt: boolean, core: () => GuardCore = guardCore) {
  const queued: Queued[] = [];
  const asked = new Set(exempt && list ? list.entries().map((e) => e.id) : []);
  const entries = () => (list ? list.entries().filter((e) => !asked.has(e.id)) : []);

  return {
    /** Before anything is computed from the facts: drop, or clean. */
    screen(facts: ExtractedFact[]): ExtractedFact[] {
      const forgotten = words(entries());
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
     * Again right before the batch is sent: take out what was forgotten, or
     * stopped by a forget, meanwhile, with the tombstones queued for its
     * replacement.
     */
    recheck(
      payloads: unknown[], kinds: unknown[], written: Array<{ id: string }>,
      stopped: (id: string) => boolean = () => false,
    ): void {
      const forgotten = entries();
      for (let i = queued.length - 1; i >= 0; i--) {
        const q = queued[i];
        if (!stopped(q.id) && !(forgotten.length > 0 && mustDrop(core(), q, forgotten))) continue;
        const at = written.findIndex((p) => p.id === q.id);
        if (at >= 0) written.splice(at, 1);
        const length = q.to - q.from;
        payloads.splice(q.from, length);
        kinds.splice(q.from, length);
        queued.splice(i, 1);
        for (const later of queued.slice(i)) {
          later.from -= length;
          later.to -= length;
        }
      }
    },

    /** True when something queued was forgotten since `recheck`. */
    stale(): boolean {
      const forgotten = entries();
      return forgotten.length > 0 && queued.some((q) => mustDrop(core(), q, forgotten));
    },
  };
}

/**
 * Send one extraction's batch. Its rows are listed as being written, so that a
 * forget meanwhile sees them; `submit` calls `beforeSend` right before each
 * UserOp, which stops a fact forgotten meanwhile. Null when nothing is left.
 */
export async function sendGuarded<R extends { success: boolean; txHash?: string; batchSize?: number }>(opts: {
  guard: ReturnType<typeof writeGuard>;
  cache: RecentWrites;
  owner: string;
  payloads: unknown[];
  kinds: unknown[];
  written: RecentWriteInput[];
  submit: (beforeSend: () => void) => Promise<R>;
}): Promise<R | null> {
  const { guard, cache, owner, payloads, written } = opts;
  for (;;) {
    guard.recheck(payloads, opts.kinds, written, (id) => cache.isBlocked(owner, id));
    if (payloads.length === 0) return null;
    const records = [...written];
    let sends = 0;
    let stopped = false;
    const unsure = () => {
      for (const record of records) cache.recordPending(owner, record);
      cache.settlePending(owner, records.map((r) => r.id));
    };
    try {
      const result = await submitTracked({
        cache,
        owner,
        records,
        outcome: submitOutcome,
        blocked: () => guard.stale(),
        submit: (beforeSend) => opts.submit(() => {
          try {
            beforeSend();
          } catch (err) {
            stopped = true;
            throw err;
          }
          sends++;
        }),
      });
      // No receipt, or stored in part: these rows may be there.
      if (!result.success && sends > 0 && (!result.txHash || (result.batchSize ?? 0) < payloads.length)) unsure();
      return result;
    } catch (err) {
      // Nothing left yet: take the stopped facts out and send the rest.
      if ((stopped && sends === 0) || (err instanceof MemoryBeingForgottenError && sends === 0)) continue;
      throw err;
    }
  }
}

/** `memory_save` asks before it brings a forgotten fact back. */
export function guardedStore(
  store: TrMemorySaveFn,
  list: () => ForgottenList | null,
  account: { ensureInit(): Promise<unknown>; embed(text: string): Promise<number[] | null> } = {
    ensureInit: async () => {},
    embed: async () => null,
  },
): TrMemorySaveFn {
  const gates = new WeakMap<ForgottenList, ForgottenGate>();
  return async (input) => {
    await account.ensureInit(); // before this, there is no list to read
    const forgotten = list();
    if (!forgotten || forgotten.size === 0) return store(input);
    let gate = gates.get(forgotten);
    if (!gate) {
      gate = new ForgottenGate(forgotten, guardCore, pinConfirmations);
      gates.set(forgotten, gate);
    }
    // A yes counts only from a later user turn.
    const token = pinConfirmations.sameTurn(input.confirmToken) ? undefined : input.confirmToken;
    const vector = await account.embed(input.text).catch(() => null);
    const verdict = gate.check(input.text, vector, token, input.reasoning);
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
