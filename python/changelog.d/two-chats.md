### Fixed

- **Memory keeps every turn when two chats are active at the same time.** A turn that comes in while the model reads another chat is read later, in its own chat. Before, it could be skipped. A summary of a quiet chat is written once, and the end of one chat no longer drops a new turn of another.
- **Each memory keeps the conversation it came from.** A new chat no longer gives its conversation id to the chat before it, and turns that wait in the queue keep theirs.
- **The summary tool uses the chat that asks for it.** Before, it used the chat of the last finished turn. In the first turn of a chat it says that the chat is too short for a summary.
- **A confirmation counts only after a new message from the user.**
