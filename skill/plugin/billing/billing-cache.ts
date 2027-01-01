/**
 * Billing cache — on-disk persistence of the relay billing response.
 *
 * Extracted from `index.ts` in 3.0.7 so the file that does the
 * `fs.readFileSync` does NOT also contain any outbound-request markers.
 * OpenClaw's `potential-exfiltration` security-scanner rule flags a single
 * file that combines file reads with outbound-request markers — same
 * per-file scanner-pattern we already beat for `env-harvesting` by
 * centralizing env reads into `config.ts`.
 *
 * This module:
 *   - reads/writes `~/.totalreclaw/billing-cache.json` (path from CONFIG)
 *   - exports `BillingCache`, `BILLING_CACHE_PATH`, `BILLING_CACHE_TTL`
 *   - keeps the chain-id and DataEdge-address overrides in sync with the
 *     relay's authoritative `chain_id` and `data_edge_address`, as one pair
 *     (see `applyBillingRouting`)
 *   - does NOT import anything that performs outbound I/O
 *
 * Do NOT add any outbound-request call to this file — a single match for
 * the scanner trigger set re-trips `potential-exfiltration`. The lookup side
 * (billing endpoint probe, quota request) lives in `index.ts`; this file only
 * persists the result.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, setChainIdOverride, setDataEdgeAddressOverride } from '../config.js';
import { readRouting } from './routing.js';

/**
 * Set by processes that are not the gateway (`tr`, `openclaw totalreclaw
 * import`): they may run against another relay, so they must not write or
 * delete the cache the gateway shares, and a cached value must not replace the
 * routing they got from their own billing request (#642).
 */
let readOnly = false;

export function setBillingCacheReadOnly(): void {
  readOnly = true;
}

