/**
 * Complete forget (#934, spec `docs/specs/totalreclaw/complete-forget.md`
 * sections 3, 4 and 9). I/O is injected (index.ts boots a server on import).
 *
 * Order: read every active row, take the target text, list it as forgotten,
 * let core plan the sweep, send one atomic batch, then report what is left.
 * A page that fails changes nothing. No fact text is logged.
 */

import { blobIsPinned, computeEntityTrapdoors } from '../claims-helper.js';
import { OWN_NOTES_NOTE, REMOVED_ONLY_NOTE } from './own-notes.js';
import { factWasPinned, forgetNotFoundResponse, pinnedForgetResponse } from '../tools/forget.js';
import { RelayReadBlocked } from '../subgraph/read-block.js';
import { toPayloadId } from '../subgraph/fact-ids.js';
import { liveDecayScore } from '../subgraph/decay.js';
import { TOMBSTONE_BLOB_HEX } from '../subgraph/recent-writes.js';
import type { FactPayload } from '../subgraph/protobuf.js';
import { readable, checkWrite, type ForgottenEntry, type ForgottenList, type GuardCore } from './guard.js';
import { busyIn } from '../subgraph/relay-busy.js';

export const PAGE_SIZE = 1000;
/** A page of full rows is heavy: one that fails is read once more this small. */
const RETRY_PAGE_SIZE = 100;
export const MAX_REMAINING_SHOWN = 20;
/** Calls in one batch (spec 4.1). */
const MAX_BATCH_CALLS = 15;
/** Core `rows_hits` takes at most this many rows per call. */
const ROWS_HITS_CHUNK = 200;

export const DROPPED_NOTE =
  'These sentences were removed from session summaries. If one holds something else that is still true, save it again.';

export interface SweepCore extends GuardCore {
  planForgetSweep(targetJson: string, targetActive: boolean, rowsJson: string): string;
  rowKind(blob: string): string;
  rowsHits(rowsJson: string, entriesJson: string): string;
  forgetUserNote(deleted: boolean, reason?: string | null): string;
  forgetNextStep(hasRemaining: boolean, hasSimilar: boolean, isSummary: boolean): string;
}

/** A row as the subgraph (or the recent-writes cache) gives it. */
export interface VaultRow {
  id: string;
  encryptedBlob: string;
  encryptedEmbedding?: string | null;
  createdAt?: string | null;
  timestamp?: string | null;
}

export interface SweepCrypto {
  /** Decrypt a hex blob (with or without 0x) to its plaintext. Throws. */
  decryptBlob(hex: string): string;
  decryptEmbedding(hex: string): number[];
  /** Plaintext to hex ciphertext. */
  encryptBlob(plaintext: string): string;
  encryptEmbedding(embedding: number[]): string;
  embed(text: string): Promise<number[]>;
  lshHash(embedding: number[]): string[];
  wordIndices(text: string): string[];
  fingerprint(text: string): string;
  cosine(a: number[], b: number[]): number;
  newId(): string;
}

export interface SweepDeps {
  owner: string;
  core: SweepCore;
  list: ForgottenList;
  crypto: SweepCrypto;
  /**
   * One page of at most `size` ACTIVE rows ordered by subgraph id, after
   * `afterId`. Throws on an HTTP, network or GraphQL error.
   */
  readPage(afterId: string | null, size: number): Promise<VaultRow[]>;
  /** Rows this process wrote recently (payload ids), indexed or not. */
  recentRows(): VaultRow[];
  /**
   * Ask for one id that the pages do not list: was it deleted (by another
   * device)? Throws when that cannot be asked.
   */
  removedElsewhere(id: string): Promise<boolean>;
  /** Rows this process is sending, or sent with an unknown outcome. */
  pendingRows(): VaultRow[];
  /**
   * Stop the pending writes among `ids` whose UserOp has not left yet, and
   * return their ids. One that has left may still land.
   */
  block(ids: string[]): Set<string>;
  /** Mark ids before they are removed, so that no rewrite copies them. Returns the release. */
  markRemoving(ids: string[]): () => void;
  /**
   * True for an id this process tombstoned recently (the subgraph may lag),
   * unless its write is still under way: that one may land after the removal.
   */
  isRemoved(id: string): boolean;
  /**
   * One atomic UserOp. `success: false` is a reverted operation; a throw is
   * sorted by `submitOutcome`.
   */
  submit(payloads: FactPayload[]): Promise<{ success: boolean; txHash: string }>;
  submitOutcome(error: unknown): 'refused' | 'unknown';
  isQuotaError(error: unknown): boolean;
  log?(line: string): void;
}

export interface SweepTarget {
  /** Payload id. */
  id: string;
  /** False when an earlier forget already tombstoned it. */
  active: boolean;
  /** Hex ciphertext from the by-id lookup, used when no row holds it. */
  encryptedBlob?: string | null;
  confirmToken?: unknown;
}

export type ForgetReason =
  | 'reads_unavailable'
  | 'write_unknown'
  | 'quota'
  | 'write_failed'
  | 'unreadable'
  | 'remaining'
  | 'ledger';

