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
  conversationSince,
  copiesForgotten,
  mustDrop,
  type ForgottenList,
  type GuardCore,
} from './guard.js';
import { submitOutcome } from './submit-outcome.js';
import { busyIn, busyMessage } from '../subgraph/relay-busy.js';
import { CLIENT_TOO_OLD } from '../relay-login.js';
import { ClientTooOld, refusalIn, signInFailureIn } from '../subgraph/refused.js';
import { isQuotaExceededError, shortErrorMessage } from '../tools/write-errors.js';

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

/**
 * Encoded bytes of one UserOp's payloads: core's `forget_sweep::MAX_BATCH_BYTES`,
 * which it does not export to JavaScript. A test holds the two equal.
 */
export const MAX_BATCH_BYTES = 32_000;
/** Calls of one UserOp: core's `userop::MAX_BATCH_SIZE`, which refuses more. A test holds them equal. */
export const MAX_BATCH_CALLS = 30;
/** Above this a fact cannot be sent at all: the bundler takes 120,000 bytes of calldata. */
export const MAX_FACT_BYTES = 115_000;

/** Groups that share a payload travel together; `groups` is empty for payloads outside every group. */
interface Unit<G> {
  groups: G[];
  indices: number[];
}

/**
 * Cut the payloads of one call into UserOps of at most {@link MAX_BATCH_BYTES}.
 * and {@link MAX_BATCH_CALLS} calls. A fact is never apart from the tombstone
 * it replaces. A single unit over the bytes goes alone.
 */
function cutBatches<G extends FactGroup>(
  groups: G[],
  payloadCount: number,
  size: (index: number) => number,
  maxBytes: number,
): {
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
  // Each tombstone outside every group is a unit of its own, so that they cut too.
  for (const i of loose) units.push({ groups: [], indices: [i] });

  const batches: Unit<G>[][] = [];
  const tooLarge: G[] = [];
  let bytes = 0;
  let calls = 0;
  for (const unit of units) {
    const unitBytes = unit.indices.reduce((n, i) => n + size(i), 0);
    if (unit.groups.length > 0 && (unitBytes > MAX_FACT_BYTES || unit.indices.length > MAX_BATCH_CALLS)) {
      tooLarge.push(...unit.groups);
      continue;
    }
    if (batches.length === 0 || bytes + unitBytes > maxBytes || calls + unit.indices.length > MAX_BATCH_CALLS) {
      batches.push([]);
      bytes = 0;
      calls = 0;
    }
    batches[batches.length - 1].push(unit);
    bytes += unitBytes;
    calls += unit.indices.length;
  }
  return { batches, tooLarge };
}

/**
 * Send the facts of one call, in as many UserOps as their size needs. A fact
 * that was forgotten since it was prepared is left out with its tombstones;
 * the rest is sent. Payloads outside every group are always sent.
 *
 * The UserOps go one after the other and stop at the first that does not land.
 * When that one threw, its facts are in `unknown` if it may still land, else in
 * `unsent` with the facts after it, and `error` is what was thrown. Nothing is
 * sent twice. Returns null when nothing is left to send.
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
  /** Bytes of one UserOp, when not {@link MAX_BATCH_BYTES}. */
  maxBytes?: number;
}): Promise<BatchesOut<G, R> | null> {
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

  const { batches, tooLarge } = cutBatches(opts.groups, opts.payloadCount, opts.size, opts.maxBytes ?? MAX_BATCH_BYTES);
  tooLarge.forEach(opts.tooLarge);

  const done: Array<{ sent: G[]; result: R }> = [];
  const from = (n: number): G[] => batches.slice(n).flatMap((b) => b.flatMap((u) => u.groups)).filter((g) => !gone.has(g));
  /** A removal outside every group did not land, in operation `n` or after it. */
  const removalsFrom = (n: number) =>
    batches.slice(n).some((b) => b.some((u) => u.groups.length === 0)) ? { removalsFailed: true } : {};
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
      const tried = batches[n].flatMap((u) => u.groups).filter((g) => !gone.has(g));
      const unknown = submitOutcome(error) === 'unknown' ? tried : [];
      return { batches: done, unsent: from(unknown.length > 0 ? n + 1 : n), unknown, error, ...removalsFrom(n) };
    }
    if (!out) continue;
    const sent = out.sent.filter((g): g is G => g !== null);
    done.push({ sent, result: out.result });
    if (!out.result.success) return { batches: done, unsent: from(n + 1), unknown: [], ...removalsFrom(n) };
    for (const g of sent) {
      for (const id of g.releaseIds ?? []) list.remove(id);
      opts.stored(g);
    }
  }
  return done.length > 0 ? { batches: done, unsent: [], unknown: [] } : null;
}

