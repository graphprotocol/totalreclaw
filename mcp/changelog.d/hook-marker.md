### Fixed

- **The MCP server no longer captures turns that the OpenClaw plugin already captures (#929, #1035).** While the plugin's `agent_end` hook captures, the server's session file reader stands aside.
