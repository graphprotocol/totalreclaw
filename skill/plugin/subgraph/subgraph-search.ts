/**
 * Subgraph search path — queries facts via GraphQL hash_in.
 *
 * Used when the managed service is active (TOTALRECLAW_SELF_HOSTED is not
 * "true"). Replaces the HTTP POST to /v1/search with a GraphQL query to
 * the subgraph via the relay server.
 *
 * The relay server proxies GraphQL queries to Graph Studio with its own
 * API key at `${relayUrl}/v1/subgraph`. Clients never need a subgraph endpoint.
 *
 * Query cost optimization:
 *   Phase 1: Single query with ALL trapdoors (1 query).
 *   Phase 2: If saturated (1000 results), split into small parallel batches
 *            so rare trapdoor matches aren't drowned by common ones.
 *   Phase 3: Cursor-based pagination for any saturated batch.
 *
 * This minimizes Graph Network query costs (pay-per-query via GRT):
 *   - Small datasets (<1000 matches): 1 query total
 *   - Medium datasets: 1 + N batch queries
 *   - Large datasets: 1 + N batches + pagination queries
 *
 * Ids first (internal #666, ported from the Python client, public #703):
 *   The blind-index queries above return fact ids only. A batch can match
 *   most of the vault, so carrying each fact's blob + embedding (~3.5 KB)
 *   in every batch downloaded the same fact many times. After the phases,
 *   each unique hit's payload is loaded once with FACTS_BY_IDS_QUERY, in
 *   batches of FACT_FETCH_BATCH_SIZE. At most SEARCH_QUERY_CONCURRENCY
 *   queries are in flight. Results keep first-hit order, so callers get the
 *   same candidate list as before.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { getSubgraphConfig } from './subgraph-store.js';
import { CONFIG } from '../config.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { relayFetch } from '../billing/relay.js';
import { SignInFailed } from '../billing/relay-login.js';
import { byPayloadId, lookupIds, selectFactRow, toPayloadId } from './fact-ids.js';

export interface SubgraphSearchFact {
  id: string;
  encryptedBlob: string;
  encryptedEmbedding: string | null;
  decayScore: string;
  timestamp: string;
  /** Unix seconds the fact was originally created, from the outer protobuf. */
  createdAt?: string;
  isActive: boolean;
}

/** Batch size for Phase 2 split queries. */
const TRAPDOOR_BATCH_SIZE = CONFIG.trapdoorBatchSize;
/** Graph Studio / Graph Network hard limit on `first` argument. */
const PAGE_SIZE = CONFIG.pageSize;
/** Max subgraph queries in flight per search. Bounds the burst only. */
const SEARCH_QUERY_CONCURRENCY = 6;
/**
 * Trapdoor chunks sent as aliased sub-queries of one request, as the Python
 * client does (#936): the relay counts one read per request. Not all of them: a
 * request waits for its slowest sub-query and fails as a whole.
 */
export const searchGrouping = { perRequest: 6 };
/** Fact payloads loaded per FACTS_BY_IDS_QUERY (~3.5 KB each). */
const FACT_FETCH_BATCH_SIZE = 100;

/** What the user and the agent are told when the vault could not be read. */
export const READ_FAILED_MESSAGE =
  'TotalReclaw cannot reach the memory service now; do not say that there are no memories.';

/** Goes with a recall block when a part of the vault could not be read. */
export const PARTIAL_READ_MESSAGE = 'Some memories could not be read now; this is not the whole list.';

/** A vault read that got no usable answer. Never the same as an empty vault. */
export class VaultReadError extends Error {
  /** `reason`: fixed words and the status only, safe for a log line. `final`:
   *  nothing came in time or the read was refused, so a smaller request could
   *  not do better. */
  constructor(readonly reason: string, readonly final = false, options?: { cause?: unknown }) {
    super(`${READ_FAILED_MESSAGE} (${reason})`, options);
    this.name = 'VaultReadError';
  }

  /** Other queries of the same search got an answer: the relay is not silent. */
  answered = false;
}

function answeredInPart(failure: unknown): unknown {
  if (failure instanceof VaultReadError) failure.answered = true;
  return failure;
}