export interface RemainingItem {
  id: string;
  text: string;
  kind: string;
  pinned: boolean;
}

export interface SweepOutcome {
  deleted: boolean;
  complete: boolean;
  reason?: ForgetReason;
  also_removed: string[];
  rewritten: Array<{ id: string; new_id: string | null; dropped: string[] }>;
  remaining: RemainingItem[];
  remaining_count: number;
  similar: Array<{ id: string; text: string }>;
  unreadable: number;
  writes_used: number;
  user_note: string;
  next_step: string;
  retry_after?: number;
  tx_hash?: string;
  was_pinned?: boolean;
  /** The target was tombstoned by this call (the caller confirms indexing). */
  tombstonedTarget: boolean;
}

/**
 * A forget that stopped before any change: the tool response of the pinned
 * check (confirmation needed, or the pin state could not be read).
 */
export interface SweepStopped {
  response: { content: Array<{ type: string; text: string }> };
}

interface Row {
  id: string;
  /** Ciphertext, as read. */
  hex: string;
  blob: string;
  embedding: number[] | null;
  /** True when the old row has an embedding (or we cannot know). */
  hadEmbedding: boolean;
  /** Unix seconds of the row's public timestamp. */
  createdAt: number | null;
  /** Where the row came from: a vault page, a recorded write, or one of unknown fate. */
  source?: RowSource;
}

type RowSource = 'page' | 'recent' | 'pending';

interface RewritePlan {
  id: string;
  blob: string;
  dropped: string[];
}

interface Plan {
  tombstone: string[];
  rewrite: RewritePlan[];
  emptied: Array<{ id: string; dropped: string[] }>;
  remaining: RemainingItem[];
  similar: RemainingItem[];
  unreadable: string[];
  weak_target: boolean;
}

interface Vault {
  rows: Row[];
  /** Rows the client could not decrypt. */
  unreadable: Set<string>;
  /** Every payload id that was read. */
  seen: Set<string>;
}

interface Cleaned {
  blob: string;
  dropped: string[];
}

/** Tombstone stubs ("0x", "0x00", our own marker) are not rows to read. */
function isStubBlob(hex: string): boolean {
  const bare = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  return bare.length === 0 || /^0+$/.test(bare) || bare.toLowerCase() === TOMBSTONE_BLOB_HEX;
}

const bareHex = (h: string): string => (h.startsWith('0x') ? h.slice(2) : h).toLowerCase();

