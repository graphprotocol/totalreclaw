/**
 * What the write path does with the list of forgotten facts (#934, spec
 * `docs/specs/totalreclaw/complete-forget.md` section 5). I/O is injected:
 * index.ts boots a server on import. No fact text is logged.
 */

import {
  MemoryBeingForgottenError,
  sendUnblocked,
  submitTracked,
  type RecentWrites,
  type Rewrite,
} from '../subgraph/recent-writes.js';
import type { FactPayload } from '../subgraph/protobuf.js';
import {
  checkWrite,
  cleanNewSummary,
  copiesForgotten,
  mustDrop,
  type ForgottenList,
  type GuardCore,
} from './guard.js';

export interface ForgottenCheck {
  text: string;
  embedding: number[] | null;
  /** Stored with the fact, so it is checked like the text. */
  reasoning?: string;
  /** Entries the user said yes to restating. */
  exemptIds?: Set<string>;
}

/** True when the text or the reason brings a forgotten fact back. */
export function isForgotten(core: GuardCore, list: ForgottenList, item: ForgottenCheck): boolean {
  const entries = list.entries().filter((e) => !item.exemptIds?.has(e.id));
  if (mustDrop(core, { text: item.text, embedding: item.embedding }, entries)) return true;
  return !!item.reasoning && checkWrite(core, item.reasoning, null, entries) !== null;
}

/** One new fact of a remember call and the payloads that belong to it. */
export interface FactGroup extends ForgottenCheck {
  factId: string;
  /** Payload indexes [start, end): the fact and the tombstones queued with it. */
  start: number;
  end: number;
  /** Entries to take off the list once this fact is stored. */
  releaseIds?: string[];
  /** Payloads outside [start, end) that it needs too: a tombstone another fact queued. */
  needs?: number[];
  /**
   * Automatic writes: write the fact again without its reason. A forgotten
   * reason then does not drop the fact.
   */
  dropReason?: () => void;
}

/** Encoded bytes of one UserOp's payloads; the plugin and Hermes group by the same number. */
export const MAX_BATCH_BYTES = 32_000;
/** Above this a fact cannot be sent at all: the bundler takes 120,000 bytes of calldata. */
export const MAX_FACT_BYTES = 115_000;

/** Groups that share a payload travel together; `groups` is empty for payloads outside every group. */
interface Unit<G> {
  groups: G[];
  indices: number[];
}

/**
 * Cut the payloads of one call into UserOps of at most {@link MAX_BATCH_BYTES}.
 * A fact is never apart from the tombstone it replaces. A single unit over
 * the number goes alone.
 */
function cutBatches<G extends FactGroup>(groups: G[], payloadCount: number, size: (index: number) => number): {
  batches: Unit<G>[][];
  tooLarge: G[];
} {
  const units: Unit<G>[] = [];
  for (const g of groups) {
    const own = [...(g.needs ?? [])];
    for (let i = g.start; i < g.end; i++) own.push(i);
    const shared = units.filter((u) => u.indices.some((i) => own.includes(i)));
    const unit: Unit<G> = {
      groups: [...shared.flatMap((u) => u.groups), g],
      indices: [...new Set([...shared.flatMap((u) => u.indices), ...own])],
    };
    const at = shared.length > 0 ? units.indexOf(shared[0]) : units.length;
    units.splice(at, 0, unit);
    for (const u of shared) units.splice(units.indexOf(u), 1);
  }
  const grouped = new Set(units.flatMap((u) => u.indices));
  const loose = Array.from({ length: payloadCount }, (_v, i) => i).filter((i) => !grouped.has(i));
  if (loose.length > 0) units.push({ groups: [], indices: loose });

  const batches: Unit<G>[][] = [];
  const tooLarge: G[] = [];
  let bytes = 0;
  for (const unit of units) {
    const unitBytes = unit.indices.reduce((n, i) => n + size(i), 0);
    if (unit.groups.length > 0 && unitBytes > MAX_FACT_BYTES) {
      tooLarge.push(...unit.groups);
      continue;
    }
    if (batches.length === 0 || bytes + unitBytes > MAX_BATCH_BYTES) {
      batches.push([]);
      bytes = 0;
    }
    batches[batches.length - 1].push(unit);
    bytes += unitBytes;
  }
  return { batches, tooLarge };
}

