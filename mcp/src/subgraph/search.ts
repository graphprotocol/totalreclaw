/**
 * TotalReclaw MCP - Subgraph search path
 *
 * Queries facts via GraphQL hash_in through the relay server.
 *
 * The relay server proxies GraphQL queries to Graph Studio with its own
 * API key at `${relayUrl}/v1/subgraph`. Clients never need a subgraph endpoint.
 *
 * Adapted from skill/plugin/subgraph-search.ts for the MCP server context.
 * Accepts relay URL as a parameter (not just env var) so the MCP server can
 * pass its configured URL.
 *
 * Improvements (v3):
 *   A1: blindIndices -> blindIndexes (Graph Node pluralization)
 *   A2: Small parallel batches (5 trapdoors each) for recall
 *   A3: orderBy: id, orderDirection: desc (recency proxy)
 *   A4: Cursor-based pagination for saturated batches
 *   C4: globalStates for lightweight fact count
 *   T322: Index compaction — filter out inactive facts at query level
 *         (fact_: { isActive: true }) + client-side safety net
 *
 * Ids first (internal #666, ported from the Python client, public #703):
 *   The blind-index queries return fact ids only. A batch can match most of
 *   the vault, so carrying each fact's blob + embedding (~3.5 KB) in every
 *   batch downloaded the same fact many times. After the batches, each
 *   unique hit's payload is loaded once with FACTS_BY_IDS_QUERY, in batches
 *   of FACT_FETCH_BATCH_SIZE. At most SEARCH_QUERY_CONCURRENCY queries are
 *   in flight. Results keep first-hit order, so callers get the same
 *   candidate list as before.
 */

import { SIGN_IN_HEADER, type RelayAuth } from '../relay-login.js';
import { relayFetch, signInFailureIn } from './refused.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getSubgraphConfig } from './store.js';
import { buildSubgraphHeaders } from './headers.js';
import {
  RelayReadBlocked,
  RelayReadFailed,
  RelayReadError,
  classifySubgraphError,
  clearReadBlock,
  getReadBlock,
  refusalsSoFar,
  setReadBlock,
} from './read-block.js';
import { lookupIds, rowsByPayloadId, selectFactRow, toPayloadId } from './fact-ids.js';

export {
  RelayReadBlocked,
  RelayReadError,
  RelayReadQuotaExceeded,
  RelayRateLimited,
} from './read-block.js';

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

/** Small batches so rare trapdoor matches aren't drowned by common ones. */
const DEFAULT_TRAPDOOR_BATCH_SIZE = 5;
const DEFAULT_PAGE_SIZE = 1000; // Graph Studio limits `first` to 1000
/** Max subgraph queries in flight per search. Bounds the burst only. */
const SEARCH_QUERY_CONCURRENCY = 6;
/** Fact payloads loaded per FACTS_BY_IDS_QUERY (~3.5 KB each). */
const FACT_FETCH_BATCH_SIZE = 100;
/**
 * Trapdoor chunks sent as aliased sub-queries of one request, as the Python
 * client does (#936): the relay counts one read per request. Not all of them: a
 * request waits for its slowest sub-query and fails as a whole.
 */
export const searchGrouping = { perRequest: 6 };

/**
 * Execute a single GraphQL query against the subgraph endpoint.
 *
 * Every failed read throws a `RelayReadError`: a non-2xx relay answer, no
 * connection, a time-out, an answer without data. A failed read is never an
 * empty result. A read denial (429 `read_quota_exceeded` / `rate_limited`,
 * legacy 403 `quota_exceeded`) throws a `RelayReadBlocked` and pauses reads
 * for this wallet, so later calls throw without a network request until the
 * pause ends (internal #662, same contract as the Python client).
 */
