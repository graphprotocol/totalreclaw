### Changed

- **Memory works in direct chats. Groups need to be allowed by the owner.** The automatic capture saves nothing from a group chat that is not in `~/.totalreclaw/groups.json`, and nothing from a scheduled job unless the owner allows jobs.
- Turns without a known source are not captured. Web chats with the Codex runtime of OpenClaw are such turns, so they are not captured automatically.
