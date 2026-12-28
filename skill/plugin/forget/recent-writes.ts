// GENERATED from mcp/src/subgraph/recent-writes.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * In-memory record of what THIS process wrote, so id-based tools (pin,
 * unpin, retype, set_scope, forget) work on a fact saved seconds ago, before
 * the subgraph indexes it (#701).
 *
 * Holds ciphertext and ids only: no plaintext, no keys. Never persisted
 * (this module must not import fs), bounded by TTL, keyed by owner, and
 * cleared on account swap by the caller. There is no entry count limit: a row
 * that fell off the list could stay after a forget said complete (#934). A row
 * that waits to be sent, or is being sent, does not expire either.
 */

import type { SubgraphSearchFact } from './shims.js';
import { markNotSent } from './submit-outcome.js';

/** A row the index did not know is asked about again after this, not for every fact of a batch. */
const ASK_AGAIN_MS = 30_000;
export const RECENT_WRITES_TTL_MS = 900_000; // 15 min, same as Hermes write_gate
/** The blob pin / retype / forget / remember write for a tombstone. */
export const TOMBSTONE_BLOB_HEX = Buffer.from('tombstone').toString('hex');

export interface RecentWriteInput {
  id: string;
  encryptedBlob: string;
  decayScore: number | string;
  timestamp: string;
  encryptedEmbedding?: string | null;
}

/** A batch that copies the content of `replaces` into a new row. */
export interface Rewrite {
  replaces: string;
  records: RecentWriteInput[];
  /** Plaintext of the new row, so that it is not a forgotten memory again (#934). */
  blob: string;
}

interface Stamped<T> {
  at: number;
  value: T;
}

export class RecentWrites {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private entries = new Map<string, Stamped<SubgraphSearchFact>>();
  private tombstones = new Map<string, Stamped<true>>();
  /** Rows a removal was queued or sent for. It may still be on its way, or have failed. */
  private removals = new Map<string, Stamped<true>>();
  /** Rows a search has returned: the copy here is not compared any more. */
  private indexed = new Map<string, Stamped<true>>();
  private asked = new Map<string, Stamped<true>>();
  /** Rows being sent, or sent with an unknown outcome: they may be stored. */
  private pending = new Map<string, Stamped<SubgraphSearchFact>>();
  /** Pending rows that wait or are being sent: never dropped. */
  private underWay = new Set<string>();
  /** Ids a running forget is removing, with the number of forgets that hold each. */
  private removing = new Map<string, number>();
  /** Pending rows whose UserOp is going out: they can no longer be stopped. */
  private sent = new Set<string>();
  /** Rows a forget stopped before they left: they are never sent. */
  private blocked = new Set<string>();

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? RECENT_WRITES_TTL_MS;
    this.now = opts.now ?? Date.now;
  }

  private key(owner: string, factId: string): string {
    return `${owner.toLowerCase()}|${factId}`;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [k, v] of this.pending) {
      if (v.at >= cutoff) break; // insertion order == age order
      if (!this.underWay.has(k)) this.pending.delete(k);
    }
    for (const m of [this.entries, this.tombstones, this.removals, this.indexed, this.asked] as Array<Map<string, Stamped<unknown>>>) {
      for (const [k, v] of m) {
        if (v.at < cutoff) m.delete(k);
        else break; // insertion order == age order
      }
    }
  }

  private row(input: RecentWriteInput): SubgraphSearchFact {
    const parsed = Math.floor(Date.parse(input.timestamp) / 1000);
    const seconds = Number.isNaN(parsed) ? Math.floor(this.now() / 1000) : parsed;
    return {
      id: input.id,
      encryptedBlob: input.encryptedBlob.startsWith('0x') ? input.encryptedBlob.slice(2) : input.encryptedBlob,
      encryptedEmbedding: input.encryptedEmbedding ?? null,
      decayScore: String(input.decayScore),
      timestamp: String(seconds),
      isActive: true,
    };
  }

  recordWrite(owner: string, input: RecentWriteInput): void {
    this.prune();
    const k = this.key(owner, input.id);
    this.tombstones.delete(k);
    this.removals.delete(k);
    this.pending.delete(k);
    this.sent.delete(k);
    this.underWay.delete(k);
    this.entries.delete(k);
    this.entries.set(k, { at: this.now(), value: this.row(input) });
    this.prune();
  }

  /**
   * A row that is about to be sent. It stays until it is recorded as written
   * or the send is certainly refused. A later tombstone does not remove it:
   * the first write may still land after the tombstone. Until `settlePending`,
   * it does not expire.
   */
  recordPending(owner: string, input: RecentWriteInput): void {
    this.prune();
    const k = this.key(owner, input.id);
    this.pending.delete(k);
    this.pending.set(k, { at: this.now(), value: this.row(input) });
    this.underWay.add(k);
    this.prune();
  }

  /** The send of these rows is over: any left has an unknown outcome and may expire. */
  settlePending(owner: string, factIds: string[]): void {
    for (const id of factIds) this.underWay.delete(this.key(owner, id));
  }

  dropPending(owner: string, factId: string): void {
    const k = this.key(owner, factId);
    this.pending.delete(k);
    this.sent.delete(k);
    this.underWay.delete(k);
  }

  /** The UserOp that writes these pending rows is being sent now. */
  markSent(owner: string, factIds: string[]): void {
    for (const id of factIds) this.sent.add(this.key(owner, id));
  }

  /** The send of these rows was refused: they have not left after all. */
  unmarkSent(owner: string, factIds: string[]): void {
    for (const id of factIds) this.sent.delete(this.key(owner, id));
  }

  /** Stop the pending rows among `factIds` that have not left. Returns their ids. */
  blockUnsent(owner: string, factIds: string[]): Set<string> {
    this.prune();
    const out = new Set<string>();
    for (const id of factIds) {
      const k = this.key(owner, id);
      if (!this.pending.has(k) || this.sent.has(k)) continue;
      this.pending.delete(k);
      this.underWay.delete(k);
      this.blocked.add(k);
      out.add(id);
    }
    return out;
  }

  isBlocked(owner: string, factId: string): boolean {
    return this.blocked.has(this.key(owner, factId));
  }

  /** Mark ids a forget is about to remove. Call the result when it is done. */
  markRemoving(owner: string, factIds: string[]): () => void {
    const keys = factIds.map((id) => this.key(owner, id));
    for (const k of keys) this.removing.set(k, (this.removing.get(k) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of keys) {
        const left = (this.removing.get(k) ?? 0) - 1;
        if (left > 0) this.removing.set(k, left);
        else this.removing.delete(k);
      }
    };
  }

  isRemoving(owner: string, factId: string): boolean {
    return this.removing.has(this.key(owner, factId));
  }

  /** Returns how to take the note back, for a removal that was certainly refused. */
  noteRemoval(owner: string, factId: string): () => void {
    this.prune();
    const k = this.key(owner, factId);
    const earlier = this.removals.has(k);
    const mine: Stamped<true> = { at: this.now(), value: true };
    this.removals.delete(k);
    this.removals.set(k, mine);
    return () => {
      // A note from another removal stays.
      if (!earlier && this.removals.get(k) === mine) this.removals.delete(k);
    };
  }

  /**
   * True for a row this process removed or is removing. The index may still
   * list it, so it is not proof that a memory is stored.
   */
  mayBeRemoved(owner: string, factId: string): boolean {
    this.prune();
    const k = this.key(owner, factId);
    return this.removals.has(k) || this.tombstones.has(k);
  }

  /**
   * The rows a save is compared against: what the search returned, without
   * removed rows, and the rows written here that no search has returned yet.
   * The index is asked about those, to drop the ones removed by someone else,
   * each at most once per ASK_AGAIN_MS. When that read fails, the rows asked
   * about do not count for this save; until they are asked about again they do.
   * So a row that another computer removed can count for up to ASK_AGAIN_MS.
   */
  async candidates<R extends { id: string }>(owner: string, found: R[], opts: {
    payloadId: (id: string) => string;
    /** Ids on the forgotten list: removed, also by another program or before a restart. */
    forgotten: string[];
    /** Which of these ids the index knows, and whether each is active. Throws when unread. */
    known: (ids: string[]) => Promise<Map<string, boolean>>;
    failed: (error: unknown) => void;
  }): Promise<Array<R | SubgraphSearchFact>> {
    this.prune();
    const listed = new Set(opts.forgotten.map(opts.payloadId));
    // As `mayBeRemoved`, without a prune for every row: there can be thousands.
    const removed = (id: string) => listed.has(id)
      || this.removals.has(this.key(owner, id)) || this.tombstones.has(this.key(owner, id));
    const stamp = (m: Map<string, Stamped<true>>, k: string) => {
      m.delete(k);
      m.set(k, { at: this.now(), value: true });
    };
    for (const row of found) stamp(this.indexed, this.key(owner, opts.payloadId(row.id)));
    let mine = this.entriesFor(owner)
      .filter((r) => !this.indexed.has(this.key(owner, r.id)) && !removed(r.id));
    const ask = mine.filter((r) => this.now() - (this.asked.get(this.key(owner, r.id))?.at ?? -Infinity) >= ASK_AGAIN_MS);
    if (ask.length > 0) {
      for (const { id } of ask) stamp(this.asked, this.key(owner, id));
      try {
        const known = await opts.known(ask.map((r) => r.id));
        for (const { id } of ask) if (known.get(id) === false) this.recordTombstone(owner, id);
      } catch (error) {
        opts.failed(error);
        mine = mine.filter((r) => !ask.includes(r));
      }
    }
    // Filtered again: a removal may have ended during the read.
    return [...mine.filter((r) => !removed(r.id)), ...found.filter((r) => !removed(opts.payloadId(r.id)))];
  }

  recordTombstone(owner: string, factId: string): void {
    this.prune();
    const k = this.key(owner, factId);
    this.entries.delete(k);
    this.tombstones.delete(k);
    this.tombstones.set(k, { at: this.now(), value: true });
    // A write still under way must not be forgotten before the removal is: it
    // may land after it, and `hides` would then answer for a live row.
    const held = this.pending.get(k);
    if (held) {
      this.pending.delete(k);
      this.pending.set(k, { at: this.now(), value: held.value });
    }
    this.prune();
  }

  get(owner: string, factId: string): SubgraphSearchFact | null {
    this.prune();
    const hit = this.entries.get(this.key(owner, factId));
    return hit ? { ...hit.value } : null;
  }

  private rowsOf(m: Map<string, Stamped<SubgraphSearchFact>>, owner: string): SubgraphSearchFact[] {
    this.prune();
    const prefix = this.key(owner, '');
    const out: SubgraphSearchFact[] = [];
    for (const [k, v] of m) {
      if (k.startsWith(prefix)) out.push({ ...v.value });
    }
    return out;
  }

  /** Every live write of `owner`, oldest first. */
  entriesFor(owner: string): SubgraphSearchFact[] {
    return this.rowsOf(this.entries, owner);
  }

  /** Rows of `owner` that may be stored. Never proof that they are. */
  pendingFor(owner: string): SubgraphSearchFact[] {
    return this.rowsOf(this.pending, owner);
  }

  isTombstoned(owner: string, factId: string): boolean {
    this.prune();
    return this.tombstones.has(this.key(owner, factId));
  }

  /**
   * True when a removal recorded here may hide a row the subgraph still lists.
   * Not while the row's own write is under way: it may land after the removal,
   * and the user must be able to forget it again.
   */
  hides(owner: string, factId: string): boolean {
    return this.isTombstoned(owner, factId) && !this.pending.has(this.key(owner, factId));
  }

  clear(): void {
    this.entries.clear();
    this.tombstones.clear();
    this.removals.clear();
    this.indexed.clear();
    this.asked.clear();
    this.pending.clear();
    this.removing.clear();
    this.sent.clear();
    this.blocked.clear();
    this.underWay.clear();
  }
}