const NO_ANSWER = 'no answer in time';
/** One query may take this long. A relay that never answers must not hold a tool call. */
const QUERY_TIMEOUT_MS = 12_000;
/** For the query that loads up to 1000 full rows at once, about 3.5 MB. */
const LARGE_QUERY_TIMEOUT_MS = 25_000;
/** The count only sizes the candidate pool; it must not use up the time for the search. */
const COUNT_TIMEOUT_MS = 4_000;

/**
 * Execute a single GraphQL query against the subgraph endpoint.
 * Every failed read throws a `VaultReadError`: a non-2xx answer, no
 * connection, no answer in time, an answer without the data asked for.
 */
async function gqlQuery<T>(
  endpoint: string,
  query: string,
  variables: Record<string, unknown>,
  authKeyHex?: string,
  timeoutMs = QUERY_TIMEOUT_MS,
  /** A grouped query: every alias `c0`.. must have its list. */
  aliases = 0,
): Promise<T> {
  try {
    const overrides: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (authKeyHex) {
      overrides['Authorization'] = `Bearer ${authKeyHex}`;
    }
    const headers = buildRelayHeaders(overrides);
    const response = await relayFetch({
      url: endpoint,
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      console.error(`[TotalReclaw] Subgraph query failed: HTTP ${response.status} — ${body.slice(0, 200)}`);
      const limited = response.status === 429 || response.status === 403;
      throw new VaultReadError(
        `${limited ? 'reads are limited for now, ' : ''}HTTP ${response.status}`,
        [401, 403, 426, 429].includes(response.status),
      );
    }
    const json = await response.json() as { data?: T; error?: string; errors?: Array<{ message: string }> };
    if (json.error || json.errors) {
      console.error(`[TotalReclaw] Subgraph query error: ${json.error || json.errors?.map(e => e.message).join('; ')}`);
    }
    // Every query asks for a list: no list, or any entry in `errors`, is a failed read.
    const data = (json.data ?? {}) as Record<string, unknown>;
    const failed = Array.isArray(json.errors) ? json.errors.length > 0 : !!json.errors;
    const whole = !failed && (aliases
      ? Array.from({ length: aliases }, (_, i) => data[`c${i}`]).every(Array.isArray)
      : Object.values(data).some(Array.isArray));
    if (json.error || Array.isArray(json.data) || !whole) {
      throw new VaultReadError('the answer had no data');
    }
    return json.data as T;
  } catch (err) {
    if (err instanceof VaultReadError) throw err;
    console.error(`[TotalReclaw] Subgraph query exception: ${err instanceof Error ? err.message : String(err)}`);
    // The sign-in stands in the way: the request never left, and a smaller one would not either.
    if (err instanceof SignInFailed) throw new VaultReadError(err.message, true, { cause: err });
    const silent = err instanceof Error && err.name === 'TimeoutError';
    throw new VaultReadError(silent ? NO_ANSWER : 'the request failed', silent);
  }
}

/** Keep a failure for later, so that one failed query does not drop the others. */
async function keepFailure<T>(read: Promise<T>, failures: unknown[]): Promise<T | null> {
  try {
    return await read;
  } catch (err) {
    failures.push(err);
    return null;
  }
}

/** GraphQL query for blind index lookup. Returns fact ids only. */
const SEARCH_QUERY = `
  query SearchByBlindIndex($trapdoors: [String!]!, $owner: Bytes!, $first: Int!) {
    blindIndexes(
      where: { hash_in: $trapdoors, owner: $owner, fact_: { isActive: true } }
      first: $first
      orderBy: id
      orderDirection: desc
    ) {
      id
      fact {
        id
      }
    }
  }
`;

/** `count` copies of {@link SEARCH_QUERY}'s selection under the aliases `c0`.., each with its own trapdoors. */
function groupedSearchQuery(count: number): string {
  const body = SEARCH_QUERY.slice(SEARCH_QUERY.indexOf('blindIndexes('), SEARCH_QUERY.lastIndexOf('}')).trimEnd();
  const params = Array.from({ length: count }, (_, i) => `$t${i}: [String!]!`).join(', ');
  const parts = Array.from({ length: count }, (_, i) => `    c${i}: ${body.replace('$trapdoors', `$t${i}`)}`).join('\n');
  return `\n  query SearchByBlindIndexGroup(${params}, $owner: Bytes!, $first: Int!) {\n${parts}\n  }\n`;
}

/**
 * The requests of one search: at most SEARCH_QUERY_CONCURRENCY at once. After a
 * refusal nothing more is sent; after no answer in time, no more index reads
 * (the rows already found are still loaded).
 */
function searchSender() {
  let free = SEARCH_QUERY_CONCURRENCY;
  const waiting: Array<() => void> = [];
  let refused: VaultReadError | undefined;
  let silent: VaultReadError | undefined;
  const send = async <T>(index: boolean, read: () => Promise<T>): Promise<T> => {
    while (free === 0) await new Promise<void>((resolve) => waiting.push(resolve));
    const stopped = refused ?? (index ? silent : undefined);
    if (stopped) {
      waiting.shift()?.();
      throw stopped;
    }
    free--;
    try {
      return await read();
    } catch (err) {
      if (err instanceof VaultReadError && err.final && err.reason !== NO_ANSWER) refused ??= err;
      else if (err instanceof VaultReadError && err.reason === NO_ANSWER) silent ??= err;
      throw err;
    } finally {
      free++;
      waiting.shift()?.();
    }
  };
  /** A refused search is an error, also when rows were found before or are shared. */
  const throwIfRefused = (): void => {
    if (refused) throw refused;
  };
  return Object.assign(send, { throwIfRefused });
}

/** Pagination query — cursor-based using id_gt, ascending for deterministic walk. Ids only. */
const PAGINATE_QUERY = `
  query PaginateBlindIndex($trapdoors: [String!]!, $owner: Bytes!, $first: Int!, $lastId: String!) {
    blindIndexes(
      where: { hash_in: $trapdoors, owner: $owner, id_gt: $lastId, fact_: { isActive: true } }
      first: $first
      orderBy: id
      orderDirection: asc
    ) {
      id
      fact {
        id
      }
    }
  }
`;

/**
 * Payload query for the ids collected by the blind-index phases. Selects the
 * same fields the blind-index queries used to carry, so callers see the same
 * objects as before.
 */
const FACTS_BY_IDS_QUERY = `
  query FactsByIds($ids: [ID!]!, $owner: Bytes!, $first: Int!) {
    facts(
      where: { id_in: $ids, owner: $owner, isActive: true }
      first: $first
    ) {
      id
      encryptedBlob
      encryptedEmbedding
      decayScore
      timestamp
      createdAt
      isActive
      contentFp
      sequenceId
      version
    }
  }
`;

interface BlindIndexEntry {
  id: string;
  fact: { id: string; isActive?: boolean } | null;
}

interface SearchResponse {
  blindIndexes?: BlindIndexEntry[];
}

/** Record hit fact ids in first-seen order (a Set keeps insertion order). */
function collectIds(entries: BlindIndexEntry[], hitIds: Set<string>): void {
  for (const entry of entries) {
    if (entry.fact && entry.fact.id && entry.fact.isActive !== false) {
      hitIds.add(entry.fact.id);
    }
  }
}

/** Run `fn` over `items` with at most `limit` calls in flight. Keeps input order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Rows one store cycle keeps at most: a few tens of MB of encrypted text. */
export const sharedPayloads = { maxRows: 5000 };

/** `rows` goes when the cycle ends: work it left running shares nothing. */
const cycle = new AsyncLocalStorage<{ rows?: Map<string, SubgraphSearchFact> }>();

/**
 * Run one store cycle: its searches load each row's payload once. The index
 * reads are unchanged and still say which rows count. The map holds encrypted
 * rows only, by account, and is emptied when the cycle ends.
 */
export async function sharingPayloads<T>(store: () => Promise<T>): Promise<T> {
  if (cycle.getStore()?.rows) return store();
  const held: { rows?: Map<string, SubgraphSearchFact> } = { rows: new Map() };
  try {
    return await cycle.run(held, store);
  } finally {
    delete held.rows;
  }
}

/**
 * Load each fact's payload once, in `ids` order. Ids whose fact is missing,
 * inactive, or whose batch failed drop out. A failed batch calls `onPartial`;
 * when nothing at all was loaded it throws.
 */
async function fetchFactPayloads(
  subgraphUrl: string,
  owner: string,
  ids: string[],
  authKeyHex: string | undefined,
  onPartial: (() => void) | undefined,
  send: ReturnType<typeof searchSender>,
): Promise<SubgraphSearchFact[]> {
  if (ids.length === 0) return [];
  const shared = cycle.getStore()?.rows;
  const key = (id: string) => `${owner.toLowerCase()}/${id}`;
  const payloads = new Map<string, SubgraphSearchFact>();
  const missing: string[] = [];
  for (const id of ids) {
    const loaded = shared?.get(key(id));
    if (loaded) payloads.set(id, loaded);
    else missing.push(id);
  }
  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += FACT_FETCH_BATCH_SIZE) {
    batches.push(missing.slice(i, i + FACT_FETCH_BATCH_SIZE));
  }
  const failures: unknown[] = [];
  const pages = await mapWithConcurrency(batches, SEARCH_QUERY_CONCURRENCY, (batch) =>
    keepFailure(send(false, () => gqlQuery<{ facts?: SubgraphSearchFact[] }>(
      subgraphUrl,
      FACTS_BY_IDS_QUERY,
      { ids: batch, owner, first: batch.length },
      authKeyHex,
    )), failures),
  );
  send.throwIfRefused();
  for (const page of pages) {
    for (const fact of page?.facts ?? []) {
      if (!fact || fact.isActive === false) continue;
      payloads.set(fact.id, fact);
      if (shared && shared.size < sharedPayloads.maxRows) shared.set(key(fact.id), fact);
    }
  }
  if (failures.length > 0) {
    // The queries that found these ids were answered.
    if (payloads.size === 0) throw answeredInPart(failures[0]);
    onPartial?.();
  }
  // Raw subgraph ids stop here: callers get payload ids (V1 bare, V2 without
  // the owner prefix). If both forms of one fact came back, the bare row wins.
  const out: SubgraphSearchFact[] = [];
  const seen = new Set<string>();
  const byPayload = byPayloadId(owner, payloads.values());
  for (const id of ids) {
    const fact = payloads.get(id);
    if (!fact) continue;
    const payloadId = toPayloadId(owner, fact.id);
    if (seen.has(payloadId)) continue;
    seen.add(payloadId);
    out.push({ ...(byPayload.get(payloadId) ?? fact), id: payloadId });
  }
  return out;
}

