/**
 * Re-read the relay's DataEdge address after a sponsorship rejection (internal#871).
 *
 * After a DataEdge switch the plugin keeps the old address until its 2-hour
 * billing cache expires, and the relay rejects such a write at the sponsor
 * stage (JSON-RPC `data.reason == "sponsorship_call_not_allowed"`), before
 * anything is sent. `refetchDataEdgeAddress` drops the cache, asks
 * `/v1/billing/status` once, applies the answer (billing cache + runtime
 * override, exactly like a normal billing refresh) and returns the new
 * `data_edge_address` with the relay's `chain_id`, or `null` when the answer is unusable.
 * An answer for another chain is returned but not applied or stored.
 *
 * The network call goes through `relay.ts` (the plugin's single outbound
 * site); this file reads no environment and no files.
 */

import { fetchBillingStatus, readRouting } from './routing.js';
import { invalidateBillingCache, writeBillingCache, type BillingCache } from './billing-cache.js';

export async function refetchDataEdgeAddress(opts: {
  relayUrl: string;
  walletAddress: string;
  authKeyHex?: string;
  /** The chain the rejected write was built for. */
  expectedChainId: number;
}): Promise<{ address: string; chainId: number } | null> {
  invalidateBillingCache();
  const status = await fetchBillingStatus(opts);
  if (!('body' in status)) return null;
  const routing = readRouting(status.body);
  if (!('address' in routing)) return null;
  // Another chain is another deployment: report it, but never store it.
  if (routing.chainId !== opts.expectedChainId) return routing;
  const data = status.body;
  const cache: BillingCache = {
    tier: (data.tier as string) || 'free',
    free_writes_used: (data.free_writes_used as number) ?? 0,
    free_writes_limit: (data.free_writes_limit as number) ?? 0,
    features: data.features as BillingCache['features'] | undefined,
    chain_id: routing.chainId,
    data_edge_address: routing.address,
    checked_at: Date.now(),
  };
  writeBillingCache(cache);
  return routing;
}
