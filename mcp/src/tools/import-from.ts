import { TotalReclaw, FactMetadata } from '@totalreclaw/client';
import type { ToolContext } from './types.js';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { importPathRefusal } from '../import-paths.js';
import { IMPORT_FROM_TOOL_DESCRIPTION } from '../prompts.js';
import { type MemoryType } from '../memory-types.js';

// ── Types (mirrored from skill/plugin/import-adapters/types.ts) ─────────────
// We define these locally to avoid importing from outside the MCP rootDir.
// The runtime import() below loads the actual adapter code at runtime.

export type ImportSource = 'mem0' | 'mcp-memory' | 'chatgpt' | 'claude' | 'gemini';

export interface ImportFromInput {
  source: ImportSource;
  api_key?: string;
  source_user_id?: string;
  content?: string;
  file_path?: string;
  dry_run?: boolean;
  api_url?: string;
}

export interface NormalizedFact {
  text: string;
  type: MemoryType;
  importance: number;
  source: ImportSource;
  sourceId?: string;
  sourceTimestamp?: string;
  tags?: string[];
}

export interface ConversationChunk {
  title: string;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  timestamp?: string;
}

export interface AdapterParseResult {
  facts: NormalizedFact[];
  chunks: ConversationChunk[];
  totalMessages: number;
  warnings: string[];
  errors: string[];
  source_metadata?: Record<string, unknown>;
}

export interface ImportResult {
  success: boolean;
  source: ImportSource;
  total_found: number;
  imported: number;
  skipped_duplicate: number;
  skipped_invalid: number;
  errors: Array<{ index: number; text_preview: string; error: string }>;
  warnings: string[];
  import_id: string;
  duration_ms: number;
}

interface ImportAdapter {
  readonly source: ImportSource;
  readonly displayName: string;
  parse(
    input: { content?: string; api_key?: string; source_user_id?: string; api_url?: string; file_path?: string },
  ): Promise<AdapterParseResult>;
}

// ── Tool Definition ─────────────────────────────────────────────────────────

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
    // Not idempotent: in self-hosted (HTTP) mode client.remember() sends no
    // content fingerprint, so re-importing the same file stores every fact
    // again (#784). Managed-mode writes dedup on the fingerprint (this tool refuses in managed mode); self-hosted does not.
    idempotentHint: false,
  },
};

// ── Adapter loader ──────────────────────────────────────────────────────────
// Adapters live in skill/plugin/import-adapters/ (outside MCP rootDir).
// We use dynamic import() to load them at runtime from the compiled path.

async function loadAdapter(source: ImportSource): Promise<ImportAdapter> {
  // At runtime, this file is at dist/tools/import-from.js
  // The adapters are at skill/plugin/import-adapters/ in the repo root.
  // We resolve the path dynamically so TypeScript doesn't try to resolve it at compile time.
  // From dist/tools/ -> ../../../skill/plugin/import-adapters/index.js -> <repo>/skill/plugin/import-adapters/
  const adapterPath = resolve(__dirname, '..', '..', '..', 'skill', 'plugin', 'import-adapters', 'index.js');

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const adaptersModule = await import(adapterPath);

    // The adapters module should export a getAdapter function
    if (typeof adaptersModule.getAdapter === 'function') {
      return adaptersModule.getAdapter(source) as ImportAdapter;
    }

    throw new Error(
      `Import adapters module does not export getAdapter(). ` +
      `Ensure skill/plugin/import-adapters/ has been built with the concrete adapters.`
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);

    // Provide a helpful error if the adapters haven't been created yet
    if (msg.includes('Cannot find module') || msg.includes('ERR_MODULE_NOT_FOUND')) {
      throw new Error(
        `Import adapter for "${source}" not found. ` +
        `Ensure the import adapters are installed at skill/plugin/import-adapters/. ` +
        `Run: cd skill/plugin && npm run build`
      );
    }
    throw e;
  }
}

// ── Reading a source ────────────────────────────────────────────────────────

/**
 * The one way an import tool reads a source: the path rule first, then the
 * adapter. `refused` says why a path is not read; no adapter has seen it.
 */
export async function parseImportSource(
  source: ImportSource,
  input: Parameters<ImportAdapter['parse']>[0],
): Promise<{ refused: string } | { adapter: ImportAdapter; parseResult: AdapterParseResult }> {
  // The MCP memory adapter reads its default file when given neither.
  const filePath =
    input.file_path ||
    (source === 'mcp-memory' && !input.content
      ? join(os.homedir(), '.mcp-memory', 'memory.jsonl')
      : undefined);
  const refused = filePath ? importPathRefusal(filePath) : null;
  if (refused) return { refused };

  const adapter = await loadAdapter(source);
  return { adapter, parseResult: await adapter.parse(input) };
}

// ── Handler ─────────────────────────────────────────────────────────────────

/**
 * Handle import_from in the MCP context.
 *
 * Two paths:
 * 1. Pre-structured sources (Mem0, MCP Memory) — adapter returns facts directly,
 *    stored via client.remember().
 * 2. Conversation-based sources (ChatGPT, Claude) — adapter returns conversation
 *    chunks. The MCP server does NOT have direct LLM access, so it returns the
 *    parsed chunks as structured text with instructions for the host agent to
 *    use totalreclaw_remember for each important fact.
 */