/** Record a submitted batch; does nothing unless the submit succeeded. */
export function recordSubmittedPayloads(
  cache: RecentWrites,
  owner: string,
  payloads: RecentWriteInput[],
  submit: { success: boolean },
): void {
  if (submit.success !== true) return;
  for (const p of payloads) {
    if (p.encryptedBlob === TOMBSTONE_BLOB_HEX) cache.recordTombstone(owner, p.id);
    else cache.recordWrite(owner, p);
  }
}

export class MemoryBeingForgottenError extends Error {
  constructor(message = 'This memory was forgotten or replaced. Nothing was changed.') {
    super(message);
    this.name = 'MemoryBeingForgottenError';
  }
}

/**
 * Send the items that are not forgotten. When a forget runs between the check
 * and the send, the forgotten ones are dropped and the rest is sent. `send`
 * hands `blocked` to {@link submitTracked}, so that nothing has left when it
 * stops. Returns null when nothing is left to send.
 */
export async function sendUnblocked<T, R>(opts: {
  items: T[];
  forgotten: (item: T) => boolean;
  dropped: (item: T) => void;
  /** An item that stays but must be changed before it is sent. */
  stale?: (item: T) => boolean;
  revise?: (item: T) => void;
  send: (kept: T[], blocked: () => boolean) => Promise<R>;
}): Promise<{ sent: T[]; result: R } | null> {
  const stale = (item: T): boolean => opts.stale?.(item) === true;
  let items = opts.items;
  for (;;) {
    const kept: T[] = [];
    for (const item of items) {
      if (opts.forgotten(item)) opts.dropped(item);
      else kept.push(item);
    }
    if (kept.length === 0) return null;
    for (const item of kept) if (stale(item)) opts.revise!(item);
    const changed = () => kept.some((item) => opts.forgotten(item) || stale(item));
    try {
      return { sent: kept, result: await opts.send(kept, changed) };
    } catch (err) {
      // Stopped for another reason (the old row of a rewrite): nothing to drop.
      if (!(err instanceof MemoryBeingForgottenError) || !changed()) throw err;
      items = kept;
    }
  }
}

