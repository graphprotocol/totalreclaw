# Update to the launch release

**Not released yet.** Nothing on this page applies until we announce the move. The new app versions are not published yet.

## Export before the move

**With this release the memory service moves. After the move, the apps do not see the memories that you saved before it.** They are not in a search, not in the list of your newest memories and not in an export.

To keep them, **export them before the move**, and import the file after the update. We tell you the day before the move.

Memories that you save after your export are not in the file. Export as late as you can, and export again if you saved more.

The old records stay on chain, encrypted, with their old search tags. The apps do not read them.

## 1. Export (before the move)

Use the web vault for this, whatever app you use: not every released app can export all your memories.

1. Open [app.totalreclaw.xyz](https://app.totalreclaw.xyz) and sign in.
2. Go to **Settings**, then **Export .json**. The Markdown file is for reading only and cannot be imported.
3. Open the file in a text editor. Check that you can read your memories and that some you know are in it. The number of memories in the question before the download is the number in the file.

If the page says that some memories could not be read, or that the export is incomplete, try again before the move.

Keep the file until step 4 is done. If the app that will import it runs on another computer, for example a server, copy the file there.

## 2. Update all apps (after the release)

Update **every** app that uses your account, one after the other. An app that you do not update stops working after the move. You keep your recovery phrase and your settings: do not set up a new account.

| App | How to update |
|---|---|
| Claude Desktop (extension) | Download the newest extension file and install it again ([setup guide](claude-desktop-setup.md)). Quit and reopen Claude Desktop. |
| Claude Desktop (config file), Claude Code, Cursor, Codex and other MCP apps | Set the server arguments to `["-y", "@totalreclaw/mcp-server@latest"]`, then quit and reopen the app. |
| Hermes | Send your agent: `Update TotalReclaw. See https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md`. Then restart the gateway when it asks. |
| OpenClaw | Run `openclaw plugins update totalreclaw`, then restart the gateway. On OpenClaw 2026.9 and newer add `--accept-capabilities`. If OpenClaw says that the plugin is pinned to a version, run `openclaw plugins update @totalreclaw/totalreclaw@latest --accept-capabilities`. |
| Web vault | Nothing to do. Reload the page. |
| ZeroClaw, and NanoClaw's own memory hooks | There is no new version yet. They stop working after the move. |

The versions you need are MCP server 3.11.0, OpenClaw plugin 3.6.0 and Hermes 2.8.0, or newer (none is released yet). `totalreclaw_status`, or `openclaw totalreclaw status`, shows that an app works.

## 3. Import the file in one app

Use **one** app for the import. The web vault cannot import.

- **MCP apps:** ask `Import my TotalReclaw export from /full/path/to/the-file.json`. The first answer is a preview and nothing is stored. Say yes to import. Keep the app open until it is done.
- **Hermes:** ask `Import my TotalReclaw export from /full/path/to/the-file.json`. It shows what it would do and writes nothing until you say yes.
- **OpenClaw:** run this yourself in a terminal, not through the agent:

  ```
  openclaw totalreclaw import from totalreclaw --file /full/path/to/the-file.json
  ```

  It shows the numbers and asks before it writes.

The preview can say that the file was made by an older version and may not hold every memory. That is expected for a web vault file. Memories with sensitive data are left out unless you name them.

### Large accounts

The import is open to every plan, and it counts toward your monthly limit. A free account can save 250 memories a month, and what you already saved that month counts too. If the file is larger than what is left, the rest waits:

- **MCP apps and Hermes:** after the limit resets, ask to import the same file again and say yes.
- **OpenClaw:** after the limit resets, run the same command again.

Memories that are already imported are not stored twice. Keep the file until the app says that the import is complete.

## 4. Check with a search

Ask your agent about two or three things that you know are in the file. Check them in each app that you use.

## 5. Keep or delete the file

The file is **readable text. It is not encrypted.** Anyone who can read it can read your memories. Keep it where only you can read it, or delete it, also the copies that you made on other computers.

## More

[Exporting your memories](exporting-memories.md) describes the export and import of each app in detail.
