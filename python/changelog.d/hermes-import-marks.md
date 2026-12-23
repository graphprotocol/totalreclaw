### Fixed

- **An import no longer marks a conversation as imported when its memories are not stored** ([#1064](https://github.com/graphprotocol/totalreclaw/issues/1064)).
  - No configured model, an empty answer and an unreadable answer now count as a failed extraction, not as "nothing worth saving". An answer with no facts is still a finished result.
  - When the monthly memory allowance ends during an import, the unfinished conversations stay open and the import stops asking the model. The answer, `totalreclaw_import_status` and the import state say how many parts are open, how many memories were not stored, and why. The status is "completed" only when nothing is open.
  - Running the same import again skips the parts that are already fully stored (also for Gemini exports) and continues with the others.
