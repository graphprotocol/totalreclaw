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
        default: 'json',
        description: 'JSON always. Markdown only when the user names Markdown or asks for a copy to read.',
      },
      include_metadata: {
        type: 'boolean',
        default: true,
        description: 'Include metadata in export',
      },
    },
  },
  annotations: {
    // A large export writes a file.
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};
