---
name: totalreclaw
description: "End-to-end encrypted, decentralized memory for OpenClaw. A native kind:memory provider — recall is automatic via memory_search/memory_get, and facts are captured in the background. Trigger on 'install TotalReclaw', 'set up TotalReclaw', 'restore my recovery phrase', any recall request ('what do you remember about me', 'what's my X'), AND any explicit remember request ('remember X', 'save X')."
version: 3.5.0
author: TotalReclaw Team
license: MIT
homepage: https://totalreclaw.xyz
metadata:
  openclaw:
    requires:
      env: []
      bins: []
    emoji: "🧠"
    os: ["macos", "linux", "windows"]
    keywords:
      - memory
      - e2ee
      - e2e-encryption
      - encryption
      - privacy
      - agent-memory
      - persistent-context
---

# TotalReclaw — OpenClaw native memory provider

End-to-end encrypted memory stored across a decentralized network (not on a single company server). TotalReclaw is OpenClaw's **native `kind:"memory"` provider**: recall runs through the conventional `memory_search` / `memory_get` tools (the same surface `active-memory` uses), and **facts are captured automatically in the background** — you do not call a tool to remember each fact. This skill tells you the install + account-setup flow and when to drive recall explicitly.

## How memory works here (read first)

- **Recall is native.** `memory_search` and `memory_get` are the memory tools. OpenClaw's `active-memory` sub-agent routes recall through them and the plugin injects guidance telling you when to search. When the user asks about themselves ("what's my X?", "do I X?", "what do you remember?"), call `memory_search`. If 0 results, say so plainly — don't guess from session history.
- **Capture is automatic.** The plugin extracts facts from the conversation in the background (trajectory poller). You do **not** call a tool on every preference/fact the user states — that happens for you. Never write user facts to `MEMORY.md`, `USER.md`, or any local file; those are agent-persona config, user memories live encrypted on-chain.
- **Explicit remember only on request, via the `memory_save` tool.** If the user explicitly says "remember X" / "save X" / "note X" / "don't forget X", call the `memory_save` tool with the fact as `text` — one call per distinct atomic fact. Read the returned `ok`/`stored` and report it truthfully: `stored: 0` means nothing was written: with `already_stored`, tell the user it is already saved; with `possible_duplicate`, follow the result (replaces or force). Do NOT say "Saved" unless `stored >= 1`. `ok: false` means the store failed (surface the error to the user). Use the `memory_save` tool for this — never a shell command (see the next rule).
- **NEVER shell out to `tr` or any CLI to store a memory.** A bare `tr` command runs GNU coreutils `tr` — a character-translator that can exit silently with no output, NOT a TotalReclaw command — so reporting "Saved" after it is silent data loss (the exact bug this rule exists to prevent). Explicit "remember X" goes through the `memory_save` tool ONLY. If `memory_save` is unavailable (not registered, or it returned `disabled`/`ok: false`), do NOT fall back to a shell command or to writing `MEMORY.md`/`USER.md`/any local file — tell the user plainly that you cannot store the memory right now and surface the tool's error. There is no second write path.

Do not describe storage as `"local"`, `"local-only"`, `"stored locally"`, `"on disk"`, or `"without an account"` — memories are decentralized on-chain (not on any single company server) and an account is required to derive the encryption key.

## Phrase safety (HARD)

The 12-word recovery phrase MUST NEVER enter chat or the agent's LLM context. The plugin's browser-based pair flow handles phrase generation and import. Never echo it, never ask the user to paste it, never pass it to any tool. If the user pastes one anyway, tell them it's compromised and re-pair for a fresh wallet.

**HARD guardrail — install/reinstall/upgrade flows:** During install, reinstall, upgrade, or any verification steps, the agent MUST NOT read, list, cat, show, display, or inspect `credentials.json`, `~/.totalreclaw/credentials.json`, `~/.totalreclaw*/credentials.json`, `~/.openclaw/plugins/totalreclaw/credentials.json`, or ANY credentials/phrase/key/secrets file — for ANY reason, including "verifying the install." These files contain encryption key material and Smart Account addresses that MUST NOT enter the LLM context. Never run `ls`, `find`, `cat`, `show`, or similar commands against plugin directories to "check files."

## Install

```
openclaw plugins install @totalreclaw/totalreclaw
openclaw plugins enable totalreclaw
```

