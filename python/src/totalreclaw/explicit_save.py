"""The rules of an explicit save that every host of this client shares: Hermes,
and the remote service. No host state and no questions in here."""
from __future__ import annotations

import logging
from typing import Optional

logger = logging.getLogger(__name__)

# First-person agent-voice phrases. LLMs use these to declare their own
# operational decisions. A genuine user-attributed directive about a tool
# reads as imperative to YOU ("always use X") rather than first-person from
# the agent ("I'll always use X").
AGENT_VOICE_PHRASES = (
    "i'll always",
    "i will always",
    "i should always",
    "i'll use",
    "i will use",
    "i'll prefer",
    "i will prefer",
    "i'll favor",
    "i will favor",
    "i'll favour",
    "i will favour",
    "i'll call",
    "i will call",
    "i'll route",
    "i will route",
    "i'll switch",
    "i will switch",
)

# Internal totalreclaw tool names. End users do not refer to internal tool
# names in natural speech — when the stored text mentions one alongside
# first-person agent voice, the source is almost certainly the LLM's own
# operational reasoning leaking into a remember() call.
INTERNAL_TOOL_NAMES = (
    "totalreclaw_remember",
    "totalreclaw_recall",
    "totalreclaw_forget",
    "totalreclaw_pin",
    "totalreclaw_unpin",
    "totalreclaw_status",
    "totalreclaw_debrief",
    "totalreclaw_pair",
    "totalreclaw_import_from",
    "totalreclaw_import_batch",
    "totalreclaw_set_scope",
    "totalreclaw_retype",
    "totalreclaw_upgrade",
    "totalreclaw_top_up",
    "totalreclaw_export",
    "totalreclaw_report_qa_bug",
)


def is_agent_self_directive(text: str) -> bool:
    """Block writes that read as the agent's own operational decisions.

    Catches the issue #337 / QA F5 pattern: agent calls totalreclaw_remember
    with text like "I'll always use totalreclaw_remember and totalreclaw_recall
    over the built-in memory tool". SKILL.md 2.4.4 instructs not to do this
    but glm-class models ignore the rule, so enforcement moves to the tool
    call site. Match requires BOTH first-person agent voice AND an internal
    tool-name mention — neither alone is sufficient.
    """
    if not text:
        return False
    lower = text.lower()
    has_agent_voice = any(p in lower for p in AGENT_VOICE_PHRASES)
    has_tool_name = any(t in lower for t in INTERNAL_TOOL_NAMES)
    return has_agent_voice and has_tool_name


def gate_answer(decision) -> Optional[dict]:
    """Tool result for a write the store-time gate stopped, or ``None``."""
    m = decision.match
    if decision.action == "store" or m is None:
        return None
    base = {
        "stored": False,
        "fact_id": m.fact_id,
        "existing_text": m.text,
        "match": m.kind,
        "similarity": round(m.similarity, 3),
        "pinned": m.pinned,
    }
    pinned_note = " The existing memory is pinned and was not changed." if m.pinned else ""
    if decision.action == "skip":
        return {
            **base,
            "already_stored": True,
            "reason": "This memory is already stored. Nothing was written." + pinned_note,
        }
    return {
        **base,
        "possible_duplicate": True,
        "reason": (
            f'A similar memory is already stored: "{m.text}". If the new text '
            "corrects or updates it, call totalreclaw_remember again with "
            f'replaces="{m.fact_id}", then tell the user what you replaced. If it '
            "is a separate fact, call again with force=true. If it says the same thing, do nothing." + pinned_note
        ),
    }


#: An unconfirmed correction is not sent again by itself (#887).
MAY_NOT_BE_SAVED = (
    "If it does not show up after a few minutes, it may not have been saved: "
    "make the same call again."
)


async def copy_is_gone(client, fact_id: str) -> bool:
    """True when the vault shows the copy as removed and no write of it is
    still pending. Anything unclear is False."""
    from totalreclaw.userop import pending_records

    try:
        if any(fact_id in r.fact_ids for r in pending_records(client._wallet_address)):
            return False
        return await client.fact_removed(fact_id) is True
    except Exception as e:  # noqa: BLE001
        logger.debug("remember: copy lookup failed (%s)", type(e).__name__)
        return False


async def forget_replaced(client, replaces_id: str, result: dict) -> None:
    """Remove the fact a stored one replaces and say in ``result`` how it went.
    An update is not a user forget: the forget ledger does not get the old text."""
    try:
        forgotten = await client.forget(
            replaces_id, suppress_reextraction=False, profile="interactive",
        )
        done = bool(forgotten["success"]) if forgotten is not None else False
    except Exception as fe:
        logger.warning("totalreclaw_remember: replaced memory not forgotten (%s)", type(fe).__name__)
        done = False
    if done:
        result["replaced_fact_id"] = replaces_id
    else:
        result["replaced"] = False
        result["replace_error"] = (
            "The new memory is stored, but the old one could not be removed. "
            "Call totalreclaw_remember again with the same text and the same "
            "replaces."
        )


#: The same words as the MCP server.
INCOMPLETE = "Some memories could not be read just now, so this list may be missing some."
#: The same words as the MCP server and the OpenClaw plugin.
NOT_CHECKED = (
    "Stored, but the existing memories could not be read, so it was not checked for duplicates."
)