/**
 * Paginate a single trapdoor chunk until exhausted or maxCandidates reached.
 */
async function paginateChunk(
  subgraphUrl: string,
  chunk: string[],
  owner: string,
  hitIds: Set<string>,
  maxCandidates: number,
  failures: unknown[],
  send: ReturnType<typeof searchSender>,
  authKeyHex?: string,
): Promise<boolean> {
  let lastId = '';
  while (hitIds.size < maxCandidates) {
    const subgraphResponse = await keepFailure(send(true, () => gqlQuery<SearchResponse>(
      subgraphUrl,
      PAGINATE_QUERY,
      { trapdoors: chunk, owner, first: PAGE_SIZE, lastId },
      authKeyHex,
    )), failures);
    const entries = subgraphResponse?.blindIndexes ?? [];
    collectIds(entries, hitIds);
    // A short page is the end of the chunk, or a failed read: nothing more to ask.
    if (entries.length < PAGE_SIZE) return true;
    lastId = entries[entries.length - 1].id;
  }
  return false;
}

/**
 * Search the subgraph for facts matching the given trapdoors.
 *
 * Adaptive strategy to minimize query costs:
 *
 *   Phase 1: Single query with ALL trapdoors.
 *     - If not saturated (< PAGE_SIZE results): done. 1 query total.
 *     - If saturated: common trapdoors may be drowning rare ones. Go to Phase 2.
 *
 *   Phase 2: Split trapdoors into small parallel batches (TRAPDOOR_BATCH_SIZE=5).
 *     - Each batch independently gets up to PAGE_SIZE results.
 *     - Rare trapdoor matches get their own budget.
 *
 *   Phase 3: Cursor-based pagination for any saturated batch.
 *     - Only for power users with very large datasets.
 *
 *   Phase 4: A saturated batch that the candidate pool stopped is asked again,
 *     one trapdoor per query.
 *
 *   The phases collect fact ids only; payloads are loaded once at the end.
 *
 * A failed query throws when nothing was found; otherwise `onPartial` says
 * that the result may miss memories.
 */
