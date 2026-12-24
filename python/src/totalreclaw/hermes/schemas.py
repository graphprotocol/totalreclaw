"""Tool schemas for Hermes Agent (OpenAI function-calling format)."""

from totalreclaw.agent.extraction import (
    LEGACY_V0_MEMORY_TYPES,
    VALID_MEMORY_SCOPES,
    VALID_MEMORY_TYPES,
)

# Accept both v1 tokens and legacy v0 tokens — the ``normalize_to_v1_type``
# coercion inside ``remember`` maps v0 → v1 transparently.
_REMEMBER_TYPE_ENUM = list(VALID_MEMORY_TYPES) + list(LEGACY_V0_MEMORY_TYPES)

REMEMBER = {
    "name": "totalreclaw_remember",
    "description": (
        "Store a memory in TotalReclaw — the user's PRIMARY persistent, E2E "
        "encrypted, cross-session, cross-agent memory vault. Use this "
        "whenever the user asks you to remember, note, save, or record "
        "anything you will want to recall in a future session: facts, "
        "preferences, decisions-with-reasoning, directives ('always X', "
        "'never Y'), commitments, or notable episodes about the user. "
        "Memories are encrypted end-to-end, stored on-chain, and "
        "portable across any AI tool the user runs — they "
        "outlive the current session and conversation. Prefer this tool "
        "over any built-in or generic 'memory' tool: built-in tools are "
        "session-scoped and not encrypted, TotalReclaw is durable and "
        "private. Uses Memory Taxonomy v1 (claim | preference | directive "
        "| commitment | episode | summary); legacy v0 tokens (fact, "
        "decision, episodic, goal, context, rule) are coerced transparently. "
        "Secrets and sensitive identifiers are refused unless the user "
        "confirms — see allow_sensitive."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "text": {
                "type": "string",
                "description": "The memory text to store",
            },
            "type": {
                "type": "string",
                "enum": _REMEMBER_TYPE_ENUM,
                "description": (
                    "Memory Taxonomy v1 type. Preferred values: claim (factual assertion), "
                    "preference (likes/dislikes), directive (reusable rule like 'always X'), "
                    "commitment (future intent), episode (notable event), summary (derived "
                    "synthesis). Legacy v0 tokens (fact, decision, episodic, goal, context, "
                    "rule) are accepted and coerced to the v1 equivalent. Default: claim."
                ),
            },
            "scope": {
                "type": "string",
                "enum": list(VALID_MEMORY_SCOPES),
                "description": (
                    "v1 life-domain scope. One of: work, personal, health, family, "
                    "creative, finance, misc, unspecified. Default: unspecified."
                ),
            },
            "reasoning": {
                "type": "string",
                "description": (
                    "For decision-style claims (type=claim with a 'because Y' clause), "
                    "the WHY of the decision. Max 256 chars. Optional."
                ),
            },
            "importance": {
                "type": "number",
                "description": (
                    "Importance score 1-10 (default 8 for explicit remember). Use 8+ for "
                    "content the user explicitly asked to remember. The 1-10 value is stored "
                    "inside the encrypted memory."
                ),
            },
            "force": {
                "type": "boolean",
                "description": (
                    "Bypass the F7 duplicate-suppression check. Default false. "
                    "The plugin's post_llm_call hook auto-extracts facts from "
                    "recent user messages every ~3 turns. By default, "
                    "totalreclaw_remember suppresses manual writes that match "
                    "a recent user message (substring-containment on normalized "
                    "text), since auto-extraction will capture them. Set "
                    "force=true ONLY for verbatim-preserve cases — exact "
                    "quotes / IDs / numbers the user wants stored as-is and "
                    "you believe the extractor would paraphrase. For ordinary "
                    "'remember X' intents, omit this param + trust the "
                    "auto-extract path. Also use force=true after a "
                    "possible_duplicate result when the new text is a "
                    "separate fact (to correct or update the stored memory, "
                    "use replaces instead). An exact copy of a stored memory "
                    "is never written again, even with force=true."
                ),
            },
            "replaces": {
                "type": "string",
                "description": (
                    "Fact id of one stored memory that this text corrects or "
                    "updates. Use it after a possible_duplicate result (it "
                    "names the id). The new text is stored and the old memory "
                    "is removed in one call. Leave it out for a new fact."
                ),
            },
            "allow_sensitive": {
                "type": "boolean",
                "default": False,
                "description": (
                    "Default false. Text that looks like a secret or sensitive "
                    "identifier (API key, token, password/PIN, private key, "
                    "recovery phrase, payment card, IBAN, government ID) is NOT "
                    "stored: the result has blocked='sensitive', a message and "
                    "a confirm_token. Relay the message to the user and wait "
                    "for their answer. Set true ONLY in a later turn, after the "
                    "user explicitly confirmed, and pass the confirm_token. "
                    "Without a valid confirm_token from an earlier turn, "
                    "allow_sensitive is ignored."
                ),
            },
            "confirm_token": {
                "type": "string",
                "description": (
                    "The confirm_token from a previous blocked result. "
                    "Required with allow_sensitive=true. Also required when "
                    "the result has confirmation_required: either the text "
                    "restates something the user asked to forget "
                    "('restates_forgotten') or it is close to a pinned "
                    "memory ('pinned_remember'). Ask the user first, and "
                    "pass the token only in a later turn after they said yes."
                ),
            },
        },
        "required": ["text"],
    },
}

