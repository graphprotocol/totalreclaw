/**
 * Fact ids on DataEdge V1 and V2.
 *
 * V1 keys a fact in the subgraph by the payload id (protobuf field 1), V2 by
 * `<owner lowercase>:<payload id>`. A client does not know which one the relay
 * serves, so:
 *
 *   - Raw subgraph ids stay inside query code (this module + subgraph-search).
 *   - Everything stored, compared, returned, logged or written (tools,
 *     results, ledgers, caches, confirm tokens, tombstones, `superseded_by`) is
 *     the PAYLOAD id.
 *   - Input from a user or a model may be either form, in any case; it becomes
 *     a payload id with `ownPayloadId` before any write.
 *
 * `owner` is the Smart Account that sends the UserOps (never the EOA).
 *
 * All rules live in `@totalreclaw/core` (>= 2.8.0, `fact_id.rs` / `confirm.rs`).
 * There is deliberately no local copy of them: a second implementation could
 * disagree with core, and a wrong id is a lost or destroyed memory.
 */

import { createRequire } from 'node:module';

interface FactIdCore {
  toPayloadId(owner: string, id: string): string;
  toSubgraphId(owner: string, id: string): string;
  lookupIds(owner: string, id: string): string[];
  selectFactRow(owner: string, id: string, responseJson: string): string | undefined;
  confirmLookupQuery(): string;
  confirmLookupParse(owner: string, id: string, responseJson: string): string;
}

const requireWasm = createRequire(import.meta.url);
let _core: FactIdCore | null = null;

function core(): FactIdCore {
  if (!_core) {
    const c = requireWasm('@totalreclaw/core') as Partial<FactIdCore>;
    for (const name of ['toPayloadId', 'lookupIds', 'selectFactRow', 'confirmLookupQuery', 'confirmLookupParse'] as const) {
      if (typeof c[name] !== 'function') {
        throw new Error(`the installed @totalreclaw/core has no ${name}; upgrade @totalreclaw/core to >=2.8.0`);
      }
    }
    _core = c as FactIdCore;
  }
  return _core;
}

/** Test seam: replace the core binding (or pass null to reset). */
export function __setFactIdCoreForTests(c: FactIdCore | null): void {
  _core = c;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** True when `owner` is a Smart Account address (0x + 40 hex digits). */
export function isOwnerAddress(owner: unknown): owner is string {
  return typeof owner === 'string' && ADDRESS_RE.test(owner);
}

/** The subgraph has no row for this fact: not indexed yet, not on the deployment that answered, or never written. Says nothing about the fact's state. */
export class FactNotFoundError extends Error {
  constructor() {
    super('no memory with that id was found; nothing was changed');
    this.name = 'FactNotFoundError';
  }
}

/**
 * Payload id of an id the subgraph or a local file returned. Total: a foreign
 * prefix stays, and an `owner` that is not an address (a client that has no
 * Smart Account address) leaves the id unchanged. For ids from a user or a
 * model use `ownPayloadId`.
 */
export function toPayloadId(owner: string | undefined | null, id: string): string {
  if (!isOwnerAddress(owner) || typeof id !== 'string' || id === '') return id;
  try {
    return core().toPayloadId(owner, id);
  } catch {
    return id;
  }
}

/**
 * Payload id of a fact of `owner`, from either form of its id, in any case.
 * Throws for an empty id, an owner that is not an address, or an id carrying
 * another account's prefix: call it before any write that names an existing
 * fact.
 */
export function ownPayloadId(owner: string, id: string): string {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('fact_id must be a non-empty string');
  }
  const trimmed = id.trim();
  if (!isOwnerAddress(owner)) {
    throw new Error('no Smart Account address: cannot resolve the memory id');
  }
  const c = core();
  c.lookupIds(owner, trimmed); // throws for another account's id
  return c.toPayloadId(owner, trimmed);
}

/** Ids for one owner-scoped `id_in` query: payload id, then V2 subgraph id. Throws like `ownPayloadId`. */
export function lookupIds(owner: string, id: string): string[] {
  return core().lookupIds(owner, id.trim());
}

/**
 * The row of one fact in a `facts(where: {id_in, owner})` response, or null
 * when the subgraph answered without one. Throws on an unreadable answer.
 * When both forms come back (composite id written on V1) the payload row wins.
 */
export function selectFactRow<T = Record<string, unknown>>(owner: string, id: string, body: unknown): T | null {
  const row = core().selectFactRow(owner, id.trim(), JSON.stringify(body));
  return row === undefined || row === null ? null : (JSON.parse(row) as T);
}

export function confirmLookupQuery(): string {
  return core().confirmLookupQuery();
}

/** `"active"`, `"inactive"` or `"missing"` (missing is not a confirmed delete). */
export function confirmLookupParse(owner: string, id: string, body: unknown): 'active' | 'inactive' | 'missing' {
  return core().confirmLookupParse(owner, id.trim(), typeof body === 'string' ? body : JSON.stringify(body)) as
    | 'active'
    | 'inactive'
    | 'missing';
}

/** Ids of one fact as raw subgraph ids, for a query that takes a list of facts (`id_in`, `fact_in`). */
export function rawIdsFor(owner: string, payloadIds: string[]): string[] {
  const out = new Set<string>();
  for (const id of payloadIds) {
    try {
      for (const raw of lookupIds(owner, id)) out.add(raw);
    } catch {
      out.add(id);
    }
  }
  return Array.from(out);
}

/**
 * Subgraph rows keyed by payload id, in order. If both forms of one id come
 * back, the bare (payload) row is the fact.
 */
export function byPayloadId<T extends { id: string }>(owner: string, rows: Iterable<T>): Map<string, T> {
  const out = new Map<string, T>();
  for (const row of rows) {
    const raw = row?.id;
    if (!raw) continue;
    const payload = toPayloadId(owner, raw);
    if (!out.has(payload) || raw === payload) out.set(payload, row);
  }
  return out;
}
