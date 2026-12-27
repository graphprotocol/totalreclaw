/**
 * Write routing: which DataEdge contract and chain a write goes to (#642).
 *
 * One place checks the billing answer and the operator override, for the
 * standalone CLI, `openclaw totalreclaw import` and the re-read after a
 * sponsorship rejection. Nothing here reads or writes the billing cache.
 */

import { CONFIG, setChainIdOverride, setDataEdgeAddressOverride } from '../config.js';
import { buildRelayHeaders } from './relay-headers.js';
import { relayFetch } from './relay.js';

/** Chains the plugin has a public RPC for. */
export const SUPPORTED_CHAIN_IDS: readonly number[] = [100, 84532];

export const BILLING_TIMEOUT_MS = 5_000;

export function isDataEdgeAddress(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/.test(value);
}

export function isSupportedChainId(value: unknown): value is number {
  return typeof value === 'number' && SUPPORTED_CHAIN_IDS.includes(value);
}

export type BillingStatus = { body: Record<string, unknown> } | { problem: string };

/** One `/v1/billing/status` request. Never throws. */
export async function fetchBillingStatus(opts: {
  relayUrl: string;
  walletAddress: string;
  authKeyHex?: string;
}): Promise<BillingStatus> {
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts.authKeyHex) headers['Authorization'] = `Bearer ${opts.authKeyHex}`;
    const resp = await relayFetch({
      url: `${opts.relayUrl}/v1/billing/status?wallet_address=${encodeURIComponent(opts.walletAddress)}`,
      method: 'GET',
      headers: buildRelayHeaders(headers),
      signal: AbortSignal.timeout(BILLING_TIMEOUT_MS),
    });
    if (!resp.ok) return { problem: `billing status returned HTTP ${resp.status}` };
    const body: unknown = await resp.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return { problem: 'the billing answer is not an object' };
    }
    return { body: body as Record<string, unknown> };
  } catch (err) {
    return { problem: `billing status failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The address and chain of a billing answer, or why it cannot route a write. */
export function readRouting(
  body: Record<string, unknown>,
): { address: string; chainId: number } | { problem: string } {
  const address = body.data_edge_address;
  if (!isDataEdgeAddress(address)) return { problem: 'the billing answer has no valid data_edge_address' };
  if (!isSupportedChainId(body.chain_id)) return { problem: 'the billing answer has no supported chain_id' };
  return { address, chainId: body.chain_id };
}

/**
 * Set the runtime contract and chain for the writes of this process, or throw.
 * A write never falls through to the address built into the WASM core.
 *
 * With `TOTALRECLAW_DATA_EDGE_ADDRESS` set, that address wins. A valid
 * `chain_id` from billing still applies; without one the default chain is used
 * with a warning. A `chain_id` the plugin cannot sign for is refused.
 */
export function applyWriteRouting(status: BillingStatus, warn: (message: string) => void): void {
  const override = CONFIG.dataEdgeAddress;
  if (override && !isDataEdgeAddress(override)) {
    throw new Error('TOTALRECLAW_DATA_EDGE_ADDRESS is not a contract address. Nothing was written.');
  }

  let problem: string;
  if ('body' in status) {
    const routing = readRouting(status.body);
    if ('address' in routing) {
      setChainIdOverride(routing.chainId);
      setDataEdgeAddressOverride(routing.address);
      return;
    }
    problem = routing.problem;
    const chainId = status.body.chain_id;
    if (override && chainId !== undefined) {
      if (!isSupportedChainId(chainId)) {
        throw new Error(`The relay reports a chain_id this plugin cannot write to. Nothing was written.`);
      }
      setChainIdOverride(chainId);
      return;
    }
  } else {
    problem = status.problem;
  }

  if (override) {
    warn(`warning: ${problem}. Using TOTALRECLAW_DATA_EDGE_ADDRESS on chain ${CONFIG.chainId}.`);
    return;
  }
  throw new Error(
    `Cannot tell which DataEdge contract to use: ${problem}. Nothing was written. ` +
      'Try again, or set TOTALRECLAW_DATA_EDGE_ADDRESS to the contract of your relay.',
  );
}

/**
 * The plan and write routing for `openclaw totalreclaw import`, from one
 * billing answer. `routingProblem` set means the import must not write.
 * `tier` is null when billing did not answer.
 */
export async function importRoutingPlan(opts: {
  relayUrl: string;
  walletAddress: string;
  authKeyHex?: string;
  warn: (message: string) => void;
}): Promise<{ tier: string | null; limit?: number; used?: number; routingProblem?: string }> {
  const status: BillingStatus = opts.walletAddress
    ? await fetchBillingStatus(opts)
    : { problem: 'this account is not paired' };
  const tier = 'body' in status && typeof status.body.tier === 'string' ? status.body.tier : null;
  // The monthly limit of the same answer, for the import of our own files.
  const count = (field: string): number | undefined => {
    const value = 'body' in status ? (status.body as Record<string, unknown>)[field] : undefined;
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  const quota = { limit: count('free_writes_limit'), used: count('free_writes_used') };
  try {
    applyWriteRouting(status, opts.warn);
    return { tier, ...quota };
  } catch (err) {
    return { tier, ...quota, routingProblem: err instanceof Error ? err.message : String(err) };
  }
}