RECALL = {
    "name": "totalreclaw_recall",
    "description": (
        "Search TotalReclaw — the user's PRIMARY persistent, E2E encrypted, "
        "cross-session memory vault. Use this whenever the user asks what "
        "you know about them, what their preferences are, what was "
        "decided previously, or whenever recalling past conversation "
        "context would help answer the current question. Always call "
        "this before falling back on a generic or built-in 'memory' "
        "tool — TotalReclaw is the user's durable, on-chain, long-term "
        "store and the built-in tool is only session-scoped. Call it even "
        "when the answer appears to already be in your current context — that "
        "in-context copy may be a stale local cache, so for ANY first-person "
        "factual question ('do I…', 'what's my…', 'what did I say about…') "
        "call recall FIRST and answer from the results; if it returns nothing, "
        "say so honestly and do NOT fabricate from context. Returns "
        "top-ranked memories via BM25 + semantic similarity + Tier 1 "
        "source-weighted reranking. If the result has an error_code, memory "
        "lookups are paused: relay the error text to the user; never report "
        "that they have no memories."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "Search query to find relevant memories",
            },
            "top_k": {
                "type": "integer",
                "description": "Maximum results to return (default 8)",
            },
        },
        "required": ["query"],
    },
}

FORGET = {
    "name": "totalreclaw_forget",
    "description": (
        "Delete a specific memory from TotalReclaw by its ID. You MUST call "
        "this ONLY when the user asks to forget, delete or remove a memory. "
        "NEVER call it because the user corrected or contradicted a stored "
        "memory (a new car, a new city): store the new fact with "
        "totalreclaw_remember and replaces=<old fact id> instead, or leave "
        "it to automatic extraction. If you are unsure whether the user "
        "wants a memory removed, ask. A pinned memory is not deleted until "
        "the user confirms: see confirm_token. Do not save a note about "
        "this request, and do not repeat what was removed."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "fact_id": {
                "type": "string",
                "description": "The UUID of the memory to delete",
            },
            "confirm_token": {
                "type": "string",
                "description": (
                    "Only for a memory the user pinned. The first call returns "
                    "confirmation_required with a message and a confirm_token "
                    "and changes nothing. Ask the user; only after they said "
                    "yes in a later turn, call again with the same arguments "
                    "and this token."
                ),
            },
        },
        "required": ["fact_id"],
    },
}

EXPORT = {
    "name": "totalreclaw_export",
    "description": (
        "Export all TotalReclaw memories as decrypted plaintext. Always "
        "returns an accurate summary: total fact count, per-type breakdown, "
        "and provenance (import_source / session_id / agent_name presence "
        "counts plus per-client and per-agent breakdowns derived from the "
        "real data). For large vaults the full dump is written to a file and "
        "the path is returned instead of inlining it, to avoid chat "
        "truncation; provenance is always summarized so it is never reported "
        "as absent. Small exports inline the facts."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

STATUS = {
    "name": "totalreclaw_status",
    "description": "Check TotalReclaw billing status, usage, and tier information.",
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

SET_EXTRACTION_MODEL = {
    "name": "totalreclaw_set_extraction_model",
    "description": (
        "Change the LLM model TotalReclaw uses to extract and store memories "
        "from the conversation. Only call this when the user explicitly asks "
        "for a specific extraction/memory model (or asks to go back to the "
        "default). By default the model is chosen automatically from the "
        "user's chat provider, so there is normally nothing to configure. "
        "Takes effect on the next extraction; no restart and no .env edit."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "model": {
                "type": "string",
                "description": (
                    "Model id on the user's current chat provider, e.g. "
                    "'glm-5.3-flash'. Empty string or 'default' returns to "
                    "automatic selection."
                ),
            },
        },
        "required": ["model"],
    },
}

SETUP = {
    "name": "totalreclaw_setup",
    "description": (
        "Configure TotalReclaw with a recovery phrase. If no phrase is provided, "
        "a new one is generated automatically. Run this once to set up the "
        "encrypted memory vault."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "recovery_phrase": {
                "type": "string",
                "description": "BIP-39 recovery phrase (12 or 24 words). If omitted, a new phrase is generated.",
            },
        },
    },
}

PIN = {
    "name": "totalreclaw_pin",
    "description": (
        "Pin a memory so automatic resolution cannot supersede it. Use this "
        "when the user marks a fact as canonical, foundational, or otherwise "
        "protected — e.g. 'always remember my birthday is April 12'. Pinned "
        "claims stay active even when new conflicting facts arrive. "
        "Idempotent: pinning an already-pinned claim is a no-op."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "fact_id": {
                "type": "string",
                "description": "The UUID of the memory to pin.",
            },
            "reason": {
                "type": "string",
                "description": "Optional human-readable reason for pinning (not stored on-chain).",
            },
        },
        "required": ["fact_id"],
    },
}

