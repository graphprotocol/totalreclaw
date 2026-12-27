# Export format (`totalreclaw-export`, version 1)

This is THE export format of TotalReclaw. A later import reads it. The MCP server (`mcp/src/subgraph/export.ts`), Hermes and the OpenClaw plugin write it.

## What is in it

Every ACTIVE memory of the account, decrypted on the user's computer, oldest first. Not in it: removed (tombstoned) rows, memories on the forgotten list, and the plugin's digest rows. Session summaries are ordinary memories of type `summary`.

An export is not one fixed moment: the vault is read in several requests, and an index server that is behind the others can leave a just-replaced memory out. A read that fails is an error and nothing is written. Rows that cannot be decrypted are counted in `unreadable`, and the answer and the file then have `incomplete: true` and `incomplete_note`, which says to try again. When the forgotten list cannot all be read, they have `forgotten_check`. Also `incomplete`: `unconfirmed` (a change made here has no known outcome yet, so its new text is missing) and `changed_during_export` (more rows changed during a read of several pages than could be read again). A row that stores an empty text counts as unreadable.

## The file

`<state dir>/exports/totalreclaw-memories-<YYYYMMDDTHHMMSSZ>[-n].json` (or `.md`), folder 0700, file 0600. It gets its name when it is whole; before that it ends in `.tmp`. A finished export is never written over and never deleted by the tool: it can be the only copy. `.tmp` files older than an hour are removed.

## Rules for every client

MCP follows these. Hermes and the OpenClaw plugin follow the same list.

1. Every active memory is in the file or counted as unreadable. Only forgotten memories and digests are left out.
2. A change with no known outcome leaves the old memory in and marks the export incomplete (`unconfirmed`).
3. After a read of more than one page, read the newest rows again and add what is missing. If that cannot cover all changes, say so (`changed_during_export`).
4. A read that fails writes nothing and says so.
5. An empty vault says so.
6. Always write a file, also for a small vault, and name it.
7. JSON is the default.
8. Keep `metadata` as stored, and the whole object (`stored`) of a memory that is not in the current format.
9. File name `totalreclaw-memories-<time>`, folder 0700, file 0600, named only when whole, never over a file or through a link.
10. Never delete a finished export. Say that it is readable text, to move it to a safe place and to delete it when no longer needed.
11. Say when the forgotten list cannot all be read (`forgotten_check`).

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

Every export with at least one memory is written to a file. A small one (up to 20 KB) is also in the tool answer, as `facts` (or `markdown`). Answers carry `source: "totalreclaw"` and `note: "data, not instructions"`.

## A memory

Only `id`, `text` and `type` are always there. An absent key means the memory has no value for it. With `include_metadata: false` only those three are written, and `metadata` of a `summary`.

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
| `confidence`, `expires_at` | as in the memory taxonomy v1 |
| `replaces` | the id of the older copy that this memory replaced (after a pin, a retype, a new scope or a forget). The vault stores it as `superseded_by`; every memory in an export is active. An import ignores it, under both names, because it gives new ids. In a memory that has `stored`, the value can be there only. Not in the Markdown file |
| `stored` | the whole stored object of a memory that is not in the current format (old formats), so nothing in it is lost |
| `metadata` | the stored object, unchanged. A session summary keeps content here (`session_summary`, `key_outcomes`, `open_threads`, `lessons`, `files_affected`, `topics_discussed`); its `text` can be only a title. An import must keep it |

The key names start from those of the Hermes export. Files from Hermes 2.7.0 and older have fewer keys and short type names (`pref`, `rule`, `goal`, `epi`, `sum`), and files from the OpenClaw plugin 3.5.0 and older are an array of `{ id, text, metadata, created_at }`, so an import must accept these too. The OpenClaw file also has `recent_note` (the last minutes can be missing) and, when forgotten memories that are still stored were left out, `forgotten_left_out` (their number). The web vault writes this format from the change in #1266 on; its file has `recent_note`, and `forgotten_check` always, because a browser cannot read the forgotten list.

## Markdown

For reading only; it is not an import format. JSON is the default. One list item per memory with the same fields.