Published on npm only. The plugin brings this skill with it: never install a separate `totalreclaw` skill, a copy on a skill registry is not ours. For a release candidate, pin with `@rc`; stable resolves from `latest`. Run `openclaw plugins enable totalreclaw` right after install, always — it binds the memory slot. On a clean install that's a no-op; on a **reinstall over a previous version** it's what stops the plugin from landing `Status: disabled` with the slot stuck at `memory-core` (a disabled plugin never registers its memory tools or pair routes, so pairing later fails with a 502). The plugin self-applies the rest of the gateway config it needs on load and auto-reloads (see Restart below) — no manual gateway restart.

**Reinstall recovery.** If install reports `already exists` / `delete it first`, do **not** add `--force` (it writes a broken `version=None` record). Clean the leftover package dir and reinstall — this never touches your credentials, which live under `~/.totalreclaw/`:

```
openclaw plugins uninstall totalreclaw
rm -rf ~/.openclaw/npm/projects/*totalreclaw-totalreclaw*
openclaw plugins install @totalreclaw/totalreclaw
openclaw plugins enable totalreclaw
```

## Setup (pair — user-initiated QR)

Pairing is a deliberate, user-initiated flow (the plugin does **not** auto-pair on load). When credentials don't exist:

1. Mint a pair session via the plugin's **in-process HTTP route** — the gateway process owns the relay pair WebSocket, so it survives until the user completes:

   ```bash
   curl -s http://localhost:18789/plugin/totalreclaw/pair/init
   ```

   → returns `{"url":"https://…/pair/p/<id>#pk=…","pin":"123456","expires_at_ms":…}`.

   **Do NOT use the CLI `pair --json` for this.** The CLI holds the pair WebSocket in a subprocess that can be stopped before pairing ends — the WS then drops, and when the user submits their phrase the relay returns a **502** (`gateway_disconnected`). The in-process route above avoids that entirely. Only fall back to the CLI if the route is unreachable (no `curl`, or a pre-3.3.12 plugin), and then it MUST be detached so the WS outlives the shell exec: `setsid -f node "$TR_CLI" pair --json < /dev/null` — never run the CLI pair command in the foreground.
2. Surface the **url** and **pin** to the user verbatim (read from the JSON; never invent values): "Open `<url>` in your browser, enter PIN `<pin>`, and generate or paste your 12-word recovery phrase. This link expires in 10 minutes (at `<HH:MM UTC from expires_at_ms>`). Reply done once it's sealed." Emit the URL as plain text on its own line — the `#pk=` fragment breaks if wrapped in backticks/markdown.
3. The user completes in the browser (phrase is generated/imported browser-side, encrypted, uploaded to the relay — never touches this chat). On completion `~/.totalreclaw/credentials.json` is written.
4. Confirm: `✓ TotalReclaw set up.` (If credentials already exist when first asked: `✓ TotalReclaw is already set up.`)

Pair is UNCONDITIONAL when no credentials — the user installing/requesting setup IS the consent; do not add a second consent gate. `node "$TR_CLI" --help` lists every subcommand (resolve `TR_CLI` as below, in the same shell command that uses it).

```bash
# `openclaw plugins install` puts the package under npm/projects/<slug-hash>/,
# so that glob is listed FIRST — the other two are older/dev layouts kept as
# fallbacks. If TR_CLI comes back empty, say so; do NOT run bare `tr` (that is
# GNU coreutils, not this CLI) and do NOT report a curation op as done.
TR_CLI="$(ls -d ~/.openclaw/npm/projects/*totalreclaw*/node_modules/@totalreclaw/totalreclaw/dist/cli/tr-cli.js \
              ~/.openclaw/npm/node_modules/@totalreclaw/totalreclaw/dist/cli/tr-cli.js \
              ~/.openclaw/extensions/totalreclaw/dist/cli/tr-cli.js 2>/dev/null | head -1)"
node "$TR_CLI" status --json      # {"version":"…","paired":true,…}
```

## Restart (agent-driven, never user-manual)