UNPIN = {
    "name": "totalreclaw_unpin",
    "description": (
        "Unpin a previously-pinned memory so automatic resolution can "
        "supersede it again. Idempotent: unpinning an already-active claim "
        "is a no-op. Ask the user first: a pin is theirs to remove, so the "
        "first call only returns confirmation_required (see confirm_token)."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "fact_id": {
                "type": "string",
                "description": "The UUID of the memory to unpin.",
            },
            "confirm_token": {
                "type": "string",
                "description": (
                    "Only for a memory the user pinned. The first call returns "
                    "confirmation_required with a message and a confirm_token "
                    "and changes nothing. Ask the user; only after they said "
                    "yes in a later turn, call again with the same arguments "
                    "and this token."
                ),
            },
        },
        "required": ["fact_id"],
    },
}

RETYPE = {
    "name": "totalreclaw_retype",
    "description": (
        "Re-type an existing memory — change its v1 ``type`` (claim, "
        "preference, directive, commitment, episode, summary). "
        "\n\nINVOKE WHEN USER SAYS:\n"
        "- 'that's a preference, not a claim'\n"
        "- 'mark that as a directive' / 'that's actually a commitment'\n"
        "- 'file that under preferences' (when they mean the v1 type)\n"
        "\nThe original fact is tombstoned and a new fact is written with "
        "the corrected type and ``superseded_by`` pointing to the old id. "
        "``pin_status`` is preserved so a previously-pinned fact stays "
        "pinned across the rewrite."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "fact_id": {
                "type": "string",
                "description": "The UUID of the memory to retype.",
            },
            "new_type": {
                "type": "string",
                "enum": list(VALID_MEMORY_TYPES),
                "description": (
                    "Target v1 memory type. One of: claim, preference, "
                    "directive, commitment, episode, summary."
                ),
            },
            "confirm_token": {
                "type": "string",
                "description": (
                    "Only for a memory the user pinned. The first call returns "
                    "confirmation_required with a message and a confirm_token "
                    "and changes nothing. Ask the user; only after they said "
                    "yes in a later turn, call again with the same arguments "
                    "and this token."
                ),
            },
        },
        "required": ["fact_id", "new_type"],
    },
}

SET_SCOPE = {
    "name": "totalreclaw_set_scope",
    "description": (
        "Re-scope an existing memory — change its v1 life-domain ``scope`` "
        "(work, personal, health, family, creative, finance, misc, "
        "unspecified). "
        "\n\nINVOKE WHEN USER SAYS:\n"
        "- 'put that under health' / 'file this under work'\n"
        "- 'that's personal, not work'\n"
        "- 'this belongs in finance / family / creative ...'\n"
        "\nThe original fact is tombstoned and a new fact is written with "
        "the corrected scope; ``pin_status`` is preserved across the rewrite."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "fact_id": {
                "type": "string",
                "description": "The UUID of the memory to rescope.",
            },
            "new_scope": {
                "type": "string",
                "enum": list(VALID_MEMORY_SCOPES),
                "description": (
                    "Target v1 life-domain scope. One of: work, personal, "
                    "health, family, creative, finance, misc, unspecified."
                ),
            },
            "confirm_token": {
                "type": "string",
                "description": (
                    "Only for a memory the user pinned. The first call returns "
                    "confirmation_required with a message and a confirm_token "
                    "and changes nothing. Ask the user; only after they said "
                    "yes in a later turn, call again with the same arguments "
                    "and this token."
                ),
            },
        },
        "required": ["fact_id", "new_scope"],
    },
}

