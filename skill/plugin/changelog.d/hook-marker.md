### Fixed

- **One capture of each turn when the plugin and the MCP server both run (#929, #1035).** While the `agent_end` hook captures, the session file readers stand aside. While the hook cannot store, it keeps its turns. A session of a scheduled job is read only from the time jobs were allowed.
