# Update to the launch release

**Not released yet.** Nothing on this page applies until we announce the move. The new app versions are not published yet.

## Export before the move

**With this release we move your memories to a new service. After the move, the apps do not see the memories that you saved before it.** They are not in a search, not in the list of your newest memories and not in an export.

To keep them, **export them before the move**, and import the file after it. We announce the day and the time of the move in advance. You cannot export them after the move.

Memories saved after your export are not in the file, and the apps do not see them after the move. Your apps also save memories on their own. So export as late as you can, and then do not use your apps until the move. If more was saved, export again before the move.

The old records stay on chain, encrypted, with their old search tags. The apps do not read them.

## 1. Export (before the move)

Use the web vault for this, whatever app you use: not every released app can export all your memories.

1. Open [app.totalreclaw.xyz](https://app.totalreclaw.xyz) and sign in.
2. Go to **Settings**, then **Export .json**. The Markdown file is for reading only and cannot be imported.
3. Open the file in a text editor. Check that you can read your memories and that some you know are in it. The box that asks you to confirm the download shows how many memories are in the file.

If the page says that the export is incomplete or that some memories cannot be read, try again. If the number looks too low, ask for help before the move: open an [issue](https://github.com/graphprotocol/totalreclaw/issues), and never put a memory or your recovery phrase in it.

Keep the file until step 4 is done. Keep it outside the TotalReclaw folder (`~/.totalreclaw`): Hermes 2.7.0 and older delete a file with this name from its `exports` folder after a day. If the app that will import it runs on another computer, for example a server, copy the file there.

## 2. Update all apps (after the move)

Update **every** app that uses your account, one after the other. An app that you do not update stops working after the move. You keep your recovery phrase and your settings: do not set up a new account.

| App | How to update |
|---|---|
| Claude Desktop (extension) | Download the newest extension file and install it again ([setup guide](claude-desktop-setup.md)). Quit and reopen Claude Desktop. |
| Claude Desktop (config file), Claude Code, Cursor and other MCP apps | Set the server arguments to `["-y", "@totalreclaw/mcp-server@latest"]`, then quit and reopen the app. |
| Codex (with the TotalReclaw plugin) | Run `codex plugin marketplace upgrade`, then quit and reopen Codex. |
| Hermes | Send your agent: `Update TotalReclaw. See https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md`. Then restart the gateway when it asks. |
| OpenClaw | Run `openclaw plugins update totalreclaw`, then restart the gateway. On OpenClaw 2026.9 and newer add `--accept-capabilities`. If OpenClaw says that the plugin is pinned to a version, run `openclaw plugins update @totalreclaw/totalreclaw@latest --accept-capabilities`. |
| Web vault | Nothing to do. Reload the page. |
| ZeroClaw, and NanoClaw's own memory hooks | There is no new version yet. They stop working after the move. |

The versions you need are MCP server 3.11.0, OpenClaw plugin 3.6.0 and Hermes 2.8.0, or newer (none is released yet). Step 4 shows whether an app works.

## 3. Import the file in one app

Use **one** app for the import. The web vault cannot import. A large file can take some hours: keep the app open until it is done.

- **MCP apps:** ask `Import my TotalReclaw export from /full/path/to/the-file.json`. The first answer is a preview and nothing is stored. Say yes to import. Keep the app open until it is done.
- **Hermes:** ask `Import my TotalReclaw export from /full/path/to/the-file.json`. It shows what it would do and writes nothing until you say yes.
- **OpenClaw:** run this yourself in a terminal, not through the agent:

  ```
  openclaw totalreclaw import from totalreclaw --file /full/path/to/the-file.json
  ```

  It shows the numbers and asks before it writes. If you have no terminal on your OpenClaw server, import in an MCP app on your own computer instead.

The preview can say that the file was made by an older version and may not hold every memory. That is expected.

**Read what was left out.** The app says how many memories it did not import, and why, for example sensitive data such as a password or a card number. Those memories are then only in your file. To store one with sensitive data, name its number as the app describes. For others, open the file and ask your agent to remember the text. If you use OpenClaw, one entry that cannot be read can be normal: the plugin keeps a record of its own that is not a memory.

### Large accounts

The import is open to every plan, and it counts toward your monthly limit. A free account can save 250 memories a month, and what you already saved that month counts too. If the file is larger than what is left, the rest waits:

- **MCP apps and Hermes:** after the limit resets, ask to import the same file again and say yes.
- **OpenClaw:** after the limit resets, run the same command again.

Memories that are already imported are not stored twice. Keep the file until the import is finished and everything that you want is in your apps. "Finished" with memories left out does not mean that all are stored.

## 4. Check with a search

Ask your agent about two or three things that you know are in the file. Check them in each app that you use.

## 5. Keep or delete the file

The file is **readable text. It is not encrypted.** Anyone who can read it can read your memories. Keep it where only you can read it, or delete it, also the copies that you made on other computers.

## More

[Exporting your memories](exporting-memories.md) describes the export and import of each app in detail.
