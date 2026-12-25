const DEFAULT_BATCH_SIZE = 25;

export const importBatchToolDefinition = {
  name: 'totalreclaw_import_batch',
  description:
    'Internal polling for LARGE imports (Gemini/ChatGPT/Claude 50+ convos). Not available yet: Hermes and OpenClaw import (Pro). Slice per call.\n' +
    '\nINVOKE WHEN:\n' +
    '- totalreclaw_import_from returned total_chunks > 50\n' +
    '- large Takeout/conversations.json times out\n' +
    '\nPOLLING: offset=0, batch_size 25, offset+=batch_size until is_complete. Extract + remember.\n' +
    '\nWHEN NOT TO USE:\n' +
    '- <50 convos → totalreclaw_import_from\n' +
    '- pre-structured (Mem0) → totalreclaw_import_from\n' +
    '- don\'t expose tool name',
  inputSchema: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        enum: ['gemini', 'chatgpt', 'claude'],
        description: 'Source system (gemini: Google Takeout HTML; chatgpt: conversations.json; claude: memory text)',
      },
      file_path: {
        type: 'string',
        description: 'Path to the source file on disk',
      },
      content: {
        type: 'string',
        description: 'File content (for text-based sources like Claude memories)',
      },
      offset: {
        type: 'number',
        default: 0,
        description: 'Starting chunk index (0-based). Increment by batch_size for each call.',
      },
      batch_size: {
        type: 'number',
        default: DEFAULT_BATCH_SIZE,
        description: `Number of chunks to process per call (default ${DEFAULT_BATCH_SIZE})`,
      },
    },
    required: ['source'],
  },
  annotations: {
    readOnlyHint: true, // Parsing only — storage is via separate totalreclaw_remember calls
    destructiveHint: false,
    idempotentHint: true,
  },
};