async function gqlQuery<T>(
  endpoint: string,
  query: string,
  variables: Record<string, unknown>,
  walletAddress: string,
  auth?: RelayAuth,
  timeoutMs = QUERY_TIMEOUT_MS,
  /** A grouped query: every alias `c0`.. must have its list. */
  aliases = 0,
): Promise<T> {
  const paused = getReadBlock(walletAddress);
  if (paused) throw paused.error;
  try {
    const headers = buildSubgraphHeaders({ walletAddress });
    const sentAt = refusalsSoFar();
    const response = await relayFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    }, auth);
    if (!response.ok) {
      const bodyText = await Promise.resolve(response.text?.()).catch(() => '') ?? '';
      const err = classifySubgraphError(response.status, bodyText, response.headers?.get?.('retry-after') ?? null);
      err.signIn = !!response.headers?.has?.(SIGN_IN_HEADER);
      if (err instanceof RelayReadBlocked) setReadBlock(err, walletAddress);
      else console.error(`[search] gqlQuery HTTP ${response.status}: ${bodyText.slice(0, 200) || 'no body'}`);
      throw err;
    }
    clearReadBlock(walletAddress, sentAt);
    const json = await response.json() as { data?: T; errors?: unknown[] };
    if (json.errors) {
      console.error(`[search] gqlQuery GraphQL errors:`, JSON.stringify(json.errors));
    }
    // Every query asks for a list: `data` without one, or `errors` with a missing field, is a failed read.
    const data = (json.data ?? {}) as Record<string, unknown>;
    const failed = Array.isArray(json.errors) ? json.errors.length > 0 : !!json.errors;
    const whole = !failed && (aliases
      ? Array.from({ length: aliases }, (_, i) => data[`c${i}`]).every(Array.isArray)
      : Object.values(data).some(Array.isArray));
    if (!json.data || Array.isArray(json.data) || !whole) {
      console.error(`[search] gqlQuery returned no data, full response:`, JSON.stringify(json).slice(0, 500));
      throw new RelayReadFailed('TotalReclaw relay read failed: the answer had no data');
    }
    return json.data;
  } catch (err) {
    if (err instanceof RelayReadError) throw err;
    console.error(`[search] gqlQuery exception:`, err);
    const failure = new RelayReadFailed(
      'TotalReclaw relay read failed: the relay could not be reached',
      err instanceof Error && err.name === 'TimeoutError',
    );
    failure.signIn = !!signInFailureIn(err);
    throw failure;
  }
}

/** A row of {@link readActiveRowsPage}. */
export interface ActiveRow {
  id: string;
  encryptedBlob: string;
  encryptedEmbedding: string | null;
  createdAt: string | null;
  timestamp: string | null;
}

/** One page of a forget's vault read must not hang the tool call. */
const PAGE_READ_TIMEOUT_MS = 30_000;
/** A recall or a save waits for this query. */
const QUERY_TIMEOUT_MS = 12_000;
/** A save waits for this read, and goes on without it. */
const KNOWN_READ_TIMEOUT_MS = 5_000;
/** For the query that loads up to 1000 full rows at once, about 3.5 MB. */
const LARGE_QUERY_TIMEOUT_MS = 25_000;

/**
 * Which of these payload ids the index knows, and whether each is active.
 * Throws on every failed read.
 */