/**
 * Send the facts of one call, in as many UserOps as their size needs. A fact
 * that was forgotten since it was prepared is left out with its tombstones;
 * the rest is sent. Payloads outside every group are always sent.
 *
 * The UserOps go one after the other and stop at the first that does not land:
 * `unsent` holds the facts of that one (when it threw) and of those after it.
 * A throw before any UserOp landed is passed on. Returns null when nothing is
 * left to send.
 */
export async function sendFactGroups<G extends FactGroup, R extends { success: boolean }>(opts: {
  core: GuardCore;
  list: ForgottenList;
  groups: G[];
  payloadCount: number;
  /** Encoded bytes of payload `index`. */
  size: (index: number) => number;
  /** A fact too large for any UserOp: it is not sent. */
  tooLarge: (group: G) => void;
  /** A forget stopped this new row before it left. */
  isBlocked: (factId: string) => boolean;
  dropped: (group: G) => void;
  stored: (group: G) => void;
  /** `keep` says which payload indexes to send. */
  send: (keep: (index: number) => boolean, blocked: () => boolean) => Promise<R>;
}): Promise<{ batches: Array<{ sent: G[]; result: R }>; unsent: G[]; error?: unknown } | null> {
  const { core, list } = opts;
  const removed = new Set<number>();
  const gone = new Set<G>();
  const forgotten = (g: G | null): boolean =>
    !!g && (opts.isBlocked(g.factId) || isForgotten(core, list, g.dropReason ? { ...g, reasoning: undefined } : g));
  const stale = (g: G | null): boolean => {
    if (!g?.dropReason || !g.reasoning) return false;
    const entries = list.entries().filter((e) => !g.exemptIds?.has(e.id));
    return checkWrite(core, g.reasoning, null, entries) !== null;
  };

  const { batches, tooLarge } = cutBatches(opts.groups, opts.payloadCount, opts.size);
  tooLarge.forEach(opts.tooLarge);

  const done: Array<{ sent: G[]; result: R }> = [];
  const from = (n: number): G[] => batches.slice(n).flatMap((b) => b.flatMap((u) => u.groups)).filter((g) => !gone.has(g));
  for (let n = 0; n < batches.length; n++) {
    const indices = new Set(batches[n].flatMap((u) => u.indices));
    let out: { sent: Array<G | null>; result: R } | null;
    try {
      out = await sendUnblocked<G | null, R>({
        items: batches[n].flatMap<G | null>((u) => (u.groups.length > 0 ? u.groups : [null])),
        forgotten,
        stale,
        revise: (g) => {
          g!.dropReason!();
          g!.reasoning = undefined;
        },
        dropped: (g) => {
          for (let i = g!.start; i < g!.end; i++) removed.add(i);
          gone.add(g!);
          opts.dropped(g!);
        },
        send: (kept, blocked) => {
          const needed = new Set(kept.flatMap((g) => g?.needs ?? []));
          return opts.send((i) => indices.has(i) && (!removed.has(i) || needed.has(i)), blocked);
        },
      });
    } catch (error) {
      if (done.length === 0) throw error;
      return { batches: done, unsent: from(n), error };
    }
    if (!out) continue;
    const sent = out.sent.filter((g): g is G => g !== null);
    done.push({ sent, result: out.result });
    if (!out.result.success) return { batches: done, unsent: from(n + 1) };
    for (const g of sent) {
      for (const id of g.releaseIds ?? []) list.remove(id);
      opts.stored(g);
    }
  }
  return done.length > 0 ? { batches: done, unsent: [] } : null;
}

export interface FactResult {
  success: boolean;
  fact_id: string;
  tx_hash: string | undefined;
  action?: string;
  replaced_fact_id?: string;
  error?: string;
  /** Position of the fact in the call; only when some landed and some did not. */
  index?: number;
}

/**
 * One result per fact of what {@link sendFactGroups} sent. When some facts are
 * stored and some are not, each says which one it is, so that the host sends
 * only those again.
 */
