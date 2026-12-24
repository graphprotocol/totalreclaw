### Fixed

- **Memory keeps every turn when two chats are active at the same time.** A turn that comes in while the model reads another chat is read later, in its own chat. Before, it could be skipped. A summary of a quiet chat is written once, and no turn of another chat is lost when one chat ends.
- **Each memory keeps the conversation it came from.** A new chat no longer gives its conversation id to the chat before it, and turns that wait in the queue keep theirs.
- **The summary tool uses the chat that asks for it.** Before, it used the chat of the last finished turn. In the first turn of a chat it says that the chat is too short for a summary.
- **A confirmation counts only after a new message from the user.**
- **An earlier part of a chat gets its summary later when the model or the vault was away.** It comes back once. A text that the model refuses does not stop the summaries after it.