export async function searchSubgraph(
  owner: string,
  trapdoors: string[],
  maxCandidates: number,
  authKeyHex?: string,
  onPartial?: () => void,
): Promise<SubgraphSearchFact[]> {
  // A query of stop words only has no tags: nothing to ask.
  if (trapdoors.length === 0) return [];
  const config = getSubgraphConfig();
  const subgraphUrl = `${config.relayUrl}/v1/subgraph`;
  const hitIds = new Set<string>();
  const send = searchSender();

  // -----------------------------------------------------------------------
  // Phase 1: Single query with all trapdoors (1 query)
  // -----------------------------------------------------------------------
  const phase1 = await gqlQuery<SearchResponse>(
    subgraphUrl,
    SEARCH_QUERY,
    { trapdoors, owner, first: PAGE_SIZE },
    authKeyHex,
  );

  const phase1Entries = phase1?.blindIndexes ?? [];
  collectIds(phase1Entries, hitIds);

  // Not saturated — we got every hit in 1 query. Load the payloads.
  if (phase1Entries.length < PAGE_SIZE) {
    return fetchFactPayloads(subgraphUrl, owner, Array.from(hitIds), authKeyHex, onPartial, send);
  }

  // -----------------------------------------------------------------------
  // Phase 2: Saturated — split into small batches for better rare-word recall.
  // Common trapdoors were drowning rare ones in the single-query result.
  // -----------------------------------------------------------------------
  const chunks: string[][] = [];
  for (let i = 0; i < trapdoors.length; i += TRAPDOOR_BATCH_SIZE) {
    chunks.push(trapdoors.slice(i, i + TRAPDOOR_BATCH_SIZE));
  }

  const failures: unknown[] = [];
  // After one group that failed, the rest is asked one chunk at a time.
  let groupFailed = false;
  const ask = async (chunk: string[]): Promise<BlindIndexEntry[]> => {
    const response = await keepFailure(send(true, () => gqlQuery<SearchResponse>(
      subgraphUrl,
      SEARCH_QUERY,
      { trapdoors: chunk, owner, first: PAGE_SIZE },
      authKeyHex,
    )), failures);
    return response?.blindIndexes ?? [];
  };
  const askGroup = async (group: string[][]): Promise<BlindIndexEntry[][]> => {
    if (group.length > 1 && !groupFailed) {
      const variables: Record<string, unknown> = { owner, first: PAGE_SIZE };
      group.forEach((chunk, i) => (variables[`t${i}`] = chunk));
      try {
        const data = await send(true, () => gqlQuery<Record<string, BlindIndexEntry[]>>(
          subgraphUrl, groupedSearchQuery(group.length), variables, authKeyHex, QUERY_TIMEOUT_MS, group.length,
        ));
        return group.map((_, i) => data[`c${i}`]);
      } catch (err) {
        if (!(err instanceof VaultReadError) || err.final) {
          failures.push(err);
          return group.map(() => []);
        }
        groupFailed = true;
      }
    }
    return Promise.all(group.map(ask));
  };
  /** The first page of each chunk of `list`, in its order, several chunks to a request. */
  const firstPages = async (list: string[][]): Promise<BlindIndexEntry[][]> => {
    const groups: string[][][] = [];
    for (let i = 0; i < list.length; i += searchGrouping.perRequest) {
      groups.push(list.slice(i, i + searchGrouping.perRequest));
    }
    return (await mapWithConcurrency(groups, SEARCH_QUERY_CONCURRENCY, askGroup)).flat();
  };

  const batchResults = (await firstPages(chunks)).map((entries, i) => ({ chunk: chunks[i], entries }));

  const saturatedChunks: string[][] = [];
  for (const { chunk, entries } of batchResults) {
    collectIds(entries, hitIds);
    if (entries.length >= PAGE_SIZE) {
      saturatedChunks.push(chunk);
    }
  }

  // -----------------------------------------------------------------------
  // Phase 3: Cursor-based pagination for saturated batches (power users).
  // -----------------------------------------------------------------------
  const cutShort: string[][] = [];
  for (const chunk of saturatedChunks) {
    const finished = await paginateChunk(subgraphUrl, chunk, owner, hitIds, maxCandidates, failures, send, authKeyHex);
    if (!finished && chunk.length > 1) cutShort.push(chunk);
  }

  // Phase 4: a chunk that the pool stopped may hide the rows of its rarer tags behind a common
  // one. Ask each tag alone. A tag whose own page is full adds nothing to what the chunk gave.
  for (const entries of await firstPages(cutShort.flat().map((tag) => [tag]))) {
    if (entries.length < PAGE_SIZE) collectIds(entries, hitIds);
  }

  if (failures.length > 0) {
    // Only a saturated first query gets here, so it was answered.
    if (hitIds.size === 0) throw answeredInPart(failures[0]);
    onPartial?.();
  }
  return fetchFactPayloads(subgraphUrl, owner, Array.from(hitIds), authKeyHex, onPartial, send);
}

