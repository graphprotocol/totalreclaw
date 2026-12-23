/**
 * Nothing this plugin writes brings a forgotten fact back (#934, spec section
 * 5). The rules are core's, through the generated `../forget/guard.ts`; the
 * list is the saved one (`forget-ledger.ts`).
 */

import { createRequire } from 'node:module';
import {
  checkWrite, cleanNewSummary, copiesForgotten, ForgottenGate, mustDrop, type ForgottenEntry, type ForgottenList, type GuardCore,
} from '../forget/guard.js';
import { MemoryBeingForgottenError, recordSubmittedPayloads, submitTracked, type RecentWriteInput, type RecentWrites } from '../forget/recent-writes.js';
import type { BeforeSend } from '../forget/recent-writes.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { sharedForgottenList, type SharedForgottenList } from './forget-ledger.js';
import { pinConfirmations } from './pin-confirm.js';
import { toPayloadId } from '../subgraph/fact-ids.js';
import type { TrMemorySaveFn } from './memory-runtime.js';
import type { ExtractedFact } from '../extraction/extractor.js';

const requireWasm = createRequire(import.meta.url);
export const guardCore = () => requireWasm('@totalreclaw/core') as GuardCore;

/** The address that names an account's list. */
export const accountAddress = (phrase: string): string =>
  (requireWasm('@totalreclaw/core') as { deriveEoa(m: string): { address: string } }).deriveEoa(phrase).address;

/** The account's saved list. Hermes on the same machine uses the same file. */
export const forgottenListFor = (dir: string, account: string, encryptionKey: Buffer): SharedForgottenList =>
  sharedForgottenList(dir, account, encryptionKey);

/** Without the vectors, for checks that compare no vector: far cheaper for core to read. */
const words = (entries: ForgottenEntry[]) => entries.map(({ embedding: _, ...e }) => e);

const ROWS_PER_CALL = 200;

/** For a reader of vault rows: the positions of the rows that state a forgotten fact. */
export function forgottenRows(list: ForgottenList | null): ((plaintexts: string[]) => Set<number>) | undefined {
  const entries = list?.entries() ?? [];
  if (entries.length === 0) return undefined;
  const json = JSON.stringify(words(entries));
  return (plaintexts) => {
    // One core call per chunk: it prepares the entries once.
    const core = guardCore() as GuardCore & { rowsHits(rows: string, entries: string): string };
    const hits = new Set<number>();
    for (let i = 0; i < plaintexts.length; i += ROWS_PER_CALL) {
      const rows = plaintexts.slice(i, i + ROWS_PER_CALL).map((blob, j) => ({ id: String(i + j), blob }));
      try {
        for (const id of JSON.parse(core.rowsHits(JSON.stringify(rows), json)) as string[]) hits.add(Number(id));
      } catch {
        // Row by row: one that core refuses is left out, and nothing throws.
        for (const row of rows) if (copiesForgotten(core, row.blob, entries)) hits.add(Number(row.id));
      }
    }
    return hits;
  };
}

/**
 * For search, get and the "Existing memories" block: the positions of the rows
 * to leave out, because they state a forgotten fact or were just removed.
 */
export function hiddenRows(
  owner: string,
  rows: ReadonlyArray<{ id: string; plaintext: string }>,
  list: ForgottenList | null,
  writes: RecentWrites,
): Set<number> {
  const hidden = forgottenRows(list)?.(rows.map((r) => r.plaintext)) ?? new Set<number>();
  // A V2 subgraph returns `<owner>:<payload id>`; removals are listed by payload id.
  rows.forEach((r, i) => { if (writes.hides(owner, toPayloadId(owner, r.id))) hidden.add(i); });
  return hidden;
}

/**
 * Right before a memory digest is stored: it was compiled from rows read
 * earlier, so a forget made meanwhile must stop it.
 */
export function digestStop(list: () => ForgottenList | null, claim: string): () => void {
  return () => {
    if (copiesForgotten(guardCore(), claim, words(list()?.entries() ?? []))) {
      throw new Error('the digest states a forgotten memory; not stored');
    }
  };
}

