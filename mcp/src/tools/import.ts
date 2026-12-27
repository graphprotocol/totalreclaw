import { IMPORT_TOOL_DESCRIPTION } from '../prompts.js';

export const importToolDefinition = {
  name: 'totalreclaw_import',
  description: IMPORT_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Path of the JSON export file on this computer',
      },
      content: {
        type: 'string',
        description: 'The file content, only when there is no path',
      },
      confirm_token: {
        type: 'string',
        description: 'From the preview. Without it nothing is written',
      },
      include_forgotten: {
        type: 'array',
        items: { type: 'integer' },
        description: 'n of each forgotten memory the user said to store again',
      },
      include_sensitive: {
        type: 'array',
        items: { type: 'integer' },
        description: 'n of each sensitive memory the user said to store',
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};