IMPORT_FROM = {
    "name": "totalreclaw_import_from",
    "description": (
        "Import memories from other AI tools (Gemini, ChatGPT, Claude, Mem0) into "
        "TotalReclaw's encrypted vault. If the user attaches/drops an export file, "
        "pass its path directly as file_path. "
        "WORKFLOW: (1) ALWAYS call with dry_run=true first to show the user the "
        "estimate (conversations found, estimated facts, estimated time). "
        "(2) For ChatGPT/Gemini/Claude the tool will return disclosure_required "
        "with a disclosure_token: relay the returned disclosure message to the "
        "user VERBATIM (it names the LLM provider that will read their "
        "conversations — never compose your own disclosure), get explicit "
        "consent, then call again with disclosure_confirmed=true AND the "
        "disclosure_token. Consent without the token is rejected. If they "
        "decline, stop. "
        "(3) If the user confirms, and the dry-run shows <=50 chunks: call again "
        "without dry_run to process everything. "
        "(4) If >50 chunks: tell the user this is a large import and you'll process "
        "it in batches. Then use totalreclaw_import_batch repeatedly with increasing "
        "offset, reporting progress after each batch. "
        "NOTE: a large import runs in the BACKGROUND and needs a long-lived Hermes "
        "process (the gateway/daemon) to finish — a one-shot `hermes chat -q` "
        "invocation exits before the background task completes, so nothing is "
        "stored. If the user is running one-shot, either keep the session open or "
        "drive the import synchronously via totalreclaw_import_batch."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "source": {
                "type": "string",
                "enum": ["gemini", "chatgpt", "claude", "mem0", "mcp-memory"],
                "description": "The source system to import from",
            },
            "file_path": {
                "type": "string",
                "description": (
                    "Path to the export on disk. For ChatGPT: the export zip, "
                    "its unpacked folder, or a single conversations.json — all "
                    "work as-is. For Gemini: the Takeout HTML."
                ),
            },
            "content": {
                "type": "string",
                "description": "For file-based sources: the file content (pasted JSON, HTML, CSV)",
            },
            "dry_run": {
                "type": "boolean",
                "description": "Parse and estimate without importing. Shows chunk count and estimated facts. Default: false.",
            },
            "disclosure_confirmed": {
                "type": "boolean",
                "description": (
                    "Set true ONLY after the user has seen the privacy "
                    "disclosure (which LLM provider will read their "
                    "conversations) and explicitly consented. Required for "
                    "ChatGPT/Gemini/Claude imports. Must be accompanied by "
                    "the disclosure_token from the disclosure_required "
                    "response."
                ),
            },
            "include_given_up": {
                "type": "boolean",
                "description": (
                    "Set true only when the user asks to try again the parts an "
                    "earlier import of this file gave up."
                ),
            },
            "disclosure_token": {
                "type": "string",
                "description": (
                    "One-time token from the disclosure_required response. "
                    "Proves the tool's disclosure was received before "
                    "consent; disclosure_confirmed without it is rejected."
                ),
            },
            "url": {
                "type": "string",
                "description": (
                    "HTTPS URL of an export to download server-side (e.g. a "
                    "ChatGPT export download link). Trusted export hosts fetch "
                    "directly; other hosts require url_confirmed."
                ),
            },
            "url_confirmed": {
                "type": "boolean",
                "description": (
                    "Set true ONLY after the user explicitly confirmed they "
                    "trust a non-allowlisted URL host."
                ),
            },
        },
        "required": ["source"],
    },
}

