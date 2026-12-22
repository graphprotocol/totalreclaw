/**
 * Complete forget (#934, spec `docs/specs/totalreclaw/complete-forget.md`
 * sections 3, 4 and 9). I/O is injected (index.ts boots a server on import).
 *
 * Order: read every active row, take the target text, list it as forgotten,
 * let core plan the sweep, send one atomic batch, then report what is left.
 * A page that fails changes nothing. No fact text is logged.
 */

import { computeEntityTrapdoors } from '../claims-helper.js';
import { factWasPinned, forgetNotFoundResponse, pinnedForgetResponse } from '../tools/forget.js';
import { RelayReadBlocked } from '../subgraph/read-block.js';
import { toPayloadId } from '../subgraph/fact-ids.js';
import { liveDecayScore } from '../subgraph/decay.js';
import { TOMBSTONE_BLOB_HEX } from '../subgraph/recent-writes.js';
import type { FactPayload } from '../subgraph/protobuf.js';
import { checkWrite, type ForgottenEntry, type ForgottenList, type GuardCore } from './guard.js';

export const PAGE_SIZE = 1000;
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
   * One page ({@link PAGE_SIZE}) of ACTIVE rows ordered by subgraph id, after
   * `afterId`. Throws on an HTTP, network or GraphQL error.
   */
  readPage(afterId: string | null): Promise<VaultRow[]>;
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
  /** True for an id this process tombstoned recently (the subgraph may lag). */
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

