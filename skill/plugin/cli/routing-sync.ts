/**
 * Write routing for the standalone CLI (#642).
 *
 * The gateway plugin learns `data_edge_address` and `chain_id` from the relay's
 * billing answer. The CLI is a separate process, so it asks for them itself, on
 * every run. It never reads or writes the billing cache: the cache does not
 * record which relay it came from, so a warm one could name another
 * environment's contract.
 *
 * Fail closed: without `TOTALRECLAW_DATA_EDGE_ADDRESS`, anything but a 200 with
 * a well-formed address throws. A write never falls through to the address
 * built into the WASM core.
 */

import { CONFIG } from '../config.js';
import { syncChainIdFromBilling, syncDataEdgeAddressFromBilling } from '../billing/billing-cache.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { relayFetch } from '../billing/relay.js';

const DATA_EDGE_RE = /^0x[0-9a-fA-F]{40}$/;

export async function syncRoutingFromBilling(opts: {
  relayUrl: string;
  walletAddress: string;
  authKeyHex: string;
  warn(message: string): void;
}): Promise<void> {
  let problem: string;
  try {
    const resp = await relayFetch({
      url: `${opts.relayUrl}/v1/billing/status?wallet_address=${encodeURIComponent(opts.walletAddress)}`,
      headers: buildRelayHeaders({ Accept: 'application/json', Authorization: `Bearer ${opts.authKeyHex}` }),
    });
    if (resp.ok) {
      const data = (await resp.json()) as { chain_id?: number; data_edge_address?: unknown };
      const address = data.data_edge_address;
      if (typeof address === 'string' && DATA_EDGE_RE.test(address)) {
        syncChainIdFromBilling(data.chain_id);
        syncDataEdgeAddressFromBilling(address);
        return;
      }
      problem = 'the billing answer has no valid data_edge_address';
    } else {
      problem = `billing status returned HTTP ${resp.status}`;
    }
  } catch (err) {
    problem = `billing status failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  // The operator's override decides the contract on its own (getSubgraphConfig).
  if (CONFIG.dataEdgeAddress) {
    opts.warn(`warning: ${problem}. Using TOTALRECLAW_DATA_EDGE_ADDRESS.`);
    return;
  }
  throw new Error(
    `Cannot tell which DataEdge contract to use: ${problem}. Nothing was written. ` +
      'Try again, or set TOTALRECLAW_DATA_EDGE_ADDRESS to the contract of your relay.',
  );
}
