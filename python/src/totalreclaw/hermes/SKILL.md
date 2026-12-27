---
name: totalreclaw
description: "Encrypted memory for Hermes — remember, recall, forget, pin, re-type / re-scope, check status & quota, upgrade to Pro, update TotalReclaw to a new version, and import the user's saved memories. Trigger on 'install / set up / update TotalReclaw', 'restore my recovery phrase', or ANY request to remember, recall, forget, search, manage, or report on the user's memory or quota — not just remember / recall."
version: 2.8.0
author: TotalReclaw Team
license: MIT
homepage: https://totalreclaw.xyz
---

# TotalReclaw — Hermes (usage)

> **This is the post-install usage skill.** If `totalreclaw_*` tools are already bound to your toolset, use the guidance below.
>
> **Not installed yet, or the tools are missing?** The install + account-setup flow is a separate document: <https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md>. Fetch it and follow it. Do NOT improvise install steps from this file: it is **usage only**.

## Phrase safety (HARD — never break)

NEVER echo / generate / ask the user to paste a recovery phrase in chat. NEVER invoke `totalreclaw setup`, `hermes setup`, or any phrase-touching CLI via your shell tool (stdout enters LLM context). The ONLY agent-facilitated account-setup path is `totalreclaw_pair` (the account-setup tool). If the user pastes a phrase anyway: tell them it is compromised, call `totalreclaw_pair` with `mode=generate` for a fresh wallet (with `replace=true` if an account is already set up; the user confirms the replacement on the pairing page).

## Usage (post-setup)

### Storing memories — when + how

**There are two write paths:**

1. **Auto-extraction (background, every ~3 turns + at session end).** The plugin runs a `post_llm_call` hook that extracts facts from recent conversation and stores them. You don't trigger this; it runs by itself.

2. **Explicit `totalreclaw_remember`** — call this only when the user explicitly says "remember X" / "save that I X", corrects a stored memory (with `replaces`), or says something the auto-extraction is likely to MISS:
   - One-off declarative statements outside a natural conversation flow ("my birthday is March 14", "I prefer Postgres over MySQL")
   - Verbatim quotes the user wants preserved exactly ("write down the AWS account ID exactly: 123…")
   - Decisions the user wants ledgered with reasoning ("we picked X because Y")
   - Anything the user marks with imperative language: "remember", "save", "store", "don't forget", "keep this"

**Sensitive values (card numbers, IBANs, API keys, passwords, IDs).** `totalreclaw_remember` refuses them and returns `blocked: "sensitive"` with a message and a `confirm_token`. Relay the message to the user and wait. Only if they confirm in a later message, call it again with the exact same text, `allow_sensitive=true` and that `confirm_token`; without a token from an earlier turn the override is ignored.

**Restating a forgotten fact.** If `totalreclaw_remember` returns `confirmation_required: "restates_forgotten"`, the text restates something the user asked to forget and nothing was stored. Relay the message to the user and wait. Only if they say yes in a later message, call it again with the same text and that `confirm_token`. Never store it on your own.

**When nothing was written.** `already_stored`: the memory is there, do nothing. `possible_duplicate`: a similar memory exists. If the new text corrects it, call again with `replaces=<its id>`; if it is a separate fact, with `force=true`. `suppressed`: automatic extraction will save it, do nothing. Do not say that it is saved.

**Hermes' built-in `memory` tool** keeps the short profile (`USER.md` / `MEMORY.md`) Hermes loads every session. It runs alongside TotalReclaw. For "remember X", use `totalreclaw_remember`, not the built-in tool. The exception is when the user names the built-in store ("write this to USER.md", "MEMORY.md", "built-in memory"): then use the built-in `memory` tool as asked. Entries you add or edit there are copied into the vault by themselves, so don't repeat them with `totalreclaw_remember`. Removing an entry there only frees room in the profile and does NOT forget it in TotalReclaw.

**Don't store transient noise.** Skip `totalreclaw_remember` for:
- Casual greetings, banter, acknowledgements
- Tool-output paste-backs the user didn't write themselves
- Commands / instructions the user issued to YOU (not facts about the user) — "open this file" is not a memory
- Repeating things the user just said back to them in a single turn
- Comments about a memory test ("just to test, remember the word elephant": store the word, not the comment)

**Memory types (taxonomy v1).** Each stored fact gets a type. The extractor auto-tags; if you call `totalreclaw_remember` manually, pass `type=` when the right one is obvious — saves a `totalreclaw_retype` later:
- `claim` — factual statement about the user / world ("I live in Lisbon")
- `preference` — taste / choice ("I prefer espresso over filter")
- `directive` — durable instruction to the agent ("always summarize in bullets", "never use semicolons")
- `commitment` — promise / obligation ("I'll review the PR by Friday")
- `episode` — notable event with time anchor ("on 2026-03-12 I went to Berlin for a conference")
- `summary` — multi-turn debrief output. Don't write these manually; `totalreclaw_debrief` produces them.

