import {
  BillingStatus,
  RawFact,
  VaultItem,
  MemoryClaimV1,
  MemoryTypeV1,
  MemorySource,
  MemoryScope,
  MEMORY_TYPES_V1,
  MEMORY_SOURCES,
  MEMORY_SCOPES,
  SubgraphFact,
} from "./types";
import { decryptBlob, encryptBlob } from "./crypto";
import { readBlob, storedObject } from "./blob";
import type { PinStatus } from "./types";
import type { FactRow } from "./factId";
import { lookupIds, selectFactRow, toPayloadId, toWriteId } from "./factId";
import { DerivedKeys, SessionKeys } from "./types";
import { sessionRefusal } from "./auth/signIn";
// Type-only: erased at compile time, so it does NOT pull the userop/wasm write
// chunk into the read bundle. The runtime import is dynamic (see deleteFact).
import type { SignUserOpHash } from "./userop";
import { memoryDate } from "./memoryDate";
import { INDEX_SCHEME_HEADER, NotConfirmed, relayRefusal, TOO_LARGE } from "./relay";
import { PageError, ServiceError } from "./pageError";
export type { SignUserOpHash } from "./userop";

const SERVER_URL =
  import.meta.env.VITE_SERVER_URL?.replace(/\/$/, "") ??
  "https://api.totalreclaw.xyz";

export function getServerUrl(): string {
  return SERVER_URL;
}