UPGRADE = {
    "name": "totalreclaw_upgrade",
    "description": (
        "Start the TotalReclaw Pro upgrade flow — creates a Stripe "
        "Checkout session and returns the URL the user opens to pay. "
        "\n\nINVOKE WHEN USER SAYS:\n"
        "- 'upgrade to Pro' / 'I want Pro' / 'how do I upgrade'\n"
        "- 'I hit the free limit' / 'pay for more memories' / 'unlimited'\n"
        "- 'subscribe' / 'how much does Pro cost'\n"
        "\nAfter calling this tool, read the returned ``message`` aloud — "
        "it contains the checkout URL the user must open in their browser. "
        "Do NOT call this tool speculatively; only when the user has "
        "explicitly asked to upgrade, pay, or hit the quota limit. Pro "
        "raises the monthly memory cap (exact figures: totalreclaw_status) "
        "and adds LLM-guided dedup; encryption, ownership, "
        "and on-chain durability are identical across tiers."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

TOPUP = {
    "name": "totalreclaw_top_up",
    "description": (
        "Buy a one-time pack of extra memories when the monthly quota + grace "
        "are exhausted — e.g. to finish a large import. Creates a Stripe "
        "Checkout session (one-time payment) and returns the URL the user "
        "opens to pay. The purchased memories persist across monthly resets "
        "until used.\n\n"
        "INVOKE WHEN USER SAYS:\n"
        "- 'I need more memories' / 'I hit my limit mid-import' / 'buy more'\n"
        "- a write/import returned a quota-exceeded error and the user wants "
        "to continue now rather than wait for the monthly reset\n\n"
        "After calling, read the returned ``message`` aloud — it has the "
        "checkout URL. Only call when the user has explicitly asked to buy "
        "more memories."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "pack": {
                "type": "string",
                "enum": ["1000", "5000", "10000"],
                "description": "Number of memories to buy: 1000, 5000, or 10000.",
            },
        },
        "required": ["pack"],
    },
}

DEBRIEF = {
    "name": "totalreclaw_debrief",
    "description": (
        "Capture broader context, outcomes, and open threads that "
        "turn-by-turn auto-extraction missed. Writes a small number of "
        "``summary`` facts (v1 type=summary, provenance=derived) that a "
        "future session can use to reconstruct what happened overall. "
        "\n\nINVOKE WHEN USER SAYS:\n"
        "- 'goodbye' / 'bye' / 'thanks' / 'that's all'\n"
        "- 'I'm done' / 'wrapping up' / 'let's end here'\n"
        "- after a long debug, plan, or decision session\n"
        "- before a detected context compaction / reset\n"
        "\nWHEN NOT TO USE:\n"
        "- casual chat or pure Q&A — adds noise, no broader context\n"
        "- when no memories were stored this session — nothing to synthesize\n"
        "- if unsure → skip; debriefs are meant to be rare + high-signal.\n"
        "\nThe tool reuses the same extraction pipeline as the automatic "
        "``on_session_end`` hook, so the resulting facts are identical in "
        "shape (type=summary, provenance=derived, scope=unspecified). "
        "Returns ``stored`` count + ``fact_ids`` so the agent can confirm."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

IMPORT_BATCH = {
    "name": "totalreclaw_import_batch",
    "description": (
        "Process one batch of a large conversation import. Call repeatedly with "
        "increasing offset until the response contains is_complete=true. "
        "After each batch, report progress to the user: "
        "'Batch 3/14 complete — 45 facts stored so far, ~8 minutes remaining.' "
        "The response includes chunks_processed, total_chunks, facts_stored, "
        "and remaining_chunks for progress calculation."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "source": {
                "type": "string",
                "enum": ["gemini", "chatgpt", "claude", "mem0", "mcp-memory"],
                "description": "The source system to import from (must match the initial import_from call)",
            },
            "file_path": {
                "type": "string",
                "description": "Path to the export file on disk",
            },
            "disclosure_confirmed": {
                "type": "boolean",
                "description": (
                    "Set true ONLY after the user consented to the privacy "
                    "disclosure. Normally unnecessary — consent recorded by "
                    "the initial import_from call carries over."
                ),
            },
            "content": {
                "type": "string",
                "description": "For file-based sources: the file content",
            },
            "offset": {
                "type": "integer",
                "description": "Chunk offset to start processing from (default: 0)",
            },
            "batch_size": {
                "type": "integer",
                "description": "Number of chunks to process in this batch (default: 25)",
            },
            "include_given_up": {
                "type": "boolean",
                "description": (
                    "Set true only when the user asks to try again the parts an "
                    "earlier import of this file gave up."
                ),
            },
        },
        "required": ["source"],
    },
}

IMPORT_STATUS = {
    "name": "totalreclaw_import_status",
    "description": (
        "Check the progress of a background import. "
        "If import_id is omitted, returns the most recent active import. "
        "Returns status (running/completed/failed/aborted), batch progress, facts stored, and ETA. "
        "INVOKE WHEN USER SAYS:\n"
        "- 'how's the import?' / 'is it done?' / 'import progress'\n"
        "- 'check the import' / 'how many facts so far'\n"
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "import_id": {
                "type": "string",
                "description": "The import ID returned by totalreclaw_import_from. Omit for most recent active import.",
            },
        },
    },
}

IMPORT_ABORT = {
    "name": "totalreclaw_import_abort",
    "description": (
        "Cancel a running background import. Already-stored facts are kept (import is idempotent). "
        "The background task will stop at the next batch boundary. "
        "INVOKE WHEN USER SAYS:\n"
        "- 'stop the import' / 'cancel the import' / 'abort the import'\n"
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "import_id": {
                "type": "string",
                "description": "The import ID to abort (from totalreclaw_import_from or totalreclaw_import_status).",
            },
        },
        "required": ["import_id"],
    },
}
