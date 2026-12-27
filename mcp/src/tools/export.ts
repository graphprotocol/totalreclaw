import { EXPORT_TOOL_DESCRIPTION } from '../prompts.js';

export const exportToolDefinition = {
  name: 'totalreclaw_export',
  description: EXPORT_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      format: {
        type: 'string',
        enum: ['markdown', 'json'],
        default: 'markdown',
        description: 'Output format',
      },
      include_metadata: {
        type: 'boolean',
        default: true,
        description: 'Include metadata in export',
      },
    },
  },
  annotations: {
    // A large export writes a file (and removes exports older than a day).
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};
