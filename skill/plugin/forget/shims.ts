/**
 * What the generated forget files (guard.ts, sweep.ts, submit-outcome.ts) take
 * from their host. In the MCP server these are its own modules; here they are
 * the plugin's (#934).
 */

import { OWN_NOTES_NOTE, REPLACED_NOTE } from './own-notes.js';
import { createRequire } from 'node:module';
import { blobIsPinned } from '../extraction/write-gate.js';
import { pinForgetConfirmation } from '../memory/pin-confirm.js';

export { blobIsPinned } from '../extraction/write-gate.js';
export { computeEntityTrapdoors } from '../extraction/claims-helper.js';
export { ConfirmationStore } from '../memory/pin-confirm.js';
export { liveDecayScore } from '../subgraph/decay-score.js';
export { toPayloadId } from '../subgraph/fact-ids.js';
export type { FactPayload } from '../subgraph/subgraph-store.js';
export type { SubgraphSearchFact } from '../subgraph/subgraph-search.js';

/**
 * MCP's write transport gives up on a long `Retry-After` with a "busy" error
 * (#1021). The plugin's submit code has none, so its errors are never that.
 */
export const busyIn = (_error: unknown): { retryAfterS: number; sent: boolean } | null => null;
export const busyMayHaveArrived = (_error: unknown): boolean => false;

/** A vault read the relay refused. */
export class RelayReadBlocked extends Error {
  constructor(readonly retryAfterS: number | null = null) {
    super('relay reads are blocked');
    this.name = 'RelayReadBlocked';
  }
}

const requireWasm = createRequire(import.meta.url);

/** Core's sensitive-data filter, for the generated pii-check.ts (#1095). */
export function corePiiFilter(text: string): string {
  return (requireWasm('@totalreclaw/core') as typeof import('@totalreclaw/core')).piiFilter(text);
}

type ToolResponse = { content: Array<{ type: string; text: string }> };

const respond = (body: Record<string, unknown>): ToolResponse => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
});

const bare = (hex: string): string => (hex.startsWith('0x') ? hex.slice(2) : hex);

export function factWasPinned(
  fact: { encryptedBlob?: string | null } | null | undefined,
  decryptBlob: (hex: string) => string,
): boolean {
  if (!fact?.encryptedBlob) return false;
  try {
    return blobIsPinned(decryptBlob(bare(fact.encryptedBlob)));
  } catch {
    return false;
  }
}

/** `null` when the forget may proceed, else the tool result: nothing changed. */
export function pinnedForgetResponse(
  fact: { encryptedBlob?: string | null } | null | undefined,
  decryptBlob: (hex: string) => string,
  factId: string,
  confirm: { token?: unknown },
): ToolResponse | null {
  let pinned = false;
  if (fact?.encryptedBlob) {
    try {
      pinned = blobIsPinned(decryptBlob(bare(fact.encryptedBlob)));
    } catch {
      return respond({
        deleted: false,
        fact_id: factId,
        error: 'Could not check whether this memory is pinned. Nothing was deleted.',
      });
    }
  }
  if (!pinned) return null;
  const ask = pinForgetConfirmation(factId, confirm.token);
  return ask ? respond({ deleted: false, fact_id: factId, ...ask }) : null;
}

export function forgetNotFoundResponse(factId: string, why: 'missing' | 'inactive'): ToolResponse {
  return respond({
    deleted: false,
    fact_id: factId,
    not_found: true,
    error: 'Memory not found',
    next_step:
      why === 'inactive'
        ? `Nothing was changed: this memory was already forgotten or replaced. ${REPLACED_NOTE} ${OWN_NOTES_NOTE} Do not save a note about this request.`
        : 'Nothing was deleted. Use an id from a memory_search result. If it was saved in the last few seconds, wait about 20 seconds and retry.',
  });
}
