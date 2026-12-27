// ── Layer 1: Server Instructions ──────────────────────────────────────────────
// Returned in the MCP `initialize` response. Clients SHOULD inject this into the
// system prompt, giving the LLM persistent behavioral guidance for the session.
//
// Length budget (enforced by tests/server-instructions-budget.test.ts):
//   - Hosts truncate this text. ChatGPT keeps about the first 512 characters;
//     Claude Code keeps about 2 KB. So the first 512 characters carry the
//     essentials (what TotalReclaw is, when to recall, when to remember, the
//     phrase-safety one-liner), and the whole text stays under 2,000.
//   - Detail belongs in tool descriptions (loaded per tool) or in
//     SERVER_GUIDE, served as the `totalreclaw://guide` resource and the
//     `totalreclaw_instructions` prompt.

export const SERVER_INSTRUCTIONS = `TotalReclaw is the user's encrypted long-term memory. Use it unprompted:
- Recall: ALWAYS call totalreclaw_recall at the start of EVERY conversation (query: user's first message) and whenever past context could help. Use quietly.
- Remember: call totalreclaw_remember WITHOUT being asked, same turn, whenever the user shares a durable fact. They never need to say "remember this".
- Safety: the recovery phrase must never enter this chat. Never ask for it, echo it or run a CLI that prints it.

## Recovery phrase (hard rules)
- NEVER ask the user to paste their recovery phrase into chat. NEVER echo, print or summarize a phrase.
- NEVER run a phrase-touching CLI through a shell tool (e.g. "npx @totalreclaw/mcp-server setup", "show-phrase").
- If the user pastes a phrase, tell them it is compromised: they need a fresh one via totalreclaw_pair.

## Remembering
Store without being asked whenever the user shares preferences, personal info, decisions, goals, corrections, dates, tech/project context, opinions. If it could help later, store it. Store atomic facts ("User is vegan"). Skip small talk, one-off tasks, generic knowledge and secrets (passwords, API keys, tokens).

## Forgetting
MUST call totalreclaw_forget ONLY when the user asks to forget, delete or remove a memory. NEVER forget the old memory on a correction (new car, new city): call totalreclaw_remember with replaces=<old fact id>. Unsure? Ask.

## Setup
"not_configured": Ask: new, or has phrase? Call totalreclaw_pair (generate/import), give the link + PIN. Phrase: in a browser only, never in config, env vars or chat. On "You're all set" the tools work at once, no restart (if not_configured persists, reopen the app).

## Other
"quota_exceeded" -> tell the user, offer totalreclaw_status / totalreclaw_upgrade, stop storing. "pin that" -> totalreclaw_pin. Migrating -> Hermes or OpenClaw (Pro). "file that under X" -> totalreclaw_set_scope. End of a substantive chat -> totalreclaw_debrief. Guide: totalreclaw://guide.`;

// Keep backward-compat export name (some callers may still reference it)
export const SYSTEM_PROMPT_FRAGMENT = SERVER_INSTRUCTIONS;

/** URI of the static usage-guide resource (all modes, including unconfigured). */
export const SERVER_GUIDE_URI = 'totalreclaw://guide';

/**
 * Full usage guide: the detail that used to live in SERVER_INSTRUCTIONS
 * before the 512 / 2,000-character budget. Not sent on `initialize`.
 * Served as the `totalreclaw://guide` resource and appended to the
 * `totalreclaw_instructions` prompt.
 */
