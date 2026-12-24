### Fixed

- **Only one program reads the OpenClaw session files at a time (#1035, #929).** The plugin takes the same lock and state file as the MCP server. After a start, a take-over, or a time without capture (not paired, no model), a session file without a saved position is read from its end; a file with one goes on there. The state file is 0600, and if it is damaged the sessions concerned continue from their end.
- **A turn is not captured by both the hook and a reader (#929).** Where the `agent_end` hook fires, the backup poller reads nothing, and the MCP server's reader on the same machine stands aside too.
- When the plugin cannot find its place in a changed history, the log line says how many messages were left out, once.
- Known limit: after a gateway restart, turns that the `agent_end` hook had not extracted come only from its read of the last 6 messages.