export async function readKnownIds(
  owner: string,
  payloadIds: string[],
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<Map<string, boolean>> {
  const paused = getReadBlock(owner);
  if (paused) throw paused.error;
  const endpoint =
    process.env.TOTALRECLAW_SUBGRAPH_URL || `${relayUrl ?? getSubgraphConfig().relayUrl}/v1/subgraph`;
  const known = new Map<string, boolean>();
  for (let at = 0; at < payloadIds.length; at += 100) {
    const ids = payloadIds.slice(at, at + 100).flatMap((id) => lookupIds(owner, id));
    const sentAt = refusalsSoFar();
    const response = await relayFetch(endpoint, {
      method: 'POST',
      headers: buildSubgraphHeaders({ walletAddress: owner }),
      body: JSON.stringify({
        query: `query KnownRows($ids: [ID!]!, $owner: Bytes!, $first: Int!) {
          facts(where: { id_in: $ids, owner: $owner }, first: $first) { id isActive }
        }`,
        variables: { ids, owner: owner.toLowerCase(), first: ids.length },
      }),
      signal: AbortSignal.timeout(KNOWN_READ_TIMEOUT_MS),
    }, auth);
    if (!response.ok) {
      const bodyText = await Promise.resolve(response.text?.()).catch(() => '') ?? '';
      const err = classifySubgraphError(response.status, bodyText, response.headers?.get?.('retry-after') ?? null);
      if (err instanceof RelayReadBlocked) setReadBlock(err, owner);
      throw err;
    }
    clearReadBlock(owner, sentAt);
    const json = await response.json() as { data?: { facts?: Array<{ id: string; isActive?: boolean }> }; errors?: unknown[] };
    if (json.errors || !Array.isArray(json.data?.facts)) throw new Error('subgraph query failed');
    for (const fact of json.data.facts) {
      const id = toPayloadId(owner, fact.id);
      // Both id forms can name one fact: the bare row wins.
      if (!known.has(id) || !fact.id.includes(':')) known.set(id, fact.isActive !== false);
    }
  }
  return known;
}

/**
 * One page of every ACTIVE row of `owner`, ordered by id, after `afterId`
 * (a raw subgraph id). For the forget sweep (#934), which must not take a
 * failed read for an empty vault: it throws on an HTTP error, a network error,
 * a GraphQL error and an answer without data.
 */
export async function readActiveRowsPage(
  owner: string,
  afterId: string | null,
  pageSize: number,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<ActiveRow[]> {
  const paused = getReadBlock(owner);
  if (paused) throw paused.error;
  const endpoint =
    process.env.TOTALRECLAW_SUBGRAPH_URL || `${relayUrl ?? getSubgraphConfig().relayUrl}/v1/subgraph`;
  const after = afterId !== null;
  const query = `query ForgetSweepRows($owner: Bytes!, $first: Int!${after ? ', $lastId: String!' : ''}) {
    facts(where: { owner: $owner, isActive: true${after ? ', id_gt: $lastId' : ''} }, first: $first, orderBy: id, orderDirection: asc) {
      id encryptedBlob encryptedEmbedding createdAt timestamp
    }
  }`;
  const sentAt = refusalsSoFar();
  const response = await relayFetch(endpoint, {
    method: 'POST',
    headers: buildSubgraphHeaders({ walletAddress: owner }),
    body: JSON.stringify({
      query,
      variables: { owner: owner.toLowerCase(), first: pageSize, ...(after ? { lastId: afterId } : {}) },
    }),
    signal: AbortSignal.timeout(PAGE_READ_TIMEOUT_MS),
  }, auth);
  if (!response.ok) {
    const bodyText = await Promise.resolve(response.text?.()).catch(() => '') ?? '';
    const err = classifySubgraphError(response.status, bodyText, response.headers?.get?.('retry-after') ?? null);
    if (err instanceof RelayReadBlocked) setReadBlock(err, owner);
    throw err;
  }
  clearReadBlock(owner, sentAt);
  const json = await response.json() as { data?: { facts?: ActiveRow[] }; errors?: unknown[] };
  if (json.errors || !Array.isArray(json.data?.facts)) {
    throw new Error('subgraph query failed');
  }
  return json.data.facts;
}

/**
 * Keep a plain (non-denial) relay failure for later and resolve null, so one
 * failed query does not drop the others (as before). A read denial throws.
 */
async function keepFailure<T>(p: Promise<T | null>, failures: RelayReadError[]): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof RelayReadError && !(err instanceof RelayReadBlocked)) {
      failures.push(err);
      return null;
    }
    throw err;
  }
}

/** GraphQL query for blind index lookup — uses Graph Node's `blindIndexes` pluralization.
 *  T322: Added `fact_: { isActive: true }` relation filter to exclude blind index
 *  entries pointing to soft-deleted facts (decayScore < 0.3) at the query level.
 *  Graph Node relation filters use the `field_: { subfield: value }` syntax.
 *  Returns fact ids only; payloads come from FACTS_BY_IDS_QUERY. */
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

/** Asking again in smaller parts could not do better: nothing came in time, or the read was refused. */
function isFinal(failure: RelayReadError): boolean {
  if (failure instanceof RelayReadBlocked || failure.signIn) return true;
  if (failure instanceof RelayReadFailed) return failure.timedOut;
  return [401, 403, 426, 429].includes(failure.statusCode);
}

/**
 * The requests of one search: at most SEARCH_QUERY_CONCURRENCY at once. After a
 * refusal nothing more is sent; after no answer in time, no more index reads
 * (the rows already found are still loaded).
 */
function searchSender() {
  let free = SEARCH_QUERY_CONCURRENCY;
  const waiting: Array<() => void> = [];
  let refused: RelayReadError | undefined;
  let silent: RelayReadError | undefined;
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
      if (err instanceof RelayReadFailed && err.timedOut) silent ??= err;
      else if (err instanceof RelayReadError && isFinal(err)) refused ??= err;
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

/** Pagination query — cursor-based using id_gt, ascending for deterministic walk.
 *  T322: Added `fact_: { isActive: true }` to match SEARCH_QUERY filtering. Ids only. */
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
 * Payload query for the ids collected from the blind-index batches. Selects
 * the same fields the blind-index queries used to carry, so callers see the
 * same objects as before.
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
    // T322: client-side safety net in case the endpoint ignores relation filters.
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
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]);
      } catch (err) {
        failed = true; // stop the other workers from starting more queries
        throw err;
      }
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
 * inactive, or whose batch failed drop out (a failed batch already logged).
 */
