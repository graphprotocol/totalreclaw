/**
 * `totalreclaw_set_scope` — set or change the v1 scope of an existing memory.
 *
 * Uses the same supersede pattern as `retype` and `pin`: rebuild the inner
 * claim with the scope override, tombstone the old fact id, write the new
 * one with `superseded_by` linking back.
 *
 * Spec: `docs/specs/totalreclaw/memory-taxonomy-v1.md` §3-new-MCP-tools.
 */

import { ownPayloadIdOrRefusal } from '../subgraph/fact-ids.js';
import {
  VALID_MEMORY_SCOPES,
  type MemoryScope,
} from '../v1-types.js';
import type { ToolContext } from './types.js';
import { resolveMemoryId } from './helpers.js';
import { pinConfirmTokenSchema, type PinConfirmInput } from '../pin-confirm.js';
import {
  carriedFields,
  executeMetadataOp,
  type MetadataOpDeps,
  type MetadataOpResult,
} from './retype.js';

const SET_SCOPE_DESCRIPTION =
  'Re-file a memory under a scope (work|personal|health|family|creative|finance|misc|unspecified).\n' +
  '\nINVOKE WHEN USER SAYS:\n' +
  '- "file that under work/health" / "categorize as finance"\n' +
  '- "put that in my work/personal memories"\n' +
  '- "that\'s a work thing" / "that\'s for personal, not work"\n' +
  '\nDOES: new claim with the scope, superseded_by link, original tombstoned. Idempotent. Needs memory_id from recall.\n' +
  '\nWHEN NOT TO USE: memory wrong → remember replaces=<old id>; type wrong → retype';

export const setScopeToolDefinition = {
  name: 'totalreclaw_set_scope',
  description: SET_SCOPE_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      memory_id: {
        type: 'string',
        description: 'The ID of the memory to retag (from a prior totalreclaw_recall result).',
      },
      fact_id: {
        type: 'string',
        description: 'Back-compat alias for `memory_id`. Prefer `memory_id`.',
      },
      scope: {
        type: 'string',
        enum: [...VALID_MEMORY_SCOPES],
        description:
          'New scope value. One of: work, personal, health, family, creative, finance, misc, unspecified.',
      },
      confirm_token: pinConfirmTokenSchema,
    },
    // `memory_id` accepts a `fact_id` alias, so only `scope` is strictly
    // required here; the handler validates the id presence.
    required: ['scope'],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
};

interface ValidatedArgs {
  ok: boolean;
  memoryId: string;
  scope: MemoryScope;
  error: string;
}

export function validateSetScopeArgs(args: unknown): ValidatedArgs {
  if (!args || typeof args !== 'object') {
    return {
      ok: false,
      memoryId: '',
      scope: 'unspecified',
      error: 'Invalid input: memory_id and scope are required',
    };
  }
  const record = args as Record<string, unknown>;
  // Canonical `memory_id`, `fact_id` accepted as alias (see tools/helpers.ts).
  const resolved = resolveMemoryId(record);
  if (!resolved.ok) {
    return { ok: false, memoryId: '', scope: 'unspecified', error: resolved.error };
  }
  const memoryId = resolved.memoryId;
  const scope = record.scope;
  if (typeof scope !== 'string' || !(VALID_MEMORY_SCOPES as readonly string[]).includes(scope)) {
    return {
      ok: false,
      memoryId: memoryId.trim(),
      scope: 'unspecified',
      error: `Invalid input: scope must be one of ${VALID_MEMORY_SCOPES.join(', ')}`,
    };
  }
  return {
    ok: true,
    memoryId: memoryId.trim(),
    scope: scope as MemoryScope,
    error: '',
  };
}

export async function executeSetScope(
  inputMemoryId: string,
  newScope: MemoryScope,
  deps: MetadataOpDeps,
  confirm?: PinConfirmInput,
): Promise<MetadataOpResult> {
  const own = ownPayloadIdOrRefusal(deps.owner, inputMemoryId);
  if (own.error) return { success: false, memory_id: inputMemoryId, error: own.error };
  const memoryId = own.id;
  return executeMetadataOp<MemoryScope>(
    memoryId,
    deps,
    (e) => e.scope ?? 'unspecified',
    (cur, next) => cur === next,
    (e, next) => ({
      text: e.text,
      type: e.type,
      source: e.source,
      scope: next,
      volatility: e.volatility,
      reasoning: e.reasoning,
      importance: e.importance,
      confidence: e.confidence,
      createdAt: e.createdAt,
      supersededBy: memoryId,
      ...carriedFields(e),
    }),
    newScope,
    'set_scope',
    confirm,
  );
}

export async function handleSetScope(
  _ctx: ToolContext,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const validation = validateSetScopeArgs(args);
  if (!validation.ok) {
    return errorResponse(validation.error);
  }
  return errorResponse(
    'Set-scope is only supported with the managed service. Self-hosted mode does not yet implement v1 supersession.',
  );
}

export async function handleSetScopeWithDeps(
  args: unknown,
  deps: MetadataOpDeps,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const validation = validateSetScopeArgs(args);
  if (!validation.ok) return errorResponse(validation.error);
  const result = await executeSetScope(validation.memoryId, validation.scope, deps, {
    token: (args as Record<string, unknown>).confirm_token,
  });
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

function errorResponse(error: string): { content: Array<{ type: string; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }] };
}