export function reportBatches<G extends FactGroup>(opts: {
  out: { batches: Array<{ sent: G[]; result: { success: boolean; txHash: string } }>; unsent: G[] };
  /** Why something was not written. Used only then. */
  why: () => string;
  meta: (group: G) => { action: string; replacedFactId?: string };
  index: (group: G) => number;
  notWritten: (group: G) => void;
}): { results: FactResult[]; error?: string } {
  const { out } = opts;
  const stored = out.batches.filter((b) => b.result.success).reduce((n, b) => n + b.sent.length, 0);
  const all = out.unsent.length + out.batches.reduce((n, b) => n + b.sent.length, 0);
  const partly = stored > 0 && stored < all;
  const message = stored < all ? opts.why() : undefined;
  const at = (g: G) => (partly ? { index: opts.index(g) } : {});
  const results: FactResult[] = [];
  for (const b of out.batches) {
    for (const g of b.sent) {
      const meta = opts.meta(g);
      if (!b.result.success) opts.notWritten(g);
      results.push({
        success: b.result.success,
        fact_id: g.factId,
        tx_hash: b.result.txHash,
        action: meta.action,
        ...(meta.replacedFactId ? { replaced_fact_id: meta.replacedFactId } : {}),
        ...at(g),
      });
    }
  }
  for (const g of out.unsent) {
    opts.notWritten(g);
    results.push({ success: false, fact_id: g.factId, tx_hash: undefined, error: message, ...at(g) });
  }
  if (message === undefined) return { results };
  return {
    results,
    error: partly
      ? `${message} ${stored} of ${all} facts were stored; send only those with success false again.`
      : message,
  };
}

/** A copy that would hold forgotten text again. The memory it copies is still there. */
class CopyHoldsForgottenError extends MemoryBeingForgottenError {
  constructor() {
    super('This memory still holds something you forgot. Forget it, or save it again without that part.');
  }
}

/** A pin, unpin, retype or set_scope: it copies the memory it replaces. */
export function submitRewrite<R extends { success: boolean }>(opts: {
  core: GuardCore;
  cache: RecentWrites;
  owner: string;
  list: ForgottenList;
  rewrite: Rewrite;
  submit: (beforeSend: () => void) => Promise<R>;
  outcome: (error: unknown) => 'refused' | 'unknown';
}): Promise<R> {
  const { core, cache, owner, list, rewrite } = opts;
  return submitTracked({
    cache,
    owner,
    records: rewrite.records,
    replaces: rewrite.replaces,
    // By id and by text: a copy of a removed row has another id than the target.
    blocked: () => {
      if (list.get(rewrite.replaces) !== undefined) return true;
      if (copiesForgotten(core, rewrite.blob, list.entries())) throw new CopyHoldsForgottenError();
      return false;
    },
    submit: opts.submit,
    outcome: opts.outcome,
  });
}

export interface SummaryDeps {
  core: GuardCore;
  list: ForgottenList;
  owner: string;
  embed(text: string): Promise<number[]>;
  lsh(embedding: number[]): string[];
  words(text: string): string[];
  fingerprint(text: string): string;
  /** Plaintext to hex ciphertext. */
  encryptBlob(plaintext: string): string;
  encryptEmbedding(embedding: number[]): string;
  newId(): string;
  decayScore: number;
}

export interface PreparedSummary {
  payload: FactPayload;
  text: string;
  embedding: number[];
  blob: string;
}

/**
 * A debrief summary, without the sentences about what was forgotten. Search
 * tags, fingerprint and embedding come from the cleaned text. Null: nothing of
 * it is stored.
 */
export async function prepareSummary(deps: SummaryDeps, blob: string): Promise<PreparedSummary | null> {
  const cleaned = cleanNewSummary(deps.core, blob, deps.list.entries());
  if (!cleaned) return null;
  let text: string;
  try {
    text = String((JSON.parse(cleaned.blob) as { text: string }).text);
  } catch {
    // A parse error quotes the input: do not pass it on.
    throw new Error('the cleaned summary is unreadable');
  }
  const embedding = await deps.embed(text);
  const payload: FactPayload = {
    id: deps.newId(),
    timestamp: new Date().toISOString(),
    owner: deps.owner,
    encryptedBlob: deps.encryptBlob(cleaned.blob),
    blindIndices: [...deps.words(text), ...deps.lsh(embedding)],
    decayScore: deps.decayScore,
    source: 'mcp_debrief',
    contentFp: deps.fingerprint(text),
    agentId: 'mcp-server',
    encryptedEmbedding: deps.encryptEmbedding(embedding),
  };
  return { payload, text, embedding, blob: cleaned.blob };
}