function seconds(row: VaultRow): number | null {
  const n = parseInt(row.createdAt ?? row.timestamp ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The text of a blob: v1, or the v0 short key. */
export function blobText(blob: string): string | null {
  try {
    const obj = JSON.parse(blob) as Record<string, unknown>;
    const text = obj?.text ?? obj?.t;
    return typeof text === 'string' && text.trim() ? text : null;
  } catch {
    return null;
  }
}

/**
 * Every ACTIVE row of the account, page by page. Throws when a page cannot be
 * read: a part of a vault is never taken for the whole. The export reads with
 * this too.
 */
export async function readAllPages(
  readPage: SweepDeps['readPage'],
  log?: (line: string) => void,
  opts: { untilEmpty?: boolean } = {},
): Promise<VaultRow[]> {
  const raw: VaultRow[] = [];
  let after: string | null = null;
  let size = PAGE_SIZE;
  for (;;) {
    let page: VaultRow[];
    try {
      page = await readPage(after, size);
    } catch (err) {
      // A paused account is not asked again.
      if (err instanceof RelayReadBlocked) throw err;
      log?.(`[forget] page read again with ${RETRY_PAGE_SIZE} rows (${err instanceof Error ? err.name : 'error'})`);
      size = RETRY_PAGE_SIZE;
      page = await readPage(after, size);
    }
    raw.push(...page);
    if (opts.untilEmpty ? page.length === 0 : page.length < size) break;
    const next = page[page.length - 1].id;
    if (after !== null && next <= after) throw new Error('page cursor did not move');
    after = next;
  }
  return raw;
}

async function readVault(deps: SweepDeps): Promise<Vault> {
  const raw = await readAllPages(deps.readPage, deps.log);

  const vault: Vault = { rows: [], unreadable: new Set(), seen: new Set() };
  // The same id with the same bytes is one row. Two contents under one id
  // both reach core, which lists the id as unreadable.
  const taken = new Set<string>();
  const add = (row: VaultRow, source: RowSource) => {
    const recent = source !== 'page';
    const id = toPayloadId(deps.owner, row.id);
    if (deps.isRemoved(id) || isStubBlob(row.encryptedBlob)) return;
    const key = `${id}|${bareHex(row.encryptedBlob)}`;
    if (taken.has(key)) return;
    taken.add(key);
    vault.seen.add(id);
    let blob: string;
    try {
      blob = deps.crypto.decryptBlob(row.encryptedBlob);
    } catch {
      vault.unreadable.add(id);
      return;
    }
    let embedding: number[] | null = null;
    if (row.encryptedEmbedding) {
      try {
        embedding = deps.crypto.decryptEmbedding(row.encryptedEmbedding);
      } catch {
        // A row without a readable embedding is still checked by its words.
      }
    }
    vault.rows.push({
      id,
      hex: row.encryptedBlob,
      blob,
      embedding,
      // The recent-writes cache keeps no embedding, and every MCP write has one.
      hadEmbedding: !!row.encryptedEmbedding || recent,
      createdAt: seconds(row),
      source,
    });
  };
  for (const row of raw) add(row, 'page');
  for (const row of deps.recentRows()) add(row, 'recent');
  for (const row of deps.pendingRows()) add(row, 'pending');
  return vault;
}

/** Runs calls one after the other, also after one that failed. */
export function createSerial(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** The payload id a row replaced (`superseded_by`), or null. */
function replacedId(owner: string, row: Pick<Row, 'id' | 'blob'>): string | null {
  try {
    const old = (JSON.parse(row.blob) as { superseded_by?: unknown }).superseded_by;
    if (typeof old !== 'string' || !old) return null;
    const id = toPayloadId(owner, old);
    return id !== row.id ? id : null;
  } catch {
    return null;
  }
}

function sessionOf(row: Row): unknown {
  try {
    return (JSON.parse(row.blob) as { metadata?: { session_id?: unknown } }).metadata?.session_id;
  } catch {
    return undefined;
  }
}

/** The new row of a cleaned summary: every field of the old one is kept. */
async function rewritePayload(
  deps: SweepDeps,
  old: Row,
  cleanedBlob: string,
): Promise<FactPayload> {
  const { crypto } = deps;
  const obj = JSON.parse(cleanedBlob) as Record<string, unknown>;
  const id = crypto.newId();
  obj.id = id;
  obj.superseded_by = old.id;
  const text = String(obj.text ?? obj.t);
  const embedding = old.hadEmbedding ? await crypto.embed(text) : null;
  const entities = Array.isArray(obj.entities) ? (obj.entities as Array<{ name: string; type: 'concept' }>) : [];
  const createdAt = old.createdAt ?? Math.floor(Date.now() / 1000);
  return {
    id,
    // The public timestamp of the old row, not the date inside the blob.
    timestamp: new Date(createdAt * 1000).toISOString(),
    owner: deps.owner,
    encryptedBlob: crypto.encryptBlob(JSON.stringify(obj)),
    blindIndices: [
      ...crypto.wordIndices(text),
      ...(embedding ? crypto.lshHash(embedding) : []),
      ...computeEntityTrapdoors(entities.filter((e) => typeof e?.name === 'string')),
    ],
    decayScore: liveDecayScore(),
    source: 'mcp_forget',
    contentFp: crypto.fingerprint(text),
    agentId: 'mcp-server',
    ...(embedding ? { encryptedEmbedding: crypto.encryptEmbedding(embedding) } : {}),
  };
}

function tombstonePayload(owner: string, id: string): FactPayload {
  return {
    id,
    timestamp: new Date().toISOString(),
    owner,
    encryptedBlob: TOMBSTONE_BLOB_HEX,
    blindIndices: [],
    decayScore: 0,
    source: 'mcp_forget',
    contentFp: '',
    agentId: 'mcp-server',
  };
}

const tombstoned = (batch: FactPayload[]): string[] =>
  batch.filter((p) => p.encryptedBlob === TOMBSTONE_BLOB_HEX).map((p) => p.id);

type Sent =
  | { result: 'written'; txHash: string }
  | { result: 'unknown'; busyS?: number }
  | { result: 'refused'; quota: boolean; busyS?: number };

async function send(deps: SweepDeps, payloads: FactPayload[]): Promise<Sent> {
  try {
    const res = await deps.submit(payloads);
    return res.success ? { result: 'written', txHash: res.txHash } : { result: 'refused', quota: false };
  } catch (err) {
    const outcome = deps.submitOutcome(err);
    deps.log?.(`[forget] batch of ${payloads.length} not written (outcome=${outcome})`);
    return outcome === 'unknown'
      ? { result: 'unknown', busyS: busyIn(err)?.retryAfterS }
      : { result: 'refused', quota: deps.isQuotaError(err), busyS: busyIn(err)?.retryAfterS };
  }
}

/** Ids among `rows` that state the forgotten fact (core entries prepared once per chunk). */
function hitIds(core: SweepCore, rows: Row[], entry: ForgottenEntry): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < rows.length; i += ROWS_HITS_CHUNK) {
    const chunk = rows.slice(i, i + ROWS_HITS_CHUNK).map((r) => ({ id: r.id, blob: r.blob }));
    for (const id of JSON.parse(core.rowsHits(JSON.stringify(chunk), JSON.stringify([entry]))) as string[]) {
      out.add(id);
    }
  }
  return out;
}

interface Late {
  items: RemainingItem[];
  /** True when one of them has left and its fate is unknown. */
  underWay: boolean;
}

/**
 * Writes that appeared since the read (a retype, pin or running write of this
 * process), and writes of unknown outcome, that state the forgotten fact, copy
 * a removed row or replaced one. A write that has not left is stopped instead.
 * A write of unknown outcome is listed even when the batch removed it: it may
 * still land afterwards. `atRead` are the rows that were under way while the
 * vault was read: landing meanwhile does not make them gone.
 */
function lateRows(
  deps: SweepDeps,
  vault: Vault,
  atRead: Row[],
  ours: Set<string>,
  entry: ForgottenEntry,
  removedTexts: Set<string>,
  removedIds: Set<string>,
): Late {
  const pending = deps.pendingRows();
  const unknown = new Set([...atRead.map((r) => r.id), ...pending.map((r) => toPayloadId(deps.owner, r.id))]);
  const late = new Map<string, Row>(atRead.filter((r) => !ours.has(r.id)).map((r) => [r.id, r]));
  for (const r of [...deps.recentRows(), ...pending]) {
    const id = toPayloadId(deps.owner, r.id);
    if (ours.has(id) || late.has(id) || isStubBlob(r.encryptedBlob)) continue;
    if (!unknown.has(id) && (vault.seen.has(id) || deps.isRemoved(id))) continue;
    try {
      const blob = deps.crypto.decryptBlob(r.encryptedBlob);
      late.set(id, { id, hex: r.encryptedBlob, blob, embedding: null, hadEmbedding: true, createdAt: null });
    } catch {
      // Our own write that we cannot read back: nothing to compare.
    }
  }
  if (late.size === 0) return { items: [], underWay: false };
  const rows = [...late.values()];
  const hits = hitIds(deps.core, rows, entry);
  const found = rows.filter((r) => {
    const text = blobText(r.blob) ?? '';
    const old = replacedId(deps.owner, r);
    return (
      hits.has(r.id) ||
      removedTexts.has(text) ||
      (old !== null && removedIds.has(old)) ||
      checkWrite(deps.core, text, null, [entry]) !== null
    );
  });
  const stopped = deps.block(found.filter((r) => unknown.has(r.id)).map((r) => r.id));
  const left = found.filter((r) => !stopped.has(r.id));
  return { items: left.map((r) => remainingItem(deps, r)), underWay: left.some((r) => unknown.has(r.id)) };
}

/** Rows that replaced `id`: a pin or retype of it, finished or under way. */
function copiesOf(deps: SweepDeps, vault: Vault, id: string): Late {
  const found = new Map<string, Row>();
  for (const r of vault.rows) if (replacedId(deps.owner, r) === id) found.set(r.id, r);
  const pending = deps.pendingRows();
  const unknown = new Set([
    ...vault.rows.filter((r) => r.source === 'pending').map((r) => r.id),
    ...pending.map((r) => toPayloadId(deps.owner, r.id)),
  ]);
  // Also writes that started or finished after the read.
  for (const r of [...deps.recentRows(), ...pending]) {
    const newId = toPayloadId(deps.owner, r.id);
    if (found.has(newId) || (deps.isRemoved(newId) && !unknown.has(newId))) continue;
    try {
      const row = { id: newId, hex: r.encryptedBlob, blob: deps.crypto.decryptBlob(r.encryptedBlob) } as Row;
      if (replacedId(deps.owner, row) === id) found.set(newId, row);
    } catch {
      // Our own write that we cannot read back.
    }
  }
  const stopped = deps.block([...found.keys()].filter((newId) => unknown.has(newId)));
  const rows = [...found.values()].filter((r) => !stopped.has(r.id));
  return { items: rows.map((r) => remainingItem(deps, r)), underWay: rows.some((r) => unknown.has(r.id)) };
}

/** A row for `remaining`. Never throws: it is also built after the send. */
function remainingItem(deps: SweepDeps, row: Row): RemainingItem {
  let kind = 'fact';
  try {
    kind = deps.core.rowKind(row.blob);
  } catch (err) {
    deps.log?.(`[forget] row kind unknown (reason=core_error, ${err instanceof Error ? err.name : 'error'})`);
  }
  return { id: row.id, text: kind === 'digest' ? '' : blobText(row.blob) ?? '', kind, pinned: blobIsPinned(row.blob) };
}

interface Report {
  deleted: boolean;
  reason?: ForgetReason;
  alsoRemoved?: string[];
  rewritten?: SweepOutcome['rewritten'];
  remaining?: RemainingItem[];
  similar?: Array<{ id: string; text: string }>;
  unreadable?: number;
  writesUsed?: number;
  isSummary?: boolean;
  retryAfter?: number;
  txHash?: string;
  wasPinned?: boolean;
  tombstonedTarget?: boolean;
}

/** Used only when core cannot word the answer. */
const FALLBACK_NEXT_STEP =
  'Tell the user `user_note`. Do not save a note about this request, and do not repeat what was removed.';

function fallbackNote(deleted: boolean, reason: ForgetReason | undefined): string {
  if (reason === 'write_unknown') return 'I could not confirm the removal. Ask me again in a minute.';
  if (!deleted) return 'Nothing was removed.';
  return (
    'Removed, but some memories could not be checked. An encrypted copy stays on the public blockchain, ' +
    'and some of its words may still be recoverable.'
  );
}

function outcome(core: SweepCore, r: Report): SweepOutcome {
  const remaining = r.remaining ?? [];
  const similar = r.similar ?? [];
  const rewritten = r.rewritten ?? [];
  let reason = r.reason;
  let userNote: string;
  let nextStep: string;
  try {
    nextStep = core.forgetNextStep(remaining.length > 0, similar.length > 0, !!r.isSummary && r.deleted);
    userNote = core.forgetUserNote(r.deleted, reason ?? null);
  } catch (err) {
    // The batch may be sent by now: this must not turn into "nothing deleted".
    console.error(`[forget] answer text failed (reason=core_error, ${err instanceof Error ? err.name : 'error'})`);
    if (r.deleted) reason ??= 'unreadable';
    userNote = fallbackNote(r.deleted, reason);
    nextStep = FALLBACK_NEXT_STEP;
  }
  return {
    deleted: r.deleted,
    complete: r.deleted && reason === undefined,
    ...(reason ? { reason } : {}),
    also_removed: r.alsoRemoved ?? [],
    rewritten,
    remaining: remaining.slice(0, MAX_REMAINING_SHOWN),
    remaining_count: remaining.length,
    similar,
    unreadable: r.unreadable ?? 0,
    writes_used: r.writesUsed ?? 0,
    user_note: userNote,
    next_step: [
      nextStep,
      ...(rewritten.length > 0 ? [DROPPED_NOTE] : []),
      ...(r.deleted ? [REMOVED_ONLY_NOTE, OWN_NOTES_NOTE] : []),
    ].join(' '),
    ...(r.retryAfter !== undefined ? { retry_after: r.retryAfter } : {}),
    ...(r.txHash ? { tx_hash: r.txHash } : {}),
    ...(r.wasPinned ? { was_pinned: true } : {}),
    tombstonedTarget: !!r.tombstonedTarget,
  };
}

/** Summary or digest target, or a target with no readable text: no sweep, no ledger entry. */
async function removeAlone(
  deps: SweepDeps,
  target: SweepTarget,
  hold: (ids: string[]) => void,
  opts: {
    digests: string[];
    reason?: ForgetReason;
    unreadable?: number;
    isSummary?: boolean;
    wasPinned: boolean;
    /** Rows that replaced the target (a pin or retype): they stay. */
    copies?: () => Late;
  },
): Promise<SweepOutcome> {
  const all = [...(target.active ? [target.id] : []), ...opts.digests];
  const ids = all.slice(0, MAX_BATCH_CALLS);
  const base = { isSummary: opts.isSummary, unreadable: opts.unreadable, wasPinned: opts.wasPinned };
  /** The result once the target is gone; `gone` are the ids that were removed. */
  const removed = (gone: string[], extra: Omit<Report, 'deleted'>, failure?: ForgetReason): SweepOutcome => {
    let copies: Late = { items: [], underWay: false };
    let unchecked = false;
    try {
      copies = opts.copies?.() ?? copies;
    } catch (err) {
      deps.log?.(`[forget] copies not checked (${err instanceof Error ? err.name : 'error'})`);
      unchecked = true;
    }
    const remaining = [
      ...all
        .filter((id) => id !== target.id && !gone.includes(id))
        .map((id) => ({ id, text: '', kind: 'digest', pinned: false })),
      ...copies.items,
    ];
    const reason =
      failure ??
      (copies.underWay
        ? 'write_unknown'
        : opts.reason ??
          (unchecked || (opts.unreadable ?? 0) > 0 ? 'unreadable' : remaining.length > 0 ? 'remaining' : undefined));
    return outcome(deps.core, { ...base, deleted: true, remaining, ...extra, reason });
  };
  if (ids.length === 0) return removed([], {});
  hold(ids);
  const tombstones = (list: string[]) => list.map((id) => tombstonePayload(deps.owner, id));
  let sent = await send(deps, tombstones(ids));
  if (sent.result === 'written') {
    return removed(ids, {
      alsoRemoved: ids.filter((id) => id !== target.id),
      writesUsed: ids.length,
      txHash: sent.txHash,
      tombstonedTarget: target.active,
    });
  }
  if (sent.result === 'unknown') {
    return outcome(deps.core, { ...base, deleted: false, reason: 'write_unknown', retryAfter: sent.busyS });
  }
  const failure: ForgetReason = sent.quota ? 'quota' : 'write_failed';
  // Certainly not written: the target alone, once. Not while the service is busy.
  if (target.active && ids.length > 1 && sent.busyS === undefined) {
    sent = await send(deps, tombstones([target.id]));
    if (sent.result === 'written') {
      return removed([target.id], { writesUsed: 1, txHash: sent.txHash, tombstonedTarget: true }, failure);
    }
    if (sent.result === 'unknown') {
      return outcome(deps.core, { ...base, deleted: false, reason: 'write_unknown', retryAfter: sent.busyS });
    }
  }
  if (!target.active) return removed([], {}, failure);
  return outcome(deps.core, { ...base, deleted: false, reason: failure, retryAfter: sent.busyS });
}

export async function completeForget(
  deps: SweepDeps,
  target: SweepTarget,
): Promise<SweepOutcome | SweepStopped> {
  // Held from before the first read until the end: no rewrite copies the
  // target, or a row the plan removes, while this forget runs.
  const releases = [deps.markRemoving([target.id])];
  try {
    return await sweep(deps, target, (ids) => releases.push(deps.markRemoving(ids)));
  } finally {
    releases.forEach((release) => release());
  }
}

async function sweep(
  deps: SweepDeps,
  target: SweepTarget,
  hold: (ids: string[]) => void,
): Promise<SweepOutcome | SweepStopped> {
  const { core, crypto } = deps;

  // A pinned target is asked about before the whole vault is read. Without a
  // readable blob here, the question comes after the read.
  let wasPinned = false;
  let pinChecked = false;
  const askIfPinned = (hex: string): SweepStopped | null => {
    const fact = { encryptedBlob: hex };
    const stop = pinnedForgetResponse(fact, crypto.decryptBlob, target.id, { token: target.confirmToken });
    if (stop) return { response: stop };
    wasPinned = factWasPinned(fact, crypto.decryptBlob);
    pinChecked = true;
    return null;
  };
  if (target.active && target.encryptedBlob && !isStubBlob(target.encryptedBlob)) {
    let readable = true;
    try {
      crypto.decryptBlob(target.encryptedBlob);
    } catch {
      readable = false;
    }
    if (readable) {
      const stop = askIfPinned(target.encryptedBlob);
      if (stop) return stop;
    }
  }

  let vault: Vault;
  try {
    vault = await readVault(deps);
  } catch (err) {
    deps.log?.(`[forget] vault read failed (${err instanceof Error ? err.name : 'error'})`);
    return outcome(core, {
      deleted: false,
      reason: 'reads_unavailable',
      ...(err instanceof RelayReadBlocked && err.retryAfterS !== null ? { retryAfter: err.retryAfterS } : {}),
    });
  }

  const targetRow = vault.rows.find((r) => r.id === target.id);
  const targetHex = targetRow?.hex ?? target.encryptedBlob ?? null;

  let targetBlob: string | null = targetRow?.blob ?? null;
  if (targetBlob === null && targetHex && !isStubBlob(targetHex)) {
    try {
      targetBlob = crypto.decryptBlob(targetHex);
    } catch {
      targetBlob = null;
    }
  }

  // Core does not check whether the target is pinned: ask first. A target that
  // cannot be read has an unknown pin state, and nothing changes.
  let active = target.active;
  if (active && targetBlob === null) {
    return outcome(core, { deleted: false, reason: 'unreadable', unreadable: 1 });
  }
  // Replaced or removed a moment ago, or never there: the target counts only
  // when the vault lists it or this process wrote it. One that this process
  // forgot before goes on, with no tombstone of its own.
  if (active && !vault.seen.has(target.id)) {
    if (!deps.list.get(target.id)) return { response: forgetNotFoundResponse(target.id, 'missing') };
    active = false;
  }
  if (active && !pinChecked && targetHex) {
    const stop = askIfPinned(targetHex);
    if (stop) return stop;
  }
  const goal: SweepTarget = { ...target, active };

  const listed = deps.list.get(target.id);
  const text = (targetBlob !== null ? blobText(targetBlob) : null) ?? listed?.text ?? null;

  // A core error message may quote the row: it is neither logged nor passed on.
  const kindOf = (blob: string): string | null => {
    try {
      return core.rowKind(blob);
    } catch (err) {
      deps.log?.(`[forget] row kind unknown (reason=core_error, ${err instanceof Error ? err.name : 'error'})`);
      return null;
    }
  };
  const kind = targetBlob !== null ? kindOf(targetBlob) : null;
  // Not knowing what the target is, nothing is changed.
  if (targetBlob !== null && kind === null) {
    return outcome(core, { deleted: false, reason: 'unreadable', wasPinned });
  }
  if (kind === 'summary' || kind === 'digest') {
    const digests = vault.rows.filter((r) => r.id !== target.id && kindOf(r.blob) === 'digest').map((r) => r.id);
    const unreadable = [...vault.unreadable].filter((id) => id !== target.id && !digests.includes(id)).length;
    return removeAlone(deps, goal, hold, {
      digests,
      isSummary: kind === 'summary',
      wasPinned,
      unreadable,
      copies: () => copiesOf(deps, vault, target.id),
    });
  }
  if (text === null) {
    // No text, so no sweep is possible: the target goes, the rest is unchecked.
    return removeAlone(deps, goal, hold, {
      digests: [],
      reason: 'unreadable',
      unreadable: vault.unreadable.size || 1,
      wasPinned,
    });
  }

  let entry: ForgottenEntry;
  if (listed) entry = listed;
  else {
    let embedding = targetRow?.embedding ?? null;
    if (!embedding) {
      // A recent write carries none: embed its text, or only word rules hold.
      try {
        embedding = await crypto.embed(text);
      } catch (err) {
        deps.log?.(`[forget] target not embedded (${err instanceof Error ? err.name : 'error'})`);
      }
    }
    entry = readable({ id: target.id, text, ...(embedding ? { embedding } : {}) });
  }
  // Listed before the write, so that nothing stores it again meanwhile.
  const added = deps.list.add(entry);

  let plan: Plan;
  try {
    const rows = vault.rows.map((r) => ({
      id: r.id,
      blob: r.blob,
      ...(entry.embedding && r.embedding && r.embedding.length === entry.embedding.length
        ? { cosine: crypto.cosine(entry.embedding, r.embedding) }
        : {}),
    }));
    plan = JSON.parse(core.planForgetSweep(JSON.stringify(entry), active, JSON.stringify(rows))) as Plan;
  } catch (err) {
    deps.log?.(`[forget] sweep plan failed (reason=core_error, ${err instanceof Error ? err.name : 'error'})`);
    const alone = await removeAlone(deps, goal, hold, { digests: [], reason: 'unreadable', unreadable: 1, wasPinned });
    if (!alone.deleted && alone.reason !== 'write_unknown' && added) deps.list.remove(target.id);
    return alone;
  }

  // Writes of this process that have not left are stopped, not swept: those
  // the plan names, and those that replaced the target or a row it changes.
  const queued = new Set(vault.rows.filter((r) => r.source === 'pending').map((r) => r.id));
  const changed = new Set([target.id, ...plan.tombstone, ...plan.rewrite.map((r) => r.id)]);
  const planned = new Set([
    ...changed,
    ...plan.remaining.map((r) => r.id),
    ...vault.rows.filter((r) => changed.has(replacedId(deps.owner, r) ?? '')).map((r) => r.id),
  ]);
  const stopped = deps.block([...planned].filter((id) => queued.has(id)));
  plan.tombstone = plan.tombstone.filter((id) => !stopped.has(id));
  plan.rewrite = plan.rewrite.filter((r) => !stopped.has(r.id));
  plan.remaining = plan.remaining.filter((r) => !stopped.has(r.id));
  const rows = vault.rows.filter((r) => !stopped.has(r.id));

  const byId = new Map(rows.map((r) => [r.id, r]));
  const emptied = new Set(plan.emptied.map((e) => e.id));
  // By id, so that each is listed once: core can name a summary in `rewrite`
  // and, with the cleaned text, in `remaining`.
  const remaining = new Map(plan.remaining.map((r) => [r.id, r]));
  const listAsItIs = (row: Row) => remaining.set(row.id, remainingItem(deps, row));
  const batch: FactPayload[] = plan.tombstone.map((id) => tombstonePayload(deps.owner, id));
  const rewrites: Array<{ id: string; copy: Row; dropped: string[] }> = [];
  // A repeat (after an unknown outcome) looks for the cleaned summary of the
  // earlier forget. Stored: only the old one is removed. Fate unknown: neither
  // is written, so that there is never a second one. A summary whose own write
  // is unconfirmed is never rewritten.
  const underWay = new Set(
    rows.filter((r) => r.source === 'pending').map((r) => replacedId(deps.owner, r)),
  );
  const touched = new Set([
    ...plan.tombstone,
    ...plan.rewrite.map((r) => r.id),
    ...plan.remaining.map((r) => r.id),
  ]);
  let unconfirmed = false;
  for (const r of plan.rewrite) {
    const old = byId.get(r.id);
    if (!old) continue;
    const session = sessionOf(old);
    const successor =
      old.source === 'pending'
        ? undefined
        : rows.find(
            (x) =>
              x.source !== 'pending' &&
              !touched.has(x.id) &&
              replacedId(deps.owner, x) === r.id &&
              sessionOf(x) === session,
          );
    if (successor) {
      batch.push(tombstonePayload(deps.owner, r.id));
      rewrites.push({ id: r.id, copy: successor, dropped: r.dropped });
      continue;
    }
    if (old.source === 'pending' || underWay.has(r.id)) {
      unconfirmed = true;
      listAsItIs(old);
      continue;
    }
    // Our own write that the pages do not list may be deleted by now.
    if (old.source !== 'page') {
      let gone: boolean;
      try {
        gone = await deps.removedElsewhere(r.id);
      } catch (err) {
        deps.log?.(`[forget] summary not rewritten (${err instanceof Error ? err.name : 'error'})`);
        listAsItIs(old);
        continue;
      }
      if (gone) {
        remaining.delete(r.id);
        continue;
      }
    }
    try {
      // Cleaned of everything forgotten so far, not only of this target.
      const more = JSON.parse(core.cleanSummary(r.blob, JSON.stringify(deps.list.entries()))) as Cleaned | null;
      if (!more) {
        batch.push(tombstonePayload(deps.owner, r.id));
        plan.tombstone.push(r.id);
        plan.emptied.push({ id: r.id, dropped: r.dropped });
        emptied.add(r.id);
        continue;
      }
      const payload = await rewritePayload(deps, old, more.blob);
      batch.push(payload, tombstonePayload(deps.owner, r.id));
      rewrites.push({
        id: r.id,
        copy: { ...old, id: payload.id, blob: more.blob },
        dropped: [...r.dropped, ...more.dropped],
      });
    } catch (err) {
      deps.log?.(`[forget] summary not rewritten (${err instanceof Error ? err.name : 'error'})`);
      listAsItIs(old);
    }
  }

  const targetInBatch = plan.tombstone.includes(target.id);
  let failure: ForgetReason | undefined;
  let written: 'all' | 'target' | 'none' = 'none';
  let txHash: string | undefined;
  let busyS: number | undefined;
  hold(tombstoned(batch));
  if (batch.length > 0) {
    let sent = await send(deps, batch);
    if (sent.result === 'written') {
      written = 'all';
      txHash = sent.txHash;
    } else if (sent.result === 'unknown') {
      failure = 'write_unknown';
      busyS = sent.busyS;
    } else {
      failure = sent.quota ? 'quota' : 'write_failed';
      busyS = sent.busyS;
      // Certainly not written: the target alone, once. Not while the service is busy.
      if (targetInBatch && batch.length > 1 && busyS === undefined) {
        sent = await send(deps, [tombstonePayload(deps.owner, target.id)]);
        if (sent.result === 'written') {
          written = 'target';
          txHash = sent.txHash;
        } else if (sent.result === 'unknown') {
          failure = 'write_unknown';
          busyS = sent.busyS;
        } else {
          busyS = sent.busyS;
        }
      }
    }
  }

  const deleted = failure !== 'write_unknown' && (written !== 'none' || !targetInBatch);
  if (!deleted && failure !== 'write_unknown' && added) deps.list.remove(target.id);
  if (!deleted) {
    return outcome(core, { deleted: false, reason: failure, wasPinned, retryAfter: busyS });
  }

  if (written === 'all') {
    // A cleaned summary that is still listed has a new id now.
    for (const r of rewrites) {
      if (remaining.delete(r.id)) listAsItIs(r.copy);
    }
    for (const id of plan.tombstone) remaining.delete(id);
  } else {
    // What the batch should have changed but did not is still there.
    const unchanged = [...plan.tombstone.filter((id) => !(written === 'target' && id === target.id)), ...rewrites.map((r) => r.id)];
    for (const id of unchanged) {
      const row = byId.get(id);
      if (row && id !== target.id) listAsItIs(row);
    }
  }
  const ours = new Set<string>([target.id, ...rewrites.map((r) => r.copy.id)]);
  const removedTexts = new Set(
    [entry.text, ...plan.tombstone.map((id) => blobText(byId.get(id)?.blob ?? ''))].filter((t): t is string => !!t),
  );
  // The batch is sent: from here no error may turn into "nothing deleted".
  let late: Late = { items: [], underWay: false };
  let unchecked = false;
  try {
    const atRead = rows.filter((r) => r.source === 'pending');
    late = lateRows(deps, vault, atRead, ours, entry, removedTexts, new Set([target.id, ...plan.tombstone]));
  } catch (err) {
    deps.log?.(`[forget] later writes not checked (reason=core_error, ${err instanceof Error ? err.name : 'error'})`);
    unchecked = true;
  }
  for (const item of late.items) {
    if (!remaining.has(item.id)) remaining.set(item.id, item);
  }

  // An unreadable row that the batch removed is gone.
  const gone = new Set(written === 'all' ? plan.tombstone : written === 'target' ? [target.id] : []);
  const unreadable = [...new Set([...plan.unreadable, ...vault.unreadable])].filter((id) => !gone.has(id)).length;
  const reason: ForgetReason | undefined =
    failure ??
    (unconfirmed || late.underWay
      ? 'write_unknown'
      : unchecked || unreadable > 0 || plan.weak_target
        ? 'unreadable'
        : remaining.size > 0
          ? 'remaining'
          : undefined);

  const writesUsed = written === 'all' ? batch.length : written === 'target' ? 1 : 0;
  return outcome(core, {
    deleted: true,
    reason,
    alsoRemoved: written === 'all' ? plan.tombstone.filter((id) => id !== target.id && !emptied.has(id)) : [],
    rewritten:
      written === 'all'
        ? [
            ...rewrites.map((r) => ({ id: r.id, new_id: r.copy.id, dropped: r.dropped })),
            ...plan.emptied.map((e) => ({ id: e.id, new_id: null, dropped: e.dropped })),
          ]
        : [],
    remaining: [...remaining.values()],
    similar: plan.similar.map((s) => ({ id: s.id, text: s.text })),
    unreadable,
    writesUsed,
    txHash,
    wasPinned,
    tombstonedTarget: written !== 'none' && targetInBatch,
  });
}