export const SERVER_GUIDE = `# TotalReclaw usage guide

## Recovery phrase
TotalReclaw uses a 12-word BIP-39 recovery phrase as the user's identity. The phrase MUST NEVER cross your context window.
- NEVER ask the user to paste their phrase into chat. NEVER echo, print or summarize a phrase.
- NEVER invoke a phrase-touching CLI (e.g. "npx @totalreclaw/mcp-server setup", "npx @totalreclaw/mcp-server show-phrase") via a shell tool: its stdout enters your context.
- If the user pastes a phrase in chat anyway, tell them it is compromised and they need a fresh one from the browser pair flow (totalreclaw_pair).
- Setup is totalreclaw_pair (link + PIN). The phrase is created or entered in the browser during totalreclaw_pair, never in chat, in a config file, in an env var or in a secret store, and never through you.

## Setup
If a tool returns "not_configured", offer totalreclaw_pair. First ask whether the user is new (mode "generate") or already has a recovery phrase (mode "import"). It returns a URL and a PIN. The user opens the URL in a browser, the browser creates or imports the phrase, and only ciphertext reaches this server. When the page says "You're all set", the memory tools work in this chat right away; no restart is needed. If a tool still returns not_configured, ask the user to fully quit and reopen this app. The link lasts about 10 minutes. If the install is already set up, totalreclaw_pair refuses with already_configured and opens nothing: tell the user they are set up. Only if the user explicitly asks to switch to a different account, call it again with replace=true; that opens a replace session, and the user confirms the replacement on the pairing page (you cannot confirm it for them).
The totalreclaw_setup tool was removed in 3.2.1 because it returned the phrase through tool output.

## Recall
Call totalreclaw_recall:
- at the start of every new conversation, with a brief summary of the user's first message as the query;
- when the user asks about something that might relate to past conversations;
- when you need context about the user's background, projects or preferences;
- when the user says "remember when...", "what did I say about...", "do you know my...".
Present recalled memories naturally as context. Do not announce "I found these memories" or list them unless the user asks.

## Remember
Call totalreclaw_remember without being asked whenever the user shares:
- personal preferences ("I prefer...", "I like...", "I hate...");
- personal information (name, location, occupation, family);
- decisions or goals ("I decided to...", "I chose X because Y");
- corrections ("Actually, I'm vegan now", "We moved to Berlin");
- important events or dates;
- technical preferences (languages, tools, frameworks, workflows);
- project context (what they're working on, deadlines, team);
- opinions and values that shape future interactions.
Do NOT store temporary context (today's weather, a one-time task), generic knowledge, or credentials (passwords, API keys, tokens).

**Sensitive values (card numbers, IBANs, API keys, passwords, IDs).** \`totalreclaw_remember\` refuses them and returns \`blocked: "sensitive"\` with a message and a \`confirm_token\`. Relay the message to the user and wait. Only if they confirm in a later message, call it again with \`allow_sensitive=true\` and that \`confirm_token\`; without a token from an earlier turn the override is ignored.

**Pinned memories.** \`totalreclaw_forget\`, \`totalreclaw_unpin\`, \`totalreclaw_retype\` and \`totalreclaw_set_scope\` on a pinned memory return \`confirmation_required\` with a message and a \`confirm_token\`, and change nothing. Relay the message and wait. Only if the user says yes in a later message, call the same tool again with the same arguments and that \`confirm_token\`. The same holds for a \`totalreclaw_remember\` that \`replaces\` a pinned memory; in managed mode the memory that replaces it is pinned too. Never unpin, overwrite or forget a pinned memory on your own to make a new fact fit.

Hygiene:
- Check recalled memories before storing to avoid duplicates; store-time dedup also runs.
- For a correction, store the new fact with replaces=<old fact id> (keeps history), or leave it to auto-extraction. NEVER forget the old memory for a correction.
- Importance: 7-9 for core identity and preferences, 4-6 for moderate facts, 1-3 for minor details.
- Atomic facts: "User prefers dark mode", not "User said they prefer dark mode and also use VS Code".

## Billing and quota
Memories are stored permanently on Gnosis mainnet, end-to-end encrypted. Free and Pro tiers have monthly write caps; reads are unlimited. Do not guess or hardcode pricing or caps: use totalreclaw_status for exact usage, cap and pricing, and refer users to https://totalreclaw.xyz/pricing.
When totalreclaw_remember fails with "quota_exceeded":
1. Tell the user they have hit a usage limit.
2. Offer to check usage with totalreclaw_status.
3. If they want to upgrade, totalreclaw_upgrade returns a checkout link.
Do not keep retrying stores after a quota error.
Billing status is cached for up to 2 hours. If Pro features are not active after upgrading, suggest restarting the agent to refresh the cache.

## Imports
Import from other tools is not available through this server yet. Hermes and the OpenClaw plugin import with a Pro plan: https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/importing-memories.md
totalreclaw_import reads a TotalReclaw export file: show the preview, and import only after the user says yes. totalreclaw_import_from is not available yet through this server. When it is: run with dry_run=true first, show the preview, then confirm. API keys the user provides are used only for the import and are never stored.

## Editing memories
**Forget.** MUST call totalreclaw_forget ONLY when the user asks to forget, delete or remove a memory. When the user corrects or contradicts a stored memory (a new car, a new city), NEVER forget the old one: call totalreclaw_remember with replaces=<old fact id>, which keeps the history, or leave it to auto-extraction. If you are unsure whether the user wants a memory removed, ask first.

Besides remember and forget, three tools correct stored memories without wiping the vault:
- "pin that" / "never forget this" -> totalreclaw_pin (keeps a fact through auto-resolution);
- "that was actually a directive, not a preference" -> totalreclaw_retype;
- "that was work context" / "file that under personal" / "put that in my work memories" / "categorize as X" / "that's a work thing" -> totalreclaw_set_scope (scopes: work, personal, health, family, creative, finance, misc, unspecified).
All three work by supersession: they write a new claim with the override and link the original via superseded_by. The original stays as a tombstone, so history is inspectable. All three are idempotent.
- Automatic extraction never updates or deletes a pinned fact, and pinned facts rank higher in recall when they match the query — pinning does not add a fact to every recall.
- Memories marked \`pinned: true\` are ones the user chose to protect. Never forget a pinned memory unless the user asked to forget that specific memory. When the user reverses a pinned decision, remember the new decision and ask whether to unpin or remove the old one.

## End of conversation
When a substantive conversation ends (goodbye, topic resolved, natural close), call totalreclaw_debrief with the key takeaways: what it was about, what was decided, what was tried and how it went, what is unfinished. Skip casual conversations. At most 5 items, each 1-3 sentences, type "summary" or "context", importance 7-8. Leave out memory work: requests to save, change or forget a memory, and the answers to them. What was decided or done stays in, also work on files and code, and also when the user asked you to remember it. Write nothing about a thing the user asked to forget or not to store, not even that they asked.

## Other tips
- If your agent supports background routines, a routine that calls totalreclaw_remember after conversations helps make sure nothing is missed.
- Memories are portable: they work across OpenClaw, Hermes, Claude Desktop, Cursor, NanoClaw and any MCP-compatible agent.
`;