async function fetchFactPayloads(
  subgraphUrl: string,
  owner: string,
  ids: string[],
  auth: RelayAuth | undefined,
  onPartial: (() => void) | undefined,
  send: ReturnType<typeof searchSender>,
): Promise<SubgraphSearchFact[]> {
  if (ids.length === 0) return [];
  const shared = cycle.getStore()?.rows;
  const key = (id: string) => `${owner.toLowerCase()}/${id}`;
  const missing = shared ? ids.filter((id) => !shared.has(key(id))) : ids;
  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += FACT_FETCH_BATCH_SIZE) {
    batches.push(missing.slice(i, i + FACT_FETCH_BATCH_SIZE));
  }
  const failures: RelayReadError[] = [];
  const pages = await mapWithConcurrency(batches, SEARCH_QUERY_CONCURRENCY, (batch) =>
    keepFailure(
      send(false, () => gqlQuery<{ facts?: SubgraphSearchFact[] }>(
        subgraphUrl,
        FACTS_BY_IDS_QUERY,
        { ids: batch, owner, first: batch.length },
        owner,
        auth,
      )),
      failures,
    ),
  );
  send.throwIfRefused();
  // Some batches failing keeps the rest.
  if (failures.length > 0) onPartial?.();
  // `ids` and the rows are raw subgraph ids (V1 bare, V2 `<owner>:<id>`); callers get payload ids.
  const payloads = new Map<string, SubgraphSearchFact>();
  for (const page of pages) {
    for (const fact of page?.facts ?? []) {
      if (!fact || fact.isActive === false) continue;
      payloads.set(fact.id, fact);
      if (shared && shared.size < sharedPayloads.maxRows) shared.set(key(fact.id), fact);
    }
  }
  const out: SubgraphSearchFact[] = [];
  for (const id of ids) {
    const fact = payloads.get(id) ?? shared?.get(key(id));
    if (fact) out.push(fact);
  }
  // Nothing loaded and a failed batch is an error, not "no facts".
  // The queries that found these ids were answered.
  if (out.length === 0 && failures.length > 0) throw answeredInPart(failures[0]);
  return rowsByPayloadId(owner, out);
}

/**
 * Search the subgraph for facts matching the given trapdoors.
 *
 * Strategy:
 *   1. Split trapdoors into small chunks (TRAPDOOR_BATCH_SIZE=5).
 *   2. Fire the chunks in parallel, at most SEARCH_QUERY_CONCURRENCY at once.
 *   3. If any chunk returns exactly PAGE_SIZE results (saturated),
 *      paginate that chunk using id_gt cursor until exhausted or
 *      maxCandidates reached.
 *   4. Dedup across all chunks by fact id (steps 1-4 collect ids only).
 *   5. Load each unique fact's payload once.
 *
 * @param owner         - Smart Account address (hex)
 * @param trapdoors     - Blind index hashes to search for
 * @param maxCandidates - Maximum number of candidate facts to return
 * @param relayUrl      - Optional relay URL override. If not provided,
 *                        falls back to getSubgraphConfig().relayUrl.
 */