/**
 * Broadened search: fetch recent active facts by owner without trapdoor filtering.
 * Used as a fallback when trapdoor search returns 0 candidates (e.g., vague queries
 * like "who am I?" where word trapdoors don't overlap with stored fact tokens).
 */
export async function searchSubgraphBroadened(
  owner: string,
  maxCandidates: number,
  authKeyHex?: string,
): Promise<SubgraphSearchFact[]> {
  const config = getSubgraphConfig();
  const subgraphUrl = `${config.relayUrl}/v1/subgraph`;

  const query = `
    query BroadenedSearch($owner: Bytes!, $first: Int!) {
      facts(
        where: { owner: $owner, isActive: true }
        first: $first
        orderBy: timestamp
        orderDirection: desc
      ) {
        id
        encryptedBlob
        encryptedEmbedding
        decayScore
        timestamp
        createdAt
        isActive
        contentFp
        sequenceId
        version
      }
    }
  `;

  const subgraphResponse = await gqlQuery<{ facts?: SubgraphSearchFact[] }>(
    subgraphUrl,
    query,
    { owner, first: Math.min(maxCandidates, 1000) },
    authKeyHex,
    LARGE_QUERY_TIMEOUT_MS,
  );

  const rows = (subgraphResponse?.facts ?? []).filter(f => f.isActive !== false);
  const byPayload = byPayloadId(owner, rows);
  return Array.from(byPayload.entries()).map(([payloadId, row]) => ({ ...row, id: payloadId }));
}

