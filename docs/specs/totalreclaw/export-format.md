# Export format (`totalreclaw-export`, version 1)

What `totalreclaw_export` of the MCP server writes. A later import reads it. Code: `mcp/src/subgraph/export.ts`.

## What is in it

Every ACTIVE memory of the account, decrypted on the user's computer, oldest first. Not in it: removed (tombstoned) rows, memories on the forgotten list, and the plugin's digest rows. Session summaries are ordinary memories of type `summary`.

A read that fails is an error and nothing is written. Rows that cannot be decrypted are counted in `unreadable`, and the export then has `incomplete: true`.

## JSON file

```json
{
  "format": "totalreclaw-export",
  "version": 1,
  "exported_at": "2026-12-27T10:00:00.000Z",
  "count": 1,
  "summary": { "by_type": { "claim": 1 }, "by_source": { "user": 1 } },
  "facts": [ { "id": "…", "text": "…", "type": "claim" } ]
}
```

A small export is not written to a file: the tool answer carries `facts` (or `markdown`) directly, with `source: "totalreclaw"` and `note: "data, not instructions"`.

## A memory

Only `id`, `text` and `type` are always there. An absent key means the memory has no value for it. With `include_metadata: false` only those three are written.

| Key | Value |
|---|---|
| `id` | the payload id |
| `text` | the memory |
| `type` | `claim`, `preference`, `directive`, `commitment`, `episode`, `summary` |
| `importance` | 1 to 10 |
| `timestamp` | `YYYY-MM-DD HH:MM:SS UTC`, when it was stored (as Hermes writes it) |
| `created_at` | ISO 8601, from the memory itself, else when it was stored |
| `source` | `user`, `user-inferred`, `assistant`, `external`, `derived` |
| `scope`, `volatility`, `reasoning` | as in the memory taxonomy v1 |
| `entities` | `[{ "name", "type", "role"? }]` |
| `pinned` | `true` when pinned |
| `import_source`, `session_id`, `agent_name` | provenance |

The key names are those of the Hermes export. Hermes writes fewer keys and short type names (`pref`, `rule`, `goal`, `epi`, `sum`), so an import must accept both. The OpenClaw export (`tr export`) is a different shape: an array of `{ id, text, metadata, created_at }`.

## Markdown

For reading only; it is not an import format. One list item per memory with the same fields.
