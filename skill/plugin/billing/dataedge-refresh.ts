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
 *
 * The network call goes through `relay.ts` (the plugin's single outbound
 * site); this file reads no environment and no files.
 */

import { buildRelayHeaders } from './relay-headers.js';
import { relayFetch } from './relay.js';
import { invalidateBillingCache, writeBillingCache, type BillingCache } from './billing-cache.js';

const DATA_EDGE_RE = /^0x[0-9a-fA-F]{40}$/;

export async function refetchDataEdgeAddress(opts: {
  relayUrl: string;
  walletAddress: string;
  authKeyHex?: string;
}): Promise<{ address: string; chainId: number } | null> {
  invalidateBillingCache();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.authKeyHex) headers['Authorization'] = `Bearer ${opts.authKeyHex}`;
    const resp = await relayFetch({
      url: `${opts.relayUrl}/v1/billing/status?wallet_address=${encodeURIComponent(opts.walletAddress)}`,
      method: 'GET',
      headers: buildRelayHeaders(headers),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as Record<string, unknown>;
    const address = data.data_edge_address;
    if (typeof address !== 'string' || !DATA_EDGE_RE.test(address)) return null;
    const cache: BillingCache = {
      tier: (data.tier as string) || 'free',
      free_writes_used: (data.free_writes_used as number) ?? 0,
      free_writes_limit: (data.free_writes_limit as number) ?? 0,
      features: data.features as BillingCache['features'] | undefined,
      chain_id: data.chain_id as number | undefined,
      data_edge_address: address,
      checked_at: Date.now(),
    };
    writeBillingCache(cache);
    // A relay that omits chain_id means Gnosis (same default as syncChainIdFromBilling).
    const chainId = typeof cache.chain_id === 'number' && Number.isFinite(cache.chain_id) ? cache.chain_id : 100;
    return { address, chainId };
  } catch {
    return null;
  }
}
