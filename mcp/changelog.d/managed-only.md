### Changed

- **Self-hosted mode is not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).** With `TOTALRECLAW_SELF_HOSTED` set to any value except `false`, `0`, `no` or `off`, the server starts, but every tool answers that the mode is not available and how to use the managed service. It sends nothing, creates no keys, writes no file and captures no chats, and it does not switch to the managed service by itself. `setup` stops with the same message.
- The code of the old self-hosted mode is removed, and with it the package `@totalreclaw/client`. The managed service works as before.

### Security

- The fixed default password of self-hosted mode is gone ([#943](https://github.com/graphprotocol/totalreclaw/issues/943)).