export async function searchSubgraph(
  owner: string,
  trapdoors: string[],
  maxCandidates: number,
  relayUrl?: string,
  auth?: RelayAuth,
  /** Called when a query failed and the rows may not be all. */
  onPartial?: () => void,
): Promise<SubgraphSearchFact[]> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  // Local mode: TOTALRECLAW_SUBGRAPH_URL overrides relay proxy path
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;
  const hitIds = new Set<string>();

  const trapdoorBatchSize = parseInt(process.env.TOTALRECLAW_TRAPDOOR_BATCH_SIZE ?? String(DEFAULT_TRAPDOOR_BATCH_SIZE), 10);
  const pageSize = parseInt(process.env.TOTALRECLAW_SUBGRAPH_PAGE_SIZE ?? String(DEFAULT_PAGE_SIZE), 10);

  // Split trapdoors into small chunks for parallel dispatch.
  const chunks: string[][] = [];
  for (let i = 0; i < trapdoors.length; i += trapdoorBatchSize) {
    chunks.push(trapdoors.slice(i, i + trapdoorBatchSize));
  }

  // Phase 1: the first page of every chunk, several chunks to a request.
  const chunkFailures: RelayReadError[] = [];
  let answered = false;
  // After one group that failed, the rest is asked one chunk at a time.
  let groupFailed = false;
  const send = searchSender();

  async function ask(chunk: string[]): Promise<BlindIndexEntry[]> {
    const json = await keepFailure(
      send(true, () => gqlQuery<SearchResponse>(
        subgraphUrl, SEARCH_QUERY, { trapdoors: chunk, owner, first: pageSize }, owner, auth,
      )),
      chunkFailures,
    );
    if (json) answered = true;
    return json?.blindIndexes ?? [];
  }

  async function askGroup(group: string[][]): Promise<BlindIndexEntry[][]> {
    if (group.length > 1 && !groupFailed) {
      const variables: Record<string, unknown> = { owner, first: pageSize };
      group.forEach((chunk, i) => (variables[`t${i}`] = chunk));
      try {
        const data = await send(true, () => gqlQuery<Record<string, BlindIndexEntry[]>>(
          subgraphUrl, groupedSearchQuery(group.length), variables, owner, auth, QUERY_TIMEOUT_MS, group.length,
        ));
        answered = true;
        return group.map((_, i) => data[`c${i}`]);
      } catch (err) {
        // A read denial is the answer of the whole search, not of one group.
        if (!(err instanceof RelayReadError) || err instanceof RelayReadBlocked) throw err;
        if (isFinal(err)) {
          chunkFailures.push(err);
          return group.map(() => []);
        }
        groupFailed = true;
      }
    }
    return Promise.all(group.map(ask));
  }

  /** The first page of each chunk of `list`, in its order. */
  async function firstPages(list: string[][]): Promise<BlindIndexEntry[][]> {
    const groups: string[][][] = [];
    for (let i = 0; i < list.length; i += searchGrouping.perRequest) {
      groups.push(list.slice(i, i + searchGrouping.perRequest));
    }
    return (await mapWithConcurrency(groups, SEARCH_QUERY_CONCURRENCY, askGroup)).flat();
  }

  const initialResults = (await firstPages(chunks)).map((entries, i) => ({ chunk: chunks[i], entries }));

  // Collect initial hit ids and identify saturated batches.
  const saturatedChunks: string[][] = [];
  for (const { chunk, entries } of initialResults) {
    collectIds(entries, hitIds);
    if (entries.length >= pageSize) {
      saturatedChunks.push(chunk);
    }
  }

  // Phase 2: Cursor-based pagination for saturated batches.
  // Only paginate if we haven't yet reached maxCandidates.
  const cutShort: string[][] = [];
  for (const chunk of saturatedChunks) {
    // Find the last blind-index id from the initial results for this chunk.
    // We need to re-query with ascending order for deterministic cursor walk.
    let lastId = '';
    let finished = false;

    while (hitIds.size < maxCandidates) {
      const pageJson = await keepFailure(send(true, () => gqlQuery<SearchResponse>(
        subgraphUrl,
        PAGINATE_QUERY,
        { trapdoors: chunk, owner, first: pageSize, lastId },
        owner,
        auth,
      )), chunkFailures);

      const entries = pageJson?.blindIndexes ?? [];
      collectIds(entries, hitIds);

      // Fewer than PAGE_SIZE: the chunk is exhausted (or the read failed: ask nothing more).
      if (entries.length < pageSize) {
        finished = true;
        break;
      }

      lastId = entries[entries.length - 1].id;
    }
    if (!finished && chunk.length > 1) cutShort.push(chunk);
  }

  // Phase 3: a chunk that the pool stopped may hide the rows of its rarer tags behind a common
  // one. Ask each tag alone. A tag whose own page is full adds nothing to what the chunk gave.
  for (const entries of await firstPages(cutShort.flat().map((tag) => [tag]))) {
    if (entries.length < pageSize) collectIds(entries, hitIds);
  }

  if (chunkFailures.length > 0) onPartial?.();
  // No hit and a failed query is not an empty vault.
  if (hitIds.size === 0 && chunkFailures.length > 0) {
    throw answered ? answeredInPart(chunkFailures[0]) : chunkFailures[0];
  }
  return fetchFactPayloads(subgraphUrl, owner, Array.from(hitIds), auth, onPartial, send);
}

