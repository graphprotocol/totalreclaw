/**
 * Read-after-write primitive for the MCP server: confirm a fact has reached
 * the state a mutation should leave it in, on the subgraph.
 *
 * Works on DataEdge V1 (bare payload ids) and V2 (`<owner>:<payload id>`): one
 * owner-scoped `id_in` query, and core's `confirmLookupParse` picks the row.
 * A missing row never confirms anything, not even a forget: "no row" means not
 * indexed yet or not on the deployment that answered, so a forget is confirmed
 * only by a row with `isActive == false`. The subgraph indexer typically lags
 * 5-30s behind L1 inclusion on Gnosis production; without this wait, mutation
 * tools (set_scope, retype, pin, unpin, forget) can return success before a
 * follow-up recall sees the new state.
 *
 * Mnemonic isolation: this helper never touches the mnemonic, encryption
 * key, or any decrypted blob.
 */

import type { RelayAuth } from '../relay-login.js';
import { relayFetch } from './refused.js';
import { buildSubgraphHeaders } from './headers.js';
import { confirmLookupParse, confirmLookupQuery, lookupIds } from './fact-ids.js';

const DEFAULT_POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 30000;

export interface ConfirmIndexedResult {
  indexed: boolean;
  attempts: number;
  elapsedMs: number;
  lastError?: string;
}

export interface ConfirmIndexedOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** Direction: `"active"` (default, for pin/retype/set_scope) or `"inactive"` (for forget). */
  expect?: 'active' | 'inactive';
  /** Required: subgraph URL. Caller passes either `${relayUrl}/v1/subgraph` or `TOTALRECLAW_SUBGRAPH_URL`. */
  subgraphUrl: string;
  auth?: RelayAuth;
  /** Smart Account address; sent as X-Wallet-Address so the relay routes the read by tier (#513). */
  walletAddress: string;
  /** Test injection. */
  poster?: (
    url: string,
    body: string,
    headers: Record<string, string>,
  ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
}

export async function confirmIndexed(
  factId: string,
  options: ConfirmIndexedOptions,
): Promise<ConfirmIndexedResult> {
  // Confirm step is observational; the chain write has already succeeded.
  // Return `indexed: false` so callers surface partial=true rather than fail.
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const owner = options.walletAddress;
  let query: string;
  let ids: string[];
  try {
    query = confirmLookupQuery();
    ids = lookupIds(owner, factId);
  } catch (err) {
    return {
      indexed: false,
      attempts: 0,
      elapsedMs: 0,
      lastError: `confirm-indexed unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const headers = buildSubgraphHeaders({
    walletAddress: options.walletAddress,
  });

  const body = JSON.stringify({ query, variables: { ids, owner: owner.toLowerCase() } });

  const poster =
    options.poster ??
    (async (url, b, h) => {
      const r = await relayFetch(url, { method: 'POST', headers: h, body: b }, options.auth);
      return { ok: r.ok, status: r.status, text: () => r.text() };
    });

  const expect = options.expect ?? 'active';
  const start = Date.now();
  let attempts = 0;
  let lastError: string | undefined;

  while (Date.now() - start < timeoutMs) {
    attempts++;
    try {
      const r = await poster(options.subgraphUrl, body, headers);
      if (r.ok) {
        const txt = await r.text();
        try {
          // "missing" resolves neither direction.
          if (confirmLookupParse(owner, factId, txt) === expect) {
            return { indexed: true, attempts, elapsedMs: Date.now() - start };
          }
        } catch (parseErr) {
          lastError = parseErr instanceof Error ? parseErr.message : String(parseErr);
        }
      } else {
        lastError = `HTTP ${r.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining <= 0) break;
    await new Promise((res) => setTimeout(res, Math.min(pollIntervalMs, remaining)));
  }

  return { indexed: false, attempts, elapsedMs: Date.now() - start, lastError };
}
