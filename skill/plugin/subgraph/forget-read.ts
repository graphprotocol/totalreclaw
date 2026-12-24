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

const FIELDS = 'id owner encryptedBlob encryptedEmbedding createdAt timestamp isActive';

async function query(
  authKeyHex: string,
  text: string,
  variables: Record<string, unknown>,
): Promise<Array<VaultRow & { isActive: boolean }>> {
  const response = await relayFetch({
    url: `${getSubgraphConfig().relayUrl}/v1/subgraph`,
    method: 'POST',
    headers: buildRelayHeaders({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authKeyHex}`,
    }),
    body: JSON.stringify({ query: text, variables }),
    signal: AbortSignal.timeout(READ_LIMIT_MS),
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
 * Which of these payload ids the index lists as removed. An id it does not know
 * yet is not one of them. Throws on every failed read.
 */
export async function readInactiveIds(
  owner: string,
  authKeyHex: string,
  payloadIds: string[],
): Promise<Set<string>> {
  const gone = new Set<string>();
  for (let at = 0; at < payloadIds.length; at += 100) {
    const ids = payloadIds.slice(at, at + 100).flatMap((id) => lookupIds(owner, id));
    const facts = await query(
      authKeyHex,
      `query RemovedRows($ids: [ID!]!, $owner: Bytes!, $first: Int!) {
        facts(where: { id_in: $ids, owner: $owner, isActive: false }, first: $first) { id isActive }
      }`,
      { ids, owner: owner.toLowerCase(), first: ids.length },
    );
    for (const fact of facts) if (fact.isActive === false) gone.add(toPayloadId(owner, fact.id));
  }
  return gone;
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