function answeredInPart(failure: RelayReadError): RelayReadError {
  if (failure instanceof RelayReadFailed) failure.answered = true;
  return failure;
}

/**
 * Broadened search: fetch recent active facts by owner without trapdoor filtering.
 * Used as a fallback when trapdoor search returns 0 candidates (e.g., vague queries
 * like "who am I?" where word trapdoors don't overlap with stored fact tokens).
 * The embedding reranker sorts these by semantic similarity to the query.
 */
export async function searchSubgraphBroadened(
  owner: string,
  maxCandidates: number,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<SubgraphSearchFact[]> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;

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

  const factsJson = await gqlQuery<{ facts?: SubgraphSearchFact[] }>(
    subgraphUrl,
    query,
    { owner, first: Math.min(maxCandidates, 1000) },
    owner,
    auth,
    LARGE_QUERY_TIMEOUT_MS,
  );

  return rowsByPayloadId(owner, (factsJson.facts ?? []).filter(f => f.isActive !== false));
}

/**
 * Get fact count from the subgraph for dynamic pool sizing.
 * Uses the globalStates entity for a lightweight single-row lookup
 * instead of fetching and counting individual fact IDs.
 *
 * @param owner    - Smart Account address (hex) — currently unused by globalStates
 *                   (which is aggregate), but kept for API consistency.
 * @param relayUrl - Optional relay URL override. If not provided,
 *                   falls back to getSubgraphConfig().relayUrl.
 */
export async function getSubgraphFactCount(
  owner: string,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<number> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;

  // globalStates is a singleton entity (id: "global") with aggregate counters.
  // It is NOT per-owner — it tracks totals across the entire subgraph.
  const query = `
    query FactCount {
      globalStates(first: 1) {
        totalFacts
      }
    }
  `;

  const countJson = await gqlQuery<{ globalStates?: Array<{ totalFacts: string }> }>(
    subgraphUrl,
    query,
    {},
    owner,
    auth,
  );

  if (countJson?.globalStates && countJson.globalStates.length > 0) {
    const count = parseInt(countJson.globalStates[0].totalFacts, 10);
    return isNaN(count) ? 0 : count;
  }

  return 0;
}

/**
 * Get per-owner active fact count from the subgraph.
 *
 * The Graph does not support aggregate count queries, so we paginate
 * through facts fetching only `id` and count client-side.
 *
 * @param owner      - Smart Account address (hex, lowercase)
 * @param relayUrl   - Optional relay URL override
 * @param auth - The account's relay sign-in
 */
export async function getOwnerFactCount(
  owner: string,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<number> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;
  const pageSize = 1000;
  let total = 0;
  let lastId = '';
  let hasMore = true;

  while (hasMore) {
    const query = lastId
      ? `query OwnerFactCount($owner: Bytes!, $first: Int!, $lastId: String!) {
          facts(where: { owner: $owner, isActive: true, id_gt: $lastId }, first: $first, orderBy: id, orderDirection: asc) { id }
        }`
      : `query OwnerFactCountInitial($owner: Bytes!, $first: Int!) {
          facts(where: { owner: $owner, isActive: true }, first: $first, orderBy: id, orderDirection: asc) { id }
        }`;

    const variables: Record<string, unknown> = { owner, first: pageSize };
    if (lastId) variables.lastId = lastId;

    const factsPageJson = await gqlQuery<{ facts?: Array<{ id: string }> }>(
      subgraphUrl,
      query,
      variables,
      owner,
      auth,
    );

    const facts = factsPageJson?.facts ?? [];
    total += facts.length;

    if (facts.length < pageSize) {
      hasMore = false;
    } else {
      lastId = facts[facts.length - 1].id;
    }
  }

  return total;
}

/** Result of a by-id lookup: tells "not indexed yet" (absent) from "forgotten" (inactive). */
export type FactLookup =
  | { state: 'active'; fact: SubgraphSearchFact }
  | { state: 'inactive' }
  | { state: 'absent' };

/**
 * One by-id query for both DataEdge versions: `id_in` the payload id and the
 * V2 subgraph id, scoped by owner (core `lookupIds`). The row is chosen by core
 * (`selectFactRow`); the payload id row wins when both come back.
 */
