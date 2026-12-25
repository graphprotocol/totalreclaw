import { IMPORT_FROM_TOOL_DESCRIPTION } from '../prompts.js';

export const importFromToolDefinition = {
  name: 'totalreclaw_import_from',
  description: IMPORT_FROM_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        enum: ['mem0', 'mcp-memory', 'chatgpt', 'claude', 'gemini'],
        description: 'The source system to import from (gemini: Google Takeout HTML; chatgpt: conversations.json or memory text; claude: memory text)',
      },
      api_key: {
        type: 'string',
        description: 'API key for the source system (Mem0). NOT stored — used only for this import.',
      },
      source_user_id: {
        type: 'string',
        description: 'User or agent ID in the source system',
      },
      content: {
        type: 'string',
        description: 'For file-based sources: the file content (pasted JSON, CSV, or JSONL)',
      },
      file_path: {
        type: 'string',
        description: 'For file-based sources: path to the file on disk',
      },
      dry_run: {
        type: 'boolean',
        default: false,
        description: 'Parse and validate without actually importing. Shows what would be imported.',
      },
      api_url: {
        type: 'string',
        description: 'Override API base URL (for self-hosted instances)',
      },
    },
    required: ['source'],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};