export async function handleImportFrom(
  ctx: ToolContext,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const client = ctx.client as TotalReclaw;
  const input = args as ImportFromInput;
  const startTime = Date.now();

  // Validate source
  const validSources: ImportSource[] = ['mem0', 'mcp-memory', 'chatgpt', 'claude', 'gemini'];
  if (!input.source || !validSources.includes(input.source)) {
    return errorResponse(`Invalid source. Must be one of: ${validSources.join(', ')}`);
  }

  try {
    // Parse source data
    const read = await parseImportSource(input.source, {
      content: input.content,
      api_key: input.api_key,
      source_user_id: input.source_user_id,
      api_url: input.api_url,
      file_path: input.file_path,
    });
    if ('refused' in read) return errorResponse(read.refused);
    const { adapter, parseResult } = read;

    const hasChunks = parseResult.chunks && parseResult.chunks.length > 0;
    const hasFacts = parseResult.facts && parseResult.facts.length > 0;

    if (parseResult.errors.length > 0 && !hasFacts && !hasChunks) {
      return errorResponse(
        `Failed to parse ${adapter.displayName} data:\n` +
        parseResult.errors.join('\n'),
      );
    }

    // ── Path 2: Conversation chunks (ChatGPT, Claude) ──────────────────
    // MCP server has no LLM access — return parsed data with instructions
    // for the host agent to extract and store facts.
    if (hasChunks) {
      if (input.dry_run) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              success: true,
              dry_run: true,
              source: input.source,
              total_chunks: parseResult.chunks.length,
              total_messages: parseResult.totalMessages,
              preview: parseResult.chunks.slice(0, 5).map((c) => ({
                title: c.title,
                messages: c.messages.length,
                first_message: c.messages[0]?.text.slice(0, 100),
              })),
              warnings: ['DRY RUN — no facts were imported.', ...parseResult.warnings],
            }),
          }],
        };
      }

      // Format chunks as readable text for the host agent to process.
      // The agent should read through these and call totalreclaw_remember
      // for each important fact it identifies.
      const chunkTexts = parseResult.chunks.map((chunk, i) => {
        const header = `--- Conversation ${i + 1}/${parseResult.chunks.length}: ${chunk.title} ---`;
        const msgs = chunk.messages.map((m) => `[${m.role}]: ${m.text}`).join('\n');
        return `${header}\n${msgs}`;
      });

      const instructions =
        `I parsed ${parseResult.chunks.length} conversation chunks (${parseResult.totalMessages} messages) ` +
        `from ${adapter.displayName}. ` +
        `Please review the conversations below and use totalreclaw_remember to store each important fact ` +
        `you identify. Focus on: personal facts, preferences, decisions (with reasoning), goals, ` +
        `and active project context. Skip greetings, small talk, and ephemeral task coordination.\n\n` +
        chunkTexts.join('\n\n');

      return {
        content: [{
          type: 'text',
          text: instructions,
        }],
      };
    }

    // ── Path 1: Pre-structured facts (Mem0, MCP Memory) ────────────────
    // Dry run — just report what would be imported
    if (input.dry_run) {
      const result: ImportResult = {
        success: true,
        source: input.source,
        total_found: parseResult.facts.length,
        imported: 0,
        skipped_duplicate: 0,
        skipped_invalid: 0,
        errors: [],
        warnings: [
          'DRY RUN — no facts were imported.',
          ...parseResult.warnings,
        ],
        import_id: generateImportId(),
        duration_ms: Date.now() - startTime,
      };

      // Include a preview of first 10 facts
      const preview = parseResult.facts.slice(0, 10).map((f, i) =>
        `  ${i + 1}. [${f.type}] ${f.text.slice(0, 80)}${f.text.length > 80 ? '...' : ''}`,
      ).join('\n');

      return {
        content: [{
          type: 'text',
          text: JSON.stringify(result) + '\n\nPreview of first 10 facts:\n' + preview,
        }],
      };
    }

    // Store facts via client.remember()
    let imported = 0;
    // The self-hosted server reports a content-fingerprint duplicate inside a
    // successful response, never as an error, and the client sends no
    // fingerprint, so nothing here is counted as a duplicate (#778).
    const skippedDuplicate = 0;
    const skippedInvalid = 0;
    const storeErrors: ImportResult['errors'] = [];

    for (let i = 0; i < parseResult.facts.length; i++) {
      const fact = parseResult.facts[i];

      try {
        const metadata: FactMetadata = {
          importance: fact.importance / 10, // Normalize to 0-1
          source: `import:${input.source}`,
          tags: [
            `import_source:${input.source}`,
            ...(fact.tags || []),
          ],
        };

        if (fact.sourceTimestamp) {
          metadata.timestamp = new Date(fact.sourceTimestamp);
        }

        await client.remember(fact.text, metadata);
        imported++;
      } catch (e) {
        // Every error is a real failure: the fact was not stored (#778).
        storeErrors.push({
          index: i,
          text_preview: fact.text.slice(0, 60),
          error: e instanceof Error ? e.message : 'Unknown error',
        });
      }

      // Limit individual errors reported
      if (storeErrors.length >= 20) {
        storeErrors.push({
          index: i,
          text_preview: '...',
          error: `Stopped reporting errors after 20. ${parseResult.facts.length - i - 1} facts remaining.`,
        });
        break;
      }
    }

    const result: ImportResult = {
      success: imported > 0,
      source: input.source,
      total_found: parseResult.facts.length,
      imported,
      skipped_duplicate: skippedDuplicate,
      skipped_invalid: skippedInvalid,
      errors: storeErrors,
      warnings: parseResult.warnings,
      import_id: generateImportId(),
      duration_ms: Date.now() - startTime,
    };

    return {
      content: [{
        type: 'text',
        text: JSON.stringify(result),
      }],
    };
  } catch (e) {
    return errorResponse(`Import failed: ${e instanceof Error ? e.message : 'Unknown error'}`);
  }
}

function generateImportId(): string {
  return `import-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

function errorResponse(message: string) {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ success: false, error: message }),
    }],
  };
}
