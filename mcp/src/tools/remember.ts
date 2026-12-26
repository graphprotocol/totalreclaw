import { SENSITIVE_PARAM_SCHEMA } from '../sensitive-schema.js';
import { REMEMBER_TOOL_DESCRIPTION } from '../prompts.js';
import { VALID_MEMORY_TYPES } from '../memory-types.js';
import {
  VALID_MEMORY_TYPES_V1,
  VALID_MEMORY_SCOPES,
  type MemoryTypeV1,
  type MemoryScope,
  LEGACY_TYPE_TO_V1,
  isValidMemoryTypeV1,
  isValidMemoryScope,
} from '../v1-types.js';

// Union of legacy v0 types + v1 types. The tool accepts both so host agents
// migrating from older MCP versions keep working; the managed-service write
// path normalizes to v1 via LEGACY_TYPE_TO_V1 before encrypting.
const ACCEPTED_TYPE_ENUM = Array.from(
  new Set<string>([...VALID_MEMORY_TYPES, ...VALID_MEMORY_TYPES_V1]),
);

export const rememberToolDefinition = {
  name: 'totalreclaw_remember',
  description: REMEMBER_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      fact: {
        type: 'string',
        description: 'A single fact to remember (atomic, concise). Use this OR the facts array.',
      },
      facts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'The atomic fact text',
            },
            importance: {
              type: 'number',
              minimum: 1,
              maximum: 10,
              description: 'Importance score 1-10',
            },
            type: {
              type: 'string',
              enum: ACCEPTED_TYPE_ENUM,
              description:
                'Memory taxonomy v1 type. One of: claim, preference, directive, commitment, episode, summary. ' +
                'Boundary tests: claim = assertive state-of-world ("lives in Lisbon", "chose PostgreSQL"). ' +
                'preference = expressive taste ("likes dark mode", "prefers coffee over tea"). ' +
                'directive = imperative rule the user wants enforced ("always check d.get(errors)", "never rm -rf the state dir without stopping gateway"). ' +
                'commitment = future intent ("will ship v2 Friday", "planning to migrate to Postgres"). ' +
                'episode = notable past event ("deployed v1.0 on March 15", "had surgery last summer"). ' +
                'summary = session synthesis (only for debrief pipelines). ' +
                'Legacy v0 types (fact, context, decision, rule, goal, episodic) are still accepted and auto-mapped.',
            },
            scope: {
              type: 'string',
              enum: [...VALID_MEMORY_SCOPES],
              description:
                'Life-domain scope. One of: work, personal, health, family, creative, finance, misc, unspecified. ' +
                'Optional — defaults to "unspecified".',
            },
            reasoning: {
              type: 'string',
              description:
                'Optional "why" clause for decision-style claims. Populate when the user expresses a decision with rationale: text="Chose PostgreSQL for the analytics store", reasoning="data is relational and needs ACID guarantees".',
            },
            force: {
              type: 'boolean',
              description: 'Keep both facts. Use only to send again the one fact that was just refused as possible_duplicate, when it is a separate fact from the memory named there. Never set it on a first try.',
            },
            replaces: {
              type: 'string',
              description: 'Id of a stored memory this one updates (from a possible_duplicate result or a totalreclaw_recall result). The new text is stored and the old memory is replaced. If the old memory is pinned, the result is confirmation_required with a confirm_token: ask the user, then call again with the same arguments and that confirm_token. In managed mode the new memory is pinned too. Tell the user what you replaced.',
            },
          },
          required: ['text'],
        },
        description: 'Array of facts to store in a single call (preferred for multiple facts)',
      },
      importance: {
        type: 'number',
        minimum: 1,
        maximum: 10,
        default: 5,
        description: 'Importance score 1-10 (only for single-fact mode)',
      },
      scope: {
        type: 'string',
        enum: [...VALID_MEMORY_SCOPES],
        description:
          'Life-domain scope (single-fact mode). One of: work, personal, health, family, creative, finance, misc, unspecified.',
      },
      reasoning: {
        type: 'string',
        description:
          'Optional "why" clause for decision-style claims (single-fact mode). See facts[].reasoning.',
      },
      force: {
        type: 'boolean',
        description: 'Keep both facts. Use only to send again the one fact that was just refused as possible_duplicate, when it is a separate fact from the memory named there. Never set it on a first try.',
      },
      replaces: {
        type: 'string',
        description: 'Id of a stored memory this one updates (from a possible_duplicate result or a totalreclaw_recall result). The new text is stored and the old memory is replaced. If the old memory is pinned, the result is confirmation_required with a confirm_token: ask the user, then call again with the same arguments and that confirm_token. In managed mode the new memory is pinned too. Tell the user what you replaced.',
      },
      ...SENSITIVE_PARAM_SCHEMA,
      metadata: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ACCEPTED_TYPE_ENUM,
          },
          scope: {
            type: 'string',
            enum: [...VALID_MEMORY_SCOPES],
          },
          reasoning: { type: 'string' },
          expires_at: {
            type: 'string',
            description: 'ISO timestamp for time-limited facts',
          },
        },
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
};

/**
 * Normalize any accepted `type` value (v1 or legacy v0) to the v1 enum.
 *
 * Returns `'claim'` when the input is missing, unknown, or is a plain string.
 * The MCP host agent typically doesn't know whether it's on a v1 or v0 vault,
 * so we accept both and normalize here — the inner encrypted blob is always
 * written as v1 on the managed service path.
 */
export function normalizeTypeToV1(raw: unknown): MemoryTypeV1 {
  if (typeof raw !== 'string') return 'claim';
  const trimmed = raw.trim().toLowerCase();
  if (isValidMemoryTypeV1(trimmed)) return trimmed;
  if (trimmed in LEGACY_TYPE_TO_V1) return LEGACY_TYPE_TO_V1[trimmed];
  return 'claim';
}

/** Narrow an unknown arg into a {@link MemoryScope} (defaulting to unspecified). */
export function normalizeScope(raw: unknown): MemoryScope {
  if (isValidMemoryScope(raw)) return raw;
  return 'unspecified';
}
