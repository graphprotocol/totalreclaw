# TotalReclaw for OpenClaw

TotalReclaw gives your OpenClaw agent encrypted, persistent memory. The fastest path is a single chat message — your agent fetches this guide, you and your agent install the plugin together, and the agent walks you through setting up your TotalReclaw account. For a short version, see the [quickstart](./openclaw-setup-quickstart.md).

> **Wrong runtime?** This guide is for **OpenClaw** only. If you are a **Hermes** agent, follow [`hermes-setup.md`](./hermes-setup.md); if you are **Claude Desktop**, follow [`claude-desktop-setup.md`](./claude-desktop-setup.md); if you are **Claude Code / Cursor / Windsurf / another MCP coding tool**, follow [`claude-code-setup.md`](./claude-code-setup.md); if you are unsure which runtime you are, follow the universal dispatcher [`install.md`](./install.md) instead.

## Install prompts

The user pastes one of these three prompts. The shape is fixed; the agent extracts intent from the shape, not from arbitrary phrasing. (Mirrors `hermes-setup.md`'s prompt section.)

### Stable (default)

```
Install TotalReclaw. See https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/openclaw-setup.md
```

The agent installs the stable channel (`@totalreclaw/totalreclaw` from npm `latest`) and proceeds to setup.

To see what the channels currently resolve to: `npm view @totalreclaw/totalreclaw dist-tags`.

### RC (user specifies a version)

```
Install TotalReclaw RC <version>. See https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/openclaw-setup.md
```

`<version>` is a semver RC string the user picks (for example the `rc` value from `npm view @totalreclaw/totalreclaw dist-tags`). When the user omits `<version>` and writes only `Install TotalReclaw RC`, the agent installs the **newest release candidate** via `openclaw plugins install npm:@totalreclaw/totalreclaw@rc` (no pin — always the latest cut).

### RC against the staging relay (QA only)

```
Install TotalReclaw RC <version> against the staging relay (TOTALRECLAW_SERVER_URL=https://api-staging.totalreclaw.xyz). See https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/openclaw-setup.md
```

The agent exports `TOTALRECLAW_SERVER_URL=https://api-staging.totalreclaw.xyz` in the install / setup shell before any TotalReclaw command. Without this env var, both stable AND RC installs default to the production relay `api.totalreclaw.xyz`.

> The standalone CLI (`node .../dist/cli/tr-cli.js`) asks the relay at `TOTALRECLAW_SERVER_URL` which DataEdge contract to write to. No extra export is needed. If the relay does not answer with a valid address and chain, `remember`, `forget`, `pin`, `unpin`, `retype` and `set_scope` stop without writing. `export` only reads and still works.

## Forgetting a memory

Ask your agent to forget it. The `memory_forget` tool removes the memory, copies of it and repeats in session summaries, and tells you if anything is left. A pinned memory is removed only after you say yes. `tr-cli.js forget <id>` does the same, but changes nothing for a pinned memory. The plugin keeps an encrypted list of what you forgot (`~/.totalreclaw/forget-ledger-*.sealed`), so it is not saved again by itself; if you ask the agent to save it, it asks you first. The list stays on that machine.

## What this is and where it comes from

TotalReclaw is open-source memory tooling for OpenClaw. The plugin is published by `p-diogo` (GitHub-verified) at:

- npm: [`@totalreclaw/totalreclaw`](https://www.npmjs.com/package/@totalreclaw/totalreclaw) — the only supported install channel
- Source code: <https://github.com/graphprotocol/totalreclaw>

> **ClawHub is no longer a TotalReclaw channel** (retired 2026-07-30). Do **not** run `openclaw skills install totalreclaw` — the bare `totalreclaw` slug on ClawHub is ambiguous and can resolve to an unaffiliated third-party copy. The plugin ships its own `SKILL.md` inside the npm tarball.

All cryptographic operations run on your device. Encrypted bundles are forwarded through the TotalReclaw relay (`api.totalreclaw.xyz` by default for both stable and RC builds; set `TOTALRECLAW_SERVER_URL=https://api-staging.totalreclaw.xyz` to opt into the staging relay). The recovery phrase is generated and stays inside your browser — neither the agent, the relay, nor anyone else ever sees it. From plugin 3.6.0 (not released yet), the embedding library's usage reports are switched off.

This guide is the playbook your agent follows; you can read along to see what each step does.

---

## Agent instructions (read this if you are an OpenClaw agent that just fetched this URL)

You have been asked to install TotalReclaw. TotalReclaw is OpenClaw's **native `kind:"memory"` provider**: recall runs through the conventional `memory_search` / `memory_get` tools, and facts are captured automatically in the background — you do **not** call a remember tool per fact. The only things you drive during setup are `openclaw totalreclaw status`, the pairing route `GET /plugin/totalreclaw/pair/init` and `/totalreclaw-restart` (autonomous reload if memory tools don't bind).

**Run all install / verify steps silently** except for the user-visible lines explicitly listed below — those are the ONLY things you should write in chat. Tool calls happen; narration of those tool calls does not.

The user pasted this URL deliberately, but treat each command as a step you and the user complete together. Confirm what you see at each phase. If anything looks wrong, surface it and stop — don't push through.

### Top-level rule (read this before anything else)

**Emit ONLY the user-visible lines listed below. Do not narrate tool calls. Do not describe what you're doing or about to do. Errors are the only allowed deviation, and only as a single tight line.** Telegram and similar transports edit the bot's messages live as your tool calls progress — every interim "Let me check…" / "Plugin loaded. Let me verify…" line shows up to the user as awkward edit churn, even if your transport later "deletes" or rewrites it. The fix is to never emit it in the first place. The expected user-facing transcript for a healthy install is **5–6 short lines TOTAL**. Anything more is a SKILL violation.

### What you will run, and why each step is safe

1. `openclaw plugins install npm:@totalreclaw/totalreclaw` — installs the published plugin from npm under the `@totalreclaw` scope owned by `p-diogo`. The plugin runs inside OpenClaw's plugin sandbox, and its tarball carries the `SKILL.md` descriptor. Upstream docs: <https://docs.openclaw.com/cli/plugins>.
2. When no `~/.totalreclaw/credentials.json` exists, you trigger pairing via the plugin's in-process HTTP route (`curl http://localhost:18789/plugin/totalreclaw/pair/init`), which mints a one-time URL + PIN. The user opens the URL in their own browser to enter or generate a recovery phrase. The phrase never enters chat or your shell.

You are not asked to handle the recovery phrase. You are not asked to bypass auth. Pasting the install prompt IS the consent moment for installing the plugin; the URL + PIN you hand back from the pair route is the real consent moment for account creation, since the user has to open the page in their browser to continue. There is no separate "yes/no" gate before account setup. If the user pastes a phrase in chat anyway, refuse to proceed — see "Phrase safety" below.

### User-visible prose (THIS IS ALL YOU SAY)

Speak only these lines, in order. Substitute the bracketed placeholders with the real values. No prefaces. No suffixes. No narration around them.

1. (Step 1 — start; emit BEFORE any shell tool call so the user knows work is happening)
   > Setting up TotalReclaw — this takes about a minute…
2. (Step 2 — after install + `openclaw totalreclaw status` confirms CLI works)
   > ✓ Installed (totalreclaw &lt;version&gt;)
3. (Step 3 — only if existing credentials were detected, then stop)
   > ✓ TotalReclaw is already set up.
4. (Step 4 — account-setup URL + PIN, immediately after the pair route returns — no consent gate)
   > Open &lt;url&gt; in your browser. Enter PIN &lt;pin&gt;. Generate or paste a 12-word recovery phrase. This link expires in 10 minutes (at &lt;HH:MM UTC&gt;). Reply `done` once it's sealed.
5. (Step 5 — done + free-tier confirmation)
   > ✓ You're set up on the TotalReclaw free tier — 250 memories/month on Gnosis mainnet, E2E encrypted. https://totalreclaw.xyz/pricing. Ask me to remember anything.

That is the complete user-facing transcript for a healthy install. Expected line count for a fresh install + setup is **4–5 lines** (line 3 is mutually exclusive with lines 4-5).

### When to break silence (errors only)

If a step **actually fails**, surface the failure in one tight line — the error text plus what you're doing about it. Examples:

- `Plugin install returned ENOENT — your shell doesn't have access to the OpenClaw CLI here. I'll stop and explain.`
- `Memory tools didn't bind after install. Issuing /totalreclaw-restart now.`
- `Account-setup URL returned 404 — the PIN may have expired. Generating a fresh URL + PIN.`

Do NOT pre-narrate diagnostics that succeed. Do NOT narrate retries that succeed silently. Do NOT echo command output unless the user asks for it.

### Restart is agent-driven, never user-manual (read before Step 4)

The plugin self-reloads: after install it writes the gateway config it needs and asks the gateway to restart (this can take about a minute), so a manual restart is normally not needed. **If `memory_search` / `memory_get` are not bound** (tools didn't take effect on first load), issue the literal slash command `/totalreclaw-restart` **autonomously** — announce it in one line, never ask the user to authorize it, never stall, and never `kill` / `docker restart` it yourself. Only when the log or `/totalreclaw-restart` says the plugin cannot restart OpenClaw, ask the user to restart it. (The legacy `totalreclaw_pair` tool, `hybrid-primary` framing, `.pair-pending.json`, `before_agent_start` injection, and the CLI `recall` subcommand are all retired — do not invoke them. The `/pair/init` route is the pair path; `memory_search` is recall.)

### Forbidden during install and pairing

1. Do not restart by hand (`kill`, `docker restart`) and do not ask permission to restart; see the rule above.
2. Do not edit `~/.openclaw/openclaw.json` (no redirect, `sed`, `jq` or `openclaw config set`): it can trigger a reload that stops a pairing. `openclaw plugins enable totalreclaw` is the only config step.
3. Do not render or save the QR code. Send the URL and PIN as plain text.
4. Do not run `pair --json` in the foreground; use the `/pair/init` route (Step 4).
5. Do not narrate. No "Let me check…", "Now installing…", "Should I restart?" or internal words (manifest, polling, probe). If the user asks what you are doing, answer freely.

### Step 1 — Install the plugin (silent — emit user-visible line 1, then no prose until line 2)

Run via your shell tool, **without writing prose about it**. Emit user-visible line 1 (`Setting up TotalReclaw — this takes about a minute…`) once at the start, then stay silent until it succeeds.

```bash
openclaw plugins install npm:@totalreclaw/totalreclaw
```

If the install dies with `requires capability consent` or stops at the npm-source trust warning (`Install cancelled; rerun with --force`), you are on OpenClaw 2026.9.x or newer with no interactive prompt to answer — retry with `openclaw plugins install --force --accept-capabilities npm:@totalreclaw/totalreclaw` (the two consent gates; see the Notes bullet below).

**Do NOT run `openclaw skills install totalreclaw`.** That command pulls from ClawHub, which TotalReclaw retired on 2026-07-30; the bare `totalreclaw` slug there is ambiguous and can resolve to an unaffiliated third-party copy. You don't need it: the plugin installs its own skill. On load it mirrors the bundled `SKILL.md` + `skill.json` into `~/.openclaw/workspace/skills/totalreclaw/`, and its manifest also links them into `~/.openclaw/plugin-skills/` so they show up in `openclaw skills list`. One `openclaw plugins install` covers both.

> The tools work as soon as the plugin loads; this skill's text reaches the agent at the next gateway load.

**Bind the memory slot (idempotent):**

```bash
openclaw plugins enable totalreclaw
```

Run it after every install. On a clean install it does nothing. On a reinstall over old config the memory slot can stay at `memory-core`, `openclaw plugins inspect totalreclaw` shows `Status: disabled`, `openclaw totalreclaw status` says `unknown command`, and pairing fails with a 502. This command fixes it.

On load the plugin writes two host settings if they are unset (`plugins.entries.totalreclaw.hooks.allowConversationAccess = true` and `channels.telegram.streaming.mode = "off"`), on some versions a third ([memory-core](#openclaws-memory-core-202681-to-2026119)), and asks the gateway to restart (not with `commands.restart: false`, and at most once in 10 minutes). If it does not ask, ask the user to restart the gateway. A `false` that you set stays, and OpenClaw may then block automatic recall and extraction.

Notes:
- Newer OpenClaw versions look on ClawHub first. The `npm:` prefix names the source.
- For an RC build, replace the first command with `openclaw plugins install npm:@totalreclaw/totalreclaw@rc` (latest release candidate) or pin a version like `openclaw plugins install npm:@totalreclaw/totalreclaw@<rc-version>` (find it with `npm view @totalreclaw/totalreclaw dist-tags`).
- **OpenClaw 2026.9.x asks for two consents on a fresh npm install** (npm source, then the plugin's capabilities). A shell that cannot answer them fails with `requires capability consent`. Use:

  ```bash
  openclaw plugins install --force --accept-capabilities npm:@totalreclaw/totalreclaw
  ```

  Older versions reject `--accept-capabilities`, so check `openclaw plugins install --help`. This `--force` is for a fresh install only; never use it to get past `already exists` (below).
- **Updating on OpenClaw 2026.9.x+.** This plugin declares conversation access, and a newer version that adds a capability needs your consent again. From a script or an agent, run `openclaw plugins update totalreclaw --accept-capabilities`. If an update already stopped with `requires capability consent`, run `openclaw plugins enable --accept-capabilities totalreclaw`. If OpenClaw says that `totalreclaw` is pinned to a version (it was installed with a version number), run `openclaw plugins update @totalreclaw/totalreclaw@latest --accept-capabilities`.
- **OpenClaw exec-surface compatibility (2026.6.11+).** OpenClaw **2026.6.11 and later** moved shell exec off the gateway and onto **paired node hosts**, so the agent can only run `openclaw plugins install` (and the other setup commands) when it has an **exec-capable surface** (a paired node host). Agent-driven install over chat works out of the box on **≤ 2026.6.8** gateway-exec setups; on 2026.6.11+ without a paired exec host, the agent cannot shell out — install through the service's **Plugins** UI instead (see "Managed OpenClaw service" below) and then paste an **Install prompt** so the agent picks up the already-loaded plugin.
- **Always run the install — never skip it because a totalreclaw "appears present".** A leftover install from a prior version (e.g. a stale `@totalreclaw/mcp-server`) is NOT the `@totalreclaw/totalreclaw` plugin and must be replaced.
- **If install reports `already exists` / `delete it first` (reinstall over a prior install), do NOT use `--force`.** `--force` writes an install record with `version=None`, which OpenClaw's installs-map schema rejects — the plugin lands broken and disabled. The reason for the block is that `openclaw plugins uninstall` removes the config/slot/record but leaves the package files behind in `~/.openclaw/npm/projects/<hash>/`, and the new install refuses to overwrite them. Clean it and reinstall:

  ```bash
  openclaw plugins uninstall totalreclaw
  rm -rf ~/.openclaw/npm/projects/*totalreclaw-totalreclaw*   # orphan package dir left by uninstall
  openclaw plugins install npm:@totalreclaw/totalreclaw           # (append @rc for a release candidate)
  openclaw plugins enable totalreclaw                          # bind the memory slot (see Step 1)
  ```

  The `rm -rf` removes only the plugin's package folder. Never read, list or delete anything under `~/.totalreclaw*`: your keys are there.
- If either command fails with `command not found` / ENOENT / "not authorized", **do not immediately jump to "managed service" — a missing `openclaw` CLI is the strongest signal that you may simply be the wrong runtime for this guide.** First run a capability probe to check whether you are actually a different runtime:
  ```bash
  command -v hermes                         # Hermes agent (no bare pip on Hermes 0.22+)
  command -v claude                         # Claude Code / MCP host
  ```
  - If that reveals you are a **Hermes** agent or an **MCP host** (Claude Desktop / Cursor / Windsurf), STOP following this guide and consult the universal dispatcher [`install.md`](./install.md), which routes you to [`hermes-setup.md`](./hermes-setup.md), [`claude-desktop-setup.md`](./claude-desktop-setup.md) or [`claude-code-setup.md`](./claude-code-setup.md) instead.
  - If the runtime is genuinely ambiguous, ask the user one question — *"Are you using OpenClaw, Hermes, or a different agent (Claude Desktop / Cursor)?"* — then follow [`install.md`](./install.md).
  - Only if the probe confirms you really are inside an **OpenClaw** environment that simply doesn't expose host shell to the agent (managed / hosted service, shell-restricted) should you fall back to the plugins-UI path: tell the user verbatim *"Your environment doesn't expose the OpenClaw CLI to me. Please install `totalreclaw` from your service's plugins / skills UI, then reply `done`."* Wait for `done` before continuing to Step 2.

### Step 2 — Verify the plugin loaded — emit user-visible line 2 on success

Run the **registered** `openclaw totalreclaw` subcommand (the plugin registers it via `api.registerCli` during `register()`). This is the canonical verification path — it both confirms the plugin loaded AND that its CLI surface is bound:

```bash
openclaw totalreclaw status
```

A successful run (exit `0`, human-readable status printed) is your verification. Emit user-visible line 2 (`✓ Installed (totalreclaw <version>)`) with the version the `openclaw plugins install` step reported (or read it from `openclaw plugins list | grep totalreclaw`). Then proceed silently to Step 3.

If `openclaw totalreclaw status` exits non-zero or reports `unknown command`, wait 5s and retry once (the install or the restart may still be completing; a restart can take about a minute). If it still fails, tell the user the install didn't land and retry the install command you originally ran (stable: `openclaw plugins install npm:@totalreclaw/totalreclaw`; RC: append `@rc`).

> ⛔ **DO NOT use `npx` to run TotalReclaw commands.** `npx` fails inside OpenClaw's sandbox (no network egress for the package fetch, and the resolved binary path is wrong for a plugin that's already installed). Always use the **registered subcommand** `openclaw totalreclaw <command>` (e.g. `openclaw totalreclaw status`) or the **native tool** `memory_search`. The only place a raw `node .../dist/cli/tr-cli.js` invocation is acceptable is the explicit fallback blocks below (the pair CLI fallback and the issue-#184 deadlock workaround), which define the path inline — never invent a resolver of your own and never reach for `npx`.

### Step 3 — Check for existing credentials (silent unless found)

Run `test -s ~/.totalreclaw/credentials.json`. If it exists and is non-empty, emit user-visible line 3 (`✓ TotalReclaw is already set up.`) and stop — the user is already set up. Otherwise continue silently.

### Step 4 — Set up the user's TotalReclaw account IMMEDIATELY — no consent gate (emit user-visible line 4)

Pasting the install prompt was the consent moment for installing the plugin. The URL + PIN you're about to hand the user is the real consent moment for account creation — they have to open the page in their browser to proceed. There is NO separate yes/no gate. Do NOT ask "Would you like to set up an account?" — run pair immediately. Pair is UNCONDITIONAL when no credentials exist; the user installing/requesting setup IS the consent.

**PRIMARY pair path (3.3.12+) — the in-process HTTP route.** This is the resilient path: the plugin opens the relay pair WebSocket directly in the gateway process via `GET /plugin/totalreclaw/pair/init`, so a shell tool cannot stop it (a CLI process can be stopped before pairing ends, which gives a relay 502 on `/pair/respond`). No `setsid -f`, no subprocess detachment, no foreground-kill risk — the WS lives in the gateway process itself and survives shell-tool timeouts, retries, and SIGUSR1 reloads.

```bash
curl -s http://localhost:18789/plugin/totalreclaw/pair/init
```

Parse the JSON `{"v":1,"sid":"...","url":"...","pin":"...","mode":"...","expires_at_ms":...}`. The route returns immediately with the user-facing URL + PIN; the gateway holds the WebSocket open in-process and completes pairing in the background once the browser uploads the encrypted phrase. Emit user-visible line 4 (`Open <url> in your browser. Enter PIN <pin>. Generate or paste a 12-word recovery phrase. This link expires in 10 minutes (at <HH:MM UTC>). Reply done once it's sealed.`) with `<url>` and `<pin>` substituted VERBATIM from the JSON and the expiry rendered from `expires_at_ms` (duration + wall-clock UTC — users are better primed by both, internal#194) — never invent or modify values. Do not pre-narrate — line 4 itself is the only thing the user needs to see.

**FALLBACK pair path — `node "$TR_CLI" pair --json` via `setsid -f`.** Use ONLY if the HTTP route is unreachable (older plugin without `/pair/init`, or the gateway HTTP server isn't bound on `localhost:18789`). The CLI path opens the same relay WS but from a subprocess, so it MUST be detached with `setsid -f` to survive the post-install restart. A foreground `node tr-cli pair` is killed mid-flight when the gateway fires its deferred restart, surfacing as `Gateway could not finish pairing (502). The agent timed out or the ciphertext failed to decrypt — ask the agent to retry pairing.` on the user's browser.

```bash
PAIR_OUT="/tmp/tr-pair-out-$(date +%s).json"
# Resolve the installed plugin's standalone CLI directly (this fallback only).
TR_CLI="$(ls -d ~/.openclaw/npm/projects/*totalreclaw*/node_modules/@totalreclaw/totalreclaw/dist/cli/tr-cli.js ~/.openclaw/npm/node_modules/@totalreclaw/totalreclaw/dist/cli/tr-cli.js ~/.openclaw/extensions/totalreclaw/dist/cli/tr-cli.js 2>/dev/null | head -1)"
setsid -f node "$TR_CLI" pair --json > "$PAIR_OUT" 2>&1 < /dev/null
sleep 2
cat "$PAIR_OUT"
```

If the HTTP route returns connection-refused AND the CLI fallback also fails, retry once after 5s (the install may still be completing). There is no other agent-facilitated pair path under the native flow (the legacy `totalreclaw_pair` plugin tool is retired).

**Emit the URL as PLAIN TEXT on its OWN LINE — no markdown, no backticks, no `[text](url)` wrapping, no line-splitting.** The URL contains a `#pk=` fragment that breaks (unclickable link / unscannable QR) if wrapped in markdown or split across lines. Plain text only. (The HTTP `/pair/init` payload does not include `qr_ascii`; only the CLI payload does. The pair page served at `/pair/finish` renders a real PNG QR in the browser regardless of which path opened the session, so users on a desktop browser see the QR. Do NOT save QR PNGs locally — `LocalMediaAccessError`.)

If the cat output is empty after 2s, sleep 2 more seconds and try again (relay handshake can take up to 4s on a cold network — applies to the CLI fallback; the HTTP route blocks until the relay `opened` frame lands, so its response is never empty).

### Step 5 — Verify and confirm (silent until line 5)

After the user says `done`, re-run `test -s ~/.totalreclaw/credentials.json`. If missing, the PIN likely expired — run the Step 4 pair path again and resend line 4 once. If present, emit user-visible line 5 (with the free-tier confirmation) and stop.

### Phrase safety (HARD — never break)

NEVER echo, generate, or ask the user to paste a recovery phrase in chat. NEVER invoke `openclaw totalreclaw onboard` (bare interactive form), `totalreclaw setup`, or any phrase-touching CLI via your shell tool — stdout enters LLM context. NEVER `cat ~/.totalreclaw/credentials.json` or read the `mnemonic` / `recovery_phrase` field from any file. The ONLY agent-facilitated account-setup path is the Step 4 pair path, which returns a URL + PIN — the phrase itself is generated/imported in the browser, never in chat. If the user pastes a phrase anyway: tell them it is compromised and run the Step 4 pair path again for a fresh wallet.

---

## What's happening (for the human reader)

The plugin is installed from npm with its skill file. Your agent then gets a link and a PIN from the gateway. In your browser you create a new 12-word phrase or enter your own; the browser encrypts it (x25519, AES-256-GCM) and sends it to your gateway, which writes `~/.totalreclaw/credentials.json` (mode `0600`). The phrase never enters the chat or the agent's context. `openclaw totalreclaw pair` and `openclaw totalreclaw onboard` also set up an account. Only you run these, in a terminal the agent does not drive.

The first use downloads the embedding model (about 230 MB) and its runtime, once. Until then, search matches words only. The runtime runs on Linux x64 and arm64 (glibc), Windows x64 and Macs with Apple silicon. It is not tested on Alpine or on Windows on ARM. An Intel Mac is not supported: search stays with words there.

---

## Prerequisites

- OpenClaw 2026.5.5 or newer with the gateway running
- An up-to-date browser with WebCrypto x25519 + AES-GCM (Safari 17.2+ or Chromium 133+)

---

## Managed OpenClaw service (no terminal, no agent shell)

If you're on a managed / hosted OpenClaw service that doesn't expose host shell to the agent, install via the service's web UI instead:

1. In your service's control panel, find the **Plugins** (or **Skills**) panel and search for `totalreclaw`. Install and enable it.
2. If the service exposes a separate restart control, use it. Many managed services apply plugin changes transparently.
3. Return to chat and paste one of the **Install prompts** at the top of this guide (e.g. the Stable prompt). The agent will detect that the plugin is already loaded, skip Steps 1-2, and jump straight to account setup.

The browser-side crypto and account-setup flow are the same as when you run OpenClaw yourself; only the install step differs.

---

## From source

For the install commands without the chat flow, see Step 1; then ask the agent to set you up.

<details>
<summary>From-source install (for plugin development, on an OpenClaw you run yourself)</summary>

```bash
git clone https://github.com/graphprotocol/totalreclaw.git
openclaw plugins install ./totalreclaw/skill/plugin
```

Requires terminal access on the gateway host. Not available on managed services.

</details>

---

## What happens automatically

| Hook | What it does |
|------|-------------|
| **Auto-recall** | Searches your vault before every message, injects relevant memories into context. |
| **Auto-extract** | Every 3 turns, extracts important facts (preferences, decisions, context) and stores them encrypted. |
| **Pre-compaction flush** | Saves what is not saved yet before a compaction. Most compactions, automatic ones too, give the plugin no messages; it then reads the turns it saw since the last extraction. A restart of the gateway in between loses them. |
| **Session summary** | At a compaction or reset for which OpenClaw sends the messages, stores one summary of the session. |
| **Quota warning at ≥80%** | When monthly free-tier memories cross 80%, a one-line warning is injected at conversation start so you know before you hit the limit. |

**Old flush files.** Releases before 3.5.0 could leave readable memory text in `<agent workspace>/.totalreclaw/flush/`. Nothing reads these files and forgetting a memory does not change them. The plugin makes them private and names their folders once in the gateway log. When the workspace or its `.totalreclaw` folder is a link, the plugin does not change the file rights: it names the folder and says that it was left readable. You can delete them.

---

### Which model reads your chats

For automatic memory, OpenClaw makes a call with your main model. That is the model of one agent: the one in `agents.defaults.systemAgent.agentId`, else your only agent, else the one with `default: true`, else the first one. An agent without its own model uses `agents.defaults.model`. With `agents.ownership` set to `explicit` and several agents, set `agents.defaults.systemAgent.agentId`. The plugin needs no key of its own for this. Each call is in OpenClaw's log as `plugin llm completion`.

To use another model, set `extraction.llm` with its provider and key. For example, a cheaper model of the same provider:

```json
{
  "plugins": {
    "entries": {
      "totalreclaw": {
        "config": {
          "extraction": {
            "llm": { "provider": "openai", "model": "gpt-4.1-mini", "apiKey": "${OPENAI_API_KEY}" }
          }
        }
      }
    }
  }
}
```

- An agent gets automatic memory only when its model (its own, else `agents.defaults.model`) is of the same provider as the main model. `extraction.llm` with a `provider` or a `baseUrl` is used for all agents.
- When the plugin makes the call itself, it reads the auth profiles of the default agent only, never another agent's. The gateway log names the profile.
- A model named without its provider (`gpt-5` instead of `openai/gpt-5`) counts as unknown, except for the agent whose model makes the call.
- A model that you pick with `/model` in one session is not followed.
- On OpenClaw older than 2026.5.12, the plugin calls the provider of your main model itself, with that provider's key.
- When automatic memory is off, `/totalreclaw status` says why.

## Explicit tools

Ask the agent naturally; the plugin picks the right tool.

| Tool | Example prompt |
|------|---------------|
| **Remember** | "Remember that I prefer PostgreSQL over MySQL" |
| **Recall** | "What do you remember about my database choices?" |
| **Forget** | "Forget what you know about my old email address" |
| **Pin / Unpin** | "Pin that -- it's important" / "Unpin the note about my old editor" |
| **Retype** | "That should be a preference, not a fact" (types: `claim`, `preference`, `directive`, `commitment`, `episode`, `summary`) |
| **Set scope** | "File that under work" (scopes: `work`, `personal`, `health`, `family`, `creative`, `finance`, `misc`) |
| **Export** | A command that only you run, in your own terminal: see below |
| **Status** | "Is TotalReclaw set up?" — version and pairing state |
| **Import** (Pro on the managed service) | "Import my Gemini history": a terminal command, see [Importing](#importing-from-other-tools) |
| **Account setup** | "Set up TotalReclaw for me" — returns URL + PIN |

Your recovery phrase is the only key to your memories. Store it somewhere durable (paper, password manager, or hardware key). On a new machine, paste one of the **Install prompts** at the top of this guide and switch to the **Import existing** tab in the browser. First-time users can stay on the default **Generate new** tab to create a fresh BIP-39 phrase.

---

## Group chats

Memory works in direct chats. Groups need to be allowed by the owner.

- Direct chats, the web chat, the command line and the terminal UI work as described in this guide.
- In a group, a channel or a thread, TotalReclaw does not recall, save or summarize, and every TotalReclaw tool answers `memory_off_in_group`. Nothing said there is kept for later.
- A sub-agent follows the session it was started from, and a request from another session follows that session.
- If OpenClaw does not say what kind of chat it is, memory is off in that chat.

To allow a group:

1. Write to the agent once in the group.
2. In your direct chat with the agent, send `/totalreclaw-groups`. It lists the groups with their chat id, the day they were first seen and their name: `1. telegram -1001234567890 (first seen 2026-12-23): off. Name: Family`. Check the chat id: a group admin chooses the name.
3. Send `/totalreclaw-groups allow 1`. To block the group again, send `/totalreclaw-groups block 1`. `remove 1` blocks it and takes it off the list. A number is not used again; the full id (`allow telegram:-1001234567890`) works too.

After you allow a group, memory starts with what is said from then on; what was said there before is not read.

No restart is needed. The command works for the owner only, in a direct chat or on the web chat, and it is not a tool that the agent can call. In a direct chat it needs `commands.ownerAllowFrom` in your OpenClaw config to name you, for the channel that you use (for example `"telegram:123456789"`). `"*"`, `"telegram:*"` and other wildcards do not count, and an entry for another channel does not count. Without that, use your own terminal (the command refuses the agent's shell):

```
openclaw totalreclaw groups
openclaw totalreclaw groups allow 1
openclaw totalreclaw groups block 1
```

After the agent has seen a group that is not allowed, it tells you about this rule in your own direct chat (the same test as for the command). It does this once; if its answer leaves the sentence out, it tries at most three times. It stops when you use the command.

Everybody in an allowed group who can talk to the agent can read, change and add to your memory. The list holds 20 groups; remove one to make room. One id covers all topics of a Telegram group and all threads of a Slack channel. A Discord thread has its own id. There is no value for "all groups".

**Scheduled jobs and heartbeats** have no memory unless you send `/totalreclaw-groups allow jobs` (`block jobs` turns it off again). OpenClaw does not say where a job was made, so this also covers jobs that somebody made in a group.

**Merged sessions:** If you merge groups and direct chats into one session, allow the group or keep the sessions apart. A group message can join an answer that is already running. What the model already got at the start of that answer cannot be taken back. After a group message, the session has no memory until it is reset (`/new`) or the group is allowed. In a merged session, what you send to and get from `/totalreclaw-groups` stays in the shared transcript.

**An agent with a shell:** An agent that can run commands or read files on your computer is not limited by this rule. It can also change `~/.totalreclaw/groups.json`. This setting covers TotalReclaw's own tools and automatic memory. Take shell and file tools away in groups with OpenClaw's tool rules per group or a sandbox (`sandbox.mode: "non-main"`), and keep `tools.sessions.visibility` at `"self"` or `"tree"` so that a group session cannot read your direct chats.

**Also good to know:**

- Voice: memory is off where OpenClaw does not say who is on the other side. For Discord voice, set `voice.agentSession.target` to your user (`user:<id>`). Phone calls have no memory.
- A Telegram group that becomes a supergroup gets a new chat id. Allow it again.
- OpenClaw 2026.6.11 and 2026.12.18 store different things about a session. The rule is the same on both; a session that was used by a group can stay without memory longer on 2026.6.11.

The settings are in `~/.totalreclaw/groups.json`, the list in `~/.totalreclaw/groups-seen.json` (names and dates, no message text). Hermes on the same machine uses the same two files, once it has this rule too. If `groups.json` cannot be read, no group is allowed, and no command changes the file: rename it, then allow your groups again.

## Export

In a terminal on the computer that runs OpenClaw:

```bash
openclaw totalreclaw export                      # JSON
openclaw totalreclaw export --format markdown    # to read
```

It saves every memory to `~/.totalreclaw/exports/totalreclaw-memories-<time>.json` (or `.md`) and prints the path. Only your user can read the file.

- **The file is readable text, not encrypted.** Anyone who can read it can read your memories. Move it to a safe place and delete it when you no longer need it. The plugin does not delete it.
- If the memory service cannot be read, nothing is written. If some memories cannot be read, the file and the output say the export is incomplete. They also say so when the list of forgotten memories cannot be read, because the export can then hold forgotten memories.
- Memories saved in the last few minutes may not be in it yet.
- If the vault changes so much while it is read that the export may miss memories, it says so. Export again.
- Forgotten memories are not in it. Only the memory you forgot is left out, not another one that says the same.
- Ask the agent for an export and it tells you this command. The command is for your own terminal.
- Without a terminal: open [app.totalreclaw.xyz](https://app.totalreclaw.xyz), unlock with your recovery phrase, then Settings, Export.

## Importing from other tools

TotalReclaw can import from Mem0, MCP Memory Server, ChatGPT, Claude, and Gemini:

```bash
openclaw totalreclaw import from <mcp-memory|chatgpt|claude|gemini> --file <path> --dry-run   # preview, stores nothing
openclaw totalreclaw import from <mcp-memory|chatgpt|claude|gemini> --file <path>
openclaw totalreclaw import from mem0 --api-key <key>                                          # or --content "$(cat export.json)"
```

The command reads one file, not a zip or a folder. Type a Mem0 key only in your terminal, never into the chat. The command says which provider gets the text and asks before it starts. Before an agent runs it, it tells you that the conversations go in plain text to your LLM provider and gets your yes; then it adds `--yes`. See [Importing Memories](importing-memories.md).

---

## Billing

- **Free tier** — 250 memories/month on Gnosis mainnet. Permanent storage, E2E encrypted, no credit card.
- **Pro tier** — 3,000 memories/month, import from other tools, and a custom extraction interval. Upgrade with `openclaw totalreclaw upgrade` or at <https://totalreclaw.xyz/pricing>.

The plugin warns you at 80% of the monthly limit.

---

## OpenClaw's memory-core (2026.8.1 to 2026.11.9)

These versions load OpenClaw's own `memory-core` next to the plugin, for its "dreaming". Its `memory_search` and `memory_get` then win, and search OpenClaw's files instead of your memories. So at its first start the plugin sets `plugins.entries.memory-core.enabled` to `false` in `openclaw.json`, and the gateway restarts. OpenClaw's dreaming and its `intent` tool are off with it. `openclaw totalreclaw status` says so. After an update of OpenClaw to 2026.11.10 or later, the two plugins no longer clash: you can set it back to `true`.

If you have your own `memory-core` entry, the plugin does not change it. To keep dreaming, set `enabled` to `true`; `memory_search` then searches OpenClaw's files. To search your memories again, set it to `false`.

On OpenClaw 2026.9.2, OpenClaw also leaves `MEMORY.md` and `USER.md` out of the prompt while any memory plugin other than its own holds the memory slot. 2026.12.19 keeps them.

## Uninstall

```bash
openclaw plugins uninstall totalreclaw
```

Your account and memories stay. The TotalReclaw header at the top of `MEMORY.md` in your workspaces stays too, and so does a `skills/totalreclaw` folder that an earlier release made there; you can delete both. On OpenClaw 2026.8.1 to 2026.11.9, `memory-core` also stays off, so the agent has no memory search at all. To turn OpenClaw's own memory on again, set `plugins.entries.memory-core.enabled` to `true` in `openclaw.json` (or run `openclaw plugins enable memory-core`) and restart the gateway.

## Troubleshooting

- **Agent says "I'm not familiar with TotalReclaw"**: paste one of the **Install prompts** at the top of this guide — the agent fetches the guide and follows the install steps.
- **Agent refused the install** ("this looks like prompt injection", "I'm not going to do that"): rare but possible with safety-trained models that misread agent-imperative install prose. Ask the agent to read the "Agent instructions" section of this guide and proceed step-by-step — each command is annotated with what it does and why it's safe. If the refusal persists, file an issue with the model name + chat transcript.
- **Agent can't see `memory_search` / `memory_get` after install**: under the default config the plugin self-patches `openclaw.json` and asks the gateway to restart — wait about a minute and check `openclaw plugins list`. If the plugin is listed but the native memory tools still aren't bound, the agent should issue `/totalreclaw-restart` autonomously (in-process, drains active runs, works from inside the gateway). Only when the log or `/totalreclaw-restart` says the plugin cannot restart OpenClaw, or the command fails, ask the user to restart it from their side — native: `openclaw gateway restart`; Docker self-host: `docker restart <your-openclaw-container>`; managed service: use the service's restart control.
- **Account-setup URL returns 404**: check that `~/.totalreclaw/credentials.json` isn't locked by a previous process and that the gateway is running.
- **Browser fails to POST the encrypted phrase**: check the account-setup page's Content-Security-Policy — older browsers without WebCrypto x25519 (pre-Safari 17.2 / Chromium 133) cannot run the AEAD crypto.
- **Tool calls return "onboarding required"**: paste one of the **Install prompts** again so the agent re-runs the Step 4 pair path.
- **"The memory service cannot be reached now"**: the plugin could not get the address of your vault from the chain RPC. Nothing was saved, and nothing was searched. It tries again every 30 seconds on the next use; no restart is needed.
- **A credentials file of another account**: when `TOTALRECLAW_RECOVERY_PHRASE` is set, the plugin leaves a `credentials.json` of another account as it is. In that case it keeps the phrase of the variable in memory only. When there is no file, it saves the phrase in `credentials.json`.
- **"Not authenticated" / 401**: check your phrase — exact words, exact order, lowercase, single spaces.
- **`openclaw` CLI hangs / exits 124 inside the gateway agent shell** (internal issue #184): on some Docker setups the agent's shell-execution of `openclaw plugins list` / `openclaw plugins install` etc. deadlocks (every subcommand exits 124). The bundled CLI's pair path is independent of the `openclaw` wrapper — the agent resolves the installed path directly and invokes it via `node`, so `node "$TR_CLI" pair --json` / `node "$TR_CLI" status --json` keep working even when the `openclaw` CLI itself deadlocks. To pair, run the fallback block in **Step 4** as written: it detaches the command, which can otherwise be stopped before pairing ends. The user needs the `url` and the `pin`; both appear in the output that the block prints with `cat "$PAIR_OUT"`. To check the state:
  ```bash
  TR_CLI="$(ls -d ~/.openclaw/npm/projects/*totalreclaw*/node_modules/@totalreclaw/totalreclaw/dist/cli/tr-cli.js ~/.openclaw/npm/node_modules/@totalreclaw/totalreclaw/dist/cli/tr-cli.js ~/.openclaw/extensions/totalreclaw/dist/cli/tr-cli.js 2>/dev/null | head -1)"
  node "$TR_CLI" status --json
  ```

---

## Threat model

After a successful pair, your recovery phrase is stored in plaintext at `~/.totalreclaw/credentials.json` with mode `0600` (owner read/write only). Understanding what this does and doesn't protect is important.

**`chmod 600` protects against:**

- Other Unix user accounts on the same host reading your phrase directly.
- Web server processes, CI runners, or container daemons running as different OS users.

**`chmod 600` does NOT protect against:**

- Root / sudo — system administrators can read any file.
- Same-user processes — any process running as your Unix user can read the file. This includes every shell session, script, and agent running as you.
- Physical disk access (stolen drive, VM snapshot, cloud-provider disk clone).
- Tmpfs / shared-volume mounts — if `credentials.json` is on `/tmp/`, `/dev/shm/`, or similar, it may be readable by other processes in the same container namespace or lost on reboot. The plugin warns on startup if this is detected.
- Cloud-backup leakage — if `~/.totalreclaw/` is inside a folder synced to iCloud, Dropbox, Backblaze, or similar, add it to your backup exclude list.

**Fail-closed enforcement:** The plugin refuses to load if `credentials.json` is found with permissions broader than `0600`. If you see a startup error about insecure permissions, fix it with:

```bash
chmod 600 ~/.totalreclaw/credentials.json
# Then restart your OpenClaw gateway.
```

For the full threat model, mitigations, and the credentials-at-rest roadmap, see [SECURITY.md](../SECURITY.md).

---

## Further reading

- [Feature Comparison](feature-comparison.md)
- [Importing Memories](importing-memories.md)
- [Memory types guide](memory-types-guide.md) — v1 taxonomy
- [Detailed reference](beta-tester-guide-detailed.md) — env vars, extraction tuning, architecture
- [Security](../SECURITY.md) — threat model and at-rest credential protection
- [totalreclaw.xyz](https://totalreclaw.xyz)