interface Queued {
  id: string;
  from: number;
  to: number;
  text: string;
  embedding: number[] | null;
  summaryBlob?: string;
  reasoning?: string;
}

/**
 * The automatic-write guard of one `storeExtractedFacts` call. `askedIds` for an
 * explicit save: the entries `guardedStore` already asked about.
 */
export function writeGuard(list: ForgottenList | null, askedIds: readonly string[] = [], core: () => GuardCore = guardCore) {
  const queued: Queued[] = [];
  const asked = new Set(askedIds);
  const entries = () => (list ? list.entries().filter((e) => !asked.has(e.id)) : []);
  // Entries every queued fact was compared with: only newer ones are compared again.
  let checked: Set<string> | null = null;
  const newer = () => entries().filter((e) => !checked?.has(e.id));
  /** The text or the reasoning states one of `forgotten`. */
  const dropped = (q: Omit<Queued, 'id' | 'from' | 'to'>, forgotten: ForgottenEntry[]) =>
    mustDrop(core(), q, forgotten) || (!!q.reasoning && !!checkWrite(core(), q.reasoning, null, forgotten));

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
      const { reasoning } = fact as { reasoning?: string };
      queued.push({ id, from, to, text: fact.text, reasoning, embedding, ...(fact.type === 'summary' ? { summaryBlob: blob } : {}) });
    },

    /** Right before a write: true when the fact must not be stored. */
    blocks(fact: ExtractedFact, embedding: number[] | null, blob: string): boolean {
      const forgotten = entries();
      checked ??= new Set(forgotten.map((e) => e.id));
      const { reasoning } = fact as { reasoning?: string };
      return forgotten.length > 0 && dropped(
        { text: fact.text, reasoning, embedding, ...(fact.type === 'summary' ? { summaryBlob: blob } : {}) }, forgotten,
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
      const forgotten = newer();
      for (let i = queued.length - 1; i >= 0; i--) {
        const q = queued[i];
        if (!stopped(q.id) && !(forgotten.length > 0 && dropped(q, forgotten))) continue;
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
      checked = new Set([...(checked ?? []), ...forgotten.map((e) => e.id)]);
    },

    /** Take the stored payloads out; returns them, with the records of their facts. */
    settle<R extends { id: string }>(payloads: unknown[], kinds: unknown[], written: R[], stored: Set<unknown>) {
      const done = { payloads: [] as unknown[], kinds: [] as unknown[], records: [] as R[] };
      const gone = payloads.map((p) => stored.has(p));
      const before = (index: number) => gone.slice(0, index).filter((g) => !g).length;
      for (let i = queued.length - 1; i >= 0; i--) {
        const q = queued[i];
        if (gone.some((g, at) => g && at >= q.from && at < q.to && kinds[at] === 'fact')) {
          const at = written.findIndex((p) => p.id === q.id);
          if (at >= 0) done.records.unshift(...written.splice(at, 1));
        }
        const [from, to] = [before(q.from), before(q.to)];
        if (from === to) queued.splice(i, 1);
        else Object.assign(q, { from, to });
      }
      for (let at = payloads.length - 1; at >= 0; at--) {
        if (!gone[at]) continue;
        done.payloads.unshift(...payloads.splice(at, 1));
        done.kinds.unshift(...kinds.splice(at, 1));
      }
      return done;
    },

    /** True when something queued was forgotten since `recheck`. */
    stale(): boolean {
      const forgotten = newer();
      return forgotten.length > 0 && queued.some((q) => dropped(q, forgotten));
    },
  };
}

/**
 * Send one extraction's batch. Its rows are listed as being written, so that a
 * forget meanwhile sees them; `submit` calls `beforeSend` right before each
 * UserOp, which stops a fact forgotten meanwhile. Null when nothing is left.
 */
