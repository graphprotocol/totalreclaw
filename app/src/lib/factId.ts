/**
 * Fact ids on DataEdge V1 and V2.
 *
 * The V1 subgraph keys a fact by the payload id (protobuf field 1). The V2
 * subgraph keys it by `<owner lowercase>:<payload id>`. The app must work on
 * both at once (production is V1 while staging is V2).
 *
 * Same rules as `rust/totalreclaw-core/src/fact_id.rs` (`to_payload_id`,
 * `to_subgraph_id`, `lookup_ids`) and `confirm.rs` (`select_fact_row`). This is a
 * local, pure copy on purpose: the app pins `@totalreclaw/core` 2.5.6, which
 * has no fact-id functions, and the WASM must not be loaded on the read path
 * (see `wasm.ts`). Keep the two in step.
 *
 * Rule for callers: the UI, the cache, exports and everything written use the
 * PAYLOAD id. Raw subgraph ids stay inside the query code in `api.ts`.
 * `owner` is the Smart Account (`SessionKeys.walletAddress`).
 */

const ADDRESS_LEN = 42;
const ADDRESS_RE = /^0[xX][0-9a-fA-F]{40}$/;

function normalizeOwner(owner: string): string {
  if (!ADDRESS_RE.test(owner)) {
    throw new Error("owner is not an address (0x + 40 hex digits)");
  }
  return owner.toLowerCase();
}

/** Split `<address>:<rest>`; null when `id` has no address prefix. */
function splitPrefix(id: string): { prefix: string; rest: string } | null {
  if (id.length <= ADDRESS_LEN || id[ADDRESS_LEN] !== ":") return null;
  const prefix = id.slice(0, ADDRESS_LEN);
  if (!ADDRESS_RE.test(prefix)) return null;
  return { prefix, rest: id.slice(ADDRESS_LEN + 1) };
}

/**
 * The V2 subgraph id of a fact of `owner`, from either form of its id.
 * Throws for a bad owner, an empty id, and an id carrying another account's
 * prefix. Doubles as the "is this id ours" check before any write.
 */
export function toSubgraphId(owner: string, id: string): string {
  const o = normalizeOwner(owner);
  const split = splitPrefix(id);
  let payload = id;
  if (split) {
    if (split.prefix.toLowerCase() !== o) {
      throw new Error("fact id belongs to another account");
    }
    payload = split.rest;
  }
  if (payload === "") throw new Error("fact id is empty");
  return `${o}:${payload}`;
}

/**
 * The payload id of a fact of `owner`: `id` without the owner's own prefix.
 * Total over ids a subgraph can return (a foreign prefix is returned as is), so
 * one odd row cannot fail a browse. Validate user input with `lookupIds` /
 * `toSubgraphId` before writing it.
 */
export function toPayloadId(owner: string, id: string): string {
  const o = normalizeOwner(owner);
  if (id === "") throw new Error("fact id is empty");
  const split = splitPrefix(id);
  if (split && split.prefix.toLowerCase() === o) {
    // Keep the prefix when stripping it would change what the id resolves to.
    if (split.rest === "" || splitPrefix(split.rest)) return `${o}:${split.rest}`;
    return split.rest;
  }
  return id;
}

/**
 * The write-side id: validated as ours (throws for another account's id or an
 * empty id), then the payload id. Use before every tombstone / supersession.
 */
export function toWriteId(owner: string, id: string): string {
  toSubgraphId(owner, id);
  return toPayloadId(owner, id);
}

/** Ids to request for one fact so one `id_in` query finds it on V1 and V2:
 *  the payload id, then the V2 id (one entry if equal). Order = precedence. */
export function lookupIds(owner: string, id: string): string[] {
  const sub = toSubgraphId(owner, id);
  const payload = toPayloadId(owner, id);
  return payload === sub ? [sub] : [payload, sub];
}

export interface FactRow {
  id: string;
  owner: string;
  isActive: boolean;
  [k: string]: unknown;
}

/**
 * Choose the row of fact `id` of `owner` from the `facts` array answered to
 * `facts(where: { id_in: $ids, owner: $owner })`.
 *
 * Returns null ONLY when the subgraph answered without a row: callers must
 * treat that as "unknown", never as "not pinned" or "deleted". Rows of another
 * owner or fact are skipped; the payload id row wins over the V2 row;
 * identical duplicates count once; two rows with one id and different content,
 * or a row without id/owner/isActive, throw (neither can be trusted).
 */
export function selectFactRow<T extends FactRow>(
  owner: string,
  id: string,
  rows: unknown,
): T | null {
  const ids = lookupIds(owner, id);
  if (!Array.isArray(rows)) throw new Error("fact lookup: response has no `facts` array");
  const found: Array<T | undefined> = ids.map(() => undefined);
  for (const raw of rows) {
    const row = raw as Partial<FactRow> | null;
    if (
      !row ||
      typeof row.id !== "string" ||
      typeof row.owner !== "string" ||
      typeof row.isActive !== "boolean"
    ) {
      throw new Error("fact lookup: malformed row");
    }
    if (row.owner.toLowerCase() !== owner.toLowerCase()) continue;
    const rank = ids.indexOf(row.id);
    if (rank < 0) continue;
    const prev = found[rank];
    if (prev && JSON.stringify(prev) !== JSON.stringify(row)) {
      throw new Error("fact lookup: conflicting rows for one id");
    }
    if (!prev) found[rank] = row as T;
  }
  return found.find((r) => r !== undefined) ?? null;
}