export interface BatchesOut<G, R> {
  batches: Array<{ sent: G[]; result: R }>;
  unsent: G[];
  /** Sent without a clear answer: they may be stored. */
  unknown: G[];
  error?: unknown;
  /** Set when tombstones that belong to no fact did not land. */
  removalsFailed?: boolean;
}

export interface FactResult {
  success: boolean;
  fact_id: string;
  tx_hash: string | undefined;
  action?: string;
  replaced_fact_id?: string;
  error?: string;
  /** Both only when not every fact is stored: what happened to this one, and its place in the call. */
  status?: 'stored' | 'not_stored' | 'unconfirmed';
  index?: number;
}

export interface BatchCounts {
  stored: number;
  notStored: number;
  /** Sent without a clear answer. */
  unconfirmed: number;
}

/** One result per fact of what {@link sendFactGroups} sent or did not send. */
export function reportBatches<G extends FactGroup>(opts: {
  out: BatchesOut<G, { success: boolean; txHash: string }>;
  meta: (group: G) => { action: string; replacedFactId?: string };
  index: (group: G) => number;
  notWritten: (group: G) => void;
}): { results: FactResult[]; failed?: BatchCounts } {
  const { out } = opts;
  const results: FactResult[] = [];
  const groups: G[] = [];
  const add = (g: G, result: FactResult): void => {
    if (!result.success) opts.notWritten(g);
    groups.push(g);
    results.push(result);
  };
  for (const b of out.batches) {
    for (const g of b.sent) {
      const meta = opts.meta(g);
      add(g, {
        success: b.result.success,
        fact_id: g.factId,
        tx_hash: b.result.txHash,
        action: meta.action,
        ...(meta.replacedFactId ? { replaced_fact_id: meta.replacedFactId } : {}),
      });
    }
  }
  const missing = (g: G): FactResult => ({ success: false, fact_id: g.factId, tx_hash: undefined });
  for (const g of out.unknown) add(g, missing(g));
  for (const g of out.unsent) add(g, missing(g));
  if (results.every((r) => r.success)) return { results };

  const failed: BatchCounts = { stored: 0, notStored: 0, unconfirmed: 0 };
  results.forEach((r, i) => {
    r.status = r.success ? 'stored' : out.unknown.includes(groups[i]) ? 'unconfirmed' : 'not_stored';
    if (r.status === 'unconfirmed') r.action = 'unconfirmed';
    r.index = opts.index(groups[i]);
    failed[r.status === 'not_stored' ? 'notStored' : r.status]++;
  });
  return { results, failed };
}

/** Why an operation did not land, in words. `error` is undefined when it reverted. */
function causeOf(error: unknown, quotaMessage: () => string, earlier: boolean): string {
  if (isQuotaExceededError(error)) return quotaMessage();
  const busy = busyIn(error);
  if (busy) return busyMessage(busy, earlier);
  return error === undefined ? 'The write failed on-chain.' : shortErrorMessage(error);
}

/** What a call says when every fact is stored but tombstones that go with it are not. */
export function removalFailure(error: unknown, quotaMessage: () => string): string {
  return `An older memory that was to be removed with this write may still be there. ${causeOf(error, quotaMessage, true)}`;
}

export const UNCONFIRMED_TEXT = 'May be stored; check with totalreclaw_recall before you save it again.';

/**
 * What a call says when not every fact is stored: the fields of the answer, and
 * the `error` of each fact that is not. Only a fact that certainly did not
 * leave says "send it again".
 */