export async function sendGuarded<R extends {
  success: boolean; txHash?: string; batchSize?: number;
  errors?: string[]; groupResults?: unknown[]; stored?: unknown[];
}>(opts: {
  guard: ReturnType<typeof writeGuard>;
  cache: RecentWrites;
  owner: string;
  payloads: unknown[];
  kinds: unknown[];
  written: RecentWriteInput[];
  submit: (beforeSend: () => void) => Promise<R>;
}): Promise<R | null> {
  const { guard, cache, owner, payloads, kinds, written } = opts;
  const stoppedMessage = new MemoryBeingForgottenError().message;
  // What earlier rounds stored: taken out of the batch, put back at the end.
  const done = { payloads: [] as unknown[], kinds: [] as unknown[], records: [] as RecentWriteInput[] };
  let groups: unknown[] = [];
  let count = 0;
  let txHash = '';
  const whole = (result: R): R => (done.payloads.length === 0 ? result : {
    ...result,
    txHash,
    batchSize: count + (result.batchSize ?? 0),
    groupResults: [...groups, ...(result.groupResults ?? [])],
  });
  try {
    for (;;) {
      guard.recheck(payloads, kinds, written, (id) => cache.isBlocked(owner, id));
      if (payloads.length === 0) {
        return done.payloads.length === 0
          ? null
          : whole({ success: true, batchSize: 0, errors: [], groupResults: [] } as unknown as R);
      }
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
          submit: (beforeSend: BeforeSend) => {
            const go: BeforeSend = () => {
              try {
                beforeSend();
              } catch (err) {
                stopped = true;
                throw err;
              }
              sends++;
            };
            // Without this a refused send stays marked as sent (#1060).
            go.refused = () => {
              sends--;
              beforeSend.refused?.();
            };
            return opts.submit(go);
          },
        });
        // A forget stopped the later UserOps: send the unsent rest again. Only
        // when nothing else failed, or a row could be stored twice.
        if (!result.success && stopped && result.stored?.length
          && result.errors?.every((e) => e.includes(stoppedMessage))) {
          const part = guard.settle(payloads, kinds, written, new Set(result.stored));
          recordSubmittedPayloads(cache, owner, part.records, { success: true });
          done.payloads.push(...part.payloads);
          done.kinds.push(...part.kinds);
          done.records.push(...part.records);
          groups = [...groups, ...(result.groupResults ?? [])];
          count += result.batchSize ?? 0;
          txHash ||= result.txHash ?? '';
          continue;
        }
        // No receipt, or stored in part: these rows may be there.
        if (!result.success && sends > 0 && (!result.txHash || (result.batchSize ?? 0) < payloads.length)) unsure();
        return whole(result);
      } catch (err) {
        // Nothing left yet: take the stopped facts out and send the rest.
        if ((stopped && sends === 0) || (err instanceof MemoryBeingForgottenError && sends === 0)) continue;
        if (done.payloads.length === 0) throw err;
        return whole({
          success: false, batchSize: 0, groupResults: [],
          errors: [err instanceof Error ? err.message : String(err)],
        } as unknown as R);
      }
    }
  } finally {
    payloads.unshift(...done.payloads);
    kinds.unshift(...done.kinds);
    written.unshift(...done.records);
  }
}

const CHECK_OFF =
  'The list of forgotten memories cannot be read, so this save was not checked against all of it. Tell the user.';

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
  const save: TrMemorySaveFn = async (input) => {
    await account.ensureInit(); // before this, there is no list to read
    const forgotten = list();
    if (forgotten && (forgotten as Partial<SharedForgottenList>).unreadable) {
      const result = await ask(forgotten, input);
      return { ...result, details: { ...result.details, forgotten_check: CHECK_OFF } };
    }
    return forgotten && forgotten.size > 0 ? ask(forgotten, input) : store(input);
  };

  async function ask(forgotten: ForgottenList, input: Parameters<TrMemorySaveFn>[0]) {
    if (forgotten.size === 0) return store(input);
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
    // What was asked about is what is listed now; a later forget counts.
    const askedIds = forgotten.entries().map((e) => e.id);
    const result = await store({ ...input, askedIds });
    if (result.ok && result.stored > 0) {
      gate.stored(input.text, input.reasoning);
      for (const id of verdict.releaseIds) forgotten.remove(id);
    }
    return result;
  }

  return save;
}
