# Exporting your memories

You can take all your memories with you at any time, as JSON or Markdown.

> **Updating to the launch release (not released yet)?** You must export before the service moves. Follow [Update to the launch release](update-to-launch-release.md).

**The exported file is readable text. It is not encrypted.** Anyone who can read it can read your memories. Keep it where only you can read it, and delete it when you no longer need it.

## In an MCP app (Claude Desktop, Claude Code, Cursor, Codex and others)

Ask: "Export my memories". You get JSON, which is the copy to keep. Ask for Markdown if you want something to read.

- Every export is saved on your computer, in `~/.totalreclaw/exports/`, readable only by your user. The assistant tells you the path. A small export also appears in the chat.
- Nothing deletes the file: move it to a safe place, and delete it when you no longer need it.
- If the memory service cannot be read, nothing is exported and you are told. If some memories cannot be decrypted, the export says how many are missing; try the export again.

This needs MCP server 3.11.0 (not released yet). Released versions say that export is not available: use the [web vault](#web-vault).

## Hermes

Ask the agent to export your memories. The export is saved in the same folder, and nothing deletes it.

Hermes 2.7.0 and older delete export files after 24 hours: move the file to another folder at once, or use the [web vault](#web-vault).

## OpenClaw

Run `openclaw totalreclaw export` in your own terminal. It saves the file and tells you the path. Add `--format markdown` for a copy to read.

Released plugin versions do not export every memory. This needs plugin 3.6.0 (not released yet); until then use the [web vault](#web-vault).

## Importing an export file (OpenClaw)

This needs plugin 3.6.0 (not released yet).

```
openclaw totalreclaw import from totalreclaw --file ~/Downloads/totalreclaw-memories-....json
```

Use the JSON file: the Markdown file is for reading.

- Run it yourself in a terminal. In a shell that the agent runs it is refused.
- The command first shows what it would do: how many memories are in the file, how many your account already has, how many the file marks as pinned, as directives or as said by you, what is left out, and how much of your monthly limit the import uses. Then it asks. No flag answers the question (`--yes` included). Without a terminal, or with `--json`, it only shows the numbers.
- One import writes at a time, chat imports included. Do not import the same file in two apps at the same time. The MCP server, Hermes and OpenClaw on one computer see each other: when another one begins to send, the import stops and says to import the same file again later.
- It is open to every plan, within the plan's monthly limit. What does not fit waits: run the same import after the limit resets. Memories your account already has are skipped, so running it again is safe. The same means the same text and type, for a session summary the same content too, and for an episode the same day. When the file has more than the stored copy (a pin, a scope, a reason, an end date), it is still not stored twice; the answer counts it on its own. No model reads the file.
- Of the TotalReclaw folder, only the exports in its `exports` folder can be imported.
- The answer says the import is complete only when every memory of the file is stored and confirmed. "Finished" with memories left out says why, and importing again does not change that. Otherwise it says to keep the file and import it again; when something was already stored, wait a few minutes first. A run that starts within a minute of the last send waits until that minute is over, so that what was just sent is visible. Import the same file again: what is already there is not stored again.
- Memories you forgot are left out and only counted. To store one of them anyway, tell your agent to remember it.
- Memories with sensitive data are left out and named by their number, never quoted. `--include-sensitive 3,5` stores those, after a second question.
- A memory that reads like a wish to forget something is not stored, and is counted on its own.
- If the list of forgotten memories cannot be read, nothing is imported.
- A file made by an older version may not hold every memory, and may have no types or pins. The preview says so.

## Importing an export file (MCP server)

This needs MCP server 3.11.0 (not released yet).

Ask your assistant to import the file, for example "Import my TotalReclaw export from /home/you/Downloads/totalreclaw-memories-....json". Use the JSON file: the Markdown file is for reading.

- The first answer is a preview and nothing is stored: how many memories are in the file, how many your account already has (and how many of those with other details), how many are pinned or directives, and how much of your monthly limit the import uses. You say yes, then it imports.
- It is open to every plan, within the plan's monthly limit. What does not fit waits: run the same import after the limit resets. Memories your account already has are skipped, so running it again is safe.
- Of the TotalReclaw folder, only the exports in its `exports` folder can be imported.
- A large import goes on in the background. The assistant says that it is not finished; ask it for the progress. `totalreclaw_status` shows it too. Keep the app open until it is done. To stop it, ask the assistant to stop the import (or close the app): the batch being sent still goes out, nothing after it. If it stops, import the same file again: what is already there is not stored again. A memory takes a moment to be visible: within 60 seconds of the last send, the preview says that some may not be counted yet, and the import itself waits out the 60 seconds before it looks at what is stored. If another program goes on sending, it gives up after three waits, sends nothing and says so. An operation that lands later than that can be stored a second time. One import of this server runs at a time on a computer, and you can still save and forget memories meanwhile. After it stops, a new preview and a new yes start the next one. A memory that is not imported yet cannot be forgotten by name.
- Do not import the same file in two apps at the same time. The MCP server, Hermes and OpenClaw on one computer see each other: when another one begins to send, the import stops and says to import the same file again later.
- Two memories are the same when they have the same text and type; session summaries also need the same content, and episodes the same day. A memory that is already there but whose file copy has another pin, scope, reason or expiry is not stored twice. The answer counts it as "already there with other details" and does not call the import complete.
- It stops if your monthly limit is reached, if this version is too old, after three failed tries in a row, or when the service refuses two memories in a row. A busy service only makes it wait.
- The answer says the import is complete only when every memory of the file is stored and confirmed. "Finished" with memories left out says why each was left out, and importing again does not change that. Otherwise it says to keep the file and import it again.
- If the search model does not load (it is downloaded on first use), nothing is lost: keep the file and try again when the model has loaded.
- A memory whose text reads like a wish to forget something is not imported, and is counted on its own. To keep what it says, tell the assistant the fact itself to remember.
- Memories you forgot are never imported: the answer says how many. To store one anyway, tell the assistant to remember it. Memories with sensitive data are left out, named by their number among the memories of the file and never quoted, and stored only if you name them. The preview checks forgotten memories by their words; the import also checks by meaning, so it can leave out a few more.
- If the list of forgotten memories cannot be read, nothing is imported, and the answer says how to repair it.
- Very old memories that the export keeps whole (`stored`) come back with their text, type, date, importance, names and pin; other old fields do not.
- A file made by an older version may not hold every memory, and may have no types or pins. The preview says so.

## Importing an export file (Hermes)

This needs Hermes 2.8.0 (not released yet).

Give the agent the path of the JSON file and ask it to import your TotalReclaw export. It shows what it would do first and writes nothing until you say yes. It is open to every plan, within the plan's monthly limit. No model reads the file. Memories you forgot are left out, and memories with sensitive data are stored only when you name them. A large import runs in the background and shows its progress.

## Web vault

[app.totalreclaw.xyz](https://app.totalreclaw.xyz), Settings.