export function batchFailure(
  error: unknown,
  report: { results: FactResult[]; failed: BatchCounts },
  quotaMessage: () => string,
): { error: string; message?: string; upgrade_url?: string } {
  const { stored, notStored, unconfirmed } = report.failed;
  const quota = isQuotaExceededError(error);
  const cause = causeOf(error, quotaMessage, stored > 0);
  const refusal = refusalIn(error);
  if (refusal) {
    // Sending it again does not help: say what happened and no more.
    for (const r of report.results) {
      if (!r.success) r.error = r.status === 'unconfirmed' ? UNCONFIRMED_TEXT : cause;
    }
    return refusal instanceof ClientTooOld ? { error: 'client_unsupported', message: cause } : { error: cause };
  }
  const notSent =
    unconfirmed > 0
      ? 'Not sent, because an earlier write was not confirmed. Send it again.'
      : quota
        ? `${cause} Not sent and not counted; send it after the limit resets.`
        : `${cause} Not stored; send it again.`;
  for (const r of report.results) {
    if (!r.success) r.error = r.status === 'unconfirmed' ? UNCONFIRMED_TEXT : notSent;
  }

  const tally =
    stored === 0 && unconfirmed === 0
      ? ''
      : ` Of ${stored + notStored + unconfirmed} facts, ${stored} stored, ${notStored} not stored, ${unconfirmed} unconfirmed.` +
        (notStored === 0
          ? ''
          : quota
            ? ' The "not_stored" ones were not sent and not counted; send them after the limit resets.'
            : ' Send the "not_stored" ones again.') +
        (unconfirmed > 0 ? ' The "unconfirmed" ones may be stored; check with totalreclaw_recall before you save one again.' : '');
  if (quota) {
    return {
      error: 'quota_exceeded',
      message: `${cause}${tally}`,
      upgrade_url: 'Use totalreclaw_upgrade tool to get a checkout link',
    };
  }
  return { error: `${cause}${tally}` };
}

/** Why facts were not written: what an automatic writer waits for. */
export interface WriteFailure {
  /** `refused`: the chain, the relay or the bundler said no. `other`: an outage. */
  why: 'quota' | 'busy' | 'refused' | 'other' | 'too_old' | 'rejected';
  /** Seconds the service asked to wait, when `why` is `busy`. */
  retryAfterS?: number;
}

/** `error` is what the send threw; undefined when the operation reverted. */
export function writeFailure(error: unknown): WriteFailure {
  const refusal = refusalIn(error);
  if (refusal) return { why: refusal instanceof ClientTooOld ? 'too_old' : 'rejected' };
  // A refused sign-in is no refusal of these facts: they wait for a later one.
  const signIn = signInFailureIn(error);
  if (signIn?.message === CLIENT_TOO_OLD) return { why: 'too_old' };
  if (signIn?.retryAfterS !== undefined) return { why: 'busy', retryAfterS: signIn.retryAfterS };
  if (signIn) return { why: 'other' };
  if (isQuotaExceededError(error)) return { why: 'quota' };
  const busy = busyIn(error);
  if (busy) return { why: 'busy', retryAfterS: busy.retryAfterS };
  // A rate limit without a time to wait is a busy service too, not a refusal.
  if (isRateLimit(error)) return { why: 'busy' };
  return { why: error === undefined || isRefusal(error) ? 'refused' : 'other' };
}

function isRateLimit(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    const e = cur as { status?: unknown; cause?: unknown };
    if (e.status === 429) return true;
    cur = e.cause;
  }
  return false;
}

/** An answer that says no. A lost connection, a timeout or a 5xx is not one. */
function isRefusal(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    const e = cur as { name?: unknown; status?: unknown; code?: unknown; cause?: unknown };
    const status = typeof e.status === 'number' ? e.status : 0;
    if (e.name === 'RpcRequestError' && typeof e.code === 'number') return status < 500 && status !== 408;
    if (e.name === 'HttpRequestError') return status >= 400 && status < 500 && status !== 408;
    cur = e.cause;
  }
  return false;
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
  /** Encoded bytes of the payloads, which go in one operation. */
  payloadBytes?: number;
  submit: (beforeSend: () => void) => Promise<R>;
  outcome: (error: unknown) => 'refused' | 'unknown';
}): Promise<R> {
  const { core, cache, owner, list, rewrite } = opts;
  if ((opts.payloadBytes ?? 0) > MAX_FACT_BYTES) {
    return Promise.reject(new Error('This memory is too long to change. Save it again as shorter facts.'));
  }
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
  /** The search tags of the summary. */
  tags(text: string, embedding: number[]): string[];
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
  const cleaned = cleanNewSummary(deps.core, blob, deps.list.entries(), conversationSince());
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
    blindIndices: deps.tags(text, embedding),
    decayScore: deps.decayScore,
    source: 'mcp_debrief',
    contentFp: deps.fingerprint(text),
    agentId: 'mcp-server',
    encryptedEmbedding: deps.encryptEmbedding(embedding),
  };
  return { payload, text, embedding, blob: cleaned.blob };
}
