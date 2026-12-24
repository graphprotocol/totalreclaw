/**
 * Re-read the DataEdge address after a sponsorship rejection (internal#871).
 *
 * The server reads `data_edge_address` from `/v1/billing/status` once, at
 * startup. After the relay switches DataEdge (V1 to V2), a running server
 * keeps the old address and every write fails: the relay's sponsor policy
 * rejects a call to a retired DataEdge before anything is sent, with the
 * JSON-RPC error `data.reason == "sponsorship_call_not_allowed"` (relay
 * `src/routes/proxy.ts`).
 *
 * On that error, and only on that error:
 *   - `TOTALRECLAW_DATA_EDGE_ADDRESS` is set: no re-fetch. The error comes back
 *     with a hint that the override may name a retired DataEdge.
 *   - otherwise `/v1/billing/status` is fetched once, uncached, at most once per
 *     60 s per process. Its `data_edge_address` is applied to the state every
 *     later write uses. When it differs from the address the write used, the
 *     same payloads (same fact ids) go to the new target, once. When it is the
 *     same, or the re-fetch fails, the original error is returned.
 *
 * The DataEdge address is only the call target of the UserOp: it is not in the
 * protobuf payload. Keys, signing, the paymaster call order and the payload are
 * untouched.
 */

import type { FetchedChainConfig } from './chain-config.js';

export const DATA_EDGE_REFETCH_MIN_INTERVAL_MS = 60_000;

const STABLE_MESSAGE = 'UserOperation not sponsored: only execute/executeBatch calls with value 0 to the TotalReclaw DataEdge';

/**
 * True when the error, or anything in its cause chain, is the relay's
 * `sponsorship_call_not_allowed` rejection. The reason travels as JSON-RPC
 * `error.data.reason`; the message text is the fallback for a wrapper that
 * drops `data`.
 */
export function isSponsorshipCallNotAllowed(error: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 8 && !seen.has(cur); depth++) {
    seen.add(cur);
    // `answer`: the body behind a busy answer (subgraph/relay-busy.ts).
    const rec = cur as { data?: unknown; message?: unknown; details?: unknown; shortMessage?: unknown; answer?: unknown; cause?: unknown };
    const data = rec.data;
    if (data && typeof data === 'object' && (data as { reason?: unknown }).reason === 'sponsorship_call_not_allowed') {
      return true;
    }
    for (const t of [rec.message, rec.details, rec.shortMessage, rec.answer]) {
      if (typeof t === 'string' && (t.includes('sponsorship_call_not_allowed') || t.includes(STABLE_MESSAGE))) {
        return true;
      }
    }
    cur = rec.cause;
  }
  return false;
}

/** The refetch limiter: one per process, shared by every write. */
export interface RefreshLimiter {
  /** When the last re-fetch started (ms), or null. */
  lastAt: number | null;
  /** The re-fetch in flight, shared by concurrent writes. */
  inflight: Promise<FetchedChainConfig> | null;
}

const processLimiter: RefreshLimiter = { lastAt: null, inflight: null };

/** Test hook: forget earlier re-fetches. */
export function resetDataEdgeRefreshLimiter(limiter: RefreshLimiter = processLimiter): void {
  limiter.lastAt = null;
  limiter.inflight = null;
}

export interface DataEdgeRefreshOptions<C extends { dataEdgeAddress?: string }, R> {
  /** The state every write reads its DataEdge from. Updated in place on a change. */
  state: { dataEdgeAddress?: string; chainId?: number };
  /** Builds the write config from the state (resolves chain and DataEdge first). */
  buildConfig: () => Promise<C>;
  /** Sends the write. Called with the same payloads on a retry. */
  submit: (config: C) => Promise<R>;
  /** One uncached `/v1/billing/status` fetch, no retries. */
  refetch: () => Promise<FetchedChainConfig>;
  /** `process.env.TOTALRECLAW_DATA_EDGE_ADDRESS`. */
  envOverride: () => string | undefined;
  log?: (line: string) => void;
  now?: () => number;
  limiter?: RefreshLimiter;
  /**
   * True once the write was sent. Then there is no second try: the rows are
   * marked as sent, and a forget could no longer stop it.
   */
  sent: () => boolean;
}

