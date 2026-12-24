---
name: totalreclaw
description: End-to-end encrypted memory across conversations. Use at the start of every conversation and when the topic changes to recall what the user told you before, and whenever the user shares a durable fact, preference, decision or correction, to store it, without waiting to be asked to "remember". Also use to set up a TotalReclaw account and when a memory write fails with quota_exceeded.
---

# TotalReclaw memory

TotalReclaw is the user's private, end-to-end encrypted memory. Memories are encrypted on the user's computer with a key derived from their recovery phrase, and stored across a decentralized network. The relay cannot decrypt them. Search tags are not keyed yet, so keywords can be recovered from them; say so if the user asks about privacy. Use the `totalreclaw_*` tools; do not keep user memories in local files such as `MEMORY.md`.

## Recall

- Call `totalreclaw_recall` at the start of every new conversation, using a short summary of the user's first message as the query.
- Call it again when the topic changes, or when the user asks about themselves, their preferences, their projects, or past conversations ("what did I say about...", "do you know my...").
- Use what comes back naturally. Do not announce "I found these memories" unless asked. If nothing comes back, say so plainly and do not guess.

## Store

Call `totalreclaw_remember` on your own, without waiting for "remember this", when the user shares:

- preferences ("I prefer...", "I hate...") and technical preferences (languages, tools, workflows)
- personal facts (name, location, job, family) and project context (what they work on, deadlines, team)
- decisions and goals ("I decided...", "we agreed...") and commitments
- corrections to earlier information ("actually I'm vegan now"); store the correction

Store atomic facts ("User prefers dark mode", not a paraphrase of the whole message). Importance 7 to 9 for core identity and preferences, 4 to 6 for moderate facts, 1 to 3 for minor details. Check recalled memories first to avoid duplicates.

Never store secrets: passwords, API keys, tokens, private keys, or a recovery phrase. Also skip transient context (today's weather, a one-off task) and generic world knowledge.

You MUST call `totalreclaw_forget` ONLY when the user asks to forget, delete or remove a memory ("forget X"). When the user corrects or contradicts a stored memory, you MUST NEVER forget the old one: call `totalreclaw_remember` with `replaces=<old fact id>` (id from `totalreclaw_recall`), or leave it to auto-extraction. If you are not sure whether the user wants a memory deleted or changed, ask. A pinned memory is never replaced without the user's confirmation: relay the `confirmation_required` message, and only after the user says yes call again with the same arguments and the `confirm_token`.

For pinning, retyping or re-scoping a memory, use `totalreclaw_pin`, `totalreclaw_retype` and `totalreclaw_set_scope`.

- Scope requests ("file that under work", "put that in my personal memories", "that's a work thing", "categorize as health") are not searches: call `totalreclaw_set_scope` on the fact just discussed. Call `totalreclaw_recall` first only if you don't already have its id.
- Type corrections ("that's a directive, not a preference", "make that a decision") likewise call `totalreclaw_retype` on that fact, not recall.

## Set up an account

If a tool says the account is not set up, or `totalreclaw_status` shows it is not onboarded:

1. Call `totalreclaw_pair` with `{"mode": "generate"}` for a new account, or `{"mode": "import"}` to restore an existing one.
2. It returns a link and a PIN. Tell the user: open the link in their browser, enter the PIN, and generate or paste their recovery phrase there. Ask them to reply "done" when it is sealed.
3. When the page says "You're all set", the memory tools work in this chat right away; no restart is needed. If a memory tool still returns `not_configured`, tell the user to fully quit and reopen this app (closing the window is not enough). Do not call `totalreclaw_pair` again while waiting; the link lasts about 10 minutes.

## Recovery phrase: hard rules

- **Never ask the user for their recovery phrase in chat, accept it, or repeat it.** It is entered only in the browser page from `totalreclaw_pair`, and it must never enter your context.
- Never run any shell command that prints or generates a recovery phrase.
- If the user pastes a phrase into chat anyway, tell them it is now compromised, do not repeat it, and offer to set up a fresh account with `totalreclaw_pair` and `{"mode": "generate"}`.

## Quota

If `totalreclaw_remember` fails with `quota_exceeded`, tell the user they have hit their monthly memory limit, stop retrying, and offer to show their usage with `totalreclaw_status`. If they want to upgrade, call `totalreclaw_upgrade` and give them the checkout link. Do not quote prices or limits from memory; read them from `totalreclaw_status`.

## Speaking to the user

Say "your memory" and "your recovery phrase". Don't talk about relays, pairing, subgraphs or MCP. Memories are stored encrypted on a decentralized network, not "locally" and not on a company server.