const FACTS_BY_LOOKUP_IDS_QUERY = `
  query GetFactByLookupIds($ids: [ID!]!, $owner: Bytes!) {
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

type FactRow = SubgraphSearchFact & { owner: string };

/**
 * Look a fact up by its payload id, or the V2 `<owner>:<payload id>` form in
 * any case. `absent` covers "not indexed yet" and another owner's fact; a
 * failed read throws a `RelayReadError`;
 * `inactive` means the owner's fact exists and was forgotten/replaced. The
 * returned fact carries the payload id. Throws `FactIdError` for an empty id
 * or another account's id (callers refuse those before this).
 */
export async function lookupFactById(
  owner: string,
  factId: string,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<FactLookup> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;
  const ids = lookupIds(owner, factId);

  const data = await gqlQuery<{ facts?: FactRow[] }>(
    subgraphUrl,
    FACTS_BY_LOOKUP_IDS_QUERY,
    { ids, owner: owner.toLowerCase() },
    owner,
    auth,
  );
  let row: FactRow | null;
  try {
    row = selectFactRow<FactRow>(owner, factId, { data });
  } catch (err) {
    console.error(`[search] fact lookup answer unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return { state: 'absent' };
  }
  if (!row) return { state: 'absent' };
  if (row.isActive === false) return { state: 'inactive' };
  return { state: 'active', fact: rowsByPayloadId(owner, [row])[0] };
}

/**
 * The one query that selects `indexScheme` (internal#573). Used only by the
 * pin / unpin / retype / set_scope guard. It must never be added to another
 * query: the old subgraph has no such field, so a rollback would break every
 * read that selected it.
 *
 * By-id lookup with the fact-id rules of #901: `facts(where: { id_in, owner })`
 * with the ids core derives, so the fact is found on DataEdge V1 (bare payload
 * id) and V2 (`<owner>:<payload id>`). `isActive` is selected because core's
 * `selectFactRow` needs it to pick the row.
 */
export const FACT_INDEX_SCHEME_QUERY = `
    query FactIndexScheme($ids: [ID!]!, $owner: Bytes!) {
      facts(where: { id_in: $ids, owner: $owner }, first: 5) {
        id
        owner
        isActive
        indexScheme
      }
    }
  `;

interface IndexSchemeRow {
  id: string;
  owner: string;
  isActive: boolean;
  indexScheme?: unknown;
}

/**
 * Read the keyed-index scheme of one fact, for the pin/retype guard.
 *
 * Returns 1 (keyed) only for a fact that exists, belongs
 * to `owner` and carries `indexScheme` 1. Returns `null` for everything
 * else: missing fact, owner mismatch, a GraphQL error body (the old subgraph
 * answers a validation error), a malformed body, any network failure or any
 * relay error other than a read denial. A read denial (`RelayReadBlocked`)
 * propagates so the "reads paused" response shows.
 *
 * Logs one line with a reason code only (never the fact, the id or the body).
 *
 * `factId` is the payload id (#901). Throws `FactIdError` for an empty id or
 * another account's id before any request, like `lookupFactById` (the tools
 * refuse those first). Core picks the row (`selectFactRow`), so a raw subgraph
 * id never leaves this function.
 */
export async function lookupFactIndexScheme(
  owner: string,
  factId: string,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<number | 'removed' | null> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;
  const refuse = (reason: 'not_found' | 'owner_mismatch' | 'not_keyed' | 'removed' | 'query_error'): null => {
    console.error(`[index-scheme-guard] refused: ${reason}`);
    return null;
  };

  const paused = getReadBlock(owner);
  if (paused) throw paused.error;

  // The ids core derives for the payload id: the bare id, then the V2 id.
  const ids = lookupIds(owner, factId);

  let json: { data?: { facts?: unknown }; errors?: unknown[] };
  try {
    const sentAt = refusalsSoFar();
    const response = await relayFetch(subgraphUrl, {
      method: 'POST',
      headers: buildSubgraphHeaders({ walletAddress: owner }),
      body: JSON.stringify({ query: FACT_INDEX_SCHEME_QUERY, variables: { ids, owner: owner.toLowerCase() } }),
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    }, auth);
    if (!response.ok) {
      const bodyText = await Promise.resolve(response.text?.()).catch(() => '') ?? '';
      const err = classifySubgraphError(response.status, bodyText, response.headers?.get?.('retry-after') ?? null);
      if (err instanceof RelayReadBlocked) {
        setReadBlock(err, owner);
        throw err;
      }
      return refuse('query_error');
    }
    clearReadBlock(owner, sentAt);
    json = (await response.json()) as typeof json;
  } catch (err) {
    if (err instanceof RelayReadBlocked) throw err;
    return refuse('query_error');
  }

  if (!json || typeof json !== 'object') return refuse('query_error');
  if (Array.isArray(json.errors) && json.errors.length > 0) return refuse('query_error');
  if (!json.data || typeof json.data !== 'object' || !('facts' in json.data)) return refuse('query_error');
  let fact: IndexSchemeRow | null;
  try {
    fact = selectFactRow<IndexSchemeRow>(owner, factId, { data: json.data });
  } catch {
    // An unreadable answer is never a row (same rule as fetchFactForForget).
    return refuse('query_error');
  }
  if (!fact) return refuse('not_found');
  if (typeof fact.owner !== 'string' || fact.owner.toLowerCase() !== owner.toLowerCase()) {
    return refuse('owner_mismatch');
  }
  if (fact.isActive === false) {
    refuse('removed');
    return 'removed';
  }
  // Anything but scheme 1 is refused here, so every refusal logs its reason
  // code. 0 (or none) is a memory of an older version; any other value is
  // unknown and reads as not confirmed.
  if (fact.indexScheme === 1) return 1;
  refuse('not_keyed');
  return fact.indexScheme === 0 || fact.indexScheme === undefined || fact.indexScheme === null ? 0 : null;
}