/**
 * Fetch a single fact by its client-generated UUID.
 *
 * Used by the pin/unpin tools to retrieve a known fact's encrypted blob and
 * metadata for re-encryption with an updated status. Returns null if the fact
 * is not found, has been tombstoned (isActive=false), or the owner does not
 * match the caller's Smart Account address (defense against stale IDs from
 * another user's recall results).
 */
export async function fetchFactById(
  owner: string,
  factId: string,
  authKeyHex?: string,
): Promise<(SubgraphSearchFact & { owner: string }) | null> {
  const fact = await fetchFactByIdAnyState(owner, factId, authKeyHex);
  if (!fact || fact.isActive === false) return null;
  return fact;
}

/**
 * A failed read throws a `VaultReadError`; null means that there is no such fact.
 *
 * Like `fetchFactById`, but a tombstoned fact (isActive=false) is returned
 * with `isActive: false` instead of null, so a caller can tell "forgotten or
 * replaced" from "never existed". Still null for a missing fact or another
 * owner's fact.
 */
export async function fetchFactByIdAnyState(
  owner: string,
  factId: string,
  authKeyHex?: string,
): Promise<(SubgraphSearchFact & { owner: string }) | null> {
  const config = getSubgraphConfig();
  const subgraphUrl = `${config.relayUrl}/v1/subgraph`;

  // One owner-scoped `id_in` query finds the fact on V1 (bare id) and V2
  // (`<owner>:<id>`). A response with another account's row is refused by the
  // owner filter; the row is chosen by core, so the payload-id row wins when a
  // composite id was also written on V1.
  const query = `
    query GetFactById($ids: [ID!]!, $owner: Bytes!) {
      facts(where: { id_in: $ids, owner: $owner }, first: 5) {
        id
        owner
        encryptedBlob
        encryptedEmbedding
        decayScore
        timestamp
        createdAt
        isActive
        contentFp
        sequenceId
        version
      }
    }
  `;

  let ids: string[];
  try {
    ids = lookupIds(owner, factId);
  } catch {
    // Empty id or another account's id: never queried.
    return null;
  }

  const subgraphResponse = await gqlQuery<{ facts?: Array<SubgraphSearchFact & { owner: string }> }>(
    subgraphUrl,
    query,
    { ids, owner: owner.toLowerCase() },
    authKeyHex,
  );
  let fact: (SubgraphSearchFact & { owner: string }) | null;
  try {
    fact = selectFactRow<SubgraphSearchFact & { owner: string }>(owner, factId, subgraphResponse);
  } catch {
    throw new VaultReadError('the answer could not be read');
  }
  if (!fact) return null;
  if (typeof fact.owner === 'string' && fact.owner.toLowerCase() !== owner.toLowerCase()) {
    return null;
  }
  return { ...fact, id: toPayloadId(owner, fact.id) };
}

