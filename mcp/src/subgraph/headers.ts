/**
 * Single place that builds request headers for POSTs to the relay's
 * `/v1/subgraph` proxy. The relay routes reads by tier using the
 * `X-Wallet-Address` header and fails open to the Free subgraph when it is
 * absent (p-diogo/totalreclaw-internal#513), so every subgraph request MUST
 * come through here.
 *
 * Only the Smart Account address (public on-chain) is sent as the wallet
 * header, same as the Python client; the auth key stays in `Authorization`.
 */

import { getClientId } from '../client-id.js';

/**
 * Every request to the relay's `/v1/subgraph` and `/v1/bundler` carries the
 * index scheme of this client (keyed search tags, internal#573).
 */
export const INDEX_SCHEME_HEADER = 'X-TotalReclaw-Index-Scheme';
export const INDEX_SCHEME_VALUE = '1';

/** Headers of the bundler and paymaster calls. */
export function buildBundlerHeaders(opts: {
  walletAddress?: string;
  authKeyHex?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-TotalReclaw-Client': getClientId(),
    [INDEX_SCHEME_HEADER]: INDEX_SCHEME_VALUE,
  };
  if (opts.authKeyHex) headers['Authorization'] = `Bearer ${opts.authKeyHex}`;
  if (opts.walletAddress) headers['X-Wallet-Address'] = opts.walletAddress;
  return headers;
}

export function buildSubgraphHeaders(opts: {
  /** Smart Account address the request is for (the owner the query filters on). */
  walletAddress?: string;
  authKeyHex?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-TotalReclaw-Client': getClientId(),
    [INDEX_SCHEME_HEADER]: INDEX_SCHEME_VALUE,
  };
  if (opts.walletAddress) headers['X-Wallet-Address'] = opts.walletAddress;
  if (opts.authKeyHex) headers['Authorization'] = `Bearer ${opts.authKeyHex}`;
  return headers;
}