/** Fetch a single fact by its payload id. Returns null if not found or inactive. */
export async function fetchFactById(
  owner: string,
  factId: string,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<SubgraphSearchFact | null> {
  const r = await lookupFactById(owner, factId, relayUrl, auth);
  return r.state === 'active' ? r.fact : null;
}

/**
 * Error-surfacing fact lookup for forget's existence check.
 *
 * Unlike `fetchFactById` (which returns null for "not found", "inactive" AND
 * an unreadable row), this
 * tells three cases apart:
 *   - resolves with the fact (check `isActive`): it exists (active or already forgotten);
 *   - resolves with null: the subgraph answered and there is no such fact for this owner;
 *   - throws: the lookup itself failed (HTTP error, network error, GraphQL
 *     error, malformed or unreadable answer) — the caller must not treat that as "missing".
 * The fact carries the payload id. Throws `FactIdError` for an empty id or
 * another account's id.
 */
export async function fetchFactForForget(
  owner: string,
  factId: string,
  relayUrl?: string,
  auth?: RelayAuth,
): Promise<(SubgraphSearchFact & { owner?: string }) | null> {
  const effectiveRelayUrl = relayUrl ?? getSubgraphConfig().relayUrl;
  const subgraphUrl = process.env.TOTALRECLAW_SUBGRAPH_URL || `${effectiveRelayUrl}/v1/subgraph`;
  const ids = lookupIds(owner, factId);
  const query = `
    query GetFactForForget($ids: [ID!]!, $owner: Bytes!) {
      facts(where: { id_in: $ids, owner: $owner }, first: 5) { id owner isActive encryptedBlob }
    }
  `;
  const paused = getReadBlock(owner);
  if (paused) throw paused.error;
  const headers = buildSubgraphHeaders({ walletAddress: owner });
  const response = await relayFetch(subgraphUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables: { ids, owner: owner.toLowerCase() } }),
    signal: AbortSignal.timeout(PAGE_READ_TIMEOUT_MS),
  }, auth);
  if (!response.ok) {
    const bodyText = await Promise.resolve(response.text?.()).catch(() => '') ?? '';
    const err = classifySubgraphError(response.status, bodyText, response.headers?.get?.('retry-after') ?? null);
    if (err instanceof RelayReadBlocked) {
      setReadBlock(err, owner);
      throw err;
    }
    throw new Error(`fact lookup failed: HTTP ${response.status}`);
  }
  const json = (await response.json()) as {
    data?: { facts?: Array<SubgraphSearchFact & { owner?: string }> } | null;
    errors?: unknown[];
  };
  if (json.errors && json.errors.length > 0) {
    throw new Error('fact lookup failed: GraphQL error');
  }
  if (!json.data || !Array.isArray(json.data.facts)) {
    throw new Error('fact lookup failed: malformed response');
  }
  let row: (SubgraphSearchFact & { owner?: string }) | null;
  try {
    row = selectFactRow<SubgraphSearchFact & { owner?: string }>(owner, factId, { data: json.data });
  } catch {
    throw new Error('fact lookup failed: unreadable response');
  }
  if (!row) return null;
  return rowsByPayloadId(owner, [row])[0];
}