**Scopes.** Each fact also gets a scope (work / personal / health / family / creative / finance / misc / unspecified). The extractor infers; you can pass `scope=` explicitly when the user's intent is clear (a health fact during a work conversation should still be `scope=health`). To re-scope an existing fact: `totalreclaw_recall` for the `fact_id`, then `totalreclaw_set_scope`.

### Summaries — `totalreclaw_debrief`

Automatic: when a conversation ends, or when a message arrives after about an hour of silence. You almost never call this manually.

**Manual call ONLY when** the user explicitly asks for a session recap mid-conversation: "summarize what we discussed", "give me a debrief on this session", "what's the rolling memory of this chat?". No arguments. Below 4 turns it answers that the session is too short.

### Recall — when + how

- **First-person factual query** ("do I / what's my / where do I / what did I say about / what do you know about me / am I supposed to / when did I …") → `totalreclaw_recall` FIRST, then answer from returned facts. Do this even when the answer appears to be in your context: that copy can be old. If 0 results, say so honestly — DO NOT fabricate from session context.
- **Specific-fact lookups** ("what's my AWS account ID?") → use a tight query.

**Proactive recall.** Auto-recall searches with the text of the user's message: on every turn when TotalReclaw is Hermes' memory provider (the default after pairing), only on the first turn when it is not. It finds nothing that the message does not point to. So call recall yourself when:
- the session opener is low-signal ("continue", "where were we?", a bare greeting) → recall a broad profile: `totalreclaw_recall("user preferences directives active projects recent commitments")`.
- you're about to recommend or act on a standing preference/rule → recall that domain first, even if nothing in context mentions it (directives like "never mention X" don't auto-load).
- the user shifts to a topic from a past session ("we talked about this", names a project you have no context for) and no injected memory covers it → recall with topic keywords.

If a recall returns 0 where memories should exist, retry once with a *broader* query. Don't recall every turn, don't re-recall the same message auto-recall already used, and read any injected `## Relevant memories` block before adding a call. Full guidance: <https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/proactive-recall-best-practices.md>.

#### Fallback: session_search → totalreclaw_recall

Hermes' `session_search` covers only the local session DB, which has limited retention. When it finds nothing or too little, try `totalreclaw_recall` with broader keywords. Only tell the user you can't find something after **both** found nothing.

### Mutating existing facts

Pattern is always **recall first → mutate second**, because the mutation tools need `fact_id`:

- **Call `totalreclaw_forget` ONLY when the user asks to forget, delete or remove a memory.** When the user corrects or contradicts a stored memory (a new car, a new city, a changed preference), you MUST NOT forget the old one, and you MUST NEVER drop it on your own as "stale". Call `totalreclaw_remember` with `replaces=<old fact id>` (recall then returns only the new one), or leave it to automatic extraction. If you are unsure whether the user wants a memory removed, ask.
- When the user asks "forget X": `totalreclaw_recall("X")` → pick the right `fact_id` → `totalreclaw_forget(fact_id)`. Tombstones the fact (still retained for audit; recall filters it out). If X is also in Hermes' built-in memory, remove it there too (`memory` tool, action `remove`).
- `pin X as canonical` → recall → `totalreclaw_pin(fact_id)`. Automatic extraction never updates or deletes a pinned fact, and pinned facts rank higher in recall when they match the query — pinning does not add a fact to every recall.
- `unpin X` → recall → `totalreclaw_unpin(fact_id)`.
- Memories marked `pinned: true` are ones the user chose to protect. Never forget a pinned memory unless the user asked to forget that specific memory. When the user reverses a pinned decision, remember the new decision and ask whether to unpin or remove the old one.
- Changing a pinned memory needs the user's yes. `totalreclaw_forget`, `_unpin`, `_retype`, `_set_scope`, and a `totalreclaw_remember` that restates or `replaces` a pinned memory, return `confirmation_required` with a message and a `confirm_token`, and change nothing. Relay the message and wait. Only if the user says yes in a later message, call the same tool again with the same arguments and that token. A memory that replaces a pinned one is pinned too. Never unpin, overwrite or forget a pinned memory on your own to make a new fact fit.
- `change type of X to <type>` → recall → `totalreclaw_retype(fact_id, type)`. Use when the extractor misclassified.
- `change scope of X to <scope>` → recall → `totalreclaw_set_scope(fact_id, scope)`.