The plugin self-reloads: after install it writes the gateway config it needs and asks the gateway to restart (this can take about a minute), so a manual restart is normally not needed. **If `memory_search`/`memory_get` are not bound** (tools didn't take effect on first load), issue the literal slash command `/totalreclaw-restart` **autonomously** — announce it in one line, never ask the user to authorize it, never stall, and never `kill` / `docker restart` it yourself. Only when the answer says the plugin cannot restart OpenClaw, ask the user to restart it.

## Tools + CLI surface

**Agent-facing (native memory contract):** `memory_search` (recall), `memory_get` (read one memory by citation), `memory_save` (explicit write — use for "remember X" / "save X" / "note X"), the four curation tools — `memory_pin` / `memory_unpin` / `memory_retype` / `memory_set_scope` (curate an EXISTING memory; each is an on-chain supersession), and `memory_forget` (remove a memory, only when the user asks).

**Forgetting — only when the user asks.** You MUST call `memory_forget` with `memory_id` ONLY when the user asks to forget, delete or remove a memory (find the id with `memory_search` first). It removes the memory, its copies and repeats in session summaries. Show the user the `user_note` from the result (and relay `next_step` when `similar`, `remaining` or `rewritten` is not empty), and never say something was forgotten unless `complete` is true. Do not save a note about the request and do not repeat what was removed. For a pinned memory the result is `confirmation_required`: ask the user, and only after they say yes in a later message call again with the `confirm_token`. When the user corrects or contradicts a stored memory ("actually I moved to Berlin", "no, it's X now"), you MUST NEVER forget the old one: call `memory_save` with `replaces=<old fact id>`, or leave it to auto-extraction (it supersedes the old fact itself). If you are not sure whether the user wants a memory deleted or changed, ask. A pinned memory is never replaced without the user's confirmation: relay the `confirmation_required` message, and only after the user says yes call again with the same arguments and the `confirm_token`.

**Status + data CLI (always `node "$TR_CLI" …`, never a bare `tr`):** `node "$TR_CLI" status` · `node "$TR_CLI" export` · `node "$TR_CLI" forget <factId>` (only on the user's request, see above). To pair, use the `/plugin/totalreclaw/pair/init` route; `node "$TR_CLI" pair` is only the detached fallback described in setup. The curation subcommands (`pin` / `unpin` / `retype` / `set_scope`) also exist as a manual / debug path, but the agent should use the `memory_*` tools above — never shell out for curation. `node "$TR_CLI" remember --json "X"` exists for manual use only. It is not what `memory_save` runs, and it skips the duplicate check and `replaces`: to store a fact, use the tool, and never fall back to the shell. Import + plan upgrade run via the gateway subcommand: `openclaw totalreclaw import from <source> --file <path> [--json] --yes` (`--yes` only after you told the user that the text goes to their model provider and they agreed; without it the command asks in a terminal and otherwise stops), `openclaw totalreclaw upgrade [--json]`, `openclaw totalreclaw import status|abort`. Import is a Pro feature on the managed service: a result with `blocked: true` means nothing was imported. Relay its `error` text; for `reason: "import_is_pro_only"` offer `openclaw totalreclaw upgrade`, for `reason: "tier_unknown"` ask the user to try again shortly.

**Curation (pin / unpin / retype / set-scope) IS available — via the `memory_pin` / `memory_unpin` / `memory_retype` / `memory_set_scope` tools.** Each takes a `memory_id` (from a `memory_search` result) and performs an on-chain supersession: the old fact is tombstoned and a fresh one with the changed field is written, so the response carries a **new** `fact_id` + `tx_hash` — the original id is no longer active. **Always look up the memory first** via `memory_search` and pass a real result id; never invent or guess an id. Pinning makes a memory ground truth — nothing auto-supersedes or retracts it; `unpin` restores that. **Do not fake a curation op with `memory_save`** (storing a fact and calling it "pinned" reports an operation that did not happen, exactly like the shell-`tr` failure below) — `memory_save` only stores; use the curation tools. The matching `pin` / `unpin` / `retype` / `set_scope` CLI subcommands remain as a manual / debug path (`node "$TR_CLI" <op> <factId> --json`, never a bare `tr`), but the agent should prefer the tools — there is no need to shell out for curation.

The legacy `totalreclaw_*` agent tools and the CLI `recall` subcommand are retired — recall is `memory_search`, explicit capture is the `memory_save` tool (not a shell command). If a stale guide references them, follow this SKILL instead.

Full guide: <https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/openclaw-setup.md>