async function readVault(deps: SweepDeps): Promise<Vault> {
  const raw: VaultRow[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await deps.readPage(after);
    raw.push(...page);
    if (page.length < PAGE_SIZE) break;
    after = page[page.length - 1].id;
  }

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

/** The id a row replaced (`superseded_by`), or null. */
function replacedId(row: Row): string | null {
  try {
    const old = (JSON.parse(row.blob) as { superseded_by?: unknown }).superseded_by;
    return typeof old === 'string' && old !== row.id ? old : null;
  } catch {
    return null;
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
  | { result: 'unknown' }
  | { result: 'refused'; quota: boolean };

async function send(deps: SweepDeps, payloads: FactPayload[]): Promise<Sent> {
  try {
    const res = await deps.submit(payloads);
    return res.success ? { result: 'written', txHash: res.txHash } : { result: 'refused', quota: false };
  } catch (err) {
    const outcome = deps.submitOutcome(err);
    deps.log?.(`[forget] batch of ${payloads.length} not written (outcome=${outcome})`);
    return outcome === 'unknown'
      ? { result: 'unknown' }
      : { result: 'refused', quota: deps.isQuotaError(err) };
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
 * still land afterwards.
 */
function lateRows(
  deps: SweepDeps,
  vault: Vault,
  ours: Set<string>,
  entry: ForgottenEntry,
  removedTexts: Set<string>,
  removedIds: Set<string>,
): Late {
  const pending = deps.pendingRows();
  const unknown = new Set(pending.map((r) => toPayloadId(deps.owner, r.id)));
  const late = new Map<string, Row>();
  for (const r of [...deps.recentRows(), ...pending]) {
    const id = toPayloadId(deps.owner, r.id);
    if (ours.has(id) || isStubBlob(r.encryptedBlob)) continue;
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
    const old = replacedId(r);
    return (
      hits.has(r.id) ||
      removedTexts.has(text) ||
      (old !== null && removedIds.has(old)) ||
      checkWrite(deps.core, text, null, [entry]) !== null
    );
  });
  const stopped = deps.block(found.filter((r) => unknown.has(r.id)).map((r) => r.id));
  const left = found.filter((r) => !stopped.has(r.id));
  return { items: left.map((r) => remainingItem(deps.core, r)), underWay: left.some((r) => unknown.has(r.id)) };
}

function remainingItem(core: SweepCore, row: Row): RemainingItem {
  const kind = core.rowKind(row.blob);
  return { id: row.id, text: kind === 'digest' ? '' : blobText(row.blob) ?? '', kind, pinned: false };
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

function outcome(core: SweepCore, r: Report): SweepOutcome {
  const remaining = r.remaining ?? [];
  const similar = r.similar ?? [];
  const rewritten = r.rewritten ?? [];
  const nextStep = core.forgetNextStep(remaining.length > 0, similar.length > 0, !!r.isSummary && r.deleted);
  return {
    deleted: r.deleted,
    complete: r.deleted && r.reason === undefined,
    ...(r.reason ? { reason: r.reason } : {}),
    also_removed: r.alsoRemoved ?? [],
    rewritten,
    remaining: remaining.slice(0, MAX_REMAINING_SHOWN),
    remaining_count: remaining.length,
    similar,
    unreadable: r.unreadable ?? 0,
    writes_used: r.writesUsed ?? 0,
    user_note: core.forgetUserNote(r.deleted, r.reason ?? null),
    next_step: rewritten.length > 0 ? `${nextStep} ${DROPPED_NOTE}` : nextStep,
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
  opts: {
    digests: string[];
    reason?: ForgetReason;
    unreadable?: number;
    isSummary?: boolean;
    wasPinned: boolean;
    /** Rows that replaced the target (a pin or retype under way): they stay. */
    copies?: () => Late;
  },
): Promise<SweepOutcome> {
  const all = [...(target.active ? [target.id] : []), ...opts.digests];
  const ids = all.slice(0, MAX_BATCH_CALLS);
  const base = { isSummary: opts.isSummary, unreadable: opts.unreadable, wasPinned: opts.wasPinned };
  const removed = (extra: Omit<Report, 'deleted'>): SweepOutcome => {
    const copies = opts.copies?.() ?? { items: [], underWay: false };
    const remaining = [
      ...all.slice(MAX_BATCH_CALLS).map((id) => ({ id, text: '', kind: 'digest', pinned: false })),
      ...copies.items,
    ];
    return outcome(deps.core, {
      ...base,
      deleted: true,
      remaining,
      ...extra,
      reason: copies.underWay ? 'write_unknown' : opts.reason ?? (remaining.length > 0 ? 'remaining' : undefined),
    });
  };
  if (ids.length === 0) return removed({});
  const release = deps.markRemoving(ids);
  let sent: Sent;
  try {
    sent = await send(deps, ids.map((id) => tombstonePayload(deps.owner, id)));
  } finally {
    release();
  }
  if (sent.result === 'written') {
    return removed({
      alsoRemoved: ids.filter((id) => id !== target.id),
      writesUsed: ids.length,
      txHash: sent.txHash,
      tombstonedTarget: target.active,
    });
  }
  if (sent.result === 'unknown') return outcome(deps.core, { ...base, deleted: false, reason: 'write_unknown' });
  return outcome(deps.core, {
    ...base,
    deleted: !target.active,
    reason: sent.quota ? 'quota' : 'write_failed',
  });
}

export async function completeForget(
  deps: SweepDeps,
  target: SweepTarget,
): Promise<SweepOutcome | SweepStopped> {
  const { core, crypto } = deps;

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
  let wasPinned = false;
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
  if (active) {
    const fact = { encryptedBlob: targetHex };
    const stop = pinnedForgetResponse(fact, crypto.decryptBlob, target.id, { token: target.confirmToken });
    if (stop) return { response: stop };
    wasPinned = factWasPinned(fact, crypto.decryptBlob);
  }
  const goal: SweepTarget = { ...target, active };

  const listed = deps.list.get(target.id);
  const text = (targetBlob !== null ? blobText(targetBlob) : null) ?? listed?.text ?? null;

  const kind = targetBlob !== null ? core.rowKind(targetBlob) : null;
  if (kind === 'summary' || kind === 'digest') {
    const digests = vault.rows.filter((r) => r.id !== target.id && core.rowKind(r.blob) === 'digest').map((r) => r.id);
    const copies = (): Late => {
      const found = new Map<string, Row>();
      for (const r of vault.rows) if (replacedId(r) === target.id) found.set(r.id, r);
      // Also writes that started after the read.
      const pending = deps.pendingRows();
      for (const r of pending) {
        const id = toPayloadId(deps.owner, r.id);
        try {
          const row = { id, hex: r.encryptedBlob, blob: crypto.decryptBlob(r.encryptedBlob) } as Row;
          if (replacedId(row) === target.id) found.set(id, row);
        } catch {
          // Our own write that we cannot read back.
        }
      }
      const unknown = new Set(pending.map((r) => toPayloadId(deps.owner, r.id)));
      const stopped = deps.block([...found.keys()].filter((id) => unknown.has(id)));
      const rows = [...found.values()].filter((r) => !stopped.has(r.id));
      return { items: rows.map((r) => remainingItem(core, r)), underWay: rows.some((r) => unknown.has(r.id)) };
    };
    return removeAlone(deps, goal, { digests, isSummary: kind === 'summary', wasPinned, copies });
  }
  if (text === null) {
    // No text, so no sweep is possible: the target goes, the rest is unchecked.
    return removeAlone(deps, goal, {
      digests: [],
      reason: 'unreadable',
      unreadable: vault.unreadable.size || 1,
      wasPinned,
    });
  }

  const entry: ForgottenEntry = listed ?? {
    id: target.id,
    text,
    ...(targetRow?.embedding ? { embedding: targetRow.embedding } : {}),
  };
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
    const alone = await removeAlone(deps, goal, { digests: [], reason: 'unreadable', unreadable: 1, wasPinned });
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
    ...vault.rows.filter((r) => changed.has(replacedId(r) ?? '')).map((r) => r.id),
  ]);
  const stopped = deps.block([...planned].filter((id) => queued.has(id)));
  plan.tombstone = plan.tombstone.filter((id) => !stopped.has(id));
  plan.rewrite = plan.rewrite.filter((r) => !stopped.has(r.id));
  plan.remaining = plan.remaining.filter((r) => !stopped.has(r.id));
  const rows = vault.rows.filter((r) => !stopped.has(r.id));

  const byId = new Map(rows.map((r) => [r.id, r]));
  const emptied = new Set(plan.emptied.map((e) => e.id));
  const remaining: RemainingItem[] = [...plan.remaining];
  const batch: FactPayload[] = plan.tombstone.map((id) => tombstonePayload(deps.owner, id));
  const rewrites: Array<{ id: string; newId: string; dropped: string[] }> = [];
  // A repeat (after an unknown outcome) looks for the cleaned summary of the
  // earlier forget. Stored: only the old one is removed. Fate unknown: neither
  // is written, so that there is never a second one.
  const stored = new Map<string, string>();
  const underWay = new Set<string>();
  let unconfirmed = false;
  for (const row of rows) {
    const old = replacedId(row);
    if (old === null) continue;
    if (row.source === 'pending') underWay.add(old);
    else stored.set(old, row.id);
  }
  for (const r of plan.rewrite) {
    const old = byId.get(r.id);
    if (!old) continue;
    const successor = stored.get(r.id);
    if (successor) {
      batch.push(tombstonePayload(deps.owner, r.id));
      rewrites.push({ id: r.id, newId: successor, dropped: r.dropped });
      continue;
    }
    if (underWay.has(r.id)) {
      unconfirmed = true;
      remaining.push(remainingItem(core, old));
      continue;
    }
    // Our own write that the pages do not list may be deleted by now.
    if (old.source !== 'page') {
      let gone: boolean;
      try {
        gone = await deps.removedElsewhere(r.id);
      } catch (err) {
        deps.log?.(`[forget] summary not rewritten (${err instanceof Error ? err.name : 'error'})`);
        remaining.push(remainingItem(core, old));
        continue;
      }
      if (gone) continue;
    }
    try {
      const payload = await rewritePayload(deps, old, r.blob);
      batch.push(payload, tombstonePayload(deps.owner, r.id));
      rewrites.push({ id: r.id, newId: payload.id, dropped: r.dropped });
    } catch (err) {
      deps.log?.(`[forget] summary not rewritten (${err instanceof Error ? err.name : 'error'})`);
      remaining.push(remainingItem(core, old));
    }
  }

  const targetInBatch = plan.tombstone.includes(target.id);
  let failure: ForgetReason | undefined;
  let written: 'all' | 'target' | 'none' = 'none';
  let txHash: string | undefined;
  const release = deps.markRemoving([...new Set([target.id, ...tombstoned(batch)])]);
  try {
    if (batch.length > 0) {
      let sent = await send(deps, batch);
      if (sent.result === 'written') {
        written = 'all';
        txHash = sent.txHash;
      } else if (sent.result === 'unknown') {
        failure = 'write_unknown';
      } else {
        failure = sent.quota ? 'quota' : 'write_failed';
        // Certainly not written: the target alone, once.
        if (targetInBatch && batch.length > 1) {
          sent = await send(deps, [tombstonePayload(deps.owner, target.id)]);
          if (sent.result === 'written') {
            written = 'target';
            txHash = sent.txHash;
          } else if (sent.result === 'unknown') {
            failure = 'write_unknown';
          }
        }
      }
    }
  } finally {
    release();
  }

  const deleted = failure !== 'write_unknown' && (written !== 'none' || !targetInBatch);
  if (!deleted && failure !== 'write_unknown' && added) deps.list.remove(target.id);
  if (!deleted) {
    return outcome(core, { deleted: false, reason: failure, wasPinned });
  }

  // What the batch should have changed but did not is still there.
  if (written !== 'all') {
    const unchanged = [...plan.tombstone.filter((id) => !(written === 'target' && id === target.id)), ...rewrites.map((r) => r.id)];
    for (const id of unchanged) {
      const row = byId.get(id);
      if (row && id !== target.id) remaining.push(remainingItem(core, row));
    }
  }
  const ours = new Set<string>([target.id, ...rewrites.map((r) => r.newId)]);
  const removedTexts = new Set(
    [entry.text, ...plan.tombstone.map((id) => blobText(byId.get(id)?.blob ?? ''))].filter((t): t is string => !!t),
  );
  const listedIds = new Set(remaining.map((r) => r.id));
  const late = lateRows(deps, vault, ours, entry, removedTexts, new Set([target.id, ...plan.tombstone]));
  remaining.push(...late.items.filter((r) => !listedIds.has(r.id)));

  // An unreadable row that the batch removed is gone.
  const gone = new Set(written === 'all' ? plan.tombstone : written === 'target' ? [target.id] : []);
  const unreadable = [...new Set([...plan.unreadable, ...vault.unreadable])].filter((id) => !gone.has(id)).length;
  const reason: ForgetReason | undefined =
    failure ??
    (unconfirmed || late.underWay
      ? 'write_unknown'
      : unreadable > 0 || plan.weak_target
        ? 'unreadable'
        : remaining.length > 0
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
            ...rewrites.map((r) => ({ id: r.id, new_id: r.newId, dropped: r.dropped })),
            ...plan.emptied.map((e) => ({ id: e.id, new_id: null, dropped: e.dropped })),
          ]
        : [],
    remaining,
    similar: plan.similar.map((s) => ({ id: s.id, text: s.text })),
    unreadable,
    writesUsed,
    txHash,
    wasPinned,
    tombstonedTarget: written !== 'none' && targetInBatch,
  });
}