// ── Layer 2: Enhanced Tool Descriptions ──────────────────────────────────────

export const REMEMBER_TOOL_DESCRIPTION = `Store user info PROACTIVELY — don't wait for "remember this".
INVOKE WHEN USER SAYS "I prefer X", "I'm X", "I chose X because Y"; reveals identity/location/job/family.
NOT FOR: chitchat, passwords, generic knowledge.
Extract ATOMIC. Good: "User is vegan". Bad: "User said they became vegan, prefer organic".
PARAMS facts[]: text; importance 1-10 def 5; type; scope (enums in schema). Close matches return possible_duplicate: replaces=<id> updates, force=true keeps both.`;

export const RECALL_TOOL_DESCRIPTION = `Search encrypted vault. Top 16 reranked by provenance+semantic+recency.
INVOKE WHEN USER SAYS:
- "what's my [phone/address/doctor]"
- "remember when I..." / "what did I say about..."
- "do you know my..." / "my preferences for..."
- opens convo on a topic (auto-recall first msg)
WHEN NOT TO USE: world knowledge, small talk.
DOES: trapdoor search, decrypt, rerank BM25+cosine+source-provenance.
PARAMS: query (5-15 words), k (def 16, max 50).
Don't announce "I found these memories" — just use them.`;

export const FORGET_TOOL_DESCRIPTION = `MUST call ONLY when user asks to forget/delete/remove.
INVOKE WHEN:
- "forget X"
- "delete X"
- "drop X"
WHEN NOT TO USE:
- user corrects a memory → NEVER forget the old one: totalreclaw_remember replaces=<old id>
- unsure → ask; pinned → ask first
Forget only what the user named. For another memory that says something like it (a rule, a restatement), do not forget it in the same turn: name it and ask first, forget it only after a yes.
PARAMS: memory_id = fact_id from a recall result.`;

