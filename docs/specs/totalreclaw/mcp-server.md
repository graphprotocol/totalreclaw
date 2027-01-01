<!--
Product: TotalReclaw
Formerly: tech specs/mcp/TS: TotalReclaw MCP Server.md
Version: 1.0
Last updated: 2026-02-24
-->

# Technical Specification: TotalReclaw MCP Server

> **Generic MCP server for end-to-end encrypted memory**
> **Works with: Claude Desktop, NanoClaw, any MCP-compatible client**

**Version:** 1.0.0
**Date:** 2026-02-23
**Status:** Ready for Implementation

---

## Overview

This specification describes a **generic MCP (Model Context Protocol) server** that exposes TotalReclaw's end-to-end encrypted memory capabilities to any MCP-compatible client.

### Why MCP?

MCP is becoming the standard for AI assistant tooling:
- **Claude Desktop** uses MCP for tool integration
- **NanoClaw** uses MCP servers inside containers
- **Other clients** adopting MCP (IDEs, chat apps, etc.)

By building a generic MCP server, TotalReclaw becomes universally accessible.

---

## Agent Instruction Mechanism

### The Problem

Just exposing tools via MCP isn't enough. The agent needs to know:
1. **What tools exist** → Handled by MCP `ListTools`
2. **When to call them** → Needs instruction
3. **How to call them** → Needs examples

### The Solution: Three-Layer Instruction

```
┌─────────────────────────────────────────────────────────────┐
│  LAYER 1: MCP Tool Schema                                   │
│  - Tool name, description, input schema                      │
│  - Discovered automatically via ListTools                    │
├─────────────────────────────────────────────────────────────┤
│  LAYER 2: Tool Descriptions (Rich)                           │
│  - WHEN to use the tool                                      │
│  - EXAMPLES of usage                                         │
│  - Edge cases and constraints                                │
├─────────────────────────────────────────────────────────────┤
│  LAYER 3: System Prompt Fragment                             │
│  - MCP server provides prompt to inject                      │
│  - Explains memory capabilities                              │
│  - Guides agent on memory lifecycle                          │
└─────────────────────────────────────────────────────────────┘
```

### Layer 1: MCP Tool Schema (Auto-Discovered)

```json
{
  "name": "totalreclaw_remember",
  "description": "Store a fact in encrypted memory",
  "inputSchema": {
    "type": "object",
    "properties": {
      "fact": { "type": "string" },
      "importance": { "type": "integer", "minimum": 1, "maximum": 10 },
      "namespace": { "type": "string" }
    },
    "required": ["fact"]
  }
}
```

### Layer 2: Rich Tool Descriptions

The MCP server provides extended descriptions:

```typescript
const REMEMBER_TOOL = {
  name: "totalreclaw_remember",
  description: `
Store a fact in your encrypted memory vault.

WHEN TO USE:
- User explicitly asks you to remember something ("remember that...")
- User shares a preference ("I prefer...", "I like...", "I hate...")
- User provides personal info (name, location, schedule)
- User corrects previous information about themselves

