### Fixed

- **The last turns before an automatic compaction are saved (#1056).** Some OpenClaw versions send a compaction or a reset without the messages. The plugin then reads the turns it has seen and not yet extracted. They are kept in memory only, so a restart of the gateway before the compaction loses them. No session summary is made from them.