function authHeaders(keys: SessionKeys): HeadersInit {
  return {
    Authorization: `Bearer ${keys.bearer}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Wallet-Address": keys.walletAddress,
    "X-TotalReclaw-Client": "ts-spa-vault",
  };
}

async function apiFetch<T>(
  path: string,
  keys: SessionKeys,
  init?: RequestInit,
): Promise<T> {
  const subgraph = path === "/v1/subgraph";
  const response = await fetch(`${SERVER_URL}${path}`, {
    ...init,
    headers: {
      ...authHeaders(keys),
      ...(subgraph ? INDEX_SCHEME_HEADER : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw (
      sessionRefusal(keys, response.status, body) ??
      (subgraph ? relayRefusal("subgraph", response.status, body) : null) ??
      new ServiceError(subgraph ? "E2" : "E1", `API ${path} → ${response.status}: ${body}`, response.status)
    );
  }
  return response.json() as Promise<T>;
}

/** The service said no (sign-in, limit, app too old): asking again will not help. */
function isRefusal(error: unknown): boolean {
  if (error instanceof ServiceError) return error.status === 401 || error.status === 403 || error.status === 429;
  // A sentence of its own: the answer said what is wrong.
  return error instanceof PageError;
}

/**
 * Idempotent vault registration, for a relay without sign-in only: it looks up
 * the user by sha256(authKey), and 401s if no row exists. With sign-in, the
 * first sign-in makes the account. Re-registering is a no-op.
 */
export async function registerSession(keys: Pick<DerivedKeys, "authKey">): Promise<void> {
  const authKeyHashHex = await sha256Hex(keys.authKey);
  // salt is the first 32 bytes of the BIP-39 seed, but the SPA already exposes
  // a stable salt via the relay's persisted record. Per the auth design,
  // re-registering with the same auth_key_hash is idempotent regardless of
  // salt — relay does an existsByAuthHash short-circuit. We send a 32-byte
  // dummy salt that's deterministic from authKey so the relay never sees a
  // changing value across logins from the same SPA session.
  const saltHex = await sha256Hex(
    concat(new TextEncoder().encode("totalreclaw-spa-salt-v1"), keys.authKey),
  );
  const response = await fetch(`${SERVER_URL}/v1/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-TotalReclaw-Client": "ts-spa-vault",
    },
    body: JSON.stringify({
      auth_key_hash: authKeyHashHex,
      salt: saltHex,
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new ServiceError("E3", `register → ${response.status}: ${body}`);
  }
}

export async function getAccount(keys: SessionKeys): Promise<BillingStatus> {
  const path = `/v1/billing/status?wallet_address=${keys.walletAddress}`;
  return apiFetch<BillingStatus>(path, keys);
}

interface SubgraphResponse<T> {
  data?: T;
  errors?: Array<{ message: string }>;
}

// NOTE: encryptedEmbedding is intentionally NOT fetched here. It's the 640-d
// search vector (~5.2KB hex/fact) used only for semantic rerank, which the SPA
// doesn't do (keyword filter + "ask your agent"). decryptFacts never reads it,
// so fetching it was pure wasted bandwidth (~7.7× the browse download). When
// in-SPA semantic search lands, fetch embeddings via a separate, candidate-pool
// -scoped query — not the full-vault browse.
const FACT_FIELDS = `
      id
      encryptedBlob
      decayScore
      timestamp
      createdAt
      version
      isActive`;

const PAGE_QUERY = `
  query VaultExport($owner: Bytes!, $first: Int!, $after: String!) {
    facts(
      where: { owner: $owner, isActive: true, id_gt: $after }
      first: $first
      orderBy: id
      orderDirection: asc
    ) {${FACT_FIELDS}
    }
  }
`;

// Full history (active + tombstoned/superseded) — powers Lineage + the Review
// "changed" feed, which need the superseded versions the active view filters out.
const PAGE_QUERY_ALL = `
  query VaultHistory($owner: Bytes!, $first: Int!, $after: String!) {
    facts(
      where: { owner: $owner, id_gt: $after }
      first: $first
      orderBy: id
      orderDirection: asc
    ) {${FACT_FIELDS}
    }
  }
`;

/** The owner as every subgraph query sends it: lowercase Bytes. One place. */
function subgraphOwner(keys: SessionKeys): string {
  return keys.walletAddress.toLowerCase();
}

/** The newest rows by block time. */
const newestQuery = (includeInactive: boolean) => `
  query VaultNewest($owner: Bytes!, $first: Int!) {
    facts(
      where: { owner: $owner${includeInactive ? "" : ", isActive: true"} }
      first: $first
      orderBy: timestamp
      orderDirection: desc
    ) {${FACT_FIELDS}
    }
  }
`;

const PAGE_SIZE = 1000; // Graph Studio caps `first` at 1000
const RETRY_PAGE_SIZE = 100;

/**
 * Fetch all active facts owned by the Smart Account via the relay's subgraph
 * proxy, newest first. Pages by id, so a vault of any size is read whole. A page
 * that cannot be read is an error, never a shorter vault. `onChanged` is called
 * when more memories changed during the read than could be read again.
 */
export async function exportAllFacts(
  keys: SessionKeys,
  onProgress?: (loaded: number, total: number | undefined) => void,
  opts?: { includeInactive?: boolean; onChanged?: () => void },
): Promise<RawFact[]> {
  const all: SubgraphFact[] = [];
  let after = "";
  const query = opts?.includeInactive ? PAGE_QUERY_ALL : PAGE_QUERY;

  const read = async (q: string, variables: Record<string, unknown>): Promise<SubgraphFact[]> => {
    const subgraphResponse = await apiFetch<SubgraphResponse<{ facts: SubgraphFact[] }>>(
      "/v1/subgraph",
      keys,
      {
        method: "POST",
        body: JSON.stringify({ query: q, variables: { owner: subgraphOwner(keys), ...variables } }),
      },
    );
    if (subgraphResponse.errors?.length) {
      throw new ServiceError("E2", `subgraph: ${subgraphResponse.errors.map((e) => e.message).join("; ")}`);
    }
    const page = subgraphResponse.data?.facts;
    if (!Array.isArray(page)) throw new ServiceError("E2", "subgraph: the answer holds no facts");
    return page;
  };

  /** A page the index cannot serve is asked again, smaller. A refusal is not. */
  const readSized = async (q: string, variables: Record<string, unknown>, size: number) => {
    try {
      return { page: await read(q, { ...variables, first: size }), size };
    } catch (error) {
      if (size === RETRY_PAGE_SIZE || isRefusal(error)) throw error;
      return { page: await read(q, { ...variables, first: RETRY_PAGE_SIZE }), size: RETRY_PAGE_SIZE };
    }
  };

  let pages = 0;
  let size = PAGE_SIZE;
  let firstPageNewest = 0;
  for (;;) {
    const answer = await readSized(query, { after }, size);
    const page = answer.page;
    size = answer.size;
    // Only an empty page ends the read: a short one need not be the last.
    if (page.length === 0) break;
    const next = page[page.length - 1].id;
    if (next <= after) throw new ServiceError("E2", "subgraph: the pages did not advance");
    all.push(...page);
    // Block times are compared with each other, never with this computer's clock.
    if (pages === 0) firstPageNewest = Math.max(...page.map((f) => Number(f.timestamp)));
    pages++;
    onProgress?.(all.length, undefined);
    after = next;
  }

  // Pages are read one after another. A memory replaced in between gets a new
  // id that can sort before the pages already read: read the newest rows again.
  if (pages > 1 || all.length >= size) {
    const { page: newest, size: first } = await readSized(
      newestQuery(!!opts?.includeInactive),
      {},
      PAGE_SIZE,
    );
    const have = new Set(all.map((f) => f.id));
    all.push(...newest.filter((f) => !have.has(f.id)));
    if (newest.length >= first && Math.min(...newest.map((f) => Number(f.timestamp))) > firstPageNewest) {
      opts?.onChanged?.();
    }
  }

  return subgraphFactsToRawFacts(all, keys.walletAddress).sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
}

/**
 * Subgraph rows -> RawFacts with payload ids. One fact can come back in both
 * forms only on V1 when a client wrote a composite id there; the bare-id row
 * is the fact, so it wins whatever the order.
 */
export function subgraphFactsToRawFacts(
  sfs: SubgraphFact[],
  owner: string,
): RawFact[] {
  const out = new Map<string, { raw: RawFact; bare: boolean }>();
  for (const sf of sfs) {
    const raw = subgraphFactToRawFact(sf, owner);
    const bare = sf.id === raw.id;
    const prev = out.get(raw.id);
    if (!prev || (bare && !prev.bare)) out.set(raw.id, { raw, bare });
  }
  return [...out.values()].map((e) => e.raw);
}

function subgraphFactToRawFact(sf: SubgraphFact, owner: string): RawFact {
  // Zero is no date: the block time counts then.
  const createdAtMs = (Number(sf.createdAt) || Number(sf.timestamp)) * 1000;
  // A date no calendar has must not make the whole vault unreadable.
  const iso = !Number.isNaN(new Date(createdAtMs).getTime())
    ? new Date(createdAtMs).toISOString()
    : new Date().toISOString();
  return {
    // Payload id: V2 subgraph rows come back as `<owner>:<payload id>`.
    id: toPayloadId(owner, sf.id),
    encrypted_blob: sf.encryptedBlob.replace(/^0x/, ""),
    blind_indices: [], // subgraph carries blind indices separately; not needed for read path
    decay_score: Number(sf.decayScore),
    version: sf.version,
    // `source` was removed from the subgraph Fact entity in v0.6.0. The
    // decrypted MemoryClaim carries its own `source` field (taxonomy v1),
    // so this stub is only used to keep the RawFact shape stable.
    source: "",
    created_at: iso,
    // When this row was written (block time). `createdAt` can be far older: a
    // rewrite and an import keep the memory's first date.
    updated_at: Number(sf.timestamp) > 0 ? new Date(Number(sf.timestamp) * 1000).toISOString() : iso,
    // encrypted_embedding intentionally omitted — not fetched on the browse path.
    is_active: sf.isActive,
  };
}

function resolveType(claim: MemoryClaimV1, tags: string[]): MemoryTypeV1 | string {
  if (claim.type && MEMORY_TYPES_V1.includes(claim.type)) return claim.type;
  const fromTags = tags[0];
  if (fromTags && MEMORY_TYPES_V1.includes(fromTags as MemoryTypeV1))
    return fromTags as MemoryTypeV1;
  return fromTags ?? "claim";
}

/**
 * Coerce the decrypted JSON into a well-typed MemoryClaimV1. On-chain blobs
 * may carry source/scope strings outside the v1 closed enums (malformed or
 * future values); we clamp them to safe taxonomy members here so the narrow
 * types downstream are honest rather than casting blindly.
 */
function normalizeClaim(raw: MemoryClaimV1): MemoryClaimV1 {
  // A row of an older format has no source; an unknown one is not trusted.
  const source: MemorySource | undefined =
    raw.source === undefined || MEMORY_SOURCES.includes(raw.source) ? raw.source : "external";
  const scope: MemoryScope | undefined =
    raw.scope === undefined
      ? undefined
      : MEMORY_SCOPES.includes(raw.scope)
        ? raw.scope
        : "unspecified";
  return { ...raw, ...(source ? { source } : {}), scope } as MemoryClaimV1;
}

/** The hex of the text "tombstone", which clients write over a removed row. */
const REMOVAL_MARKER = "746f6d6273746f6e65";
const isRemovalStub = (hex: string): boolean => /^0*$/.test(hex) || hex.toLowerCase() === REMOVAL_MARKER;

/**
 * Decrypt all raw facts into VaultItems. `unreadable` counts the rows that could
 * not be decrypted or hold no text: they must never vanish without a word.
 */
export function decryptVault(
  facts: RawFact[],
  keys: SessionKeys,
): { items: VaultItem[]; unreadable: number } {
  const items: VaultItem[] = [];
  let unreadable = 0;
  for (const fact of facts) {
    // What a removal leaves (nothing, zeros, or the marker) is not a memory.
    if (isRemovalStub(fact.encrypted_blob)) continue;
    try {
      const plaintext = decryptBlob(fact.encrypted_blob, keys.encryptionKey);
      const read = readBlob(plaintext);
      if (read === "digest") continue;
      const claim = normalizeClaim(read);
      const tags: string[] = claim.tags ?? [];
      items.push({
        id: fact.id,
        claim,
        asStored: read,
        type: resolveType(claim, tags),
        pinned: claim.pin_status === "pinned",
        createdAt: memoryDate(claim, new Date(fact.created_at)),
        writtenAt: new Date(fact.updated_at),
        recordDate: new Date(fact.created_at),
        stored: storedObject(plaintext),
        rawBlob: fact.encrypted_blob,
        blindIndices: fact.blind_indices,
        decayScore: fact.decay_score,
        isActive: fact.is_active ?? true,
      });
    } catch {
      unreadable++;
    }
  }
  return { items, unreadable };
}

export function decryptFacts(facts: RawFact[], keys: SessionKeys): VaultItem[] {
  return decryptVault(facts, keys).items;
}

// ---------------------------------------------------------------------------
// Write path — Keeper A.2 curation writes.
//
// Phase 1 (delete/tombstone), Phase 2 (pin/unpin), and Phase 3 (retype/
// set_scope) are implemented — the A.2 curation-writes scope is complete.
// Pin/retype/set_scope all ride the SAME 2-call supersession engine
// (supersedeClaim below). The @totalreclaw/core WASM + UserOp assembler +
// claim rebuilder are lazy-loaded on the FIRST write only (dynamic import) so
// the 2.3 MB WASM never lands in the read chunk (see wasm.ts / userop.ts /
// claim.ts).
// ---------------------------------------------------------------------------

/**
 * Resolve the authoritative chain + DataEdge for the wallet from the relay's
 * billing status. Writing to the wrong DataEdge silently strands the fact
 * outside the indexing subgraph, so `data_edge_address` must be present.
 */
async function resolveWriteTarget(
  keys: SessionKeys,
): Promise<{ dataEdgeAddress: string; chainId: number }> {
  const billing = await getAccount(keys);
  const dataEdgeAddress = billing.data_edge_address;
  if (!dataEdgeAddress || !/^0x[0-9a-fA-F]{40}$/.test(dataEdgeAddress)) {
    throw new ServiceError("E6", "no DataEdge address for this wallet; nothing was written");
  }
  return { dataEdgeAddress, chainId: billing.chain_id ?? keys.chainId };
}

/** Sent, but no receipt that says it worked. It may still be saved, and a
 *  repeat too early can store a memory twice. */
const unconfirmed = (what: "delete" | "update") =>
  new NotConfirmed(`The ${what} is not confirmed yet. Look again in a few minutes before you repeat it.`);

/**
 * Soft-delete (tombstone) a single fact on-chain. `sign` is the caller's
 * master-key signer (CryptoContext.withMasterKey → WASM signUserOp).
 */
export async function deleteFact(
  factId: string,
  keys: SessionKeys,
  sign: SignUserOpHash,
): Promise<void> {
  // Payload id; an id of another account throws here, before any network call.
  const writeId = toWriteId(keys.walletAddress, factId);
  const target = await resolveWriteTarget(keys);
  const { submitTombstones } = await import("./userop");
  const res = await submitTombstones([writeId], { keys, sign, ...target });
  if (!res.success) {
    throw unconfirmed("delete");
  }
}

/** Soft-delete N facts in a single batched UserOp (`executeBatch`). */
export async function batchDeleteFacts(
  factIds: string[],
  keys: SessionKeys,
  sign: SignUserOpHash,
): Promise<void> {
  if (factIds.length === 0) return;
  // All ids checked before anything is sent: one foreign id refuses the batch.
  const writeIds = factIds.map((id) => toWriteId(keys.walletAddress, id));
  const target = await resolveWriteTarget(keys);
  const { submitTombstones } = await import("./userop");
  const res = await submitTombstones(writeIds, { keys, sign, ...target }).catch((e: unknown) => {
    if (writeIds.length > 1 && e instanceof Error && e.message === TOO_LARGE) {
      throw new PageError("Nothing was changed: these are too many memories at once. Delete fewer.");
    }
    throw e;
  });
  if (!res.success) {
    throw unconfirmed("delete");
  }
}

/** internal#573: a memory is rewritten only when its stored format is
 *  confirmed keyed. Rewriting an unkeyed one would leave a readable twin. */
const UNCONFIRMED = "This cannot be done right now. Nothing was changed.";
const OLDER_FORMAT =
  "An older version of TotalReclaw saved this memory, so it cannot be changed here. Nothing was changed.";
/** Shown only when a change is tried on a device without the search-tag keys. */
const NEEDS_PHRASE =
  "To change a memory, this device needs one more key from your recovery phrase. Lock your vault and choose “Use recovery phrase instead” once. Nothing was changed.";

/**
 * The one lookup before a rewrite: that the fact is there, is active and is
 * stored in the keyed format (`indexScheme` 1), and its encrypted embedding,
 * which the browse query skips (~5.2KB/fact). `indexScheme` is selected here
 * only: a read or export query must not depend on that field.
 *
 * One owner-scoped `id_in` query finds the fact on V1 (bare id) and V2
 * (`<owner>:<id>`). A fact the subgraph does not return, or one that is no
 * longer active, throws: the write would otherwise lose the search vector or
 * bring a deleted fact back. Never read as "no fields".
 */
export async function fetchFactWireFields(
  keys: SessionKeys,
  factId: string,
): Promise<{ encryptedEmbedding?: string; createdAt?: string }> {
  const ids = lookupIds(keys.walletAddress, factId);
  const query = `
    query FactWireFields($ids: [ID!]!, $owner: Bytes!) {
      facts(where: { id_in: $ids, owner: $owner }) {
        id
        owner
        isActive
        indexScheme
        encryptedEmbedding
        createdAt
      }
    }
  `;
  type WireRow = FactRow & {
    indexScheme?: number | null;
    encryptedEmbedding?: string | null;
    createdAt?: string;
  };
  const resp = await apiFetch<SubgraphResponse<{ facts: WireRow[] }>>("/v1/subgraph", keys, {
    method: "POST",
    body: JSON.stringify({
      query,
      variables: { ids, owner: subgraphOwner(keys) },
    }),
  });
  if (resp.errors?.length) throw new PageError(UNCONFIRMED);
  let fact: WireRow | null;
  try {
    fact = selectFactRow<WireRow>(keys.walletAddress, factId, resp.data?.facts);
  } catch {
    // A row that cannot be trusted, or no answer at all.
    throw new PageError(UNCONFIRMED);
  }
  if (!fact) {
    throw new PageError(
      "This memory was not found in the index yet, so it was not changed. Try again in a moment.",
    );
  }
  if (!fact.isActive) {
    throw new PageError("This memory is no longer active, so it was not changed.");
  }
  if (fact.indexScheme !== 1) {
    throw new PageError(!fact.indexScheme ? OLDER_FORMAT : UNCONFIRMED);
  }
  return { encryptedEmbedding: fact.encryptedEmbedding ?? undefined, createdAt: fact.createdAt };
}

/** A record's public date (Unix seconds) as ISO text, or now if it has none. */
function publicDate(createdAt: string | undefined): string {
  const seconds = Number(createdAt);
  // 8.64e12 seconds is the last instant a Date can hold.
  return (seconds > 0 && seconds <= 8.64e12 ? new Date(seconds * 1000) : new Date()).toISOString();
}

/** Result of a curation write (pin/unpin/retype/set_scope). `idempotent:
 *  true` → no UserOp was sent. */
export interface CurationWriteResult {
  idempotent: boolean;
  /** The superseding fact's fresh UUID (absent on idempotent no-op). */
  newFactId?: string;
  /** The superseding claim (decrypted shape) for optimistic cache updates. */
  newClaim?: MemoryClaimV1;
  /** Hex wire blob of the superseding claim (becomes the item's rawBlob). */
  newBlobHex?: string;
}

/** Back-compat alias (Phase 2 name). */
export type PinWriteResult = CurationWriteResult;

/** The single-field mutation a curation write applies (see claim.ts). */
interface ClaimMutation {
  pinStatus?: PinStatus;
  newType?: MemoryTypeV1;
  newScope?: MemoryScope;
}

/**
 * Shared supersession engine (A.2 Phase 2+3) — atomic 2-call `executeBatch`
 * `[tombstone(old), newClaim(superseded_by=old, one field mutated)]`,
 * mirroring `mcp/src/tools/pin.ts:executePinOperation` and
 * `skill/plugin/memory/retype-setscope.ts:rewriteWithMutation`.
 *
 * `pin_status` is carried forward verbatim unless the mutation overrides it
 * explicitly (#117: retype/set_scope must not silently un-pin).
 */
async function supersedeClaim(
  item: VaultItem,
  mutation: ClaimMutation,
  sourceTag: string,
  keys: SessionKeys,
  sign: SignUserOpHash,
): Promise<CurationWriteResult> {
  // Payload id of the old fact; another account's id throws before any network call.
  const oldFactId = toWriteId(keys.walletAddress, item.id);
  const { tagKeys } = keys;
  if (!tagKeys) throw new PageError(NEEDS_PHRASE);
  // Before anything is derived, signed or sent.
  const wire = await fetchFactWireFields(keys, oldFactId);
  const targetChain = await resolveWriteTarget(keys);
  const [{ loadCore }, { rebuildClaimJson }, { keyedIndex }, { submitSupersession }] =
    await Promise.all([import("./wasm"), import("./claim"), import("./tags"), import("./userop")]);
  const core = await loadCore();

  // Rebuild from the RAW decrypted blob (not the normalized VaultItem.claim —
  // normalization clamps enums, which must not leak into the re-encrypted
  // wire). Full field carry-forward + metadata preservation live in claim.ts.
  const plaintext = decryptBlob(item.rawBlob, keys.encryptionKey);
  const newFactId = crypto.randomUUID();
  // The new row keeps the old row's public date, as the other clients write it (#954).
  const timestamp = publicDate(wire.createdAt);
  const canonicalJson = rebuildClaimJson(core, plaintext, {
    createdAt: timestamp,
    newId: newFactId,
    supersededBy: oldFactId,
    ...mutation,
  });
  const newBlobHex = encryptBlob(canonicalJson, keys.encryptionKey);

  // Tags are built again from the memory; only the encrypted embedding is copied.
  const index = keyedIndex(core, canonicalJson, wire.encryptedEmbedding, { ...keys, tagKeys });

  const res = await submitSupersession(
    oldFactId,
    {
      id: newFactId,
      timestamp,
      encryptedBlobHex: newBlobHex,
      ...index,
      encryptedEmbedding: wire.encryptedEmbedding,
      source: sourceTag,
    },
    { keys, sign, ...targetChain },
  );
  if (!res.success) {
    throw unconfirmed("update");
  }
  return {
    idempotent: false,
    newFactId,
    newClaim: normalizeClaim(JSON.parse(canonicalJson) as MemoryClaimV1),
    newBlobHex,
  };
}

/**
 * Pin or unpin a memory (A.2 Phase 2).
 *
 * Idempotent (pin.ts:667): pinning an already-pinned memory (or unpinning an
 * unpinned one — absence of `pin_status` counts as unpinned) sends NO UserOp.
 */
export async function setPinStatus(
  item: VaultItem,
  target: PinStatus,
  keys: SessionKeys,
  sign: SignUserOpHash,
): Promise<CurationWriteResult> {
  const current: PinStatus =
    item.claim.pin_status === "pinned" ? "pinned" : "unpinned";
  if (current === target) {
    return { idempotent: true };
  }
  return supersedeClaim(
    item,
    { pinStatus: target },
    target === "pinned" ? "spa_pin" : "spa_unpin",
    keys,
    sign,
  );
}

/** Legacy v0 type tokens → the v1 replacement to name in the rejection. */
const V0_TYPE_EQUIVALENTS: Record<string, string> = {
  fact: "claim",
  context: "claim",
  decision: "claim (put the rationale in the reasoning field)",
  episodic: "episode",
  goal: "commitment",
  rule: "directive",
};

/**
 * Re-type a memory (A.2 Phase 3) — supersession with `type` mutated.
 * `pin_status` is carried forward verbatim (#117: never silently un-pin).
 *
 * Validation happens BEFORE any network call: `newType` must be a member of
 * the v1 closed enum; legacy v0 tokens are rejected with the v1 equivalent.
 *
 * Idempotency — deliberate divergence from the plugin: `retype-setscope.ts`
 * never short-circuits (agent users may be CONFIRMING an auto-extracted
 * label), but the SPA UI always shows the current type, so retyping to the
 * same value is a pure no-op → NO UserOp.
 */
export async function retypeFact(
  item: VaultItem,
  newType: string,
  keys: SessionKeys,
  sign: SignUserOpHash,
): Promise<CurationWriteResult> {
  if (!MEMORY_TYPES_V1.includes(newType as MemoryTypeV1)) {
    const v1Equivalent = V0_TYPE_EQUIVALENTS[newType];
    throw new Error(
      v1Equivalent
        ? `"${newType}" is a legacy v0 type that can no longer be written. Use its v1 equivalent instead: ${v1Equivalent}.`
        : `Invalid memory type "${newType}". Must be one of: ${MEMORY_TYPES_V1.join(", ")}.`,
    );
  }
  if (item.claim.type === newType) {
    return { idempotent: true };
  }
  return supersedeClaim(
    item,
    { newType: newType as MemoryTypeV1 },
    "spa_retype",
    keys,
    sign,
  );
}

/**
 * Re-scope a memory (A.2 Phase 3) — supersession with `scope` mutated.
 * `"unspecified"` is expressed by OMITTING the field in the rebuilt claim
 * (canonical omission rule — claim.ts). `pin_status` is carried forward
 * verbatim (#117). Setting the scope the card already shows is a no-op
 * (same deliberate divergence from the plugin as retypeFact).
 */
export async function setFactScope(
  item: VaultItem,
  newScope: string,
  keys: SessionKeys,
  sign: SignUserOpHash,
): Promise<CurationWriteResult> {
  if (!MEMORY_SCOPES.includes(newScope as MemoryScope)) {
    throw new Error(
      `Invalid scope "${newScope}". Must be one of: ${MEMORY_SCOPES.join(", ")}.`,
    );
  }
  const current: MemoryScope = item.claim.scope ?? "unspecified";
  if (current === newScope) {
    return { idempotent: true };
  }
  return supersedeClaim(
    item,
    { newScope: newScope as MemoryScope },
    "spa_set_scope",
    keys,
    sign,
  );
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  const arr = new Uint8Array(hash);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
