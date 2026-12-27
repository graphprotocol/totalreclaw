/**
 * Read-after-write primitive — confirm a fact id has been indexed by the
 * subgraph after an on-chain mutation (retype / set_scope / pin / unpin /
 * forget).
 *
 * Wraps the owner-scoped lookup exported by `@totalreclaw/core`
 * (`confirmLookupQuery`, `confirmLookupParse`, `lookupIds`; see `fact-ids.ts`)
 * in a host-side polling loop. Subgraph indexer lag on Gnosis production runs 5-30s; this
 * helper polls every `pollIntervalMs` (default 1000ms) up to `timeoutMs`
 * (default 30000ms).
 *
 * Why this exists
 * ---------------
 * Pre-fix, mutation tools returned `{success: true}` based on the bundler
 * ack alone. A user who immediately ran `totalreclaw_export` would see the
 * pre-mutation state, because the subgraph indexer hadn't yet observed the
 * L1 inclusion. Confusing UX, root cause of rc.18 finding #117.
 *
 * Post-fix, mutation tools call `confirmIndexed(newFactId, { owner })` after submitting
 * the batched UserOp; on success they return normally, on timeout they
 * return `{success: true, partial: true, ...}` with the chain write
 * acknowledged but the indexer-level confirmation withheld.
 *
 * Mnemonic isolation: this helper never touches the mnemonic, encryption
 * key, or any decrypted blob. Only reads the public {id, isActive,
 * blockNumber} of a fact.
 */

import { getSubgraphConfig } from './subgraph-store.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { noteRelayResponse } from '../billing/too-old.js';
import { confirmLookupParse, confirmLookupQuery, lookupIds } from './fact-ids.js';

// Default poll cadence + budget (same values as core's confirm defaults).
const DEFAULT_POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 30000;

/** Result of a confirm-indexed poll loop. */
export interface ConfirmIndexedResult {
  /** True if the fact was found and `isActive == true` before the timeout. */
  indexed: boolean;
  /** Number of poll attempts before resolution (or timeout). */
  attempts: number;
  /** Total wall-clock ms spent polling. */
  elapsedMs: number;
  /** Last error message from the GraphQL adapter, if any. */
  lastError?: string;
}

export interface ConfirmIndexedOptions {
  /**
   * Smart Account that owns the fact (the UserOp sender). Required: the query
   * is owner-scoped and finds the fact on V1 (bare id) and V2 (`<owner>:<id>`).
   */
  owner?: string;
  /** Override the default 1s poll interval. */
  pollIntervalMs?: number;
  /** Override the default 30s total timeout. */
  timeoutMs?: number;
  /** Override `${relayUrl}/v1/subgraph` (test injection point). */
  subgraphUrl?: string;
  /** Override the auth-key-hex header (defaults to none). */
  authKeyHex?: string;
  /**
   * Direction of the read-after-write check.
   *   - `"active"` (default) — wait until fact is found AND `isActive == true`.
   *     Use after pin/unpin/retype/set_scope (we're confirming the *new* fact
   *     id has appeared).
   *   - `"inactive"` — wait until the fact's row is there with `isActive ==
   *     false`. Use after `forget`. A MISSING row never confirms a forget
   *     (not indexed yet, or the wrong deployment answered).
   */
  expect?: 'active' | 'inactive';
  /**
   * Test injection — caller-provided `fetch`-compatible POST. Defaults to
   * the global `fetch`. Letting tests stub this out avoids a network mock
   * dependency.
   */
  poster?: (url: string, body: string, headers: Record<string, string>) => Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
  }>;
}

/**
 * Poll the subgraph until the new fact id is indexed-and-active, or the
 * timeout elapses. Returns a result object describing the outcome — never
 * throws on indexer-level transient errors; the caller decides whether to
 * surface a `partial: true` flag based on `result.indexed`.
 *
 * The host's submitBatch already returned a tx hash before this is called,
 * so on `indexed: false` the on-chain write is still acknowledged — just not
 * yet visible in the read API.
 */
export async function confirmIndexed(
  factId: string,
  options: ConfirmIndexedOptions = {},
): Promise<ConfirmIndexedResult> {
  // The chain write has already succeeded when this runs; the confirm step is
  // observational. Anything that stops us from polling returns
  // `indexed: false` so callers surface `partial: true` instead of failing.
  const owner = options.owner;
  let query: string;
  let ids: string[];
  try {
    if (!owner) throw new Error('owner is required');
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
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const subgraphUrl =
    options.subgraphUrl ?? `${getSubgraphConfig().relayUrl}/v1/subgraph`;

  const overrides: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (options.authKeyHex) overrides['Authorization'] = `Bearer ${options.authKeyHex}`;
  const headers = buildRelayHeaders(overrides);

  const body = JSON.stringify({ query, variables: { ids, owner: owner!.toLowerCase() } });

  const poster =
    options.poster ??
    (async (url, b, h) => {
      const r = await fetch(url, { method: 'POST', headers: h, body: b, signal: AbortSignal.timeout(12_000) });
      await noteRelayResponse(r, url);
      return { ok: r.ok, status: r.status, text: () => r.text() };
    });

  const expect = options.expect ?? 'active';
  const start = Date.now();
  let attempts = 0;
  let lastError: string | undefined;

  while (Date.now() - start < timeoutMs) {
    attempts++;
    try {
      const r = await poster(subgraphUrl, body, headers);
      if (r.ok) {
        const txt = await r.text();
        try {
          // `missing` never resolves either direction: a fact the subgraph
          // does not return is not a confirmed delete and not a confirmed write.
          const state = confirmLookupParse(owner!, factId, txt);
          if (state === expect) {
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
    // Sleep before the next attempt — but only if there's still budget.
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining <= 0) break;
    await new Promise((res) => setTimeout(res, Math.min(pollIntervalMs, remaining)));
  }

  return {
    indexed: false,
    attempts,
    elapsedMs: Date.now() - start,
    lastError,
  };
}
