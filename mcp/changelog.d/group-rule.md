### Changed

- **Memory works in direct chats. Groups need to be allowed by the owner.** The automatic capture saves nothing from a group chat that is not in `~/.totalreclaw/groups.json`, and nothing from a scheduled job unless the owner allows jobs.
- Turns without a known source are not captured. Web chats with the Codex runtime of OpenClaw are such turns, so they are not captured automatically.
- `totalreclaw_status` lists the groups whose messages are not saved, and says when scheduled jobs were left out or `~/.totalreclaw/groups-marks.json` cannot be used.
- Chat text that was still waiting to be read at the update is not read.
- New command for the owner: `npx @totalreclaw/mcp-server groups` lists the groups; `groups allow <number>`, `block <number>`, `remove <number>`, `allow jobs` and `block jobs` change the setting, in your own terminal only. It is not a tool. It refuses a pipe and a shell that a coding agent or OpenClaw marks as its own; that is not a complete block. It exits 1 when it did not do what was asked. The settings are the ones the OpenClaw plugin uses.
