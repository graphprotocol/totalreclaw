import type { ToolContext } from './types.js';
import { FORGET_TOOL_DESCRIPTION } from '../prompts.js';
import { VALID_MEMORY_SCOPES } from '../v1-types.js';
import { blobIsPinned } from '../claims-helper.js';
import { pinConfirmation, pinConfirmTokenSchema, type PinConfirmInput } from '../pin-confirm.js';

export interface ForgetIntput {
  /** Canonical memory identifier. `fact_id` accepted as a back-compat alias. */
  memory_id?: string;
  fact_id?: string;
  query?: string;
  /**
   * v1 scope hint for query-based forgets. Not yet enforced server-side
   * (the self-hosted recall path doesn't support scope-filtered blind
   * indices). The LLM should still supply it so future versions can
   * restrict deletion to one life-domain — the param is accepted in the
   * schema today to avoid a breaking change later.
   */
  scope?: typeof VALID_MEMORY_SCOPES[number];
}

export interface ForgetOutput {
  deleted_count: number;
  fact_ids: string[];
}

export const forgetToolDefinition = {
  name: 'totalreclaw_forget',
  description: FORGET_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      memory_id: {
        type: 'string',
        description:
          'The ID of a specific memory to forget (from a prior totalreclaw_recall result). Required.',
      },
      fact_id: {
        type: 'string',
        description: 'Back-compat alias for `memory_id`. Prefer `memory_id`.',
      },
      query: {
        type: 'string',
        description:
          'Not supported: forget needs a memory_id from totalreclaw_recall.',
      },
      scope: {
        type: 'string',
        enum: [...VALID_MEMORY_SCOPES],
        description:
          'Not used.',
      },
      confirm_token: pinConfirmTokenSchema,
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
  },
};

/**
 * Self-hosted mode. It does not work today (#951), so a forget is an error and
 * nothing is deleted (spec `complete-forget.md` section 11). The `query` forget
 * that was here removed up to 50 matches without asking; if the mode returns,
 * it must only list them.
 */
export const SELF_HOSTED_FORGET_ERROR =
  'Forget is not available in self-hosted mode: self-hosted mode does not work yet. Nothing was deleted.';

export async function handleForget(
  _ctx: ToolContext,
  _args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ deleted_count: 0, fact_ids: [], error: SELF_HOSTED_FORGET_ERROR }),
    }],
  };
}

/**
 * Managed-mode pre-check for forget. `exists` = an active fact owned by the
 * caller; `missing` = no such fact; `inactive` = already forgotten. A lookup
 * error propagates (the caller reports it and writes nothing).
 */
export async function classifyForgetTarget(
  lookup: () => Promise<{ isActive?: boolean } | null | undefined>,
): Promise<'exists' | 'missing' | 'inactive'> {
  const fact = await lookup();
  if (!fact) return 'missing';
  if (fact.isActive === false) return 'inactive';
  return 'exists';
}

/** Not-found result: deleted_count 0, no tombstone written. */
export function forgetNotFoundResponse(
  factId: string,
  why: 'missing' | 'inactive',
): { content: Array<{ type: string; text: string }> } {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        deleted: false,
        deleted_count: 0,
        fact_id: factId,
        fact_ids: [],
        not_found: true,
        ...(why === 'inactive'
          ? { error: `Memory ${factId} was already forgotten; nothing was changed.` }
          : {
              error: 'Memory not found',
              next_step:
                'Nothing was deleted. Use an id from a totalreclaw_recall result. If it was saved in the last few seconds, wait about 20 seconds and retry (indexing lag).',
            }),
        mode: 'subgraph',
      }),
    }],
  };
}

/** The existence check itself failed: nothing was deleted, no tombstone was written. */
export function forgetLookupFailedResponse(extra: Record<string, unknown> = {}): {
  content: Array<{ type: string; text: string }>;
  isError: true;
} {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        deleted_count: 0,
        fact_ids: [],
        error: "Couldn't check whether that memory exists right now; nothing was deleted. Try again.",
        ...extra,
        mode: 'subgraph',
      }),
    }],
    isError: true,
  };
}

/**
 * Was the fact pinned when forgotten? (PRD-04 DEP-5, Hermes `was_pinned`.)
 *
 * Decrypts the blob the existence lookup already returned (no extra network
 * call). Answers `false` when the blob is missing or cannot be decrypted:
 * the key is then omitted from the result, like Hermes when it has no
 * snapshot. (Forgetting a pinned memory is gated separately, see `pinnedForgetResponse`.)
 */
export function factWasPinned(
  fact: { encryptedBlob?: string | null } | null | undefined,
  decryptBlob: (hexEncryptedBlob: string) => string,
): boolean {
  const blob = fact?.encryptedBlob;
  if (!blob) return false;
  try {
    return blobIsPinned(decryptBlob(blob.startsWith('0x') ? blob.slice(2) : blob));
  } catch {
    return false;
  }
}

/**
 * internal#778: forgetting a pinned memory needs the user's yes. `null` when
 * the forget may proceed (not pinned, or a valid confirm_token from an earlier
 * ask), else the confirmation-required result: nothing is forgotten.
 */
export function pinnedForgetResponse(
  fact: { encryptedBlob?: string | null } | null | undefined,
  decryptBlob: (hexEncryptedBlob: string) => string,
  factId: string,
  confirm: PinConfirmInput,
): { content: Array<{ type: string; text: string }> } | null {
  const blob = fact?.encryptedBlob;
  let pinned = false;
  if (blob) {
    try {
      pinned = blobIsPinned(decryptBlob(blob.startsWith('0x') ? blob.slice(2) : blob));
    } catch {
      // Unreadable pin state: fail closed, like Hermes (nothing is forgotten).
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            deleted_count: 0,
            fact_ids: [],
            fact_id: factId,
            error: 'Could not check whether this memory is pinned. Nothing was deleted.',
            mode: 'subgraph',
          }),
        }],
      };
    }
  }
  if (!pinned) return null;
  const ask = pinConfirmation('forget', factId, confirm);
  if (!ask) return null;
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ deleted_count: 0, fact_ids: [], fact_id: factId, ...ask, mode: 'subgraph' }),
    }],
  };
}
