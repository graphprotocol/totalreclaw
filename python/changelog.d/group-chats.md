### Changed

- **Memory works in direct chats. Groups need to be allowed by the owner.** In a group, a channel or a thread the Hermes plugin does not recall, save or summarize, and its tools answer `memory_off_in_group`. The owner allows a group in `~/.totalreclaw/groups.json`; no restart is needed. Sub-agents and scheduled jobs follow the chat they come from. If you use the agent in a group, allow that group after the update. Stored memories do not change. Guide: `docs/guides/hermes-setup.md`, "Group chats".