const sameAddress = (a: string | undefined, b: string | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

function withOverrideHint(error: unknown, override: string): Error {
  const base = error instanceof Error
    ? ((error as { shortMessage?: unknown }).shortMessage as string | undefined) || error.message
    : String(error);
  const firstLine = (base.split('\n')[0] ?? '').trim() || 'The relay did not sponsor this write';
  const wrapped = new Error(
    `${firstLine} TOTALRECLAW_DATA_EDGE_ADDRESS is set (${override}) and may name a retired DataEdge; ` +
      'unset it to follow the relay, or change it to the relay\'s current address. Nothing was stored.',
    { cause: error },
  );
  const data = (error as { data?: unknown } | null)?.data;
  if (data !== undefined) (wrapped as { data?: unknown }).data = data;
  return wrapped;
}

/**
 * Run one write; on `sponsorship_call_not_allowed` try once on the relay's
 * current DataEdge (see the file comment). Any other error, and the retry's own
 * error, propagate unchanged.
 */
export async function submitWithDataEdgeRefresh<C extends { dataEdgeAddress?: string }, R>(
  opts: DataEdgeRefreshOptions<C, R>,
): Promise<R> {
  const log = opts.log ?? ((line: string) => console.error(line));
  const now = opts.now ?? Date.now;
  const limiter = opts.limiter ?? processLimiter;

  const config = await opts.buildConfig();
  try {
    return await opts.submit(config);
  } catch (err) {
    if (!isSponsorshipCallNotAllowed(err)) throw err;

    const override = opts.envOverride();
    if (override) throw withOverrideHint(err, override);

    const used = config.dataEdgeAddress;

    // Another write already moved the state to a new address: use it, no fetch.
    let target: string | undefined;
    if (opts.state.dataEdgeAddress && !sameAddress(opts.state.dataEdgeAddress, used)) {
      target = opts.state.dataEdgeAddress;
    } else {
      let fetched: FetchedChainConfig | null = null;
      if (limiter.inflight) {
        fetched = await limiter.inflight.catch(() => null);
      } else if (limiter.lastAt === null || now() - limiter.lastAt >= DATA_EDGE_REFETCH_MIN_INTERVAL_MS) {
        limiter.lastAt = now();
        const p = opts.refetch();
        limiter.inflight = p;
        try {
          fetched = await p;
        } catch {
          fetched = null;
        } finally {
          limiter.inflight = null;
        }
      }
      // Re-fetch refused (limit), failed, silent or unchanged: the original error.
      if (!fetched || !fetched.billingResolved || !fetched.dataEdgeAddress) throw err;
      if (sameAddress(fetched.dataEdgeAddress, used)) throw err;
      // Only the address is applied: a changed chain is not followed (no retry).
      if (typeof opts.state.chainId === 'number' && fetched.chainId !== opts.state.chainId) {
        log(`TotalReclaw: the relay's chain changed (old=${opts.state.chainId}, new=${fetched.chainId}); not retrying the write, restart to follow it.`);
        throw err;
      }
      target = fetched.dataEdgeAddress;
      // Concurrent writes share one re-fetch; the first one to resume applies and logs it.
      if (!sameAddress(opts.state.dataEdgeAddress, target)) {
        opts.state.dataEdgeAddress = target;
        const next = opts.sent() ? '' : '; retrying the write once on the new address';
        log(`TotalReclaw: the relay's DataEdge changed (old=${used ?? 'unknown'}, new=${target})${next}.`);
      }
    }

    // The state has the new address for later writes; this one is not tried again.
    if (opts.sent()) throw err;

    // Same payloads, same ids, new target. One retry; its error is the answer.
    const retryConfig = await opts.buildConfig();
    return opts.submit(retryConfig);
  }
}
