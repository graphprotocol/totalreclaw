### Fixed

- **The hints that Hermes gets during a chat match the tools.** For "remember X" and for a correction the agent calls `totalreclaw_remember`; other facts are left to automatic extraction. The recap hint no longer says that the tool returns the summary text. `totalreclaw_import_from` now lists `resume_id`, which `totalreclaw_import_status` asks for.
- LLM-guided dedup is no longer named as a Pro feature in the Hermes texts: every plan has it.
