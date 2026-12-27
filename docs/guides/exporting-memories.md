# Exporting your memories

You can take all your memories with you at any time, as JSON or Markdown.

**The exported file is readable text. It is not encrypted.** Anyone who can read it can read your memories. Keep it where only you can read it, and delete it when you no longer need it.

## In an MCP app (Claude Desktop, Claude Code, Cursor, Codex and others)

Ask: "Export my memories". You get JSON, which is the copy to keep. Ask for Markdown if you want something to read.

- A small export appears in the chat only, and no file is written. To keep it, ask the assistant to save it, or copy it into a file.
- A large one is saved on your computer, in `~/.totalreclaw/exports/`, readable only by your user. The assistant tells you the path. Nothing deletes the file: move it to a safe place, and delete it when you no longer need it.
- If the memory service cannot be read, nothing is exported and you are told. If some memories cannot be decrypted, the export says how many are missing; try the export again.

This needs an MCP server version that lists export as available. Older versions say that export is not available.

## Hermes

Ask the agent to export your memories. Large exports are saved in the same folder. Current Hermes versions delete their own export files after 24 hours, so move such a file elsewhere at once.

## OpenClaw

Run `node <plugin dir>/dist/cli/tr-cli.js export --format markdown` (or `--format json`).

## Web vault

[app.totalreclaw.xyz](https://app.totalreclaw.xyz), Settings.
