/**
 * Fact ids on DataEdge V1 and V2 (core `fact_id` / `confirm`).
 *
 * V1 keys a fact in the subgraph by the payload id, V2 by
 * `<sender lowercase>:<payload id>`, and the client does not know which one
 * the relay runs. So raw subgraph ids stay inside query code. Everything
 * stored, compared, returned, logged or written is the payload id: tool
 * arguments and results, the recent-writes cache, confirm tokens, the
 * decision log, `superseded_by`, protobuf payload and tombstone ids.
 * `owner` is the Smart Account that sends the UserOps, never the EOA.
 *
 * Mirrors the Python client (`python/src/totalreclaw/fact_ids.py`). No local
 * fallback: a second copy of the rules could disagree with core, and a wrong
 * id is a lost or destroyed memory.
 */

type FactIdCore = {
  toPayloadId(owner: string, id: string): string;
  lookupIds(owner: string, id: string): string[];
  selectFactRow(owner: string, id: string, responseJson: string): string | undefined;
  confirmLookupQuery(): string;
  confirmLookupParse(owner: string, id: string, responseJson: string): string;
};

let _core: FactIdCore | null = null;
function core(): FactIdCore {
  if (!_core) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const c = require('@totalreclaw/core') as Partial<FactIdCore>;
    for (const name of ['toPayloadId', 'lookupIds', 'selectFactRow', 'confirmLookupQuery', 'confirmLookupParse'] as const) {
      if (typeof c[name] !== 'function') {
        throw new Error(`the installed @totalreclaw/core has no ${name}; upgrade @totalreclaw/core to 2.8.0 or later`);
      }
    }
    _core = c as FactIdCore;
  }
  return _core;
}

/** A fact id a tool was given that cannot name a fact of this account: empty, or another account's. */
export class FactIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactIdError';
  }
}

/**
 * Payload id of an id the subgraph or a local record returned. Total over ids
 * a subgraph can return (a foreign prefix stays). For an id from a user or a
 * model use {@link ownPayloadId}.
 */
export function toPayloadId(owner: string, id: string): string {
  return core().toPayloadId(owner, id);
}

/** Ids for one owner-scoped `id_in` query: the payload id, then the V2 id. Throws {@link FactIdError}. */
export function lookupIds(owner: string, id: string): string[] {
  try {
    return core().lookupIds(owner, id);
  } catch (err) {
    throw toFactIdError(err);
  }
}

/**
 * Payload id of a fact of `owner`, from either form and any address case.
 * Throws {@link FactIdError} for an empty id or another account's id, so call
 * it before any write that names an existing fact.
 */
export function ownPayloadId(owner: string, id: string): string {
  if (typeof id !== 'string' || id.trim() === '') throw new FactIdError('fact id is empty');
  const trimmed = id.trim();
  lookupIds(owner, trimmed);
  return toPayloadId(owner, trimmed);
}

function toFactIdError(err: unknown): FactIdError {
  const raw = err instanceof Error ? err.message : String(err);
  if (/another account/i.test(raw)) return new FactIdError('that memory id belongs to another account');
  if (/empty|nothing after/i.test(raw)) return new FactIdError('fact id is empty');
  return new FactIdError(raw);
}

/**
 * The row of one fact in the response to a `facts(where: {id_in, owner})`
 * query (envelope optional), or `null` when the subgraph has no row. Throws on
 * an unreadable answer: that is never "missing".
 */
export function selectFactRow<R extends { id: string }>(owner: string, id: string, response: unknown): R | null {
  const row = core().selectFactRow(owner, id, JSON.stringify(response));
  return row === undefined || row === null ? null : (JSON.parse(row) as R);
}

export function confirmLookupQuery(): string {
  return core().confirmLookupQuery();
}

/** `"active"`, `"inactive"` or `"missing"` (never a confirmed delete). */
export function confirmLookupParse(owner: string, id: string, response: unknown): 'active' | 'inactive' | 'missing' {
  const text = typeof response === 'string' ? response : JSON.stringify(response);
  return core().confirmLookupParse(owner, id, text) as 'active' | 'inactive' | 'missing';
}

/**
 * Rows with the id replaced by the payload id, order kept. When both forms of
 * one fact come back (a composite id written on V1) the bare row is the fact.
 */
export function rowsByPayloadId<R extends { id: string }>(owner: string, rows: Iterable<R>): R[] {
  const out = new Map<string, R>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.id === '') continue;
    const payloadId = toPayloadId(owner, row.id);
    const prior = out.get(payloadId);
    if (prior === undefined || row.id === payloadId) out.set(payloadId, { ...row, id: payloadId });
  }
  return Array.from(out.values());
}

/**
 * `ownPayloadId` for a tool entry point: the payload id, or the message to
 * return (nothing is written) when the id is empty or another account's.
 */
export function ownPayloadIdOrRefusal(owner: string, id: string): { id: string; error?: string } {
  try {
    return { id: ownPayloadId(owner, id) };
  } catch (err) {
    const why = err instanceof FactIdError ? err.message : 'invalid fact id';
    return { id: '', error: `${why}; nothing was changed` };
  }
}