/**
 * `refused` is for a submit that sends a second time: call it after a clear
 * refusal of the send, so that a forget can stop the rows during the wait.
 */
export type BeforeSend = (() => void) & {
  refused?: () => void;
  /** Runs before the same UserOp is sent again after a wait, and throws to stop it. */
  repeat?: () => void;
};

/**
 * Send a batch that writes new rows. The rows are pending while it is sent,
 * and stay pending when the outcome is unknown. `submit` must call
 * `beforeSend` right before each send of the UserOp: it stops a rewrite
 * (`replaces`: the id whose content the new row copies) of a memory that is
 * being forgotten or was just removed, a row a forget blocked, and a batch
 * that `blocked` now refuses.
 */
export async function submitTracked<R extends { success: boolean; txHash?: string; stored?: unknown[] }>(opts: {
  cache: RecentWrites;
  owner: string;
  records: RecentWriteInput[];
  submit: (beforeSend: () => void) => Promise<R>;
  /** Sorts a thrown error: was the batch certainly not written? */
  outcome: (error: unknown) => 'refused' | 'unknown';
  replaces?: string;
  /** True when something in this batch was forgotten since it was checked. */
  blocked?: () => boolean;
  /** For a batch stored only in part: the ids whose removal did land. */
  landed?: (result: R) => string[];
}): Promise<R> {
  const { cache, owner, records, replaces, blocked } = opts;
  const fresh = records.filter((p) => p.encryptedBlob !== TOMBSTONE_BLOB_HEX);
  const check = () => {
    if (replaces && (cache.isRemoving(owner, replaces) || cache.isTombstoned(owner, replaces))) {
      throw new MemoryBeingForgottenError();
    }
    if (fresh.some((p) => cache.isBlocked(owner, p.id)) || blocked?.()) throw new MemoryBeingForgottenError();
  };
  check();
  for (const p of fresh) cache.recordPending(owner, p);
  // False while nothing has left: an error then means nothing was written.
  let left = false;
  // Sends not refused. A save can be more than one UserOp.
  let out = 0;
  // Removals noted at the send, taken back when it was certainly refused.
  const notes: Array<{ id: string; undo: () => void }> = [];
  const unnote = (keep: string[] = []) => notes.splice(0).reverse()
    .forEach((n) => { if (!keep.includes(n.id)) n.undo(); });
  const beforeSend: BeforeSend = () => {
    check();
    out++;
    left = true;
    for (const p of records) {
      // Once per batch: a second note of the same row could not be taken back.
      if (p.encryptedBlob === TOMBSTONE_BLOB_HEX && !notes.some((n) => n.id === p.id)) {
        notes.push({ id: p.id, undo: cache.noteRemoval(owner, p.id) });
      }
    }
    cache.markSent(owner, fresh.map((p) => p.id));
  };
  beforeSend.refused = () => {
    // An earlier one may have landed: then nothing is released.
    if (--out > 0) return;
    left = false;
    unnote();
    cache.unmarkSent(owner, fresh.map((p) => p.id));
  };
  beforeSend.repeat = () => {
    try {
      check();
    } catch (err) {
      beforeSend.refused!(); // every earlier try of it was turned away
      throw err;
    }
  };
  const drop = () => fresh.forEach((p) => cache.dropPending(owner, p.id));
  let result: R;
  try {
    result = await opts.submit(beforeSend);
  } catch (err) {
    const stopped = err instanceof MemoryBeingForgottenError;
    if (!left && !stopped) markNotSent(err);
    if (stopped || !left || opts.outcome(err) === 'refused') {
      drop();
      if (!stopped) unnote();
    }
    throw err;
  } finally {
    cache.settlePending(owner, fresh.map((p) => p.id));
  }
  if (result.success === true) recordSubmittedPayloads(cache, owner, records, result);
  else {
    drop();
    // A split batch says what landed. A reverted one landed nothing. Without
    // either the outcome is unknown, and the notes stay.
    if (result.stored && opts.landed) unnote(opts.landed(result));
    else if (result.txHash && !result.stored?.length) unnote();
  }
  return result;
}