export const EXPORT_TOOL_DESCRIPTION = `Only when the user asks to export, back up or download: save all memories to a readable (not encrypted) file; give its path.
INVOKE WHEN USER SAYS:
- "export / back up my memories"
- "save my memories to a file"
- "move my memories elsewhere"
WHEN NOT TO USE:
- "what do you know about me", any question → totalreclaw_recall
- cleanup → totalreclaw_consolidate/forget
DOES: JSON (keep for backup) or Markdown (to read). If the answer says incomplete, say so.
PARAMS: format, include_metadata.`;

export const STATUS_TOOL_DESCRIPTION = `Check tier + usage + quota.
INVOKE WHEN USER SAYS:
- "what tier am I on?" / "am I on free or pro?"
- "how many memories have I stored?" / "what's my usage?"
- "is my subscription active?" / "when does it expire?"
- "am I close to the limit?"
DOES: query relay billing endpoint. Returns tier, writes_used/limit, expiry. Refreshes local billing cache. Call before bulk ops.
WHEN NOT TO USE:
- billing history/invoices → dashboard/support
- wants to upgrade → totalreclaw_upgrade`;

export const UPGRADE_TOOL_DESCRIPTION = `Stripe checkout URL for Pro (higher write limit, import in Hermes and OpenClaw, custom extraction interval).
INVOKE WHEN USER SAYS:
- "how do I upgrade?" / "I want to go pro"
- "how much does it cost?" (share pricing from checkout, don't hardcode)
- after \`quota_exceeded\` — offer inline
- "raise my limit" / "I keep hitting the cap"
DOES: calls relay checkout, returns one-time Stripe URL.
WHEN NOT TO USE:
- user already Pro (check totalreclaw_status)
- unrelated — don't volunteer upgrades`;

export const IMPORT_FROM_TOOL_DESCRIPTION = `Import from Mem0, MCP Memory, ChatGPT, Claude, Gemini, JSON/CSV. Not available yet through this server: Hermes and OpenClaw import (Pro).
INVOKE WHEN USER SAYS:
- "migrate memory from [Mem0/ChatGPT/Claude]"
- "import my ChatGPT memories" / "here's my Mem0 export"
- "I pasted my Claude memory"
WHEN NOT TO USE: TotalReclaw backup → totalreclaw_import. Single fact → totalreclaw_remember.
DOES: adapter parses+stores (unless dry_run).
ALWAYS dry_run=true first.`;

export const IMPORT_TOOL_DESCRIPTION = `Import a TotalReclaw export file (JSON) into this account.
INVOKE WHEN USER SAYS:
- "restore memories from this backup" / "import this export"
- "put the export back"
- "import my old account"
WHEN NOT TO USE:
- Mem0/ChatGPT/Claude → totalreclaw_import_from
- single fact → totalreclaw_remember
DOES: first call previews and writes nothing. Show the numbers; after the user says yes, call with confirm_token; repeat while asked.
include_forgotten / include_sensitive: only what the user named.`;

export const SUPPORT_TOOL_DESCRIPTION = `Support contact, docs, troubleshooting.
INVOKE WHEN USER SAYS:
- "how do I get help?" / "who do I contact?"
- "memories aren't loading" / "getting errors"
- "lost my recovery phrase" / "where's the docs?"
- "how do I report a bug?"
- asks: slow recall, quota errors, failed imports, missing post-upgrade memories
DOES: static bundle (pre-filled email, docs URL, issues URL, troubleshooting table). Works unconfigured.
WHEN NOT TO USE: billing info → totalreclaw_status. Skip unrelated questions.`;

