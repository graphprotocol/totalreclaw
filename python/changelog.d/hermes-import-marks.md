### Fixed

- **An import no longer marks a conversation as imported when its memories are not stored** ([#1064](https://github.com/graphprotocol/totalreclaw/issues/1064)).
  - A part is finished only by a complete answer with a fact list. A cut-off answer, prose, a refusal or an error keeps it open, and the import says when another model may help.
  - No configured model, an empty answer and an unreadable answer now count as a failed extraction, not as "nothing worth saving". An answer with no facts is still a finished result.
  - When the monthly memory allowance ends during an import, the unfinished conversations stay open and the import stops asking the model. The answer, `totalreclaw_import_status` and the import state say how many parts are open, how many memories were not stored, and why. The status is "completed" only when nothing is open.
  - Running the same import again skips the parts that are already fully stored (also for Gemini exports) and continues with the others.
- **The list of imported conversations belongs to one account.** After a change of account on the same computer, the same export no longer skips everything. A list from an earlier version names no account: it is used only when the account's vault already holds memories imported from that source. If the vault cannot be read, nothing is imported and the import says so. `totalreclaw_import_status` shows how many parts were already imported.
- **Memories left out as sensitive have their own count** (`sensitive_left_out`, no longer part of `dups_skipped`), and the import says how many and of which category. The value is never shown.
- **A model reply cut off at a length limit is a failed call for every model**, not only for Claude, also without a stop reason. It is asked once more with twice the limit. This applies to automatic extraction too, which then keeps the messages for a later try.
