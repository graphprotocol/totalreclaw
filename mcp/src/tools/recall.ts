import { RECALL_TOOL_DESCRIPTION } from '../prompts.js';
import { DEFAULT_RECALL_TOP_K } from '../recall-top-k.js';

export const recallToolDefinition = {
  name: 'totalreclaw_recall',
  description: RECALL_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'The search query',
      },
      k: {
        type: 'number',
        default: DEFAULT_RECALL_TOP_K,
        description: 'Number of results to return',
      },
      min_importance: {
        type: 'number',
        minimum: 1,
        maximum: 10,
        description: 'Filter by minimum importance',
      },
      include_decay: {
        type: 'boolean',
        default: true,
        description: 'Apply decay scoring',
      },
    },
    required: ['query'],
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
};