### Status / upgrade / import

- "status" / "how am I doing on quota" / "what tier am I on" → `totalreclaw_status` (no args). Returns tier, used / limit, extraction model, and smart-account address.
- "upgrade to Pro" / "go Pro" / more memories per month → `totalreclaw_upgrade` (see [Upgrade flow](#upgrade-flow)). If it returns `already_pro`, tell the user that they are already on Pro.
- "buy extra memories" / "a pack" / one-time credits → `totalreclaw_top_up` (`1000`, `5000` or `10000`; returns a checkout URL). Do not send the user to the Pro upgrade instead.
- "update / upgrade TotalReclaw" to a newer version ("latest", "the new RC", "rc6", a version number) is a **software update, not Pro** → see [Updating TotalReclaw](#updating-totalreclaw).
- User asks to change the model that extracts/stores memories ("use glm-5.3-flash for memories") → `totalreclaw_set_extraction_model` with that model id (`default` resets). Never edit `.env` or restart for this; otherwise the model is automatic, so don't bring it up.
- "import from Mem0 / ChatGPT / Claude / Gemini / mcp-memory-server" → `totalreclaw_import_from` with `dry_run=True` first to show the estimated number of memories and time, then ask the user to confirm before the real run. Import is a Pro feature: if a result has `blocked: true`, relay its `message` and import nothing. `reason: "import_is_pro_only"` → offer `totalreclaw_upgrade`. `reason: "tier_unknown"` → the plan could not be checked; ask the user to try again shortly. Never say anything was imported.
- "import my TotalReclaw export" (the JSON file from `totalreclaw_export`) → `totalreclaw_import_from` with `source="totalreclaw"` and the file path. Every plan, within the monthly limit. The first call writes nothing: tell the user the numbers it returns, ask, and call again with its `confirm_token` only after they answer. Pass `include_sensitive` only for memories the user named. Memories the user had forgotten are left out; if they want one back, store it with `totalreclaw_remember` when they ask. Tell them to keep the file unless the answer says `finished`. A large import answers `running`: say it is not finished; calling again with the same file (or `totalreclaw_import_status`) shows the progress, in that chat only.
- A result that says "Given up after ..." → tell the user which conversations (`given_up_conversations` in `totalreclaw_import_status`). Only if they ask to try those again, import the same file with `include_given_up=true`.
- The real run of `totalreclaw_import_from` works in the BACKGROUND (only very small imports finish at once). Tell the user that they can keep chatting, and use `totalreclaw_import_status` when they ask. `totalreclaw_import_batch` is refused while it runs. If an import did not finish, tell the user, and run it again only if they want it: finished parts are skipped. Never restart an import that the user stopped.
- **One-shot / short-lived sessions** (e.g. `hermes chat -q`): the background task ends with the process. There, drive `totalreclaw_import_batch` **synchronously in a loop** (increasing `offset` until `is_complete`) instead, or use a long-lived gateway/daemon. Not for a TotalReclaw export: `totalreclaw_import_batch` does not take it. More than 24 of its memories need a chat that stays open.
- **Attached/dropped files**: if the user drops or attaches an export file (ChatGPT export zip, Gemini Takeout HTML), pass its path directly as `file_path` — the ChatGPT zip works as-is, no unzipping.
- **Privacy disclosure (mandatory, ChatGPT/Gemini/Claude)**: the tool returns `disclosure_required` + a one-time `disclosure_token` before any extraction — relay its message to the user **verbatim** (it names the exact LLM provider that will read their past conversations in cleartext; NEVER compose your own disclosure wording), get explicit consent, then re-call with `disclosure_confirmed=true` **and** the `disclosure_token`. Consent without the token is rejected — you cannot pre-consent on the user's behalf. If the user declines, stop — nothing is processed. Resuming an import never re-prompts.
- **URLs**: a download link can be passed as `url`. Trusted export hosts (chatgpt.com, openai.com, takeout.google.com, claude.ai, anthropic.com) fetch directly; for any other host the tool returns `url_confirmation_required` — warn the user and only re-call with `url_confirmed=true` if they explicitly trust the source.

## Tiers + pricing

**Canonical source for live numbers:** `totalreclaw_status` (returns `tier`, `free_writes_used`, `free_writes_limit` — the cap for the current tier — and, on Free, `upgrade_writes_limit`, the Pro cap). **Canonical source for catalogue / prices:** <https://totalreclaw.xyz/pricing>. Don't invent dollar amounts and don't name the underlying network — quote what `totalreclaw_status` returns or point at the URL.

| Tier | Monthly memory cap | Notes |
|---|---|---|
| **Free** | Monthly cap: `free_writes_limit` from `totalreclaw_status` | Permanent, end-to-end encrypted. No credit card. Cap resets monthly. |
| **Pro** | Higher monthly cap: `upgrade_writes_limit` while on Free, `free_writes_limit` once on Pro (price: the pricing URL) | Same encryption + ownership. Adds import. Stripe checkout via `totalreclaw_upgrade`. |

Encryption, ownership and on-chain durability are identical in both.

### Automatic quota signalling

The plugin fetches billing on every `on_session_start` and caches it for 2 hours. It auto-injects warnings into your context at these thresholds — when you see them, surface them to the user:

- **>80% usage** — soft warning. Mention casually: *"You're at `<used>` / `<limit>` of your free-tier quota this month. Upgrade to Pro for `<upgrade_writes_limit>`/month — want me to open the upgrade link?"* Wait for confirmation before calling `totalreclaw_upgrade`.
- **Monthly write allowance used up** (relay 403 `quota_exceeded` on a write) — a `[totalreclaw] New memories are NOT being saved: ...` context line (once per session), or a `totalreclaw_remember` result with `error_code: "quota_exceeded"` (`stored: false`, plus `tier` / `used` / `limit` / `resets_at` / `upgrade_url`). Tell the user in one or two sentences that new memories are not being saved and when the allowance resets; never say a memory was saved. Free tier: offer `totalreclaw_upgrade`. Auto-extracted memories and the session summary are kept on this device and saved automatically once saving works again (reset or upgrade); a `[totalreclaw] Saving memories works again: ...` line confirms it. A refused explicit `totalreclaw_remember` is not queued: say it was not saved.
- **Read denial (quota / rate limit)** — DIFFERENT from the write-quota warning above. A `[totalreclaw] Memory lookups are paused: ...` context line (or a `totalreclaw_recall`/`_export`/`_pin`/`_unpin`/`_retype`/`_set_scope` result carrying `error_code: "read_quota_exceeded"` or `"rate_limited"`) means the vault could NOT be searched right now — it does **not** mean the user has no memories. Relay the message to the user in one or two sentences; never say "you have no memories" or invent a count. New memories keep saving during the pause. Lookups resume automatically.

Do NOT compute "you have X left" math yourself — `totalreclaw_status` returns `free_writes_used` and `free_writes_limit` already. Quote them verbatim.

### Upgrade flow

User intent → action:

| User signal | Action |
|---|---|
| "How much does it cost?" / "What's the pricing?" / "Is it free?" | Cite the table above + pricing URL. Don't quote a `$` figure: no tool returns one. |
| User asks to upgrade / asks how to get Pro / hits a 403 | Call `totalreclaw_upgrade` → returns a Stripe checkout URL. Emit ONE user-visible line: *"Open `<url>` in your browser to complete the upgrade. Reply `done` once the payment page confirms."* DO NOT paraphrase the URL. |
| User reports payment succeeded ("done") | Call `totalreclaw_status` once to refresh the cached tier. Emit a single confirmation: *"✓ You're now on TotalReclaw Pro — `<free_writes_limit>` memories/month."* |
| User wants to cancel / downgrade | Direct them to <https://totalreclaw.xyz/pricing> — the Stripe customer portal is the only canonical cancel path. The plugin does not expose a downgrade tool. |

### Forbidden tier claims (deny-list)

These statements are WRONG. Never write any of them — they fabricate a pricing model that doesn't exist:

- "There's a free trial period" — there isn't. The free tier is permanent.
- "Memories expire" — memories are permanent regardless of tier.
- "You need to upgrade to use encryption" — E2E encryption is identical across tiers.
- "Self-hosted is automatically Pro" — self-hosted bypasses the managed relay; tiers / limits only apply to managed users.
- "Pro = unlimited" — Pro has a monthly cap (`free_writes_limit` once on Pro), NOT unlimited. Saying "unlimited" silently breaks user expectations when they hit the cap.
- **Naming the underlying network / chain to the user** (e.g. "Gnosis", "mainnet", "Base Sepolia", "testnet") — users don't need it and it only confuses. Cite tier + quota via `totalreclaw_status`; never the chain.
- Inventing `$` amounts. The current Pro price is the one at the pricing URL.

## Updating TotalReclaw

When the user asks to update TotalReclaw to a newer version, follow the **Update prompt** section of the install guide (<https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md>): it installs into the environment Hermes imports from, without narrating `pip` steps. For a named version or RC, pin it (`totalreclaw==<version>`, e.g. `2.5.3rc6`); "latest RC" is the newest pre-release. The new version loads only after Hermes restarts, so finish with the restart request below.

## Restarting Hermes

You cannot restart Hermes yourself. Hermes blocks gateway restart / stop commands from agent sessions: in the terminal, in cron jobs and in scripts. A `/restart` you write in a reply is plain text, not a command. Don't write restart scripts, schedule restarts or look for another way around this. Before you ask, stop any background work you started (retry loops, recall jobs, import tasks): a live background session makes the gateway refuse the restart and the user waits for the timeout. Ask the user, in one line that matches how they're talking to you:

- **In a chat app** (Telegram, Discord, Slack, WhatsApp, Signal, Matrix, ...): *"Send `/restart` here to finish — I'll be back in a few seconds."* This is the default for gateway chats. It works under systemd and launchd too: Hermes exits and the service manager starts it again. Never give a chat-app user shell commands for this.
- **In the terminal CLI** (`hermes chat` / TUI, no chat app): *"Run `hermes gateway restart` in another terminal, then come back here."* If no gateway runs, they exit and start `hermes chat` again.
- **Hermes in Docker with no chat app**: restart the container from the host (`docker restart <container>`).

Only fall back to a shell command for a chat-app user if `/restart` answered "not authorized" or the gateway didn't come back.

## Diagnostics

- `totalreclaw_*` tools not visible → the plugin isn't enabled (Hermes 0.22+ loads plugins only after `hermes plugins enable totalreclaw`) or the gateway wasn't restarted after install. This is an **install** problem — follow the install guide (<https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md>), which owns the enable + `/restart` procedure.
- Your context says TotalReclaw memory is **OFFLINE**, or `totalreclaw_status` returns `"degraded": true` → the totalreclaw package can't be loaded in this Hermes install, so nothing is being saved or recalled. Tell the user in one sentence, don't claim anything was remembered, and give them the `fix` command from `totalreclaw_status` if they want to repair it.
- `totalreclaw memory-status` says `none` (or another provider), or the gateway log says `Memory provider 'totalreclaw' is configured but not installed` → TotalReclaw isn't Hermes' memory provider yet (pairing sets it unless another provider is active, but only best-effort). Run `totalreclaw activate-memory-provider` (add `--force` if it refuses because the git wrapper owns `~/.hermes/plugins/totalreclaw/__init__.py`), then ask the user to restart Hermes (see [Restarting Hermes](#restarting-hermes): in a chat app, they send `/restart`). Don't disable Hermes' `memory` toolset: on Hermes 0.22+ that hides TotalReclaw's provider tools too.
- User says done but `credentials.json` missing → PIN expired or wrong phrase entered; call `totalreclaw_pair` again.
- Never write a pair link or relay host from memory in your replies. Give only the URL a tool returned: the relay may be staging, and a remembered production address would send the user to the wrong place.
- `totalreclaw_report_qa_bug` (RC builds only) returns `filed: false` or an `error` → the report was NOT filed. Tell the user so in your next message, quote the error word for word and give the `draft_path`. Never say it was filed. On a stable build the tool does not exist: say so, don't improvise another way to file.
- `totalreclaw_pair` returns `already_configured` → an account is already set up; tell the user. Only if they ask to replace it, or they pasted a recovery phrase into chat (then with `mode=generate`), call again with `replace=true`: the pairing page warns them and only they can confirm there. Never move, rename or delete `credentials.json` to get around this.
- `TotalReclaw not configured` → no account yet: call `totalreclaw_pair`. A message that a stored phrase or key bundle cannot be used is different: relay it, and don't offer a new account.
- `memory_off_in_group` → memory is off in this group, job or agent message. Relay `user_note` once. It does not mean that there are no memories. Only the owner can allow it, with `/totalreclaw-groups`; you cannot, so don't edit `groups.json` or try another way.
- `memory_off_several_profiles` → Hermes has a second profile and serves them in one process. Relay `user_note` once. Each profile has automatic memory again when it runs alone (`gateway.standalone: true`); the setup guide has the steps.
- `totalreclaw_status` says that no model can be used → automatic memory is off until the chosen provider has a key (or a model, or an address). Tell the user what the status names. `totalreclaw_remember` and `totalreclaw_recall` still work.

## Tool surface

`totalreclaw_pair` (ONLY account-setup path) · `_remember` · `_recall` · `_forget` · `_pin` · `_unpin` · `_retype` · `_set_scope` · `_export` · `_status` · `_set_extraction_model` · `_upgrade` · `_top_up` · `_import_from` · `_import_batch` · `_import_status` · `_import_abort` · `_debrief` · `_report_qa_bug` (RC only).
