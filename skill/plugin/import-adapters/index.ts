export { BaseImportAdapter } from './base-adapter.js';
export * from './types.js';
export { Mem0Adapter } from './mem0-adapter.js';
export { MCPMemoryAdapter } from './mcp-memory-adapter.js';
export { ChatGPTAdapter } from './chatgpt-adapter.js';
export { ClaudeAdapter } from './claude-adapter.js';
export { GeminiAdapter } from './gemini-adapter.js';

import type { ImportSource } from './types.js';
import { Mem0Adapter } from './mem0-adapter.js';
import { MCPMemoryAdapter } from './mcp-memory-adapter.js';
import { ChatGPTAdapter } from './chatgpt-adapter.js';
import { ClaudeAdapter } from './claude-adapter.js';
import { GeminiAdapter } from './gemini-adapter.js';
import type { BaseImportAdapter } from './base-adapter.js';
import { importPathRefusal } from './import-path.js';

const DEFAULT_MCP_MEMORY_PATH = '~/.mcp-memory/memory.jsonl';

const ADAPTERS: Partial<Record<ImportSource, () => BaseImportAdapter>> = {
  'mem0': () => new Mem0Adapter(),
  'mcp-memory': () => new MCPMemoryAdapter(),
  'chatgpt': () => new ChatGPTAdapter(),
  'claude': () => new ClaudeAdapter(),
  'gemini': () => new GeminiAdapter(),
};

export function getAdapter(source: ImportSource): BaseImportAdapter {
  const factory = ADAPTERS[source];
  if (!factory) {
    throw new Error(`Unknown import source: ${source}. Valid sources: ${Object.keys(ADAPTERS).join(', ')}`);
  }
  return guarded(factory());
}

/** Every import command reads through here: the file is checked before it is opened. */
function guarded(adapter: BaseImportAdapter): BaseImportAdapter {
  const parse = adapter.parse.bind(adapter);
  adapter.parse = async (input, onProgress) => {
    // Without content or a path, the MCP memory adapter reads its default file.
    const file = input.file_path || (adapter.source === 'mcp-memory' && !input.content ? DEFAULT_MCP_MEMORY_PATH : undefined);
    const refusal = file ? importPathRefusal(file) : null;
    if (refusal) return { facts: [], chunks: [], totalMessages: 0, warnings: [], errors: [refusal] };
    return parse(input, onProgress);
  };
  return adapter;
}
