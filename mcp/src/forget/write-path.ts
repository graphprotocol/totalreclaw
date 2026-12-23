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

/**
 * Send the facts of one call. A fact that was forgotten since it was prepared
 * is left out with its tombstones; the rest is sent. Payloads outside every
 * group are always sent. Returns null when nothing is left.
 */
export async function sendFactGroups<G extends FactGroup, R extends { success: boolean }>(opts: {
  core: GuardCore;
  list: ForgottenList;
  groups: G[];
  payloadCount: number;
  /** A forget stopped this new row before it left. */
  isBlocked: (factId: string) => boolean;
  dropped: (group: G) => void;
  stored: (group: G) => void;
  /** `keep` says which payload indexes to send. */
  send: (keep: (index: number) => boolean, blocked: () => boolean) => Promise<R>;
}): Promise<{ sent: G[]; result: R } | null> {
  const { core, list } = opts;
  const removed = new Set<number>();
  const forgotten = (g: G | null): boolean =>
    !!g && (opts.isBlocked(g.factId) || isForgotten(core, list, g.dropReason ? { ...g, reasoning: undefined } : g));
  const stale = (g: G | null): boolean => {
    if (!g?.dropReason || !g.reasoning) return false;
    const entries = list.entries().filter((e) => !g.exemptIds?.has(e.id));
    return checkWrite(core, g.reasoning, null, entries) !== null;
  };
  const loose = opts.payloadCount > opts.groups.reduce((n, g) => n + g.end - g.start, 0);

  const out = await sendUnblocked<G | null, R>({
    items: loose ? [...opts.groups, null] : opts.groups,
    forgotten,
    stale,
    revise: (g) => {
      g!.dropReason!();
      g!.reasoning = undefined;
    },
    dropped: (g) => {
      for (let i = g!.start; i < g!.end; i++) removed.add(i);
      opts.dropped(g!);
    },
    send: (kept, blocked) => {
      const needed = new Set(kept.flatMap((g) => g?.needs ?? []));
      return opts.send((i) => !removed.has(i) || needed.has(i), blocked);
    },
  });
  if (!out) return null;
  const sent = out.sent.filter((g): g is G => g !== null);
  if (out.result.success) {
    for (const g of sent) {
      for (const id of g.releaseIds ?? []) list.remove(id);
      opts.stored(g);
    }
  }
  return { sent, result: out.result };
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
