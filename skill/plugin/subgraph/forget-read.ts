/**
 * The vault reads of a forget (#934). Unlike search, they throw on every
 * failure: an empty answer must never read as "nothing left to remove".
 */

import { getSubgraphConfig } from './subgraph-store.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { relayFetch } from '../billing/relay.js';
import { lookupIds, selectFactRow, toPayloadId } from './fact-ids.js';
import { RelayReadBlocked } from '../forget/shims.js';
import type { VaultRow } from '../forget/sweep.js';

const READ_LIMIT_MS = 30_000;
/** A save waits for this read, and goes on without it. */
const KNOWN_READ_LIMIT_MS = 5_000;

const FIELDS = 'id owner encryptedBlob encryptedEmbedding createdAt timestamp isActive';

async function query(
  authKeyHex: string,
  text: string,
  variables: Record<string, unknown>,
  limitMs = READ_LIMIT_MS,
): Promise<Array<VaultRow & { isActive: boolean }>> {
  const response = await relayFetch({
    url: `${getSubgraphConfig().relayUrl}/v1/subgraph`,
    method: 'POST',
    headers: buildRelayHeaders({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authKeyHex}`,
    }),
    body: JSON.stringify({ query: text, variables }),
    signal: AbortSignal.timeout(limitMs),
  });
  if (response.status === 429 || response.status === 403) {
    const after = Number(response.headers?.get?.('retry-after'));
    throw new RelayReadBlocked(Number.isFinite(after) && after > 0 ? after : null);
  }
  if (!response.ok) throw new Error(`vault read failed: HTTP ${response.status}`);
  const json = await response.json() as {
    data?: { facts?: Array<VaultRow & { isActive: boolean }> };
    error?: unknown;
    errors?: unknown;
  };
  if (json.error || json.errors || !Array.isArray(json.data?.facts)) throw new Error('vault read failed');
  return json.data.facts;
}

/** One page of the account's active rows after `afterId`, ordered by id. */
export function readForgetPage(
  owner: string, authKeyHex: string, afterId: string | null, size: number,
): Promise<VaultRow[]> {
  const after = afterId !== null;
  return query(
    authKeyHex,
    `query ForgetSweepRows($owner: Bytes!, $first: Int!${after ? ', $lastId: String!' : ''}) {
      facts(where: { owner: $owner, isActive: true${after ? ', id_gt: $lastId' : ''} }, first: $first, orderBy: id, orderDirection: asc) { ${FIELDS} }
    }`,
    // The sweep stops at the first page shorter than this.
    { owner: owner.toLowerCase(), first: size, ...(after ? { lastId: afterId } : {}) },
  );
}

/**
 * Which of these payload ids the index knows, and whether each is active.
 * Throws on every failed read.
 */
export async function readKnownIds(
  owner: string,
  authKeyHex: string,
  payloadIds: string[],
): Promise<Map<string, boolean>> {
  const known = new Map<string, boolean>();
  for (let at = 0; at < payloadIds.length; at += 100) {
    const ids = payloadIds.slice(at, at + 100).flatMap((id) => lookupIds(owner, id));
    const facts = await query(
      authKeyHex,
      `query KnownRows($ids: [ID!]!, $owner: Bytes!, $first: Int!) {
        facts(where: { id_in: $ids, owner: $owner }, first: $first) { id isActive }
      }`,
      { ids, owner: owner.toLowerCase(), first: ids.length },
      KNOWN_READ_LIMIT_MS,
    );
    for (const fact of facts) {
      const id = toPayloadId(owner, fact.id);
      // Both id forms can name one fact: the bare row wins.
      if (!known.has(id) || !fact.id.includes(':')) known.set(id, fact.isActive !== false);
    }
  }
  return known;
}

/** The row by payload id, active or not; `null` when the account has none. */
export async function lookupForgetTarget(
  owner: string,
  authKeyHex: string,
  id: string,
): Promise<{ isActive: boolean; encryptedBlob: string } | null> {
  const facts = await query(
    authKeyHex,
    `query ForgetTarget($ids: [ID!]!, $owner: Bytes!) {
      facts(where: { id_in: $ids, owner: $owner }, first: 5) { ${FIELDS} }
    }`,
    { ids: lookupIds(owner, id), owner: owner.toLowerCase() },
  );
  const row = selectFactRow<{ id: string; owner?: string; isActive: boolean; encryptedBlob: string }>(owner, id, { facts });
  if (!row) return null;
  if (typeof row.owner === 'string' && row.owner.toLowerCase() !== owner.toLowerCase()) return null;
  return { isActive: row.isActive, encryptedBlob: row.encryptedBlob };
}
