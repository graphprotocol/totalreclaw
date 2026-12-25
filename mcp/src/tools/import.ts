import { IMPORT_TOOL_DESCRIPTION } from '../prompts.js';

export const importToolDefinition = {
  name: 'totalreclaw_import',
  description: IMPORT_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        description: 'The exported content (JSON or Markdown string)',
      },
      format: {
        type: 'string',
        enum: ['markdown', 'json'],
        description: 'Format of content (auto-detected if not specified)',
      },
      merge_strategy: {
        type: 'string',
        enum: ['skip_existing', 'overwrite', 'merge'],
        default: 'skip_existing',
        description: 'How to handle conflicts',
      },
      validate_only: {
        type: 'boolean',
        default: false,
        description: 'Parse and validate without importing',
      },
    },
    required: ['content'],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};