/** Shown when a memory's storage format is not confirmed (internal#573). */
export const INDEX_SCHEME_UNCONFIRMED_MSG =
  "This memory can't be changed right now because its storage format could not be confirmed. Nothing was changed. Try again later.";

/**
 * Pin, unpin, retype and set-scope write a fact again. That is refused unless
 * the stored one is confirmed to carry keyed tags (`indexScheme` 1): a keyed
 * twin beside an unkeyed original would keep the old tags on record. The only
 * query that selects `indexScheme`, so that no other read depends on it.
 */
export async function assertKeyedFact(owner: string, factId: string, authKeyHex?: string): Promise<void> {
  let scheme: unknown;
  try {
    const ids = lookupIds(owner, factId);
    const response = await gqlQuery<{ facts?: Array<{ id: string; owner: string; isActive: boolean; indexScheme?: unknown }> }>(
      `${getSubgraphConfig().relayUrl}/v1/subgraph`,
      `query FactIndexScheme($ids: [ID!]!, $owner: Bytes!) {
        facts(where: { id_in: $ids, owner: $owner }, first: 5) { id owner isActive indexScheme }
      }`,
      { ids, owner: owner.toLowerCase() },
      authKeyHex,
    );
    const row = selectFactRow<{ id: string; owner: string; isActive: boolean; indexScheme?: unknown }>(owner, factId, response);
    if (row && row.owner.toLowerCase() === owner.toLowerCase()) scheme = row.indexScheme;
  } catch {
    // An old subgraph has no such field, and an unread fact is not confirmed.
  }
  if (scheme !== 1) throw new Error(INDEX_SCHEME_UNCONFIRMED_MSG);
}

/**
 * Get fact count from the subgraph for dynamic pool sizing.
 * Uses the globalStates entity for a lightweight single-row lookup
 * instead of fetching and counting individual fact IDs.
 */
export async function getSubgraphFactCount(owner: string, authKeyHex?: string): Promise<number> {
  const config = getSubgraphConfig();
  const subgraphUrl = `${config.relayUrl}/v1/subgraph`;

  const query = `
    query FactCount {
      globalStates(first: 1) {
        totalFacts
      }
    }
  `;

  // Only sizes the candidate pool: a failed count is 0, and the search that
  // follows reports the failure.
  const subgraphResponse = await gqlQuery<{ globalStates?: Array<{ totalFacts: string }> }>(
    subgraphUrl,
    query,
    {},
    authKeyHex,
    COUNT_TIMEOUT_MS,
  ).catch(() => null);

  if (subgraphResponse?.globalStates && subgraphResponse.globalStates.length > 0) {
    const count = parseInt(subgraphResponse.globalStates[0].totalFacts, 10);
    return isNaN(count) ? 0 : count;
  }

  return 0;
}