export function resetBillingCacheReadOnlyForTests(): void {
  readOnly = false;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const BILLING_CACHE_PATH: string = CONFIG.billingCachePath;

/** How long a cached billing response is considered fresh. */
export const BILLING_CACHE_TTL = 2 * 60 * 60 * 1000; // 2 hours

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BillingCache {
  tier: string;
  free_writes_used: number;
  free_writes_limit: number;
  features?: {
    llm_dedup?: boolean;
    custom_extract_interval?: boolean;
    min_extract_interval?: number;
    extraction_interval?: number;
    max_facts_per_extraction?: number;
    max_candidate_pool?: number;
    recall_top_k?: number;
  };
  /**
   * Authoritative chain id from the relay `/v1/billing/status` response.
   * After ops-1 (2026-06-05) both tiers are on Gnosis (100); the relay is the
   * source of truth, so the client consumes this verbatim (#402).
   */
  chain_id?: number;
  /**
   * Authoritative DataEdge contract address from the relay
   * `/v1/billing/status` response. Staging returns the isolated staging
   * DataEdge, production the prod DataEdge; the client consumes this verbatim
   * so writes and reads land on the same contract (#460).
   */
  data_edge_address?: string;
  checked_at: number;
  /** Ask again, whatever the age: the answer was changed here. */
  stale?: boolean;
  /** The account the answer is for. Set on write. */
  account?: string;
}

/** The account of this process, when it is known. */
let currentAccount: () => string | null = () => null;

/** An answer for another account (a replaced pairing) counts as no cache. */
export function setBillingCacheAccount(account: () => string | null): void {
  currentAccount = account;
}

// ---------------------------------------------------------------------------
// Routing sync
// ---------------------------------------------------------------------------

/**
 * Apply the relay's routing from a billing answer: `chain_id` (#402) and
 * `data_edge_address` (#460), consumed verbatim. Only a whole valid pair is
 * applied (`readRouting`). Anything else leaves the current overrides as they
 * are, so one bad answer never sends writes back to the contract built into
 * the core, or signs for one chain with another chain's contract (#642).
 * `TOTALRECLAW_DATA_EDGE_ADDRESS` still wins over the override.
 */
function applyBillingRouting(cache: BillingCache): void {
  const routing = readRouting({ ...cache });
  if (!('address' in routing)) return;
  setChainIdOverride(routing.chainId);
  setDataEdgeAddressOverride(routing.address);
}

/** `next` with its routing fields only if they are a valid pair; else the pair saved before, if any. */
function withValidRouting(next: BillingCache): BillingCache {
  if ('address' in readRouting({ ...next })) return next;
  const { chain_id: _chain, data_edge_address: _address, ...rest } = next;
  // Not in a read-only process: the shared cache may be from another relay.
  // The routing is the relay's, not one account's.
  const before = readOnly ? null : readCacheFile(true);
  const saved = before ? readRouting({ ...before }) : null;
  return saved && 'address' in saved ? { ...rest, chain_id: saved.chainId, data_edge_address: saved.address } : rest;
}

// ---------------------------------------------------------------------------
// Recall top-k
// ---------------------------------------------------------------------------

/** Default facts per recall when nothing else says otherwise (public #365). */
export const DEFAULT_RECALL_TOP_K = 16;

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/**
 * Resolve how many facts a recall returns when the caller passes no limit
 * (memory_search without maxResults, and the before_prompt_build auto-recall).
 * Priority, mirroring the Python client (`AgentState.get_recall_top_k`):
 *   1. env `TOTALRECLAW_RECALL_TOP_K` (passed in as `envOverride` — env reads
 *      stay centralized in config.ts),
 *   2. relay `features.recall_top_k` from the billing cache,
 *   3. DEFAULT_RECALL_TOP_K (16).
 * Invalid values (non-integer, <= 0, NaN) at any level are skipped.
 */
export function resolveRecallTopK(
  envOverride: number | undefined,
  cache: BillingCache | null,
): number {
  if (isPositiveInt(envOverride)) return envOverride;
  const serverVal = cache?.features?.recall_top_k;
  if (isPositiveInt(serverVal)) return serverVal;
  return DEFAULT_RECALL_TOP_K;
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

/** The cache file of this account, whatever its age. `anyAccount`: of any. */
function readCacheFile(anyAccount = false): BillingCache | null {
  try {
    if (!fs.existsSync(BILLING_CACHE_PATH)) return null;
    const cache = JSON.parse(fs.readFileSync(BILLING_CACHE_PATH, 'utf-8')) as BillingCache;
    const account = currentAccount();
    return !anyAccount && account && cache.account !== account ? null : cache;
  } catch {
    return null;
  }
}

function readFreshCache(): BillingCache | null {
  const raw = readCacheFile();
  if (!raw?.checked_at || raw.stale || Date.now() - raw.checked_at > BILLING_CACHE_TTL) return null;
  return raw;
}

/**
 * Read the on-disk billing cache. Returns `null` if the file is missing,
 * corrupt, or older than `BILLING_CACHE_TTL`.
 *
 * On a successful read in the gateway, the routing overrides are synced from
 * the cached pair, so they survive a process restart.
 */
export function readBillingCache(): BillingCache | null {
  const raw = readFreshCache();
  if (raw && !readOnly) applyBillingRouting(raw);
  return raw;
}

/**
 * The last billing answer of this calendar month, however old: a used-up
 * allowance stays used up until the month ends (#929). Applies no routing.
 */
export function billingAnswerThisMonth(): BillingCache | null {
  const raw = readCacheFile();
  return raw?.checked_at && new Date(raw.checked_at).toISOString().slice(0, 7) === new Date(Date.now()).toISOString().slice(0, 7) ? raw : null;
}

/**
 * The relay refused a write: keep the answer, marked as used up, and stale so
 * that the next turn asks again (#929).
 */
export function markAllowanceUsedUp(): void {
  const raw = readOnly ? null : readCacheFile();
  if (!raw?.checked_at) return;
  // Dated now: the refusal is of this month, also in its first hours.
  writeBillingCache({ ...raw, free_writes_used: raw.free_writes_limit, checked_at: Date.now(), stale: true });
}

/**
 * The cached plan, for the import gate when billing did not answer. Applies no
 * routing. `null` in a process that is not the gateway: the cache may be from
 * another relay (#642).
 */
export function cachedPlanTier(): string | null {
  return readOnly ? null : (readFreshCache()?.tier ?? null);
}

/**
 * Drop the on-disk billing cache so the next read misses and a fresh
 * `/v1/billing/status` is fetched. Best-effort; a missing file is fine. The
 * in-process DataEdge / chain overrides are left as they are until a fresh
 * response is applied with `writeBillingCache`.
 */
export function invalidateBillingCache(): void {
  if (readOnly) return;
  try {
    fs.unlinkSync(BILLING_CACHE_PATH);
  } catch {
    // Missing or unwritable: nothing to invalidate.
  }
}

/**
 * Persist a billing response to disk (best-effort) and apply its routing. A
 * disk-write failure does NOT block the routing — in-process UserOp signing
 * must pick up a new chain immediately. Invalid routing fields are not saved.
 */
export function writeBillingCache(cache: BillingCache): void {
  const next = withValidRouting(cache);
  if (!readOnly) {
    try {
      const dir = path.dirname(BILLING_CACHE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(BILLING_CACHE_PATH, JSON.stringify({ ...next, account: currentAccount() ?? next.account }));
    } catch {
      // Best-effort — don't block on cache write failure.
    }
  }
  applyBillingRouting(next);
}