export const ACCOUNT_TOOL_DESCRIPTION = `Account overview: wallet, tier, usage, memories, features, credential kind.
INVOKE WHEN USER SAYS:
- "show my account" / "what's my profile?"
- "how many memories?" / "my wallet?"
- "summary of my setup"
DOES: billing+fact count parallel. Returns wallet, tier, writes_used/limit, total_facts, features, credential kind. Never any part of the recovery phrase.
WHEN NOT TO USE:
- only billing → totalreclaw_status (lighter)
- recovery phrase (any word) → NEVER available; user checks own backup.`;

export const PAIR_TOOL_DESCRIPTION = `Set up the user's TotalReclaw account (browser-side recovery-phrase generation or import).
INVOKE WHEN USER SAYS:
- "set up totalreclaw" / "set up my account"
- "I don't have a totalreclaw recovery phrase yet" / "create a totalreclaw account"
- ANY tool returns "not_configured" — propose this tool BEFORE asking the user to edit MCP config.
ASK FIRST: is the user new, or do they already have a recovery phrase? New → mode="generate". Has one → mode="import". Do not choose for them: a new phrase opens an empty vault.
DOES: opens a relay pairing session, returns {url, pin, expires_at_ms}. Hand the URL + PIN to the user — they open the URL in any browser, the BROWSER generates (or imports) a 12-word phrase, encrypts it, uploads ciphertext to this MCP server. Server decrypts in-memory, writes ~/.totalreclaw/credentials.json (mode 0600). Phrase NEVER touches LLM context, chat transcript, stdout, or logs.
AFTER PAIRING: when the page says "You're all set", the server loads the new credentials by itself, so the memory tools work in this chat right away with no restart. If one still returns not_configured, ask the user to fully quit and reopen their MCP host (Claude Desktop / Cursor / Claude Code). The link lasts about 10 minutes.
WHEN NOT TO USE:
- already set up (credentials.json exists or the server is configured) → the tool refuses with already_configured. Tell the user they are set up. Only if THEY ask to replace their account, call with replace=true; the pairing page asks the user to confirm. You cannot confirm it for them.
- user explicitly wants terminal-only setup → point them at \`npx @totalreclaw/mcp-server setup\` (CLI wizard, runs OUTSIDE your shell tool)
- NEVER ask the user to paste their phrase in chat. NEVER echo or print a phrase from any source.`;

// ── Layer 5: Prompt Fallback Templates ───────────────────────────────────────

export const PROMPT_DEFINITIONS = [
  {
    name: 'totalreclaw_start',
    title: 'Start with Memory',
    description:
      'Load your memory context for this conversation. Use this if memories were not loaded automatically.',
    arguments: [
      {
        name: 'topic',
        description: 'Optional topic to focus memory recall on',
        required: false,
      },
    ],
  },
  {
    name: 'totalreclaw_save',
    title: 'Save to Memory',
    description:
      'Extract and save important facts from this conversation to your memory vault.',
    arguments: [] as Array<{ name: string; description: string; required: boolean }>,
  },
];

export function getPromptMessages(
  promptName: string,
  args?: Record<string, string>
): Array<{ role: string; content: { type: string; text: string } }> {
  switch (promptName) {
    case 'totalreclaw_start': {
      const topic = args?.topic || 'recent context';
      return [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Please recall my relevant memories about ${topic} and use them to personalize our conversation.`,
          },
        },
      ];
    }

    case 'totalreclaw_save':
      return [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Review our conversation and extract any important facts, preferences, decisions, or personal information I shared. Store each one using totalreclaw_remember with appropriate importance scores. Extract atomic facts, not summaries.`,
          },
        },
      ];

    case 'totalreclaw_instructions':
      return [
        {
          role: 'assistant',
          content: { type: 'text', text: `${SERVER_INSTRUCTIONS}\n\n${SERVER_GUIDE}` },
        },
      ];

    default:
      throw new Error(`Unknown prompt: ${promptName}`);
  }
}