WHEN NOT TO USE:
- Temporary context (current conversation only)
- Information about others (only store user's own info)
- Sensitive credentials (use secure storage instead)

EXAMPLES:
- User: "Remember that I'm vegetarian"
  → Call: totalreclaw_remember({ fact: "User is vegetarian", importance: 7 })

- User: "My wife's birthday is March 15"
  → Call: totalreclaw_remember({ fact: "User's wife's birthday is March 15", importance: 6 })

- User: "Actually, I'm vegan now, not vegetarian"
  → Call: totalreclaw_remember({ fact: "User is vegan (updated from vegetarian)", importance: 7 })

IMPORTANCE GUIDE:
- 9-10: Critical identity (name, core values, major preferences)
- 7-8: Important preferences (dietary, work style, communication)
- 5-6: Moderate (minor preferences, schedule details)
- 3-4: Low (casual mentions, may forget)
- 1-2: Minimal (ephemeral context)
`,
  inputSchema: { /* ... */ }
};
```

### Layer 3: System Prompt Fragment

The MCP server provides a prompt fragment to inject:

```typescript
const SYSTEM_PROMPT_FRAGMENT = `
## TotalReclaw: Your Encrypted Memory Vault

You have access to an end-to-end encrypted memory system. The server never sees your memories in plaintext - everything is encrypted client-side with XChaCha20-Poly1305.

### Available Tools

- **totalreclaw_remember**: Store a new fact
- **totalreclaw_recall**: Search your memories semantically
- **totalreclaw_forget**: Remove a memory
- **totalreclaw_export**: Export your vault as portable Markdown
- **totalreclaw_import**: Import memories from exported backup

### Memory Lifecycle

1. **Storing**: Call totalreclaw_remember when you learn something worth remembering
2. **Retrieving**: Call totalreclaw_recall at conversation start to load context
3. **Updating**: If user corrects info, store the updated fact
4. **Decay**: Old/unimportant memories fade automatically (importance decay)

### Best Practices

- Store facts, not verbatim conversations
- Use importance 5-8 for most user preferences
- Search before storing to avoid duplicates
- Namespace isolates memories per context (work, personal, etc.)

### Privacy

Your memories are end-to-end encrypted. The server only sees encrypted blobs and blind indices (hashed search tags). The server operator cannot decrypt your memories, but can recover keywords from the unkeyed search tags.
`;
```

### How This Works in Different Clients

| Client | How Instructions Are Applied |
|--------|------------------------------|
| **Claude Desktop** | MCP `instructions` field + tool descriptions |
| **NanoClaw** | Injected via skill's system prompt modification |
| **Custom clients** | Read from MCP server's `/instructions` endpoint |

---

## Namespace Concept

### Why Namespaces?

Different contexts need isolated memories:
- **Personal projects** vs **Work projects**
- **Family chat** vs **Professional chat**
- **Per-user** in multi-user deployments

### Namespace in MCP

```typescript
// Namespace is optional, defaults to "default"
interface RememberInput {
  fact: string;
  importance?: number;
  namespace?: string;  // "work", "personal", "family", etc.
}

// Example: NanoClaw passes group folder as namespace
// Example: Claude Desktop could use "personal" or user-defined
```

### Namespace Scope

```
TotalReclaw Server
    │
    └── User Vault (derived from recovery phrase)
            │
            ├── namespace: "default"     → General memories
            ├── namespace: "work"         → Work-related
            ├── namespace: "family"       → Family/personal
            └── namespace: "project-x"    → Project-specific
```

---

## Tool Definitions

### totalreclaw_remember

```typescript
interface RememberInput {
  fact: string;           // The fact to store
  importance?: number;    // 1-10, default 5
  namespace?: string;     // Optional namespace
  metadata?: {            // Optional metadata
    type?: string;        // "preference" | "event" | "relationship" | "fact"
    expires_at?: string;  // ISO timestamp for time-limited facts
  };
}

interface RememberOutput {
  success: boolean;
  fact_id: string;        // UUID of stored fact
  was_duplicate: boolean; // True if similar fact already existed
  action: "created" | "updated" | "skipped";
}
```

### totalreclaw_recall

```typescript
interface RecallInput {
  query: string;          // Natural language query
  k?: number;             // Number of results (default 8)
  min_importance?: number;// Minimum importance filter (default 5)
  namespace?: string;     // Optional namespace
  include_decay?: boolean;// Apply decay scoring (default true)
}

interface RecallOutput {
  memories: Array<{
    fact_id: string;
    fact_text: string;
    score: number;        // 0.0 - 1.0 relevance
    importance: number;
    age_days: number;
    decay_score: number;
  }>;
  latency_ms: number;
}
```

### totalreclaw_forget

```typescript
interface ForgetIntput {
  fact_id?: string;       // Specific fact to forget
  query?: string;         // Or forget by semantic query
  namespace?: string;     // Optional namespace scope
}

interface ForgetOutput {
  deleted_count: number;
  fact_ids: string[];
}
```

### totalreclaw_export

```typescript
interface ExportInput {
  format?: "markdown" | "json";   // default json
  include_metadata?: boolean;     // default true
}
```

Every export is written to a file (`export_path`). Up to 20 KB the answer also holds the memories; over that, `count` and `summary`. Format and failure rules: [export-format.md](./export-format.md).

### totalreclaw_import

Managed service. Reads TotalReclaw's own export files in the JSON form ([export-format.md](./export-format.md)). Open to every plan, within the monthly limit.

```typescript
interface ImportInput {
  path?: string;                 // The export file on this computer. Of the TotalReclaw folder, only `exports/totalreclaw-*.json`.
  confirm_token?: string;        // From the preview. Without it nothing is written.
  stop?: boolean;                // Stops the running import. Needs no token.
  include_sensitive?: number[];  // `n` of each sensitive memory the user said to store.
}
// With no arguments: the progress of a running import, or the answer of the last one.
```

- The first call previews: counts, the monthly limit, and a `confirm_token` bound to the file's content and the account. No memory text is in any answer.
- The second call writes. After 40 s it answers that it is not finished, and the import goes on in the background. One import at a time on a computer.
- Which memories are the same, and are not stored again: the cases in `tests/parity/fixtures/own-import-same-v1.json`.
- The time of the last send is kept in `<state folder>/import-last-send-<eoa>` (Unix milliseconds). Within 60 s of it the preview does not wait but notes that not everything may be counted; a run takes the lock, waits (in the background, and a stop ends the wait), and only then reads the account.
- Forgotten memories are never written; sensitive ones only when named. `complete` is true only when every memory of the file is stored and confirmed; `finished` means that another run changes nothing.

---

## MCP Server Implementation

> **Transport (2026-09, DEP-15):** the shipped server is built on MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and serves both protocol eras over stdio — 2025-11-25 `initialize` and 2026-07-28 `server/discover`. See [mcp-dual-era.md](./mcp-dual-era.md). The sketch below is the original 1.x-SDK design and is kept for history.

### Server Structure

```typescript
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = new Server(
  { name: 'totalreclaw', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

// Register tools
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [REMEMBER_TOOL, RECALL_TOOL, FORGET_TOOL, EXPORT_TOOL, IMPORT_TOOL],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  switch (name) {
    case 'totalreclaw_remember':
      return await handleRemember(args);
    case 'totalreclaw_recall':
      return await handleRecall(args);
    case 'totalreclaw_forget':
      return await handleForget(args);
    case 'totalreclaw_export':
      return await handleExport(args);
    case 'totalreclaw_import':
      return await handleImport(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

// Provide system prompt fragment
server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name === 'totalreclaw_instructions') {
    return {
      messages: [{
        role: 'assistant',
        content: { type: 'text', text: SYSTEM_PROMPT_FRAGMENT }
      }]
    };
  }
});

// Start server
const transport = new StdioServerTransport();
await server.connect(transport);
```

### Environment Variables

```bash
# Required
TOTALRECLAW_SERVER_URL=http://localhost:8080
TOTALRECLAW_RECOVERY_PHRASE=<user's recovery phrase>

# Optional
TOTALRECLAW_NAMESPACE=default
TOTALRECLAW_DEFAULT_IMPORTANCE=5
```

---

## Integration Examples

### Claude Desktop

```json
// claude_desktop_config.json
{
  "mcpServers": {
    "totalreclaw": {
      "command": "npx",
      "args": ["-y", "@totalreclaw/mcp-server"],
      "env": {
        "TOTALRECLAW_SERVER_URL": "http://localhost:8080",
        "TOTALRECLAW_RECOVERY_PHRASE": "${TOTALRECLAW_PASSWORD}"
      }
    }
  }
}
```

### NanoClaw

See: `TS: TotalReclaw Skill for NanoClaw.md` for NanoClaw-specific integration using this MCP server.

---

## Security Considerations

1. **Recovery Phrase**: Never logged, passed via environment or secure prompt
2. **Memory Isolation**: Each namespace is cryptographically isolated
3. **No Server Knowledge**: Server never sees plaintext facts
4. **Transport**: Use TLS for server communication

---

## Deliverables

```
@mcp/
├── totalreclaw-mcp-server/
│   ├── package.json
│   ├── src/
│   │   ├── index.ts           # MCP server entry
│   │   ├── tools/
│   │   │   ├── remember.ts
│   │   │   ├── recall.ts
│   │   │   ├── forget.ts
│   │   │   ├── export.ts
│   │   │   └── import.ts
│   │   ├── prompts/
│   │   │   └── instructions.ts # System prompt fragment
│   │   └── client/
│   │       └── index.ts        # TotalReclaw client wrapper
│   └── README.md
└── README.md                   # Overview
```

---

## References

- [MCP Specification](https://modelcontextprotocol.io/)
- [TotalReclaw Client Library](../../../client/)
- [NanoClaw Integration Spec](../nanoclaw/TS: TotalReclaw Skill for NanoClaw.md)
