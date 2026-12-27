# Exporting your memories

You can take all your memories with you at any time, as JSON or Markdown.

**The exported file is readable text. It is not encrypted.** Anyone who can read it can read your memories. Keep it where only you can read it, and delete it when you no longer need it.

## In an MCP app (Claude Desktop, Claude Code, Cursor, Codex and others)

Ask: "Export my memories" or "Export my memories as JSON".

- A small export appears in the chat.
- A large one is saved on your computer, in `~/.totalreclaw/exports/`, readable only by your user. The assistant tells you the path. A later export removes files older than 24 hours, so copy the file elsewhere to keep it.
- If the memory service cannot be read, nothing is exported and you are told. If some memories cannot be decrypted, the export says how many are missing.

This needs an MCP server version that lists export as available. Older versions say that export is not available.

## Hermes

Ask the agent to export your memories. Large exports are saved in the same folder.

## OpenClaw

Run `node <plugin dir>/dist/cli/tr-cli.js export --format markdown` (or `--format json`).

## Web vault

[app.totalreclaw.xyz](https://app.totalreclaw.xyz), Settings.
