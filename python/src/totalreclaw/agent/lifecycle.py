"""
Agent lifecycle functions for TotalReclaw.

High-level functions for auto-extraction and session debrief that can be
called from any agent framework's lifecycle hooks.

This module is framework-agnostic and can be used by any Python agent
integration (Hermes, LangChain, CrewAI, or custom agents).

All sync work is driven through ``totalreclaw.agent.loop_runner.run_sync``
rather than per-call ``asyncio.new_event_loop`` pairs — see the module
docstring there for the rationale (QA-V1CLEAN-VPS-20260418 "Event loop is
closed" bug).
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import functools
import hashlib
import logging
import os
import re
import threading
import time
from types import SimpleNamespace
import uuid
import types
import unicodedata
from typing import Callable, Optional, TYPE_CHECKING

if TYPE_CHECKING:
    from .state import AgentState

import httpx

from .extraction import (
    TURN_MODE_WINDOW_MESSAGES,
    ExtractedFact,
    build_dedup_context_block,
    extract_facts_llm,
    heuristic_fallback_facts,
)
from .contradiction import detect_and_resolve_contradictions
from .llm_client import detect_llm_config, _hermes_install
from .same_fact_judge_runner import (
    JudgeBudget,
    judge_enabled,
    close_by_parts,
    judge_forget_by_parts,
    judge_forget_decision,
    judge_write_decision,
)
from .pin_check import (
    PIN_CHECK_CYCLE_BUDGET_S, PIN_CHECK_MIN_REMAINING_S, PIN_CHECK_TIMEOUT_S, llm_parts_against_pin,
)
from .pin_guard import apply_pin_guard, fail_closed_actions
from .debrief import Crystal, generate_crystal
from .loop_runner import (
    run_sync,
    InterpreterShutdownError,
    is_interpreter_shutdown_error,
)
from .pending_drain import discard_record, enqueue_messages, release_record
from .pending_store import PendingStoreQueue
from .write_quota import (
    fill_write_quota_details,
    format_write_quota_notice,
    format_write_recovered_notice,
    lookup_write_quota_details,
)
from .. import forget_write
from ..chat_groups import GROUPS_IN_WORK, groups_of, may_use
from ..forget_guard import (
    ForgetLedger, check_parts, check_units, is_forget_request, match_forgotten_units,
)
from ..local_files import LocalVault
from ..pii import FILTER_ERROR_CATEGORY, check as pii_check, check_memory, drop_sensitive_facts, screen_summary


def per_fact_results(*args, **kwargs):
    """Lazy proxy for ``totalreclaw.client.per_fact_results``.

    ``totalreclaw.client`` drags in the whole write stack (userop, eth_abi,
    numpy; ~2 s cold). Importing it at module level made the Hermes plugin
    import overrun Hermes' 10 s load budget (#726), so resolve it on first use.
    """
    from ..client import per_fact_results as _impl

    return _impl(*args, **kwargs)


def _batch_outcome_flags(outcome) -> tuple[list[int], list[dict]]:
    """Lazy proxy for ``totalreclaw.client.batch_outcome_flags`` (#646/#650):
    ``(unsent_positions, maybe_ops)`` of a failed ``remember_batch``."""
    from ..client import batch_outcome_flags as _impl

    return _impl(outcome)


def client_refused(client) -> bool:
    """The relay refused this client as too old less than an hour ago."""
    url = getattr(getattr(client, "_relay", None), "_relay_url", None)
    return isinstance(url, str) and any(
        route_refused(url, route) for route in ("subgraph", "bundler")
    )


def _write_outcome_kind(exc: BaseException) -> str:
    """``"unsent"`` (nothing reached the bundler), ``"maybe"`` (an op was sent
    and its fate is open) or ``""`` for any other error. Imports ``userop``
    only when an error needs classifying (#726 keeps it off the import path)."""
    from ..userop import NothingSentError, UserOpAmbiguousError

    if isinstance(exc, NothingSentError):
        return "unsent"
    if isinstance(exc, UserOpAmbiguousError):
        return "maybe"
    return ""


from .. import curated_ledger, read_backoff
from ..relay import (
    ReadBlockState,
    RelayClientTooOld,
    RelayPayloadRefused,
    RelayReadBlocked,
    RelayWriteQuotaExceeded,
    ephemeral_read_block_state,
    route_refused,
)
from ..write_gate import (
    decide_write,
    ledger_for,
    merge_candidates,
    record_write,
    results_to_candidates,
    update_view,
    view_cache_for,
)

logger = logging.getLogger(__name__)


_INTERPRETER_SHUTDOWN_LOST_NOTE = (
    "TotalReclaw could not save {n} message(s) before shutdown: the local queue could not be "
    "written. They will not be added to memory."
)
_INTERPRETER_SHUTDOWN_QUOTA_NOTE = (
    "TotalReclaw: auto-extraction was deferred because the chat process "
    "was already shutting down (CLI one-shot race). {n} message(s) were "
    "queued, encrypted, in ~/.totalreclaw and will be processed "
    "on your next session. No data was lost."
)

# Sentinel distinguishing "no session override applied" from "override to
# None" in ``auto_extract``'s save/restore of ``relay._session_id`` (#494).


def _is_write_quota_error(exc: BaseException) -> bool:
    """True when a write failed because the relay refused it for quota.

    The bundler path raises the typed ``RelayWriteQuotaExceeded`` (#747).
    The looser checks (any 403, or a message mentioning "quota") are kept
    for other callers and older relays; they only drive the billing-cache
    invalidation, never the user notice or the retry queue, which need the
    typed error.
    """
    if isinstance(exc, RelayWriteQuotaExceeded):
        return True
    response = getattr(exc, "response", None)
    if getattr(response, "status_code", None) == 403:
        return True
    return "quota" in str(exc).lower()


def _owner_address(state: "AgentState") -> str:
    """Best-effort lookup of the configured owner address for queue keying.

    Falls back to the EOA address when the smart-account address hasn't
    been resolved yet (which is the case during early CLI -q invocations
    before any remember/recall call has run). Returns ``""`` when the
    state isn't configured — callers treat that as "skip queueing".
    """
    client = state.get_client()
    if not client:
        return ""
    sa = client.resolved_wallet_address
    if sa:
        return str(sa).lower()
    eoa = client.eoa_address
    return str(eoa).lower() if eoa else ""


def _owner_addresses(state: "AgentState") -> list[str]:
    """All known owner addresses for the configured client (EOA + SA).

    Returned as lower-cased, deduped, in stable order (EOA first when
    present). Empty list if the state is not configured. Used by drain
    callers (``has_pending`` / ``drain_pending``) to accept queue entries
    written under EITHER address — avoids the SA-vs-EOA timing race
    described in issue #169 (queue write picks whichever side
    ``_owner_address`` returned at shutdown; the next session's drain
    would silently miss if SA-resolution timing differs).
    """
    client = state.get_client()
    if not client:
        return []
    seen: set[str] = set()
    out: list[str] = []
    eoa = client.eoa_address
    if eoa:
        addr = str(eoa).lower()
        if addr not in seen:
            seen.add(addr)
            out.append(addr)
    sa = client.resolved_wallet_address
    if sa:
        addr = str(sa).lower()
        if addr not in seen:
            seen.add(addr)
            out.append(addr)
    return out


def _local_vault(state) -> Optional[LocalVault]:
    """What seals this account's pending queue (#945); ``None`` keeps queued
    messages in memory."""
    client = state.get_client()
    vault = getattr(client, "local_vault", None) if client else None
    return vault if isinstance(vault, LocalVault) else None


STORE_DEDUP_THRESHOLD = 0.85  # Cosine similarity for near-duplicate detection

# Maximum facts per batched UserOperation — mirrors userop.MAX_BATCH_SIZE so
# we don't need to import from userop here (avoids a circular-import risk).
# If the userop constant ever changes, update both.
_LIFECYCLE_MAX_BATCH = 15


# ---------------------------------------------------------------------------
# Topical dedup context (PRD-04 DEP-3 / F2)
#
# Before extraction the LLM is shown the existing memories it should compare
# the new facts against, so it can answer UPDATE / DELETE / NOOP instead of
# storing a duplicate. Pre-DEP-3 this was ``recall("recent context",
# top_k=50)`` with no embedding: a keyword search for "recent" / "context"
# plus the newest facts, which only covered vaults of about 50 facts or less.
# ---------------------------------------------------------------------------

#: Topical candidates, fetched through the same path as ``totalreclaw_recall``.
DEDUP_TOPICAL_TOP_K = 20

#: Newest active facts by block time, regardless of topic.
DEDUP_RECENT_LIMIT = 10

#: Max memory lines in the prompt block (core ``DEFAULT_DEDUP_CONTEXT_CAP``).
DEDUP_CONTEXT_CAP = 30

#: Lexical recall query = the last 4 window messages joined by one space, cut
#: to 500 characters (the OpenClaw plugin's numbers). The cut bounds the
#: word-trapdoor fan-out against the relay's per-user read limit.
DEDUP_QUERY_LAST_MESSAGES = 4
DEDUP_QUERY_MAX_CHARS = 500

#: Candidate pool used when the state cannot report the server-tuned one.
_DEFAULT_CANDIDATE_POOL = 250


def _extraction_window(messages: list[dict], mode: str) -> list[dict]:
    """The messages the extraction LLM sees (same slice as ``extract_facts_llm``)."""
    if mode == "turn":
        return messages[-TURN_MODE_WINDOW_MESSAGES:]
    return list(messages)


def _window_contents(window: list[dict]) -> list[str]:
    out: list[str] = []
    for m in window:
        text = str(m.get("content") or "").strip() if isinstance(m, dict) else ""
        if text:
            out.append(text)
    return out


def _dedup_query_text(window: list[dict]) -> str:
    """Lexical recall query for the topical fetch (see ``DEDUP_QUERY_*``)."""
    joined = " ".join(_window_contents(window[-DEDUP_QUERY_LAST_MESSAGES:]))
    return joined[:DEDUP_QUERY_MAX_CHARS]


def _embed_extraction_window(window: list[dict]) -> Optional[list[float]]:
    """Embedding of the whole extraction window, or ``None``.

    Never starts the one-time model download: when the model is neither
    loaded nor cached, topical recall runs lexically only.
    """
    text = "\n".join(_window_contents(window))
    if not text:
        return None
    from totalreclaw import embedding as _embedding

    if not _embedding.is_model_available_locally():
        logger.debug("Dedup context: embedding model not local; topical recall is lexical-only")
        return None
    try:
        vector = _embedding.get_embedding(text)
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("Dedup context: window embedding failed: %s", type(e).__name__)
        return None
    return list(vector) if vector else None


def _best_effort(label: str, fetch, blocked: Optional[list] = None) -> list:
    """Run one dedup-context sub-fetch; any failure gives ``[]``.

    Interpreter shutdown must reach ``auto_extract``'s drain-queue handler
    (issue #148), so it is re-raised. When ``blocked`` is a list, a
    ``RelayReadBlocked`` the fetch raised is appended to it, so the caller
    can tell "reads paused" from "nothing found" (the return value is
    unchanged either way).
    """
    try:
        out = fetch()
        return out if isinstance(out, list) else []
    except InterpreterShutdownError:
        raise
    except RelayReadBlocked as e:
        # Reads are paused (quota / rate limit). The extraction proceeds or
        # defers (see ``_auto_extract_inner``); the log line carries a stable
        # token so a QA run can tell an empty vault view from a clean miss.
        logger.info("vault view degraded: reads paused (%s skipped: %s)", label, e)
        if blocked is not None:
            blocked.append(e)
        return []
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("Dedup context: %s failed: %s", label, e)
        return []


def _epoch_of(iso: Optional[str]) -> Optional[float]:
    """Epoch seconds of an ISO 8601 time, ``None`` when empty or unusable."""
    if not iso:
        return None
    from ..subgraph_time import parse_subgraph_timestamp

    return parse_subgraph_timestamp(iso) or None


def _is_epoch(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0


def _tag(items: list, section: str) -> list[dict]:
    out: list[dict] = []
    for m in items or []:
        if isinstance(m, dict) and m.get("id") and m.get("text"):
            out.append({
                "id": str(m["id"]),
                "text": str(m["text"]),
                "embedding": m.get("embedding"),
                "pinned": bool(m.get("pinned")),
                "section": section,
                **({"created_at": m["created_at"]} if _is_epoch(m.get("created_at")) else {}),
            })
    return out


def _fetch_recent_memories(
    state: "AgentState",
    messages: Optional[list[dict]] = None,
    mode: str = "turn",
    blocked: Optional[list] = None,
) -> list[dict]:
    """Existing memories for the extraction dedup context and the store gate.

    (The name predates PRD-04 DEP-3 and is kept: ``hermes.hooks`` and tests
    import it.) Returns ``{"id", "text", "embedding", "pinned", "section"}``
    dicts, deduplicated by id, in this order:

    * ``topical`` — top ``DEDUP_TOPICAL_TOP_K`` of ``client.recall`` on the
      extraction window (query embedding + word / LSH / entity trapdoors),
      with candidate embeddings for the cosine gate;
    * ``ledger`` — facts this process wrote in the last few minutes, which the
      subgraph may not have indexed yet (#501);
    * ``recent`` — the newest ``DEDUP_RECENT_LIMIT`` facts.

    ``pinned`` comes from the decrypted blob (search results carry it since
    DEP-5). Each fetch is best-effort: a failure leaves its section empty.
    ``InterpreterShutdownError`` is re-raised (issue #148). When ``blocked``
    is a list, every ``RelayReadBlocked`` a sub-fetch hit is appended to it.
    """
    client = state.get_client()
    if not client:
        return []

    window = _extraction_window(messages or [], mode)
    query = _dedup_query_text(window)

    def _topical() -> list:
        if not query:
            return []
        query_embedding = _embed_extraction_window(window)
        try:
            pool = int(state.get_max_candidate_pool())
        except Exception:
            pool = _DEFAULT_CANDIDATE_POOL
        results = run_sync(
            client.recall(
                query,
                query_embedding=query_embedding,
                max_candidates=pool,
                top_k=DEDUP_TOPICAL_TOP_K,
                include_embeddings=True,
            )
        )
        return results_to_candidates(results)

    def _recent() -> list:
        fetch = getattr(client, "fetch_recent_facts", None)
        if fetch is None:
            return []
        return run_sync(fetch(limit=DEDUP_RECENT_LIMIT))

    topical = _tag(_best_effort("topical recall", _topical, blocked), "topical")
    ledger = _tag(ledger_for(client).candidates(), "ledger")
    recent = _tag(_best_effort("recent fetch", _recent, blocked), "recent")
    try:  # keep the gate's cached vault view fresh (best effort)
        update_view(client, [*topical, *recent])
    except Exception:  # noqa: BLE001
        pass
    # The 6 h vault view holds every explicit write and every recalled fact.
    # Section "cached" feeds the exact-duplicate / judge checks only; it never
    # reaches the prompt block (see ``_dedup_context_block``).
    try:
        cached = _tag(view_cache_for(client).candidates(), "cached")
    except Exception:  # noqa: BLE001
        cached = []
    memories = merge_candidates(client, topical, ledger, recent, cached)
    logger.info(
        "dedup_context topical=%d ledger=%d recent=%d union=%d pinned=%d",
        len(topical), len(ledger), len(recent), len(memories),
        sum(1 for m in memories if m.get("pinned")),
    )
    return memories


def _dedup_context_block(memories: list[dict]) -> str:
    """The "Existing memories" prompt block for ``memories`` (core
    ``build_dedup_context``): pinned facts first and marked read-only, then
    topical, then just-written and newest; at most ``DEDUP_CONTEXT_CAP``
    lines; ``""`` when empty."""
    memories = [m for m in memories if m.get("section") != "cached"]
    pinned = [m for m in memories if m.get("pinned")]
    topical = [m for m in memories if not m.get("pinned") and m.get("section", "topical") == "topical"]
    recent = [m for m in memories if not m.get("pinned") and m.get("section") in ("ledger", "recent")]
    try:
        return build_dedup_context_block(topical, pinned, recent, DEDUP_CONTEXT_CAP)
    except Exception as e:
        logger.warning("Dedup context formatting failed; extracting without it: %s", e)
        return ""


def _is_near_duplicate(
    embedding: list[float],
    existing_memories: list[dict],
    threshold: float = STORE_DEDUP_THRESHOLD,
) -> bool:
    """Check if a fact's embedding is a near-duplicate of any existing memory.

    Returns True if cosine similarity >= threshold with any existing memory.

    Delegates to ``totalreclaw_core.find_best_near_duplicate`` (Rust/PyO3) when
    available, falling back to a pure-Python cosine loop otherwise.
    """
    if not embedding:
        return False

    # Filter to memories that actually have embeddings
    existing_with_emb = [
        m for m in existing_memories
        if m.get("embedding") and len(m["embedding"]) > 0
    ]
    if not existing_with_emb:
        return False

    try:
        import json as _json
        import totalreclaw_core

        new_embedding_json = _json.dumps(embedding)
        existing_json = _json.dumps([
            {"id": m.get("id", ""), "embedding": m["embedding"]}
            for m in existing_with_emb
        ])
        result = totalreclaw_core.find_best_near_duplicate(
            new_embedding_json, existing_json, threshold,
        )
        if result is not None:
            match = _json.loads(result)
            logger.debug(
                "Near-duplicate detected via core (sim=%.3f >= %.3f, fact=%s): skipping store",
                match.get("similarity", 0.0), threshold, match.get("fact_id", "?"),
            )
            return True
        return False
    except ImportError:
        logger.debug("totalreclaw_core not available, using Python cosine fallback")
    except Exception as exc:
        logger.debug("Rust find_best_near_duplicate failed, falling back to Python: %s", exc)

    # Fallback: pure-Python cosine similarity loop
    from totalreclaw.reranker import cosine_similarity

    for mem in existing_with_emb:
        sim = cosine_similarity(embedding, mem["embedding"])
        if sim >= threshold:
            logger.debug(
                "Near-duplicate detected (sim=%.3f >= %.3f): skipping store",
                sim, threshold,
            )
            return True
    return False


def _forget_ledger(client) -> Optional[ForgetLedger]:
    """The client's forget ledger, or ``None`` (unconfigured, mocks, errors)."""
    try:
        ledger = getattr(client, "forget_ledger", None)
    except Exception:
        return None
    return ledger if isinstance(ledger, ForgetLedger) else None


def _restates_forgotten(
    text: str,
    embedding: Optional[list[float]],
    ledger: Optional[ForgetLedger],
) -> Optional[str]:
    """Why *text* must not be stored, or ``None`` (internal#605 / #640).

    Two cases: a note about a deletion ("User asked to forget that ..."),
    which restates the forgotten content and is never a useful memory; and a
    restatement of a fact the user explicitly forgot (see
    :mod:`totalreclaw.forget_guard`). Write-time, client-side only.
    """
    hit = forget_write.write_hit(text, embedding, _entries(ledger))
    return forget_write.describe(hit) if hit else None


def _entries(ledger: Optional[ForgetLedger]) -> list[dict]:
    if ledger is None:
        return []
    try:
        return ledger.entries()
    except Exception as e:
        logger.debug("forget ledger read failed: %s", type(e).__name__)
        return []


def _judged_restates_forgotten(
    text: str,
    embedding: Optional[list[float]],
    ledger: Optional[ForgetLedger],
    llm_config,
    budget: JudgeBudget,
) -> Optional[str]:
    """Judge-backed :func:`_restates_forgotten` for the auto-extraction path.

    Core picks the forgotten entries close to *text*, the extraction LLM judges
    each one, core maps the answers to block / store. Entries the judge did not
    see, and a pair with no answer, fall back to the rules. The reason names
    the forgotten id and the verdict category only, never forgotten text.
    Any failure of the judge machinery falls back to the rules.
    """
    entries = _entries(ledger)
    # What core finds is never the judge's call (#934): a forget request, a
    # note about one, or a forgotten text inside this one.
    hit = forget_write.core_check(text, None, entries)
    if hit:
        return forget_write.describe(hit)
    try:
        match = run_sync(judge_forget_decision(llm_config, text, embedding, entries, budget))
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("forget judge failed (%s); using the rules", type(e).__name__)
        return _restates_forgotten(text, embedding, ledger)
    unit_hit = False
    if not match and entries:
        # internal#833: a compound restatement dilutes the whole-text cosine,
        # so judge each sentence on its own, with the same budget.
        units = check_units(text)
        if units:
            from totalreclaw.embedding import get_embedding

            def _embed(t: str):
                try:
                    return get_embedding(t)
                except Exception as e:  # noqa: BLE001
                    logger.debug("embed failed for a unit: %s", type(e).__name__)
                    return None

            try:
                for unit in units:
                    match = run_sync(judge_forget_decision(llm_config, unit, _embed(unit), entries, budget))
                    if match and (match.get("reason") == "forget_request" or not match.get("id")):
                        match = None  # a deletion-note unit is not a restatement
                    if match:
                        unit_hit = True
                        break
            except InterpreterShutdownError:
                raise
            except Exception as e:
                if is_interpreter_shutdown_error(e):
                    raise InterpreterShutdownError(str(e)) from e
                logger.debug("forget judge failed on a unit (%s); using the rules", type(e).__name__)
                match = match_forgotten_units(text, embedding, entries, _embed)
                unit_hit = bool(match and match.get("unit"))
    if not match:
        return None
    reason = match.get("reason", "?")
    if reason == "forget_request" or not match.get("id"):
        return "forget-request note"
    if unit_hit:
        reason = f"{reason}, unit"
    cosine = match.get("cosine")
    sim = f", cosine={cosine:.2f}" if isinstance(cosine, (int, float)) else ""
    return f"restates forgotten fact {match.get('id', '?')} ({reason}{sim})"


def _judged_forget_prepass(
    items: dict[int, tuple[str, Optional[list[float]]]],
    ledger: Optional[ForgetLedger],
    llm_config,
    budget: JudgeBudget,
) -> dict[int, str]:
    """Why each of *items* (index: text, embedding) must not be stored.

    Every text is checked whole and by sentence first; only then come the
    questions about sentence parts, which have a small cap of their own.
    """
    why: dict[int, str] = {}

    def check(idx: int, one: Callable[[str, Optional[list[float]]], Optional[str]]) -> None:
        try:
            hit = one(*items[idx])
            if hit:
                why[idx] = hit
        except InterpreterShutdownError:
            raise
        except Exception as e:
            if is_interpreter_shutdown_error(e):
                raise InterpreterShutdownError(str(e)) from e
            logger.warning("Forget guard failed for a fact (%s); continuing", type(e).__name__)

    for idx in items:
        check(idx, lambda t, e: _judged_restates_forgotten(t, e, ledger, llm_config, budget))

    entries = _entries(ledger)
    close: list[tuple[int, list[tuple[float, dict]]]] = []
    unchecked = 0
    if any(e.get("embedding") for e in entries):
        for idx, (text, embedding) in items.items():
            if idx in why:
                continue
            if not budget.has_part_time():
                # No question can follow, so the parts are not embedded either.
                unchecked += bool(check_parts(text))
                continue
            found = _close_parts(text, embedding, entries)
            if found:
                close.append((idx, found))
    # The limit is small: the closest parts are asked about first.
    close.sort(key=lambda c: -c[1][0][0])
    with budget.part_calls():
        for idx, found in close:
            if budget.cap_reason == "deadline":
                unchecked += 1
                continue
            refused, unanswered = budget.refused, budget.fallback

            def by_parts(text: str, _embedding: Optional[list[float]]) -> Optional[str]:
                match = run_sync(judge_forget_by_parts(llm_config, text, found, budget))
                if not match:
                    return None
                return (
                    f"restates forgotten fact {match['id'] or '?'} "
                    f"({match['reason']}, cosine={match['cosine']:.2f})"
                )

            check(idx, by_parts)
            if idx not in why and (budget.refused > refused or budget.fallback > unanswered):
                unchecked += 1
    if unchecked:
        budget.parts_unchecked += unchecked
        logger.info(
            "same-fact judge: %d fact(s) got no question about their sentence parts "
            "(limit of calls or time, or no answer); that check does not block them",
            unchecked,
        )
    return why


def _close_parts(
    text: str, embedding: Optional[list[float]], entries: list[dict]
) -> list[tuple[float, dict]]:
    """:func:`close_by_parts` for *text*; empty when it has no parts or the
    parts cannot be embedded."""
    try:
        from totalreclaw.embedding import get_embedding

        parts = [get_embedding(p) for p in check_parts(text)]
        return close_by_parts(embedding, parts, entries) if parts else []
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("forget check by parts failed (%s)", type(e).__name__)
        return []


#: Unprocessed-message count above which auto-extraction stops waiting for
#: reads to come back and extracts without a vault view (facts are never dropped).
DEFER_MAX_MESSAGES = 40

#: ``on_paused`` policies of :func:`auto_extract`.
ON_PAUSED_DEFER = "defer"  # keep the messages in the buffer, retry next cycle
ON_PAUSED_QUEUE = "queue"  # persist to the #148 pending queue (buffer is about to go)
ON_PAUSED_BLIND = "blind"  # extract anyway, WARNING (messages may be lost otherwise)


#: LLM upstream outage policy (internal #604 / product #553, #1063). A window
#: whose extraction call stayed rate-limited or down through its whole retry
#: budget is kept: first in the live buffer for ``LLM_OUTAGE_LIVE_RETRIES`` more
#: cycles, then in the pending queue for the next session(s). An outage is never
#: a try that counts, and never drops a window.
LLM_OUTAGE_LIVE_RETRIES = 2
#: A try counts when the model answered and the answer could not be used: a
#: reply cut off at a token limit. It costs a full reply (and one retry) each
#: time and rarely fits later, so the window is dropped after two (#917).
LLM_CUT_OFF_MAX_ATTEMPTS = 2
#: ``outcome["llm"]`` when no working model could be asked (#1063).
_NO_MODEL = ("unavailable", "error", "empty")


# Session id to stamp on facts of a drained batch (the ORIGINAL session, #657);
# unset means "the active session".
_FACT_SESSION_STAMP: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "totalreclaw_fact_session_stamp", default=None
)

# When the conversation of a drained batch was said (ISO 8601, #834). Set only
# while a drained batch is extracted: its facts are stamped ``extracted_at`` with
# it, the staleness guard compares stored facts against it, and a batch queued
# again keeps it. Unset on the live path.
_FACT_TIME_STAMP: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar(
    "totalreclaw_fact_time_stamp", default=None
)

#: A stored fact newer than the drained turn by more than this is "newer than
#: the source" for the staleness guard (covers journal-to-store latency).
STALE_SLACK_SECONDS = 60.0


def _last_message_time(state) -> Optional[str]:
    """``state.last_message_time()``, or ``None`` from a state without it."""
    fn = getattr(state, "last_message_time", None)
    said_at = fn() if callable(fn) else None
    return said_at if isinstance(said_at, str) else None


#: A fact the user curated through a tool this recently is never superseded by
#: the auto path (internal#847).
CURATED_PROTECT_SECONDS = 2 * 3600.0

# One auto-extraction at a time per process (#835): the background drain worker
# and the live turn must not write against the same dedup view at once.
_EXTRACTION_LOCK = threading.RLock()

_ON_PAUSED_POLICY: contextvars.ContextVar[str] = contextvars.ContextVar(
    "totalreclaw_on_paused_policy", default=ON_PAUSED_DEFER
)


@contextlib.contextmanager
def on_paused_policy(policy: str):
    """Set the default ``on_paused`` policy of :func:`auto_extract` for the
    calls made inside the ``with`` block (entry points that cannot pass the
    argument through their own signature)."""
    token = _ON_PAUSED_POLICY.set(policy)
    try:
        yield
    finally:
        _ON_PAUSED_POLICY.reset(token)


def _real_read_block(client) -> Optional[ReadBlockState]:
    """``client.read_block`` when it is a real ``ReadBlockState``, else ``None``
    (a bare ``MagicMock`` client must not look paused)."""
    blk = getattr(client, "read_block", None) if client is not None else None
    return blk if isinstance(blk, ReadBlockState) else None


def _paused_until_text(client, errors: Optional[list] = None) -> str:
    """``HH:MM`` (UTC) the read pause ends, or ``unknown``."""
    try:
        blk = _real_read_block(client)
        if blk is None and errors:
            blk = ephemeral_read_block_state(errors[0])
        if blk is not None:
            return blk.paused_until_utc.strftime("%H:%M")
    except Exception:
        pass
    return "unknown"


def _holds_save(state, messages: list[dict]) -> bool:
    """Does *messages* hold a save the user asked for, left to extraction?"""
    holds = getattr(state, "holds_explicit_save", None)
    return callable(holds) and any(
        m.get("role") == "user" and holds(m.get("content")) is True for m in messages
    )


def _mark_saves(state, messages: list[dict]) -> list[dict]:
    """*messages* for the pending queue, with every save the user asked for
    marked: a batch that holds one is never dropped (#1098)."""
    holds = getattr(state, "holds_explicit_save", None)
    if not callable(holds):
        return list(messages)
    return [
        {**m, "explicit_save": True}
        if m.get("role") == "user" and holds(m.get("content")) is True else m
        for m in messages
    ]


def _source_session(state, relay) -> Optional[str]:
    """The conversation id to keep with queued messages. A drained batch that
    came without one gets none: the live chat's id is not its own."""
    session_id = _FACT_SESSION_STAMP.get() or getattr(relay, "_session_id", None)
    if not session_id and getattr(state, "_extraction_drain", False) is not True:
        session_id = getattr(state, "session_id", None)
    return session_id if isinstance(session_id, str) else None


def _enqueue_unprocessed(
    state: "AgentState", client, messages: list[dict], attempts: int = 0,
    crystal: Optional[bool] = None, last_resort: bool = False,
) -> Optional[str]:
    """Persist ``messages`` to the #148 pending queue. Returns ``"disk"``, or
    ``None`` when they are not saved and the caller still has to deal with them.
    With ``last_resort`` (the caller cannot extract them now) a copy held in
    memory only is kept and ``"memory"`` returned.

    ``attempts`` is the count of LLM-outage extraction cycles the window has
    already failed (internal #604); it travels with the queued batch.
    ``crystal`` marks a batch whose later drain must also write the session
    Crystal (#657); ``None`` reads the drain's ``_requeue_crystal`` flag, so a
    deferred Crystal survives a paused-reads requeue."""
    if crystal is None:
        crystal = getattr(state, "_requeue_crystal", False) is True
    owner = _owner_address(state)
    if not owner:
        return None
    relay = getattr(client, "_relay", None)
    session_id = _source_session(state, relay)
    token = uuid.uuid4().hex
    messages = _mark_saves(state, messages)
    try:
        where = enqueue_messages(
            owner, list(messages), session_id=session_id, attempts=attempts, crystal=bool(crystal),
            source_at=_FACT_TIME_STAMP.get() or _last_message_time(state),
            vault=_local_vault(state), token=token,
        )
        if where == "memory" and not last_resort:
            # The caller goes on with these messages itself; no second copy.
            discard_record(token, vault=_local_vault(state))
            return None
        return where
    except Exception as exc:
        logger.warning("TotalReclaw: enqueue of deferred messages failed: %s", exc)
        return None


def _outage_streak(state, name: str = "_extraction_outage_streak") -> int:
    """Consecutive LLM-outage cycles of the active slot (0 when unset or not a
    plain non-negative int, so a ``MagicMock`` state stays safe)."""
    v = getattr(state, name, 0)
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else 0


def _counted_tries(state) -> int:
    """The tries a re-queued batch keeps: its cut-off replies, carried while it
    is drained. Outages are no tries (#1063)."""
    if getattr(state, "_extraction_drain", False) is not True:
        return 0
    return _outage_streak(state, "_extraction_cut_off_streak")


def _set_flag(state, name: str, value) -> None:
    try:
        setattr(state, name, value)
    except Exception:
        pass


def _requeue_after_llm_outage(
    state: "AgentState", client, messages: list[dict], on_paused: str,
    cut_off: bool = False, no_model: bool = False,
) -> None:
    """Keep or queue a window no working model looked at (#1098), or whose
    extraction hit an LLM upstream outage, or,
    with ``cut_off``, whose reply was cut off (reported in
    ``_extraction_llm_cut_off`` so that a drain goes on).

    The live buffer keeps it for ``LLM_OUTAGE_LIVE_RETRIES`` cycles (policy
    permitting), then the #148 pending queue carries it to the next session.
    Only a cut-off reply counts as a try and ends, after
    ``LLM_CUT_OFF_MAX_ATTEMPTS``, in dropping the window (WARNING).
    """
    # Two streaks: outages must not use up the tries of a cut-off reply.
    counter = "_extraction_cut_off_streak" if cut_off else "_extraction_outage_streak"
    attempt = _outage_streak(state, counter) + 1
    n = len(messages)
    reason = "the LLM reply was cut off" if cut_off else (
        "no working model" if no_model else "LLM upstream outage"
    )
    tried = f"attempt {attempt}/{LLM_CUT_OFF_MAX_ATTEMPTS}" if cut_off else f"{attempt} in a row"
    if cut_off:
        _set_flag(state, "_extraction_llm_cut_off", True)
    _set_flag(state, "_extraction_requeued", False)
    if cut_off and attempt >= LLM_CUT_OFF_MAX_ATTEMPTS:
        logger.warning(
            "auto-extraction gave up: %s on %d attempts in a row; "
            "%d messages dropped, not extracted", reason, attempt, n,
        )
        state.mark_messages_processed()
        streak = 0
    elif (
        on_paused != ON_PAUSED_QUEUE
        and attempt <= LLM_OUTAGE_LIVE_RETRIES
        and n <= DEFER_MAX_MESSAGES
    ):
        logger.info(
            "auto-extraction deferred: %s (%s, %d messages kept "
            "for the next cycle)", reason, tried, n,
        )
        streak = attempt
        _set_flag(state, "_extraction_deferred", True)  # next cycle reads the whole buffer
    elif _queue_window(state, client, messages, attempts=attempt if cut_off else 0,
                       why=f"{reason} ({tried})"):
        streak = 0
    else:
        logger.warning(
            "auto-extraction dropped %d messages: %s and the pending "
            "queue write failed", n, reason,
        )
        state.mark_messages_processed()
        streak = 0
    _set_flag(state, counter, streak)


def _queue_window(
    state: "AgentState", client, messages: list[dict], attempts: int, why: str,
) -> bool:
    """Put a window the model did not see on the pending queue and mark it
    processed. ``False`` when it could not be kept."""
    where = _enqueue_unprocessed(state, client, messages, attempts=attempts, last_resort=True)
    if not where:
        return False
    if where == "memory":
        _set_flag(state, "_requeue_in_memory", True)
    logger.info(
        "auto-extraction deferred: %s, %d messages queued %s", why, len(messages),
        "for the next session" if where == "disk" else "in memory only, lost if this process exits",
    )
    state.mark_messages_processed()
    _set_flag(state, "_extraction_deferred", False)
    _set_flag(state, "_extraction_requeued", True)
    return True


def _defer_for_paused_reads(
    state: "AgentState",
    client,
    messages: list[dict],
    on_paused: str,
    errors: Optional[list] = None,
    backoff: Optional["read_backoff.Backoff"] = None,
) -> bool:
    """Handle an extraction cycle that would run without a vault view.

    Returns ``True`` when the cycle must stop (nothing stored, messages kept
    or queued), ``False`` when it should go on blind (a WARNING is logged).
    ``backoff`` is the active read-failure backoff (relay 5xx / network
    errors) when that, not a read pause, is why reads are not tried: same
    deferral, one different log line.
    """
    n = len(messages)
    until = _paused_until_text(client, errors)
    try:
        state._extraction_requeued = False
    except Exception:
        pass
    if on_paused == ON_PAUSED_DEFER and n <= DEFER_MAX_MESSAGES:
        if backoff is not None:
            logger.info(read_backoff.describe(backoff, "extraction", n, "message(s) kept in the session buffer", queued_word=False))
        else:
            logger.info(
                "auto-extraction deferred: reads paused until %s UTC (%d messages kept)",
                until, n,
            )
        try:
            state._extraction_deferred = True
        except Exception:
            pass
        return True
    if on_paused == ON_PAUSED_QUEUE and _enqueue_unprocessed(
        state, client, messages, attempts=_counted_tries(state),
    ) == "disk":
        if backoff is not None:
            logger.info(read_backoff.describe(backoff, "extraction", n, "message(s)"))
        else:
            logger.info(
                "auto-extraction deferred: reads paused until %s UTC (%d messages kept, "
                "queued for the next session)", until, n,
            )
        state.mark_messages_processed()
        try:
            state._extraction_deferred = False
            state._extraction_requeued = True  # the drain tells "re-queued" from "landed"
        except Exception:
            pass
        return True
    logger.warning(
        "auto-extraction ran without a vault view: reads %s and %d messages waiting",
        "failing" if backoff is not None else "paused", n,
    )
    return False


#: How long a LIVE auto-extraction waits for the extraction lock (a worker batch
#: holds it) before it defers to the next cycle. Seconds; env-overridable.
LIVE_LOCK_TIMEOUT_ENV = "TOTALRECLAW_LIVE_EXTRACT_LOCK_TIMEOUT_SECONDS"
LIVE_LOCK_TIMEOUT_DEFAULT_S = 2.0


def _live_lock_timeout() -> float:
    raw = os.environ.get(LIVE_LOCK_TIMEOUT_ENV, "").strip()
    if raw:
        try:
            return max(0.0, float(raw))
        except ValueError:
            pass
    return LIVE_LOCK_TIMEOUT_DEFAULT_S


def _acquire_extraction_lock(live: bool) -> bool:
    """Take ``_EXTRACTION_LOCK``. A drained batch blocks until it has it; a live
    extraction waits at most :func:`_live_lock_timeout` and returns ``False``
    when it could not."""
    if not live:
        _EXTRACTION_LOCK.acquire()
        return True
    return _EXTRACTION_LOCK.acquire(timeout=_live_lock_timeout())


def _defer_for_busy_lock(state, client, messages: list[dict], on_paused: str) -> bool:
    """A live extraction found the lock held by a worker batch: keep or queue
    the messages like a read pause does (nothing is lost, nothing stalls).
    ``False`` when neither is possible (the caller then waits for the lock)."""
    n = len(messages)
    if on_paused == ON_PAUSED_DEFER and n <= DEFER_MAX_MESSAGES:
        logger.info(
            "auto-extraction deferred: a background extraction is running (%d messages kept "
            "for the next cycle)", n,
        )
        _set_flag(state, "_extraction_requeued", False)
        _set_flag(state, "_extraction_deferred", True)
        return True
    if on_paused == ON_PAUSED_QUEUE and _enqueue_unprocessed(
        state, client, messages, attempts=_counted_tries(state),
    ) == "disk":
        logger.info(
            "auto-extraction deferred: a background extraction is running (%d messages queued "
            "for the next session)", n,
        )
        state.mark_messages_processed()
        _set_flag(state, "_extraction_deferred", False)
        _set_flag(state, "_extraction_requeued", True)
        return True
    return False


@contextlib.contextmanager
def _session_scope(relay, session_id_override: Optional[str]):
    """Tag this extraction's relay calls with the ORIGINAL session (issue #494).

    A real ``RelayClient`` takes the tag per call chain (a context variable the
    header builder reads), so concurrent writes of the live session keep their
    own tag. A relay without that seam (a test double) is mutated for the
    duration, which the caller does inside the extraction lock; the old value
    is restored afterwards."""
    if session_id_override is None or relay is None:
        yield
        return
    scope = getattr(type(relay), "session_override", None)
    if callable(scope):
        with relay.session_override(session_id_override or None):
            yield
        return
    if not hasattr(relay, "_session_id"):
        yield
        return
    saved = relay._session_id
    relay._session_id = session_id_override or None
    try:
        yield
    finally:
        relay._session_id = saved



def _one_store_cycle(fn: Callable) -> Callable:
    """Run ``fn`` as one store cycle: its duplicate checks load each row once."""

    @functools.wraps(fn)
    def run(*args, **kwargs):
        # Not at module level: loading the plugin must not load the write stack.
        from ..operations import sharing_payloads

        with sharing_payloads():
            return fn(*args, **kwargs)

    return run


@_one_store_cycle
def auto_extract(
    state: "AgentState",
    mode: str = "turn",
    llm_config=None,
    session_id_override: Optional[str] = None,
    on_paused: Optional[str] = None,
    source_at: Optional[str] = None,
) -> list[str]:
    """Extract facts from conversation and store them.

    Uses LLM extraction. A basic pattern extractor runs only when no LLM is
    configured; an empty or failed LLM answer is never overridden by it.
    Handles ADD, UPDATE, and DELETE actions from LLM-guided extraction.
    Performs cosine-based near-duplicate detection before storing.

    Args:
        state: The AgentState instance (must be configured).
        mode: "turn" for incremental extraction, "full" for session-end flush.
        llm_config: Optional pre-resolved LLM configuration (e.g. from Hermes config).
            If not provided, ``extract_facts_llm`` falls back to env var detection.
        session_id_override: When set, the relay session tag (which the relay
            forwards as ``X-TotalReclaw-Session`` and the server stamps onto
            ``metadata.session_id``) is temporarily overridden for the duration
            of this extraction and restored afterwards. Used by the pending-drain
            path so re-extracted facts carry the ORIGINAL session's id rather
            than the draining session's (issue #494). An empty override is
            treated as "no session" (header omitted).
        on_paused: what to do when relay reads are paused (the extraction
            would run without a vault view and could store near duplicates):
            ``None`` (default) uses the :func:`on_paused_policy` context
            value, else ``"defer"``. ``"defer"`` keeps the messages unprocessed and returns
            ``[]``; ``"queue"`` persists them to the pending queue for the next
            session (use when the buffer is about to be cleared); ``"blind"``
            extracts anyway and logs a WARNING. ``"defer"`` also falls back to
            blind past ``DEFER_MAX_MESSAGES`` waiting messages.
        source_at: ISO 8601 UTC time the messages were said, for a drained
            batch (#834). Stamps each stored fact's ``extracted_at`` (so its
            ``created_at`` is the turn time, not the drain time), arms the
            staleness guard of the judged write, and travels with a batch that
            is queued again. ``None`` (the live path) changes nothing.

    An LLM upstream outage (the extraction call stayed rate-limited or down
    through its retry budget) never marks the window processed and never drops
    it: it is kept for up to ``LLM_OUTAGE_LIVE_RETRIES`` more cycles, then
    queued (internal #604, #1063). A zero-facts answer or a non-retryable error
    still marks a live window processed.

    Returns:
        List of stored fact texts (for debrief context).
    """
    if on_paused is None:
        on_paused = _ON_PAUSED_POLICY.get()
    messages = state.get_unprocessed_messages()
    if not messages:
        return []

    max_facts = state.get_max_facts_per_extraction()

    # Format messages for extraction (used by the empty-buffer check)
    msg_text = "\n".join(
        f"{m['role']}: {m['content']}" for m in messages if m.get("content")
    )
    if not msg_text.strip():
        return []

    client = state.get_client()
    if not client:
        return []

    # Drain-path session-id override (issue #494). Temporarily point the relay
    # session tag at the original session so server-side metadata.session_id is
    # stamped correctly, then restore. Reading it back inside the shutdown
    # handler below also lets a re-deferred drain re-enqueue the ORIGINAL id.
    relay = getattr(client, "_relay", None)

    stored_texts: list[str] = []

    try:
        stamp_token = _FACT_SESSION_STAMP.set(session_id_override or None)
        time_token = _FACT_TIME_STAMP.set(source_at or None)
        groups_token = GROUPS_IN_WORK.set(groups_of(messages))
        try:
            # A refused client saves nothing: the messages are not read and no try is
            # counted. They wait for the update, or for the next hourly try.
            if client_refused(client):
                if on_paused in (None, ON_PAUSED_DEFER) and len(messages) <= DEFER_MAX_MESSAGES:
                    _set_flag(state, "_extraction_deferred", True)
                else:
                    _queue_window(state, client, messages, attempts=_counted_tries(state),
                                  why="this version is too old")
                return []
            # A live extraction (no ``source_at``) never waits long on a worker
            # batch: it defers to the next cycle instead (#835 review). A
            # drained batch waits its turn.
            if not _acquire_extraction_lock(live=source_at is None):
                if _defer_for_busy_lock(state, client, messages, on_paused):
                    return []
                # Cannot defer: wait for the lock, and say why and for how long.
                n_msgs = len(messages)
                if on_paused == ON_PAUSED_DEFER:
                    reason = f"{n_msgs} messages exceed the defer cap of {DEFER_MAX_MESSAGES}"
                elif on_paused == ON_PAUSED_QUEUE:
                    reason = "the pending-queue write failed"
                else:
                    reason = f"policy is {on_paused!r}"
                waited_from = time.monotonic()
                _EXTRACTION_LOCK.acquire()
                logger.warning(
                    "auto-extraction waited %.1fs for a background extraction: it could not defer (%s)",
                    time.monotonic() - waited_from, reason,
                )
            try:
                # The session tag is applied per call chain, inside the lock
                # (see ``_session_scope``).
                with on_paused_policy(on_paused), _session_scope(relay, session_id_override):
                    return _auto_extract_inner(
                        state, mode, llm_config, messages, max_facts, client, stored_texts,
                    )
            finally:
                _EXTRACTION_LOCK.release()
        finally:
            GROUPS_IN_WORK.reset(groups_token)
            _FACT_TIME_STAMP.reset(time_token)
            _FACT_SESSION_STAMP.reset(stamp_token)
    except InterpreterShutdownError:
        # The host interpreter is shutting down (atexit chain in
        # ``hermes chat -q`` one-shot mode). The persistent sync-loop runner
        # can't drive any more httpx work, so persist the unprocessed
        # buffer to disk and let the next session drain it. See
        # ``totalreclaw.agent.pending_drain`` and issue #148.
        #
        # Persist the source session id (issue #494) so the next-session drain
        # re-stamps facts with the original session. ``relay._session_id`` here
        # reflects any active override, so a re-deferred drain preserves it.
        owner = _owner_address(state)
        draining = getattr(state, "_extraction_drain", False) is True
        if session_id_override is not None:
            source_session_id = session_id_override or None
        else:
            source_session_id = _source_session(state, relay)
        if owner:
            where = enqueue_messages(
                owner, _mark_saves(state, messages), session_id=source_session_id,
                attempts=_counted_tries(state), source_at=source_at or _last_message_time(state),
                vault=_local_vault(state),
            )
        else:
            where = None
        if where == "memory":
            # A drain must keep its record of these messages.
            _set_flag(state, "_extraction_requeued", True)
            _set_flag(state, "_requeue_in_memory", True)
            logger.warning(
                "TotalReclaw: auto-extract deferred — interpreter shutdown race; the pending "
                "queue cannot be written, %d msg(s) held in memory only and lost if this "
                "process exits.", len(messages),
            )
            try:
                if not draining:  # a drain keeps its record: nothing to tell
                    state.set_quota_warning(_INTERPRETER_SHUTDOWN_LOST_NOTE.format(n=len(messages)))
            except Exception:
                pass
        elif where == "disk":
            # The drain tells "queued again" from "landed" by this flag, so a
            # worker does not count the batch as landed (#835 review).
            _set_flag(state, "_extraction_requeued", True)
            logger.warning(
                "TotalReclaw: auto-extract deferred — interpreter shutdown "
                "race; %d msg(s) queued for next-session drain.",
                len(messages),
            )
            try:
                if not draining:
                    state.set_quota_warning(
                        _INTERPRETER_SHUTDOWN_QUOTA_NOTE.format(n=len(messages))
                    )
            except Exception:
                pass
        else:
            logger.warning(
                "TotalReclaw: auto-extract deferred — interpreter shutdown "
                "race; persistence FAILED, %d msg(s) lost.",
                len(messages),
            )
        # Do NOT call ``state.mark_messages_processed()`` — leaving them
        # unprocessed is harmless (state dies with the process anyway) and
        # makes the failure visible to any in-process retry path.
        return []


def _auto_extract_inner(
    state: "AgentState",
    mode: str,
    llm_config,
    messages: list[dict],
    max_facts: int,
    client,
    stored_texts: list[str],
) -> list[str]:
    """Inner auto_extract body — kept separate so the outer wrapper can
    catch ``InterpreterShutdownError`` from any nested ``run_sync``."""
    on_paused = _ON_PAUSED_POLICY.get()
    _set_flag(state, "_extraction_llm_cut_off", False)

    # Existing memories for the LLM dedup context (PRD-04 DEP-3) and the
    # store-time write gate: topical + just-written (ledger) + newest.
    #
    # Reads paused: do not extract blind (internal H15). Signal (a): the
    # client already knows reads are paused; signal (b): a sub-fetch hit
    # ``RelayReadBlocked`` just now.
    already_blind = False
    # Relay reads are failing (5xx / network): take the deferral path at once,
    # without spending the cycle's time on reads that will fail again.
    outage = read_backoff.current()
    if outage is not None and _real_read_block(client) is None:
        if _defer_for_paused_reads(state, client, messages, on_paused, backoff=outage):
            return []
        already_blind = True  # WARNING already logged
    if _real_read_block(client) is not None:
        if _defer_for_paused_reads(state, client, messages, on_paused):
            return []
        already_blind = True  # WARNING already logged

    # After a deferral the buffer spans several turns; the turn window would
    # cut the earlier ones off, so read all of it.
    if (
        mode == "turn"
        and getattr(state, "_extraction_deferred", False) is True
        and len(messages) > TURN_MODE_WINDOW_MESSAGES
    ):
        mode = "full"

    blocked: list = []
    existing_memories = _fetch_recent_memories(state, messages, mode, blocked=blocked)
    if blocked and not already_blind and _defer_for_paused_reads(state, client, messages, on_paused, blocked):
        return []
    # A read in this cycle just failed with a 5xx / network error (the probe
    # after an expired window, or the first failure): the vault view above is
    # empty, so do not extract blind. Same deferral as at the top of the cycle.
    outage = read_backoff.current()
    if outage is not None and not already_blind and not blocked:
        if _defer_for_paused_reads(state, client, messages, on_paused, backoff=outage):
            return []
    try:
        state._extraction_deferred = False
    except Exception:
        pass
    dedup_context = _dedup_context_block(existing_memories)

    # The extraction LLM config, also used by the pinned-conflict check and the
    # same-fact judge. When auto_extract was called without one, resolve it once
    # the same way extract_facts_llm does, so the Hermes and generic paths behave
    # alike.
    pin_llm_config = llm_config
    if pin_llm_config is None:
        try:
            pin_llm_config = detect_llm_config()
        except Exception:
            pin_llm_config = None
    # Same-fact judge (internal plan 2026-12-01): the extraction LLM decides the
    # close matches the cosine rules cannot tell apart. Off with the kill switch
    # or without an LLM: the rules decide, as before.
    judge_on = judge_enabled() and pin_llm_config is not None
    # With the judge on, the extractor's own cosine dedup pass compares nothing
    # (the write gate below judges in-batch and stored pairs alike).
    extract_extra: dict = {"judge_active": True} if judge_on else {}
    said_at = _FACT_TIME_STAMP.get() or _last_message_time(state)
    if said_at:
        extract_extra["said_at"] = said_at

    # LLM extraction. An empty answer is final (the facts may already be in
    # the vault); the pattern extractor runs only when no LLM is configured.
    facts: list[ExtractedFact] = []
    outcome: dict = {}
    try:
        facts = run_sync(
            extract_facts_llm(
                messages,
                mode=mode,
                existing_memories=existing_memories,
                llm_config=llm_config,
                dedup_context=dedup_context,
                outcome=outcome,
                **extract_extra,
            )
        )
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.warning(
            "auto-extract: LLM extraction failed (%s); nothing extracted this cycle",
            type(e).__name__,
        )
        logger.debug("auto-extract: LLM extraction failed: %s", e)

    llm = outcome.get("llm")
    # Read by ``totalreclaw_remember``: may it leave a save to this path?
    _set_flag(state, "_extraction_works", llm == "ok")
    # Read by the queue drain's drop rule (#1098).
    _set_flag(state, "_extraction_answered", llm == "ok")
    _set_flag(state, "_extraction_countable", outcome.get("refused") is True)
    # A queued batch and no working model: nothing was looked at. The drain
    # gives its claim back and stops; no try is counted (#1063).
    if getattr(state, "_extraction_drain", False) is True and llm not in ("ok", "skipped", "truncated"):
        _set_flag(state, "_extraction_give_back", llm or "error")
        return []

    # With Hermes, no usable provider means no extraction at all, not even the
    # patterns.
    hermes_without_model = llm == "unavailable" and _hermes_install() is not None

    if not facts and llm == "unavailable" and not hermes_without_model:
        facts = heuristic_fallback_facts(messages, max_facts, existing_memories)
        logger.info(
            "auto-extract: no LLM configured; pattern extractor proposed %d fact(s)",
            len(facts),
        )

    # No model looked at the window (none set, the call refused or failed, an
    # empty answer, an outage, a cut-off reply): it is not marked processed like
    # a real zero-facts answer. It waits, then goes to the queue (#604, #917,
    # #1063, #1098).
    # With no model set at all, a running session goes on as before, unless it
    # holds a save the user asked for; a session that ends is still kept.
    old_way = (
        llm == "unavailable" and not hermes_without_model
        and on_paused != ON_PAUSED_QUEUE and not _holds_save(state, messages)
    )
    if llm in ("outage", "truncated") or (not facts and llm not in ("ok", "skipped") and not old_way):
        _requeue_after_llm_outage(
            state, client, messages, on_paused, cut_off=llm == "truncated",
            no_model=llm not in ("outage", "truncated"),
        )
        return []
    _set_flag(state, "_extraction_outage_streak", 0)
    _set_flag(state, "_extraction_cut_off_streak", 0)

    # PRD-04 DEP-4: automatic extraction stores only facts the core PII
    # filter allows — block AND flag are dropped (logged by category only).
    # Runs before every log line below that prints fact text.
    #
    # Per-cycle summary buckets: P is taken BEFORE this drop; ``other`` is the
    # remainder (max_facts cap, contradiction / pin-guard removals, DELETE
    # actions, failed writes), so the line always adds up.
    n_proposals = len(facts)
    facts = drop_sensitive_facts(facts)
    n_pii = n_proposals - len(facts)

    if not facts:
        state.mark_messages_processed()
        logger.info(
            "auto-extract: %d proposals, %d pii-dropped, 0 noop, 0 gate-skipped, "
            "0 forget-skipped, 0 stored, 0 other judged=0 superseded=0 fallback=0",
            n_proposals, n_pii,
        )
        return []

    # Cap to max_facts
    facts = facts[:max_facts]
    n_noop = n_gate_skipped = n_forget_skipped = 0

    # Contradiction detection: filter out facts that lose to existing vault claims
    # The pinned-conflict check reuses the extraction LLM config (resolved above).
    try:
        facts = run_sync(
            detect_and_resolve_contradictions(
                facts, client, logger, llm_config=pin_llm_config
            )
        )
    except InterpreterShutdownError:
        raise
    except Exception as exc:
        if is_interpreter_shutdown_error(exc):
            raise InterpreterShutdownError(str(exc)) from exc
        logger.debug("Contradiction detection failed (proceeding with all facts): %s", exc)

    # Pin contract (PRD-04 F1 / DEP-5): an LLM UPDATE/DELETE never tombstones
    # a pinned fact. Must run before the action loop below, which is the only
    # place auto-extraction issues tombstones.
    try:
        facts = run_sync(apply_pin_guard(facts, client, logger))
    except InterpreterShutdownError:
        raise
    except Exception as exc:
        if is_interpreter_shutdown_error(exc):
            raise InterpreterShutdownError(str(exc)) from exc
        logger.warning(
            "Pin guard failed (%s); no UPDATE/DELETE tombstones this cycle",
            type(exc).__name__,
        )
        facts = fail_closed_actions(facts, logger)

    # -----------------------------------------------------------------------
    # Two-pass approach:
    #   Pass 1 — handle NOOP / DELETE actions individually (no batch needed).
    #   Pass 2 — collect ADD / UPDATE facts that survive dedup into a pending
    #            list, then submit in chunks of _LIFECYCLE_MAX_BATCH via
    #            client.remember_batch().  UPDATE tombstones (forget old id)
    #            are issued after the batch that stored the replacement.
    # -----------------------------------------------------------------------

    # pending_store: list of (fact, embedding, fact_dict) for batch submission
    pending_store: list[tuple[ExtractedFact, Optional[list[float]], dict]] = []

    # Session-aware grouping: tag every atomic fact from this extraction with
    # the active conversation's session_id (the same id the session-end Crystal
    # carries), so a vault reader (SPA) can group a conversation's facts + its
    # Crystal together. Encrypted-blob-only via ``metadata.session_id``; absent
    # when there's no active conversation (unconfigured / pre-session).
    active_session_id = _FACT_SESSION_STAMP.get() or state.session_id
    drained_source_at = _FACT_TIME_STAMP.get()

    # Facts the user explicitly forgot (#605).
    # #646/#650: resolve the account's earlier accepted writes before the write
    # gate decides anything. When one is still unresolved the gate still runs,
    # and the write below ends as a typed "not sent" error that queues the chunk.
    _settle_before_gate(client)
    forget_ledger = _forget_ledger(client)
    checked_ids = {e.get("id") for e in _entries(forget_ledger)}

    judge_budget = JudgeBudget()
    if drained_source_at:
        _demote_stale_targets(facts, existing_memories, drained_source_at, judge_budget)
    # Protected targets (internal#842): live and drained batches alike.
    _demote_protected_targets(
        facts, existing_memories, judge_budget, client, source_at=drained_source_at,
    )
    # Old facts an UPDATE / DELETE of this batch already targets. They are about
    # to be tombstoned, so the judge neither compares against them nor targets
    # them a second time.
    claimed_old_ids: set[str] = {
        f.existing_fact_id for f in facts
        if f.action in ("UPDATE", "DELETE") and f.existing_fact_id
    }

    # Forget guard first for the whole batch (plan section 4): with the judge on,
    # every fact's forget-guard pairs are judged before any write-gate pair, so
    # early write-gate calls cannot use up the shared budget that later facts'
    # forget guards need. A block wins. The embedding is computed once here.
    pre_embeddings: dict[int, Optional[list[float]]] = {}
    pre_forget_why: dict[int, str] = {}
    if judge_on:
        for idx, pre_fact in enumerate(facts):
            if pre_fact.action not in ("ADD", "UPDATE"):
                continue
            pre_emb = None
            try:
                from totalreclaw.embedding import get_embedding
                pre_emb = get_embedding(pre_fact.text)
            except Exception as e:
                if is_interpreter_shutdown_error(e):
                    raise InterpreterShutdownError(str(e)) from e
                logger.debug("embed failed for a fact: %s", type(e).__name__)
            pre_embeddings[idx] = pre_emb
        pre_forget_why = _judged_forget_prepass(
            {i: (facts[i].text, emb) for i, emb in pre_embeddings.items()},
            forget_ledger, pin_llm_config, judge_budget,
        )

    for fact_idx, fact in enumerate(facts):
        try:
            if fact.action == "NOOP":
                n_noop += 1
                continue

            if fact.action == "DELETE":
                # Tombstone the old fact — one-at-a-time, no batch needed.
                if fact.existing_fact_id and may_use(GROUPS_IN_WORK.get()):
                    try:
                        run_sync(client.forget(fact.existing_fact_id))
                    except Exception as fe:
                        if is_interpreter_shutdown_error(fe):
                            raise InterpreterShutdownError(str(fe)) from fe
                        raise
                continue

            # For ADD and UPDATE: resolve embedding + run dedup, then enqueue.
            embedding = None
            if judge_on and fact_idx in pre_embeddings:
                embedding = pre_embeddings[fact_idx]
            else:
                try:
                    from totalreclaw.embedding import get_embedding
                    embedding = get_embedding(fact.text)
                except Exception as e:
                    logger.debug("embed failed for a fact: %s", type(e).__name__)
                    # degrade: store without embedding, skip near-dup detection below

            # Never re-create what the user asked to forget (#605 / #640).
            # The extractor still reads text that restates it: the original
            # turn, the forget turn, or an answer built from the host's own
            # session search. An UPDATE is dropped whole, so its target is
            # not tombstoned either.
            if judge_on:
                why = pre_forget_why.get(fact_idx)  # decided in the pre-pass above
            else:
                why = _restates_forgotten(fact.text, embedding, forget_ledger)
            if why:
                logger.info("Skipping extracted %s: %s", fact.action, why)
                n_forget_skipped += 1
                continue

            # Store-time write gate (internal #632 / #501): normalized exact
            # match + cosine >= 0.85 against the fetched memories, facts this
            # process wrote in the last few minutes (not yet indexed), and
            # facts already accepted from this batch. UPDATE actions always
            # store (they supersede the old fact). A near duplicate of a
            # pinned fact is stored: the prompt asks the LLM to ADD new
            # information about a pin; the pin itself is never touched.
            if fact.action != "UPDATE":
                in_batch = [
                    {"id": f"pending-{i}", "text": pf.text, "embedding": pe, "pending": True}
                    for i, (pf, pe, _) in enumerate(pending_store)
                ]
                if not judge_on:
                    decision = _rules_for(
                        fact, embedding, merge_candidates(client, existing_memories, in_batch),
                    )
                    if not decision.store:
                        logger.info(
                            "Skipping %s duplicate of %s",
                            decision.match.kind, decision.match.fact_id,
                        )
                        n_gate_skipped += 1
                        continue
                else:
                    outcome_action = _apply_judged_write(
                        client, fact, embedding, existing_memories, in_batch,
                        pending_store, claimed_old_ids, pin_llm_config, judge_budget,
                    )
                    if outcome_action == "skip":
                        n_gate_skipped += 1
                        continue
                    if outcome_action == "replace_pending":
                        n_gate_skipped += 1  # the earlier batch fact was dropped

            # Build the fact dict — mirrors the kwargs passed to remember() so
            # remember_batch() sees an identical payload.
            fact_dict: dict = {
                "text": fact.text,
                "embedding": embedding,
                "importance": int(fact.importance),  # 1-10 int (an int is read as 1-10, #704)
                "fact_type": fact.type,
                "entities": fact.entities,
                "confidence": fact.confidence,
                "provenance": fact.source or "user-inferred",
                "scope": fact.scope or "unspecified",
                "reasoning": fact.reasoning,
                "volatility": fact.volatility,
            }
            if active_session_id:
                fact_dict["extra_metadata"] = {"session_id": active_session_id}
            if drained_source_at:
                # A drained batch: created_at is when the user said it (#834).
                fact_dict["extracted_at"] = drained_source_at
            if fact.action == "UPDATE" and fact.existing_fact_id:
                # Only read by the retry queue (internal#804); the writer ignores it.
                fact_dict["existingFactId"] = fact.existing_fact_id
            elif getattr(fact, "_kept_target", None):
                fact_dict["keptFactId"] = fact._kept_target  # for the retry queue too
            entries = _entries(forget_ledger)
            fact_dict = forget_write.drop_forgotten_entities(
                forget_write.drop_forgotten_reason(fact_dict, entries), entries
            )
            pending_store.append((fact, embedding, fact_dict))

        except InterpreterShutdownError:
            raise
        except Exception as e:
            if is_interpreter_shutdown_error(e):
                raise InterpreterShutdownError(str(e)) from e
            logger.warning("Failed to prepare extracted fact for batch: %s", e)

    # Submit pending ADD/UPDATE facts in chunks of _LIFECYCLE_MAX_BATCH.
    wrote_ok = False
    late_dropped = False
    for chunk_start in range(0, len(pending_store), _LIFECYCLE_MAX_BATCH):
        chunk = pending_store[chunk_start : chunk_start + _LIFECYCLE_MAX_BATCH]
        # The owner may have blocked the group while this ran.
        use = may_use(GROUPS_IN_WORK.get())
        if not use:
            rest = [fd for (_, _, fd) in pending_store[chunk_start:]]
            if use is None and not _keep_for_later(client, rest):
                late_dropped = True  # read these messages again next time
            elif use is False:
                logger.info("auto-extract: a group is no longer allowed; %d fact(s) not stored", len(rest))
            break
        # Check again just before submit, against what was forgotten since the
        # facts were first checked (#934).
        late = [e for e in _entries(forget_ledger) if e.get("id") not in checked_ids]
        if late:
            kept, dropped = forget_write.screen_writes([fd for (_, _, fd) in chunk], late)
            late_dropped = late_dropped or bool(dropped)
            chunk = [(chunk[i][0], chunk[i][1], fd) for i, fd in kept]
            if not chunk:
                continue
        chunk_dicts = [fd for (_, _, fd) in chunk]

        try:
            # v1 write path — forward the taxonomy fields the extractor
            # populated (source/scope/reasoning/volatility). Defensive
            # fallback for source matches the plugin's
            # ``storeExtractedFacts`` handling.
            fact_ids = run_sync(
                client.remember_batch(chunk_dicts, source="hermes-auto")
            )
            # imp-15 telemetry: one structured line per submission so Axiom can
            # verify userop_count/fact_count ratio per #281 spec §6 T-6. The
            # chain-gate (Pro batch / free single) lands in a sister work-leaf;
            # until then lifecycle.py always batches → submission_path="batch",
            # userop_count=1 per chunk.
            _chain_id = client.resolved_chain_id
            logger.info(
                "submission_telemetry submission_path=%s fact_count=%d userop_count=%d chain_id=%s",
                "batch", len(chunk_dicts), 1, _chain_id,
            )
        except InterpreterShutdownError:
            raise
        except RelayWriteQuotaExceeded as e:
            # #747: the relay refused the batch for quota. Keep what landed
            # before the refusal, queue the rest of this chunk AND every later
            # chunk (they would be refused too) for a retry, and tell the user.
            results = per_fact_results(e, len(chunk))
            _process_batch_results(client, chunk, results, stored_texts, log_missing=False)
            refused = [fd for (_, _, fd), fid in zip(chunk, results) if not fid]
            refused += [
                fd for (_, _, fd) in pending_store[chunk_start + _LIFECYCLE_MAX_BATCH:]
            ]
            _handle_write_quota(state, client, e, refused)
            break
        except Exception as e:
            if is_interpreter_shutdown_error(e):
                raise InterpreterShutdownError(str(e)) from e
            logger.warning(
                "remember_batch failed for chunk of %d facts: %s", len(chunk), e
            )
            if _is_write_quota_error(e):
                # Stale usage numbers would hide the quota warning until the
                # cache TTL runs out; drop them so the next session start
                # re-fetches billing status and warns.
                try:
                    state.invalidate_billing_cache()
                except Exception:
                    pass
            # Other groups of the chunk may have landed (#753): keep those
            # (record them, tombstone the old fact of a stored UPDATE) and
            # report only the facts that were not stored.
            results = per_fact_results(e, len(chunk))
            _process_batch_results(client, chunk, results, stored_texts, log_missing=False)
            # #646/#650: a fact whose group never reached the bundler, or whose
            # op was sent but not yet confirmed, is queued (not dropped).
            handled = _queue_unconfirmed_chunk(client, chunk, results, e)
            for i, ((fact, _, _), fact_id) in enumerate(zip(chunk, results)):
                if not fact_id and i not in handled:
                    logger.warning(
                        "Fact not stored (batch failure): fact %d of %d in the batch",
                        i + 1, len(chunk),
                    )
            if any(results):
                wrote_ok = True
            continue

        wrote_ok = True
        _process_batch_results(
            client, chunk, per_fact_results(fact_ids, len(chunk)), stored_texts, log_missing=True
        )

    # A forget that landed during this run can drop a fact that another one was
    # skipped as a duplicate of (#934): read these messages again next time.
    # No loop: the next run knows the entry from its start.
    if not late_dropped:
        state.mark_messages_processed()
    else:
        state._extraction_late_dropped = True  # a drain keeps its batch
    logger.info(
        "auto-extract: %d proposals, %d pii-dropped, %d noop, %d gate-skipped, "
        "%d forget-skipped, %d stored, %d other %s",
        n_proposals, n_pii, n_noop, n_gate_skipped, n_forget_skipped, len(stored_texts),
        n_proposals - n_pii - n_noop - n_gate_skipped - n_forget_skipped - len(stored_texts),
        judge_budget.summary(),
    )
    if wrote_ok:
        # A write just went through, so the quota allows writes again: store
        # facts an earlier refusal queued (#747). Never raises.
        _after_successful_write(state, client)
    return stored_texts


def _apply_judged_write(
    client,
    fact: ExtractedFact,
    embedding: Optional[list[float]],
    existing_memories: list[dict],
    in_batch: list[dict],
    pending_store: list,
    claimed_old_ids: set,
    llm_config,
    budget: JudgeBudget,
    source_at: Optional[str] = None,
) -> str:
    """Judge-backed write gate for one ADD fact. Returns the action taken:
    ``store``, ``skip``, ``supersede`` or ``replace_pending``.

    * ``skip``: the caller drops the fact.
    * ``supersede``: *fact* becomes an UPDATE of the matched stored fact, so it
      follows the existing UPDATE path (store, then tombstone). A target that is
      pinned, or whose pin state cannot be read, is never tombstoned: the fact
      is stored as a plain ADD instead. The same when the fact is a note the
      extractor inferred about the user and the stored fact is one the user
      said (internal#928).
    * ``replace_pending``: the matched earlier batch fact is removed from
      ``pending_store`` and *fact* is stored in its place. When the removed fact
      was an UPDATE with an ``existing_fact_id``, *fact* inherits it, so the old
      stored fact is still tombstoned. A ``pending-<i>`` id never reaches forget.
      An inferred note takes the place of no fact the user said, and inherits
      no such stored fact (internal#928).
    * a judge failure falls back to the rules (``decide_write``).

    ``source_at`` (default: the drained batch's time, :data:`_FACT_TIME_STAMP`)
    arms the staleness guard (#834): the judge reads UPDATE / NEGATION /
    SUPERSET as "the candidate is newer than the stored fact", which is false
    for a late-drained batch. When such a pair's stored fact is newer than the
    turn (plus ``STALE_SLACK_SECONDS``), the fact is skipped, never stored and
    never superseding. A pair without ``created_at`` is not guarded.
    """
    if source_at is None:
        source_at = _FACT_TIME_STAMP.get()
    candidates = merge_candidates(
        client, existing_memories, in_batch, exclude_ids=claimed_old_ids,
    )
    try:
        decision = run_sync(judge_write_decision(
            llm_config, fact.text, embedding, candidates, budget,
            is_stale=lambda pairs: bool(source_at and _stale_pair(source_at, pairs, candidates)),
        ))
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("write judge failed (%s); using the rules", type(e).__name__)
        rules = _rules_for(fact, embedding, candidates)
        if not rules.store:
            logger.info("Skipping %s duplicate of %s", rules.match.kind, rules.match.fact_id)
            return "skip"
        return "store"

    action = decision["action"]
    match = decision.get("match") or {}
    match_id = str(match.get("fact_id") or "")
    relation = decision.get("relation")
    cosine = match.get("similarity")
    sim = f"{cosine:.2f}" if isinstance(cosine, (int, float)) else "-"
    if source_at and action != "skip":
        stale = _stale_pair(source_at, decision.get("pairs") or [], candidates)
        if stale is not None:
            stale_id, stale_verdict = stale
            budget.stale_skipped += 1
            logger.info(
                "Judge: stale fact skipped; %s is newer than the source turn (relation=%s, cosine=%s)",
                stale_id, stale_verdict, sim,
            )
            return "skip"
    # No verdict on the kept fact: the rules must not drop the note as its
    # near duplicate (internal#928).
    if (
        action == "skip"
        and match_id == getattr(fact, "_kept_target", None)
        and match.get("kind") != "exact"
        and relation not in ("SAME", "SUBSET")
        and _rules_for(fact, embedding, candidates).store
    ):
        return "store"
    if action == "skip":
        logger.info(
            "Skipping %s duplicate of %s (relation=%s, cosine=%s, judged=%s)",
            match.get("kind", "?"), match_id, relation, sim, decision.get("judged"),
        )
        return "skip"
    if action == "supersede":
        target_text = _candidate_text(candidates, match_id)
        if _is_assistant_echo(fact, relation, cosine):
            budget.protected_skipped += 1
            logger.info(
                "Judge: assistant-sourced SUPERSET of %s skipped as an echo (relation=%s, cosine=%s)",
                match_id, relation, sim,
            )
            return "skip"
        reason = _protected_target_reason(
            fact, match_id, target_text, relation, source_at=source_at,
            target_source=lambda: _target_source(client, fact, match_id),
        )
        if reason:
            budget.protected_skipped += 1
            logger.info(
                "Judge: supersede of %s not applied (reason=%s, relation=%s, cosine=%s); storing as new",
                match_id, reason, relation, sim,
            )
            fact._kept_target = match_id
            if reason != "inferred_source":
                return "store"
            seen = set(claimed_old_ids) | {match_id}
            again = _apply_judged_write(client, fact, embedding, existing_memories, in_batch, pending_store, seen, llm_config, budget, source_at)
            claimed_old_ids.update(seen - {match_id})
            return again
        pinned: Optional[bool]
        try:
            pinned = bool(run_sync(client.get_fact_pin_status(match_id)))
        except InterpreterShutdownError:
            raise
        except Exception as e:
            if is_interpreter_shutdown_error(e):
                raise InterpreterShutdownError(str(e)) from e
            pinned = None
        if pinned is not False:
            logger.info(
                "Judge: %s of %s not applied, target pinned or pin state unknown; storing as new "
                "(relation=%s, cosine=%s)", action, match_id, relation, sim,
            )
            return "store"
        fact.action = "UPDATE"
        fact.existing_fact_id = match_id
        claimed_old_ids.add(match_id)
        budget.superseded += 1
        logger.info(
            "Judge: supersede %s (relation=%s, cosine=%s, action=UPDATE)", match_id, relation, sim,
        )
        return "supersede"
    if action == "replace_pending":
        idx = None
        if match_id.startswith("pending-"):
            try:
                idx = int(match_id[len("pending-"):])
            except ValueError:
                idx = None
        if idx is None or not 0 <= idx < len(pending_store):
            logger.warning("Judge: replace_pending target %s not in the batch; storing as new", match_id)
            return "store"
        removed = pending_store[idx][0]
        # An assistant near-copy must not replace a pending fact (nor its
        # stored target): compare with the pending fact and the inherited target.
        pending_cos = _cosine_or_none(embedding, pending_store[idx][1])
        inherited = ""
        inherited_cos = None
        if removed.action == "UPDATE" and removed.existing_fact_id:
            inherited = str(removed.existing_fact_id)
            # Not in ``candidates``: the inherited id is in claimed_old_ids, so
            # merge_candidates excluded it; its text can only come from existing_memories.
            for c in existing_memories or []:
                if isinstance(c, dict) and str(c.get("id") or "") == inherited:
                    inherited_cos = _cosine_or_none(embedding, c.get("embedding"))
                    break
        echo_cos = max((x for x in (pending_cos, inherited_cos) if x is not None), default=None)
        if _is_assistant_echo(fact, relation, echo_cos):
            # Log the id of the fact whose cosine matched (ids only).
            echo_id = match_id if pending_cos is not None and pending_cos == echo_cos else inherited
            budget.protected_skipped += 1
            logger.info(
                "Judge: assistant-sourced SUPERSET of %s skipped as an echo (relation=%s, cosine=%.2f)",
                echo_id or match_id, relation, echo_cos,
            )
            return "skip"
        if _is_inferred(fact) and _source_of(removed) == USER_SAID_SOURCE:
            # internal#928: an inferred note replaces neither a stored fact the
            # user said nor a fact the user said in this batch. A batch fact
            # without a source is stored as ``user-inferred``: not one the user said.
            budget.protected_skipped += 1
            logger.info(
                "Judge: replace earlier batch fact %s not applied (reason=inferred_source, relation=%s, cosine=%s); "
                "storing as new", match_id, relation, sim,
            )
            return "store"
        if inherited:
            reason = _protected_target_reason(
                fact, inherited, _candidate_text(existing_memories, inherited),
                source_at=source_at, target_source=lambda: _target_source(client, fact, inherited),
            )
            if reason:
                budget.protected_skipped += 1
                logger.info(
                    "Judge: supersede of %s not applied (reason=%s, relation=%s, cosine=%s); storing as new",
                    inherited, reason, relation, sim,
                )
            else:
                fact.action = "UPDATE"
                fact.existing_fact_id = removed.existing_fact_id
        del pending_store[idx]
        budget.superseded += 1
        logger.info(
            "Judge: replace earlier batch fact %s (relation=%s, cosine=%s, action=%s)",
            match_id, relation, sim, fact.action,
        )
        return "replace_pending"
    return "store"


_NEWER_VERDICTS = frozenset({"UPDATE", "NEGATION", "SUPERSET"})

_DIGIT_RUN_RE = re.compile(r"\d{3,}")


#: An assistant-sourced SUPERSET at or above this cosine to its target (the
#: stored fact, the pending batch fact or the inherited stored target) is
#: an echo of what the assistant just recalled, not new information. The QA
#: copies were at 1.00; lower similarity keeps the old behaviour (store).
ASSISTANT_ECHO_COSINE = 0.95


def _cosine_or_none(a, b) -> Optional[float]:
    """Cosine of two embeddings, or None when either is missing or the
    lengths differ (the judge planner refuses such pairs too)."""
    try:
        if a is None or b is None or len(a) == 0 or len(b) == 0 or len(a) != len(b):
            return None
        from totalreclaw.reranker import cosine_similarity
        return float(cosine_similarity(a, b))
    except Exception:  # noqa: BLE001
        return None


def _is_assistant_echo(fact, relation, cosine) -> bool:
    """True for an assistant-sourced SUPERSET that is a near copy of its target.
    Checked before ``_protected_target_reason`` so an echo of a curated or
    sensitive fact is skipped too, and never tombstones or replaces it."""
    return (
        relation == "SUPERSET"
        and isinstance(cosine, (int, float))
        and not isinstance(cosine, bool)
        and cosine >= ASSISTANT_ECHO_COSINE
        and str(getattr(fact, "source", "") or "").lower() == "assistant"
    )


def _candidate_text(candidates, fact_id: str) -> Optional[str]:
    """Text of the stored fact ``fact_id`` among ``candidates``, or None."""
    for c in candidates or []:
        if isinstance(c, dict) and str(c.get("id") or "") == str(fact_id):
            text = c.get("text")
            return str(text) if text else None
    return None


#: ``source`` of a fact the user said.
USER_SAID_SOURCE = "user"
#: ``source`` of a note the extractor inferred about the user, as opposed to
#: something the user said.
INFERRED_SOURCE = "user-inferred"
#: Stored sources an inferred note may still replace: none of them is a fact
#: the user said.
_NOT_USER_SAID = frozenset(("user-inferred", "assistant", "external", "derived"))


def _source_of(fact) -> str:
    """Lower-case ``source`` of a candidate fact, or ``""``."""
    return str(getattr(fact, "source", "") or "").strip().lower()


def _is_inferred(fact) -> bool:
    """True for a candidate the extractor inferred about the user (internal#928)."""
    return _source_of(fact) not in ("", USER_SAID_SOURCE)


def _target_source(client, fact, target_id: str) -> Optional[str]:
    """The stored fact's source (:func:`totalreclaw.operations.get_fact_source`),
    read by id the way the pin state is.

    Only an inferred note needs it, so any other candidate returns ``None``
    without a read. A failed read returns ``None`` too: the rule in
    :func:`_protected_target_reason` then fails closed. Ids only; never logs text.

    Callers hand the function itself to ``_protected_target_reason``, which
    runs it only when its inferred rule is reached."""
    if not _is_inferred(fact):
        return None
    reader = getattr(client, "get_fact_source", None)
    if reader is None:
        return None
    try:
        return str(run_sync(reader(str(target_id))) or "").lower() or None
    except InterpreterShutdownError:
        raise
    except Exception as e:  # noqa: BLE001 - unknown: the stored fact stays
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("fact source not read (%s); treating it as unknown", type(e).__name__)
        return None


def _protected_target_reason(
    fact, target_id: str, target_text: Optional[str], relation: Optional[str] = None,
    source_at: Optional[str] = None, target_source: Optional[str] = None,
) -> Optional[str]:
    """Auto-path supersede guard (internal#842), a sibling of the pin guard.

    Returns why *fact* must not replace the stored fact ``target_id``, or None.
    First match wins: ``user_curated`` (internal#847: the user just curated the
    target through retype / set_scope / pin / unpin / remember-with-replaces, see
    :mod:`totalreclaw.curated_ledger`; protected for ``CURATED_PROTECT_SECONDS``,
    and also when it was curated at or after the turn being extracted,
    ``source_at``, minus ``STALE_SLACK_SECONDS``; an unreadable ledger fails
    closed), ``sensitive_target`` (the pii filter does not allow the
    target text, a filter failure included: fail closed; an unknown target text
    skips this rule), ``assistant_source`` (the candidate is the assistant's own
    words), ``inferred_source`` (internal#928: the candidate is a note the
    extractor inferred about the user and ``target_source`` says the stored
    fact is one the user said; the note is stored next to it),
    ``target_source_unknown`` (same candidate, and the stored fact's source
    could not be read: fail closed), ``payload_missing`` (judge SUPERSET only:
    the target has a run of 3+ digits that the candidate lacks).

    ``target_source`` is the stored fact's source, or the function that reads
    it (:func:`_target_source`). The function runs only when the inferred
    rule is reached, so a target an earlier rule already keeps costs no read.
    Ids and reasons only; never logs text."""
    try:
        curated = curated_ledger.curated_at(str(target_id))
    except curated_ledger.CuratedLedgerError:
        return "user_curated"
    if curated is not None:
        if time.time() - curated <= CURATED_PROTECT_SECONDS:
            return "user_curated"
        source_epoch = _epoch_of(source_at)
        if source_epoch and curated >= source_epoch - STALE_SLACK_SECONDS:
            return "user_curated"
    if target_text:
        try:
            allowed = bool(pii_check(target_text).is_allow)
        except Exception:  # noqa: BLE001 - fail closed
            allowed = False
        if not allowed:
            return "sensitive_target"
    source = _source_of(fact)
    if source == "assistant":
        return "assistant_source"
    if source not in ("", USER_SAID_SOURCE):
        stored = target_source() if callable(target_source) else target_source
        if stored is None:
            return "target_source_unknown"
        if str(stored).strip().lower() not in _NOT_USER_SAID:
            return "inferred_source"
    if relation == "SUPERSET" and target_text:
        old_runs = _DIGIT_RUN_RE.findall(unicodedata.normalize("NFKC", target_text))
        if old_runs:
            new_stream = "".join(
                ch for ch in unicodedata.normalize("NFKC", str(getattr(fact, "text", "") or ""))
                if ch.isdigit()
            )
            if any(run not in new_stream for run in old_runs):
                return "payload_missing"
    return None


def _rules_for(fact, embedding, candidates: list[dict]):
    """``decide_write`` for an automatic write. A fact that was kept from
    replacing ``fact._kept_target`` is not dropped as that fact's near duplicate:
    with no judge it would be lost for ever (internal#928). An exact copy still
    is."""
    decision = decide_write(fact.text, embedding, candidates, mode="auto")
    kept = getattr(fact, "_kept_target", None)
    if kept and not decision.store and decision.match.kind != "exact" and decision.match.fact_id == kept:
        others = [c for c in candidates if c.get("id") != kept]
        return decide_write(fact.text, embedding, others, mode="auto")
    return decision


def _demote_protected_targets(
    facts: list, existing_memories: list[dict], budget: JudgeBudget, client=None,
    source_at: Optional[str] = None,
) -> None:
    """Extractor UPDATE / DELETE guard (internal#842): rules 1 and 2 of
    :func:`_protected_target_reason` against the target the extractor names,
    and the inferred-note rule (internal#928). A protected UPDATE becomes an
    ADD (it then passes the write gate, where the judged guard applies again);
    a protected DELETE becomes a NOOP."""
    pool = list(existing_memories or [])
    if client is not None:
        try:
            pool = merge_candidates(client, existing_memories)
        except Exception:  # noqa: BLE001 - ledger unreadable: use what we have
            pass
    for fact in facts:
        if fact.action not in ("UPDATE", "DELETE") or not fact.existing_fact_id:
            continue
        target_id = str(fact.existing_fact_id)
        reason = _protected_target_reason(
            fact, target_id, _candidate_text(pool, target_id), source_at=source_at,
            target_source=lambda: _target_source(client, fact, target_id),
        )
        if not reason:
            continue
        logger.info("Judge: %s of %s not applied (reason=%s); the stored fact stays", fact.action, target_id, reason)
        budget.protected_skipped += 1
        fact.action = "NOOP" if fact.action == "DELETE" else "ADD"
        fact.existing_fact_id = None
        if reason in ("inferred_source", "target_source_unknown"):
            fact._kept_target = target_id


def _demote_stale_targets(
    facts: list, existing_memories: list[dict], source_at: str, budget: JudgeBudget,
) -> None:
    """Staleness guard for UPDATE / DELETE the extractor proposes on a drained
    batch (#834 review). The extractor sees stored facts without times, so it
    can name a fact that is newer than the turn being extracted. Such an UPDATE
    becomes an ADD (it then passes the write gate, where the judged guard
    applies) and such a DELETE is dropped; the newer fact stays."""
    from ..subgraph_time import parse_subgraph_timestamp

    source_epoch = parse_subgraph_timestamp(source_at)
    if not source_epoch:
        return
    created = {
        str(m.get("id")): m.get("created_at")
        for m in existing_memories if isinstance(m, dict) and _is_epoch(m.get("created_at"))
    }
    for fact in facts:
        if fact.action not in ("UPDATE", "DELETE") or not fact.existing_fact_id:
            continue
        ts = created.get(str(fact.existing_fact_id))
        if ts is None or ts <= source_epoch + STALE_SLACK_SECONDS:
            continue
        logger.info(
            "Judge: stale target skipped; %s is newer than the source turn (action=%s)",
            fact.existing_fact_id, fact.action,
        )
        budget.stale_skipped += 1
        if fact.action == "DELETE":
            fact.action = "NOOP"
        else:
            fact.action = "ADD"
        fact.existing_fact_id = None


def _stale_pair(source_at: str, pairs: list, candidates: list[dict]) -> Optional[tuple[str, str]]:
    """``(fact_id, verdict)`` of the first judged pair that reads the new fact
    as newer (UPDATE / NEGATION / SUPERSET) while the stored fact is newer than
    ``source_at`` by more than ``STALE_SLACK_SECONDS``; ``None`` when no pair is
    (a missing ``created_at`` or an unparseable ``source_at`` never guards)."""
    from ..subgraph_time import parse_subgraph_timestamp

    source_epoch = parse_subgraph_timestamp(source_at)
    if not source_epoch:
        return None
    created = {
        str(c.get("id")): c.get("created_at")
        for c in candidates if isinstance(c, dict) and _is_epoch(c.get("created_at"))
    }
    for pair in pairs:
        if not isinstance(pair, dict) or pair.get("verdict") not in _NEWER_VERDICTS:
            continue
        fid = str(pair.get("fact_id") or "")
        ts = created.get(fid)
        if ts is not None and ts > source_epoch + STALE_SLACK_SECONDS:
            return fid, str(pair["verdict"])
    return None


def _process_batch_results(
    client,
    chunk: list,
    fact_ids: list,
    stored_texts: list[str],
    *,
    log_missing: bool,
) -> None:
    """Per-fact bookkeeping after a batch: record stored facts and issue the
    UPDATE tombstones for replacements that landed. ``fact_ids[i]`` is the id
    of ``chunk[i]`` or falsy when it was not stored."""
    for i, (fact, fact_embedding, fact_dict) in enumerate(chunk):
        try:
            fact_id = fact_ids[i] if i < len(fact_ids) else None
            if fact_id:
                stored_texts.append(fact.text)
                # The next gate check (any path) sees this fact before
                # the subgraph indexes it (#501). A drained fact is recorded
                # with the time of its turn, not the drain time (#834).
                record_write(
                    client, fact_id, fact.text, fact_embedding,
                    created_at=_epoch_of(
                        (fact_dict or {}).get("extracted_at") or _FACT_TIME_STAMP.get()
                    ),
                )
                # For UPDATE: tombstone the old fact after the replacement
                # has been successfully stored.
                if fact.action == "UPDATE" and fact.existing_fact_id:
                    try:
                        run_sync(client.forget(fact.existing_fact_id))
                    except InterpreterShutdownError:
                        raise
                    except Exception as fe:
                        if is_interpreter_shutdown_error(fe):
                            raise InterpreterShutdownError(str(fe)) from fe
                        logger.warning(
                            "Failed to tombstone old fact %s after UPDATE: %s",
                            fact.existing_fact_id, fe,
                        )
            elif log_missing:
                # remember_batch returned a short list — treat as failure.
                logger.warning(
                    "Fact not stored (no id returned by batch): fact %d of %d",
                    i + 1, len(chunk),
                )
        except InterpreterShutdownError:
            raise
        except Exception as e:
            if is_interpreter_shutdown_error(e):
                raise InterpreterShutdownError(str(e)) from e
            logger.warning("Failed to process batch result for fact: %s", e)


# ---------------------------------------------------------------------------
# Write-quota refusal: keep, tell, retry (#747)
#
# A refusal used to drop the facts with a log line and tell nobody. Now the
# refused facts go to an encrypted per-account queue (``agent.pending_store``),
# the user is told once per session through the quota-warning slot, and the
# queue is stored once a write succeeds again. Drained facts are stored
# like any fact; a queued UPDATE also keeps ``existingFactId`` and, once its
# replacement is stored, tombstones the old fact unless that fact is pinned,
# its pin state is unknown or the user already forgot it (internal#804).
# ---------------------------------------------------------------------------

#: Facts stored per drain call: one batch, so a drain never stalls a turn or
#: a session start for long. The rest wait for the next trigger.
DRAIN_MAX_FACTS = _LIFECYCLE_MAX_BATCH

#: Newest facts the drain checks queued facts against (one query per drain).
DRAIN_RECENT_LIMIT = 50

#: A queued fact that fails this many drains for a non-quota reason is dropped.
_DRAIN_MAX_ATTEMPTS = 5

#: A queued fact whose group failed this often is sent alone, so that one bad
#: fact does not hold back the others.
_SEND_ALONE_AFTER = 2

#: A queued fact refused before the send counts no try for this long; after it,
#: at most one try in this time.
_REFUSED_MAX_AGE_S = 24 * 3600.0


def _pending_store(client) -> Optional[PendingStoreQueue]:
    """The client's retry queue, or ``None`` (unconfigured, mocks, errors)."""
    try:
        queue = getattr(client, "pending_store", None)
    except Exception:
        return None
    return queue if isinstance(queue, PendingStoreQueue) else None


def _announce_write_quota(
    state: "AgentState", client, err: RelayWriteQuotaExceeded, *, queued: int, lost: int,
) -> None:
    """Queue the refusal notice for the next turn, once per session."""
    if getattr(state, "write_quota_announced", False) is True:
        return
    try:
        run_sync(lookup_write_quota_details(err, client))
    except Exception:  # incl. InterpreterShutdownError: word it without numbers
        fill_write_quota_details(err, None)
    notice = format_write_quota_notice(err, queued=queued, lost=lost)
    announce = getattr(state, "announce_write_quota", None)
    try:
        if callable(announce):
            announce(notice)
        else:
            state.set_quota_warning(notice)
    except Exception as e:
        logger.debug("write quota notice not queued: %s", e)


def _surely_not_stored(exc: BaseException) -> list[int]:
    """Positions of a failed ``remember_batch`` that are proven not stored,
    besides ``unsent`` (sent, then reverted or dropped)."""
    for e in (exc, exc.__cause__):
        found = getattr(e, "not_stored", None)
        if isinstance(found, list):
            return found
    return []


def _queue_unconfirmed_chunk(client, chunk: list, results: list, exc: BaseException) -> set[int]:
    """Queue the facts of a failed auto-extraction chunk whose outcome is not a
    plain failure (#646/#650). Returns the chunk positions that were handled.

    * group ended before any send (``unsent``): nothing was debited, so the fact
      is queued as ``not_sent`` and retried later with no attempt counted;
    * op sent, fate open (``maybe_ops``): the fact MAY be stored. It is recorded
      in the write ledger (so the write gate will not store it again) and queued
      as ``maybe_stored`` with the op's hashes; the drain resolves the op first;
    * another failure with proof that nothing was stored
      (``BatchStoreError.not_stored``):
      queued the same way (#1063). Any other error is left alone, so nothing is
      stored twice.
    """
    unsent, maybe_ops = _batch_outcome_flags(exc)
    unsent = sorted(set(unsent) | set(_surely_not_stored(exc)))
    if isinstance(exc, RelayReadBlocked):  # raised before any group is started
        unsent = list(range(len(chunk)))
    if not unsent and not maybe_ops:
        return set()
    queue = _pending_store(client)
    maybe_by_pos: dict[int, dict] = {}
    for m in maybe_ops:
        for pos, fact_id in zip(m.get("indices") or [], m.get("fact_ids") or []):
            maybe_by_pos[pos] = {
                "hashes": list(m.get("hashes") or []), "nonce": m.get("nonce"),
                "sent_block": m.get("sent_block"), "fact_id": fact_id,
            }
    unsent_set = set(unsent)
    handled: set[int] = set()
    sent_facts, sent_maybe, maybe_facts, maybe_meta = [], [], [], []
    for i, ((fact, embedding, fact_dict), fact_id) in enumerate(zip(chunk, results)):
        if fact_id:
            continue
        if i in maybe_by_pos:
            info = maybe_by_pos[i]
            record_write(client, info["fact_id"], fact.text, embedding)
            maybe_facts.append(fact_dict)
            maybe_meta.append(info)
            handled.add(i)
        elif i in unsent_set:
            sent_facts.append(fact_dict)
            handled.add(i)
    queued = 0
    if queue is not None:
        try:
            if sent_facts:
                queued += queue.add(sent_facts, reason="not_sent")
            if maybe_facts:
                queued += queue.add(maybe_facts, reason="maybe_stored", maybe_ops=maybe_meta)
        except Exception as e:
            logger.warning("pending store: could not queue unconfirmed facts: %s", e)
    total = len(sent_facts) + len(maybe_facts)
    logger.warning(
        "TotalReclaw: %d fact(s) not confirmed this time (%d not sent, %d sent but "
        "unconfirmed); %d queued for a later retry, %d lost",
        total, len(sent_facts), len(maybe_facts), queued, max(0, total - queued),
    )
    return handled


def _queue_crystal(client, crystal, fields: dict, exc: BaseException, kind: str) -> bool:
    """Keep a Crystal whose write was not confirmed (#646/#650), like #749 does
    for a quota refusal. ``kind`` is ``"unsent"`` or ``"maybe"``. Returns True
    when it was queued."""
    queue = _pending_store(client)
    if queue is None:
        return False
    fact = {"text": crystal.narrative, **fields}
    try:
        if kind == "maybe":
            fact_ids = list(getattr(exc, "fact_ids", []) or [])
            fact_id = fact_ids[0] if fact_ids else ""
            if fact_id:
                record_write(client, fact_id, crystal.narrative, None)
            info = {
                "hashes": list(getattr(exc, "hashes", []) or []),
                "nonce": getattr(exc, "nonce", None),
                "sent_block": getattr(exc, "sent_block", None),
                "fact_id": fact_id,
            }
            ok = queue.add([fact], reason="maybe_stored", maybe_ops=[info]) > 0
        else:
            ok = queue.add([fact], reason="not_sent") > 0
    except Exception as e:
        logger.warning("pending store: could not queue the session Crystal: %s", e)
        return False
    if ok:
        logger.warning(
            "TotalReclaw: the session Crystal was not confirmed (%s); queued for a later retry",
            "sent, outcome unknown" if kind == "maybe" else "not sent",
        )
    return ok


def _handle_write_quota(
    state: "AgentState", client, err: RelayWriteQuotaExceeded, refused: list[dict],
    *, what: str = "auto-extracted facts",
) -> int:
    """Returns how many of *refused* are queued."""
    try:
        state.invalidate_billing_cache()
    except Exception:
        pass
    queued = 0
    queue = _pending_store(client)
    if queue is not None and refused:
        try:
            queued = queue.add(refused, reason="write_quota")
        except Exception as e:
            logger.warning("pending store: could not queue refused facts: %s", e)
    lost = max(0, len(refused) - queued)
    logger.warning(
        "TotalReclaw: relay refused %s (write quota used up); "
        "%d queued for retry, %d lost",
        what, queued, lost,
    )
    _announce_write_quota(state, client, err, queued=queued, lost=lost)
    return queued


def _after_successful_write(state: "AgentState", client) -> None:
    saved = drain_pending_stores(state, client, write_passed=True)
    if read_backoff.current() is not None:
        # The drain deferred (relay reads failing): facts are still queued, so
        # neither the recovery notice nor the latch reset is due yet.
        queue = _pending_store(client)
        try:
            if queue is not None and queue.count() > 0:
                return
        except Exception:
            pass
    if getattr(state, "write_quota_announced", False) is True:
        try:
            state.push_quota_notice(format_write_recovered_notice(saved))
            state.reset_write_quota_announcement()
        except Exception as e:
            logger.debug("write recovered notice not queued: %s", e)


def drain_pending_stores(
    state: "AgentState", client=None, *, max_facts: int = DRAIN_MAX_FACTS,
    write_passed: bool = False,
) -> int:
    """Store up to *max_facts* queued facts (oldest first). Returns how many
    were stored. Never raises.

    Each queued fact is re-embedded and checked before it is written: a fact
    the user has since forgotten (#605) or one already in the vault (the
    newest :data:`DRAIN_RECENT_LIMIT` facts plus this process's recent
    writes, e.g. the same fact re-extracted after saving resumed) is dropped.
    Facts the relay still refuses go back to the front of the queue.

    ``write_passed``: a write of this account was just accepted, so a refused
    payload is the fact's fault and not the relay's.
    """
    client = client if client is not None else state.get_client()
    queue = _pending_store(client)
    if queue is None or client_refused(client):  # entries wait; no try counted
        return 0
    outage = read_backoff.current()
    if outage is not None:
        # The drain reads recent facts first; relay reads are failing, so the
        # entries stay queued and nothing is tried until the backoff ends.
        try:
            queued = queue.count()
        except Exception:
            queued = 0
        if queued:
            logger.info(read_backoff.describe(outage, "queued-store drain", queued, "fact(s)"))
        return 0
    try:
        # A write just passed: what waits out a refused payload is judged now.
        entries = queue.take(max_facts, with_held=write_passed)
    except Exception as e:
        logger.warning("pending store: cannot read the queue: %s", e)
        return 0
    if not entries:
        return 0
    taken = entries
    try:
        with queue.holding(entries):
            entries = _without_blocked(queue, entries)
            stored = (
                _drain_entries(state, client, queue, entries, write_passed) if entries else 0
            )
    except Exception as e:  # incl. InterpreterShutdownError before any write
        logger.warning("pending store: drain failed before writing (%s); facts kept", e)
        queue.put_back(entries)
        return 0
    queue.finish(taken)  # what was not put back is stored or dropped
    return stored


def _decode_legacy_queued_importance(fact: dict) -> None:
    """Queued entries written before #704 carry ``importance`` as a 0.1-1.0
    float (LLM score / 10). Entries written now carry the int 1-10. An int is
    read as 1-10, so a legacy float is converted to its int here; otherwise
    an old 1.0 (meaning 10) would be stored as 1."""
    imp = fact.get("importance")
    if isinstance(imp, float) and 0 < imp <= 1:
        fact["importance"] = max(1, min(10, int(round(imp * 10))))


#: A "maybe stored" entry whose op stays unresolved this long loses its
#: ``maybe_op`` and is retried like any other entry (attempts count again).
_MAYBE_OP_MAX_AGE_S = 24 * 3600


#: Most drains that try to remove one forgotten queued fact.
_MAX_FORGET_TRIES = 5


def _parse_iso(ts: object) -> Optional[float]:
    import calendar
    import time as _time

    if not isinstance(ts, str):
        return None
    try:
        return float(calendar.timegm(_time.strptime(ts, "%Y-%m-%dT%H:%M:%SZ")))
    except ValueError:
        return None


def _settle_before_gate(client) -> bool:
    """Resolve the account's earlier accepted writes before a duplicate
    decision (#646/#650): the write ledger must not hold facts of an op that
    turned out dead. Returns False when the account is not ready for a write
    (``NothingSentError``: an earlier write is still unresolved / busy)."""
    settle = getattr(client, "settle_pending_writes", None)
    if settle is None:
        return True
    try:
        res = settle()
        if hasattr(res, "__await__"):
            run_sync(res)
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        if _write_outcome_kind(e) == "unsent":
            logger.info("pending store: account not ready for a write yet (%s)", e)
            return False
        logger.debug("pending store: settle failed (%s)", e)
    return True


def _resolve_maybe_entries(client, queue: PendingStoreQueue, entries: list[dict]) -> tuple[list[dict], int]:
    """Resolve the ``maybe_op`` of queued entries BY HASH before anything is
    written again (#646/#650). Returns ``(entries_to_store, resolved_stored)``.

    * op executed with success: the fact IS stored; the entry is dropped;
    * executed-and-reverted, dead, gone: it was not stored; the entry loses its
      ``maybe_op``, the ledger lets the fact through, and it is stored normally;
    * pending / unknown: put back with NO attempt counted (kept up to 24 h,
      then the ``maybe_op`` is dropped and attempts count as usual).
    """
    resolve = getattr(client, "resolve_maybe_op", None)
    out: list[dict] = []
    keep: list[dict] = []
    stored = 0
    verdicts: dict[tuple, str] = {}
    import time as _time

    for entry in entries:
        maybe = entry.get("maybe_op")
        if not isinstance(maybe, dict) or not maybe.get("hashes") or resolve is None:
            out.append(entry)
            continue
        key = tuple(maybe["hashes"])
        if key not in verdicts:
            try:
                verdicts[key] = run_sync(resolve(maybe))
            except InterpreterShutdownError:
                raise
            except Exception as e:
                if is_interpreter_shutdown_error(e):
                    raise InterpreterShutdownError(str(e)) from e
                logger.debug("pending store: could not resolve a maybe-stored op: %s", e)
                verdicts[key] = "unknown"
        verdict = verdicts[key]
        fact = entry.get("fact") or {}
        fact_id = maybe.get("fact_id") or ""
        forgotten = (
            _tombstone_forgotten_queued(client, fact_id, fact)
            if verdict == "stored" and fact_id else None
        )
        if forgotten is False:
            # Still on-chain: try again at the next drain, and leave the fact
            # it was meant to replace alone.
            entry["forget_tries"] = entry.get("forget_tries", 0) + 1
            if entry["forget_tries"] < _MAX_FORGET_TRIES:
                keep.append(entry)
            else:
                logger.warning(
                    "pending store: giving up on removing forgotten fact %s after %d tries; "
                    "it is still in the vault", fact_id, _MAX_FORGET_TRIES,
                )
                if not queue.give_up(entry, fact_id):  # tells the user at the next turn
                    keep.append(entry)
        elif forgotten:
            stored += 1
        elif verdict == "stored":
            record_write(client, fact_id, fact.get("text") or "", None)
            stored += 1
            logger.info("pending store: a maybe-stored fact was confirmed on-chain; dropping its entry")
            # A queued UPDATE: its replacement is stored, so tombstone the old fact
            # (pin / forget-ledger guards inside; no-op for an entry without the field).
            if fact_id:
                _tombstone_replaced_fact(
                    client, fact.get("existingFactId") or "", fact_id, fact.get("provenance"),
                    source_at=fact.get("extracted_at"),
                )
        elif verdict in ("reverted", "dead", "gone"):
            if fact_id:
                ledger_for(client).forget(fact_id)
            entry.pop("maybe_op", None)
            logger.info("pending store: a maybe-stored op is %s; storing the fact again", verdict)
            out.append(entry)
        else:
            since = _parse_iso(maybe.get("since"))
            if since is not None and _time.time() - since > _MAYBE_OP_MAX_AGE_S:
                if fact_id:
                    ledger_for(client).forget(fact_id)
                entry.pop("maybe_op", None)
                out.append(entry)
            else:
                keep.append(entry)
    if keep:
        queue.put_back(keep)
        logger.info("pending store: %d maybe-stored fact(s) kept for later, with no attempt counted", len(keep))
    return out, stored


def _tombstone_forgotten_queued(client, fact_id: str, fact: dict) -> Optional[bool]:
    """A queued fact that reached the chain and restates one the user has
    since forgotten: tombstone it (#934). ``True`` when tombstoned, ``False``
    when the tombstone failed (logged), ``None`` when there is nothing to
    remove: a ``request`` or ``note`` row stays, and the next forget lists it."""
    entries = _entries(_forget_ledger(client))
    text = fact.get("text") or ""
    embedding = None
    if entries and text:  # the rule that would have dropped it before the write
        try:
            from totalreclaw.embedding import get_embedding

            embedding = get_embedding(text)
        except Exception as e:  # noqa: BLE001
            logger.debug("embed failed for a queued fact: %s", type(e).__name__)
    hit = forget_write.write_hit(text, embedding, entries) if entries else None
    if not hit or hit["decision"] != "restates":
        return None
    try:
        if run_sync(client.fact_removed(fact_id)) is True:  # nothing left to remove
            return True
    except InterpreterShutdownError:
        raise
    except Exception as e:  # unknown: send the removal
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.debug("pending store: could not read a queued fact's state (%s)", type(e).__name__)
    try:
        written = run_sync(client.forget(fact_id))
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.warning("pending store: could not tombstone a forgotten fact (%s)", type(e).__name__)
        return False
    if not written:  # ``forget_fact`` logged why
        logger.warning("pending store: a forgotten fact was not tombstoned; kept for the next try")
        return False
    logger.info("pending store: a queued fact the user forgot was on-chain; tombstoned")
    return True


def _tombstone_replaced_fact(
    client, old_id: str, new_id: str, provenance: Optional[str] = None,
    source_at: Optional[str] = None,
) -> bool:
    """Tombstone the fact a drained, queued UPDATE replaces (internal#804),
    after the replacement landed. Same rules as the live UPDATE path, applied
    now because the queue may have held the entry for a long time: a pinned
    fact (or one whose pin state cannot be read) is never tombstoned, and a
    fact the user already forgot is left alone. The protected-target guard
    (internal#842) applies too, so an UPDATE queued by an older process cannot
    tombstone its target: an assistant-sourced replacement, or a target whose
    text the ledger knows and the pii filter does not allow, keeps the old fact
    (the new fact stays stored). The same for a replacement the extractor
    inferred about the user when the target is a fact the user said, or its
    source cannot be read (internal#928). A target the user just curated
    (#847) is kept the same way; ``source_at`` is the queued fact's
    ``extracted_at``. Never raises except for
    interpreter shutdown. Returns True when a tombstone was written."""
    if not isinstance(old_id, str) or not old_id or old_id == new_id:
        return False
    ledger = _forget_ledger(client)
    if ledger is not None:
        try:
            if any(e.get("id") == old_id for e in ledger.entries()):
                logger.info("pending store: queued UPDATE target already forgotten; not tombstoned again")
                return False
        except Exception as e:
            logger.debug("forget ledger read failed: %s", type(e).__name__)
    try:
        known = merge_candidates(client)  # the write ledger only: no network
    except Exception:  # noqa: BLE001
        known = []
    replaced = types.SimpleNamespace(source=provenance, text="")
    reason = _protected_target_reason(
        replaced, old_id, _candidate_text(known, old_id), source_at=source_at,
        target_source=lambda: _target_source(client, replaced, old_id),
    )
    if reason:
        logger.info("Judge: UPDATE of %s not applied (reason=%s); the stored fact stays", old_id, reason)
        return False
    try:
        pinned = bool(run_sync(client.get_fact_pin_status(old_id)))
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.info("pending store: queued UPDATE target not tombstoned (pin state unknown)")
        return False
    if pinned:
        logger.info("pending store: queued UPDATE target is pinned; not tombstoned")
        return False
    try:
        written = run_sync(client.forget(old_id))
    except InterpreterShutdownError:
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        # Known gap: the replacement is stored but the old fact stays active, and
        # nothing retries the tombstone (the entry is already consumed). In a
        # quota drain the forget is usually refused too. No retry queue yet.
        logger.warning("Failed to tombstone old fact %s after a queued UPDATE: %s", old_id, e)
        return False
    return bool(written)  # False: not written; ``forget_fact`` logged why


def _keep_for_later(client, facts: list[dict]) -> bool:
    """Queue *facts* of a group while the owner's list cannot be read."""
    queue = _pending_store(client)
    if queue is None:
        return False
    logger.info("the list of allowed groups cannot be read; %d fact(s) are queued", len(facts))
    queue.add(facts, reason="groups_unreadable")
    return True


def _without_blocked(queue: PendingStoreQueue, entries: list[dict]) -> list[dict]:
    """The *entries* that may be stored now. Those of a group that is not
    allowed any more are left out, so the caller's ``finish`` removes them;
    while the owner's list cannot be read they go back."""
    use = [may_use(e.get("groups")) for e in entries]
    held = [e for e, u in zip(entries, use) if u is None]
    blocked = sum(u is False for u in use)
    if held:
        queue.put_back(held)
    if blocked:
        logger.info("pending store: a group is no longer allowed; %d of its fact(s) were dropped", blocked)
    return [e for e, u in zip(entries, use) if u]


def _drain_entries(
    state: "AgentState", client, queue: PendingStoreQueue, entries: list[dict],
    write_passed: bool = False,
) -> int:
    # #646/#650: settle the account's earlier writes first, so a ledger entry
    # for a dead op cannot hide a fact that was never stored, and resolve any
    # "maybe stored" entry by hash before it can be written a second time.
    if not _settle_before_gate(client):
        queue.put_back(entries)           # not the facts' fault: no attempt counted
        return 0
    entries, resolved_stored = _resolve_maybe_entries(client, queue, entries)
    if not entries:
        return resolved_stored
    return resolved_stored + _drain_ready_entries(state, client, queue, entries, write_passed)


def _screen_queued(fact: dict):
    """The sensitive-data check of one queued entry: ``(result, metadata)``.
    Raises on an entry of a shape nothing writes."""
    text, reasoning = fact.get("text") or "", fact.get("reasoning")
    if not isinstance(text, str) or not isinstance(reasoning or "", str):
        raise TypeError("queued text or reason is not a string")
    res, meta = screen_summary(text, fact.get("extra_metadata"))
    if res.is_allow:
        entities = [e if isinstance(e, dict) else vars(e) for e in fact.get("entities") or []]
        res = check_memory(
            text, reasoning, [str(e[key]) for e in entities for key in ("name", "role") if e.get(key)],
        )
    return res, meta


def _drain_ready_entries(
    state: "AgentState", client, queue: PendingStoreQueue, entries: list[dict],
    write_passed: bool = False,
) -> int:
    recent: list[dict] = []
    fetch = getattr(client, "fetch_recent_facts", None)
    if fetch is not None:
        recent = _tag(
            _best_effort("recent fetch", lambda: run_sync(fetch(limit=DRAIN_RECENT_LIMIT))),
            "recent",
        )
        outage = read_backoff.current()
        if outage is not None:
            # The fetch just failed (5xx / network): without the vault view the
            # duplicate check is blind. Keep every entry, no attempt counted.
            queue.put_back(entries)
            logger.info(read_backoff.describe(outage, "queued-store drain", len(entries), "fact(s)"))
            return 0
    ledger = _forget_ledger(client)

    to_store: list[dict] = []
    to_store_entries: list[dict] = []
    to_store_old: list[Optional[str]] = []  # fact each queued UPDATE replaces (internal#804)
    odd: list[dict] = []
    unchecked: list[dict] = []
    sensitive = 0
    unanswered: list[dict] = []  # summaries the pin check got no answer about
    no_time: list[dict] = []
    pin_deadline = time.monotonic() + PIN_CHECK_CYCLE_BUDGET_S
    for entry in entries:
        fact = dict(entry["fact"])
        old_id = fact.pop("existingFactId", None)
        if not isinstance(old_id, str) or not old_id:
            old_id = None
        kept_id = fact.pop("keptFactId", None)
        if not isinstance(kept_id, str):
            kept_id = None
        _decode_legacy_queued_importance(fact)
        # An older version can have queued it with fewer checks (#1042).
        try:
            res, meta = _screen_queued(fact)
        except Exception as e:
            logger.warning("pending store: cannot check a queued entry (%s)", type(e).__name__)
            odd.append(entry)  # alone: it must not stop the others
            continue
        if FILTER_ERROR_CATEGORY in str(res.category):
            unchecked.append(entry)  # the check did not run: keep, no try counted
            continue
        if not res.is_allow:
            logger.info("pending store: dropping queued fact: sensitive (category=%s)", res.category)
            sensitive += 1
            continue
        if fact.get("extra_metadata"):
            fact["extra_metadata"] = meta
        if _is_session_crystal(fact):
            # Stored the way session_debrief stores it: forget scrub per
            # sentence, no write gate, no embedding (#749).
            fact = _scrub_queued_crystal(
                fact, ledger, forget_write.conversation_since(
                    [], _epoch_of(fact.get("extracted_at")) or _epoch_of(entry.get("queued_at")),
                ),
            )
            if fact is None:
                logger.info("pending store: dropping a queued session Crystal (all of it was forgotten)")
                continue
            # A summary that waits for the pin check, or one the monthly limit or
            # the list of groups held back: a pin may have been added meanwhile.
            if entry.get("reason") in (
                "pin_unchecked", "write_quota", "groups_unreadable", "client_too_old", "refused",
            ):
                if (
                    pin_deadline - time.monotonic() < PIN_CHECK_MIN_REMAINING_S
                    or time.time() - float(entry.get("pin_tried_at") or 0) < PIN_RETRY_GAP_S
                ):
                    no_time.append(entry)
                    continue
                dropped: list = []
                try:
                    checked = _drop_pin_conflicts(
                        _queued_crystal(fact), client, deadline=pin_deadline, dropped=dropped,
                    )
                    if checked is not None:
                        fact.update(text=checked.narrative, extra_metadata=checked.to_metadata())
                except InterpreterShutdownError:
                    raise
                except Exception as e:  # one bad entry must not hold the others
                    entry["pin_tried_at"] = time.time()
                    (no_time if getattr(e, "no_try", False) else unanswered).append(entry)
                    continue
                if dropped:
                    _push_notice(state, PIN_DROPPED_NOTICE)
                if checked is None:
                    logger.info("pending store: dropping a queued session Crystal that goes against a pinned fact")
                    continue
            to_store.append(fact)
            to_store_entries.append(entry)
            to_store_old.append(None)
            continue
        text = fact.get("text") or ""
        embedding = None
        try:
            from totalreclaw.embedding import get_embedding
            embedding = get_embedding(text)
        except Exception as e:
            logger.debug("embed failed for queued fact: %s", type(e).__name__)
        why = _restates_forgotten(text, embedding, ledger)
        if why:
            logger.info("pending store: dropping queued fact: %s", why)
            continue
        in_batch = [
            {"id": f"pending-{i}", "text": f["text"], "embedding": f.get("embedding")}
            for i, f in enumerate(to_store)
        ]
        # An UPDATE is a near duplicate of the fact it replaces: leave that
        # fact out of the gate, as the live path stores UPDATEs ungated.
        decision = _rules_for(
            SimpleNamespace(text=text, _kept_target=kept_id), embedding,
            merge_candidates(client, recent, in_batch, exclude_ids=[old_id] if old_id else ()),
        )
        if not decision.store:
            logger.info(
                "pending store: dropping queued %s duplicate of %s",
                decision.match.kind, decision.match.fact_id,
            )
            continue
        if embedding is not None:
            fact["embedding"] = embedding
        to_store.append(fact)
        to_store_entries.append(entry)
        to_store_old.append(old_id)

    # Directly before the submit: nothing the user forgot (#934). Queued
    # Crystals were cleaned above.
    kept, _ = forget_write.screen_writes(to_store, _entries(ledger), clean=False)
    to_store = [fact for _, fact in kept]
    to_store_entries = [to_store_entries[i] for i, _ in kept]
    to_store_old = [to_store_old[i] for i, _ in kept]
    if unchecked:
        queue.put_back(unchecked)
    if odd:
        _retry_later(queue, odd)
    if sensitive:
        state.push_quota_notice(
            f"TotalReclaw: {sensitive} waiting memory(ies) were not stored because they hold "
            "sensitive data."
        )
    if no_time:
        queue.put_back(no_time)  # not asked: no try counted
    if unanswered and _retry_later(queue, unanswered)[1]:
        _push_notice(state, PIN_GIVEN_UP_NOTICE)
    if not to_store:
        return 0
    # One group, but a fact whose group failed before goes alone: the others
    # are not held back by it, and it alone runs out of tries.
    rows = list(zip(to_store, to_store_entries, to_store_old))
    alone = [
        r for r in rows
        if max(int(r[1].get("refusals") or 0), int(r[1].get("attempts") or 0)) >= _SEND_ALONE_AFTER
    ]
    alone.sort(key=lambda r: "held_until" in r[1])  # refused before: after the others
    groups = [[r for r in rows if r not in alone]] + [[r] for r in alone]
    groups = [g for g in groups if g]
    stored = 0
    # Facts refused for their payload, sent alone. Set aside only when another
    # write passes: a relay that refuses every write sets nothing aside.
    suspects: list[tuple[dict, RelayPayloadRefused]] = []
    in_a_row = 0
    for n, group in enumerate(groups):
        # Before each send: the owner may have blocked the chat meanwhile.
        usable = {id(e) for e in _without_blocked(queue, [entry for _, entry, _ in group])}
        group = [r for r in group if id(r[1]) in usable]
        if not group:
            continue
        before = len(suspects)
        got, stop = _submit_queued(
            state, client, queue, *(list(column) for column in zip(*group)), suspects,
        )
        stored += got
        # Two refused in a row: take the relay as down for now, also after a
        # write that passed. At most these two are judged.
        in_a_row = 0 if got else in_a_row + len(suspects) - before
        if in_a_row >= 2:
            stop = True
        if stop:  # no quota or the program ends: the rest goes back as it is
            queue.put_back([entry for g in groups[n + 1:] for _, entry, _ in g])
            break
    _judge_refused(state, queue, suspects, stored > 0 or write_passed)
    return stored


#: A refused fact with no proof that the relay works is left alone this long.
_PAYLOAD_HOLD_S = 3600


def _judge_refused(state: "AgentState", queue: PendingStoreQueue, suspects: list, proven: bool) -> None:
    for entry, error in suspects:
        if proven:
            queue.set_aside(entry)
            state.push_quota_notice(
                "TotalReclaw: a waiting memory was not saved and is not sent again. "
                f"{error} It stays in the queue file on this computer."
            )
        else:  # no try counted; the facts behind it get their turn meanwhile
            entry["held_until"] = time.time() + _PAYLOAD_HOLD_S
            queue.put_back([entry])


def _submit_queued(
    state: "AgentState", client, queue: PendingStoreQueue,
    to_store: list, to_store_entries: list, to_store_old: list, suspects: list,
) -> tuple[int, bool]:
    """Store one group of queued facts. Returns ``(stored, stop)``; ``stop``
    when no other group may be tried now."""
    failure: Optional[Exception] = None
    shutdown = False
    try:
        ids = run_sync(client.remember_batch(to_store, source="hermes-auto"))
        results = per_fact_results(ids, len(to_store))
    except RelayWriteQuotaExceeded as e:
        results = per_fact_results(e, len(to_store))
        stored = 0
        back = []
        for fact, entry, old_id, fact_id in zip(to_store, to_store_entries, to_store_old, results):
            if fact_id:
                record_write(client, fact_id, fact["text"], fact.get("embedding"))
                stored += 1
                if old_id:
                    _tombstone_replaced_fact(
                        client, old_id, fact_id, fact.get("provenance"),
                        source_at=fact.get("extracted_at"),
                    )
            else:
                back.append(entry)
        queue.put_back(back)
        try:
            state.invalidate_billing_cache()
        except Exception:
            pass
        _announce_write_quota(state, client, e, queued=len(back), lost=0)
        logger.info("pending store: relay still refuses writes; %d fact(s) stay queued", len(back))
        return stored, True
    except Exception as e:
        # Other groups may have landed (#753), also when interpreter
        # shutdown cut the batch short (#777): only the rest is retried.
        results = per_fact_results(e, len(to_store))
        failure = e
        shutdown = isinstance(e, InterpreterShutdownError) or is_interpreter_shutdown_error(e)

    stored = 0
    not_stored = []
    for fact, entry, old_id, fact_id in zip(to_store, to_store_entries, to_store_old, results):
        if fact_id:
            record_write(client, fact_id, fact["text"], fact.get("embedding"))
            stored += 1
            if old_id:
                _tombstone_replaced_fact(
                    client, old_id, fact_id, fact.get("provenance"),
                    source_at=fact.get("extracted_at"),
                )
        else:
            not_stored.append(entry)
    # One bad payload refuses its whole send. Such a fact is not sent for ever:
    # sent alone, it is set aside; in a group, each is sent alone next time.
    for positions, error in _payload_refusals(failure, len(to_store)):
        bad = [to_store_entries[p] for p in positions if not results[p]]
        ids_bad = {id(e) for e in bad}
        not_stored = [e for e in not_stored if id(e) not in ids_bad]
        if len(positions) == 1 and bad:
            suspects.append((bad[0], error))
        elif bad:
            for entry in bad:
                entry["refusals"] = max(int(entry.get("refusals") or 0), _SEND_ALONE_AFTER)
            queue.put_back(bad)
    # #646/#650: a group that never reached the bundler goes back as it was; a
    # group whose op was sent but not confirmed goes back as "maybe stored".
    # Neither counts an attempt (nothing is wrong with the fact).
    if failure is not None and not shutdown and not_stored:
        unsent_pos, maybe_ops = _batch_outcome_flags(failure)
        refused_pos = set(getattr(failure, "refused", None) or ())
        if getattr(failure, "nothing_sent", False) is True and _write_outcome_kind(failure) != "unsent":
            refused_pos = set(range(len(to_store)))
            unsent_pos = list(refused_pos)
        if isinstance(failure, RelayReadBlocked):
            unsent_pos = list(range(len(to_store)))
        if not unsent_pos and not maybe_ops:
            kind = _write_outcome_kind(failure)
            if kind == "unsent":
                unsent_pos = list(range(len(to_store)))
            elif kind == "maybe":
                maybe_ops = [{
                    "hashes": list(getattr(failure, "hashes", []) or []),
                    "nonce": getattr(failure, "nonce", None),
                    "sent_block": getattr(failure, "sent_block", None),
                    "fact_ids": list(getattr(failure, "fact_ids", []) or []),
                    "indices": list(range(len(to_store))),
                }]
        maybe_by_pos: dict[int, dict] = {}
        for m in maybe_ops:
            for pos, fid in zip(m.get("indices") or [], m.get("fact_ids") or []):
                maybe_by_pos[pos] = {
                    "hashes": list(m.get("hashes") or []), "nonce": m.get("nonce"),
                    "sent_block": m.get("sent_block"), "fact_id": fid,
                }
        unsent_set = set(unsent_pos)
        if _is_too_old(failure) or client_refused(client):
            # Not the facts' fault: they wait unchanged, and no try and no
            # refusal is counted. Nothing else is sent now.
            for pos, (fact, entry, fact_id) in enumerate(zip(to_store, to_store_entries, results)):
                if not fact_id and pos in maybe_by_pos:
                    info = maybe_by_pos[pos]
                    record_write(client, info["fact_id"], fact["text"], fact.get("embedding"))
                    entry["maybe_op"] = {**info, "since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            queue.put_back(not_stored)
            logger.info(
                "pending store: this version is too old; %d fact(s) stay queued", len(not_stored),
            )
            return stored, True
        put_back: list[dict] = []
        refused: list[dict] = []
        rest: list[dict] = []
        for pos, (fact, entry, fact_id) in enumerate(zip(to_store, to_store_entries, results)):
            if fact_id:
                continue
            if pos in maybe_by_pos:
                info = maybe_by_pos[pos]
                record_write(client, info["fact_id"], fact["text"], fact.get("embedding"))
                entry["maybe_op"] = {**info, "since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
                put_back.append(entry)
            elif pos in refused_pos:
                refused.append(entry)
            elif pos in unsent_set:
                put_back.append(entry)
            else:
                rest.append(entry)
        if put_back:
            queue.put_back(put_back)
            logger.info(
                "pending store: %d fact(s) kept with no attempt counted (not sent, or sent and unconfirmed)",
                len(put_back),
            )
        if refused:
            _put_back_refused(state, queue, refused, failure)
        not_stored = rest
    if shutdown:
        # The shutdown is not these facts' fault: they go back as they were,
        # with no attempt counted.
        queue.put_back(not_stored)
    elif not_stored:
        # Failed, or skipped by the batch writer (#751). The relay never
        # reports a duplicate, so a skip is not proof the fact is in the
        # vault: retry it (the write gate drops it if it is), up to the
        # attempt limit.
        kept, dropped = _retry_later(queue, not_stored)
        _tell_dropped(state, dropped)
        logger.warning(
            "pending store: %d queued fact(s) not stored%s; %d kept, %d dropped after %d attempts",
            len(not_stored), f" ({failure})" if failure is not None else "",
            kept, dropped, _DRAIN_MAX_ATTEMPTS,
        )
    if stored or failure is None:
        logger.info("pending store: saved %d queued fact(s)", stored)
    return stored, shutdown


def _is_too_old(failure: Optional[BaseException]) -> bool:
    return isinstance(failure, RelayClientTooOld) or isinstance(
        getattr(failure, "too_old", None), RelayClientTooOld
    )


def _payload_refusals(failure: Optional[BaseException], n: int) -> list:
    """``(positions, error)`` of the sends refused for their payload."""
    if isinstance(failure, RelayPayloadRefused):
        return [(list(range(n)), failure)]
    found = getattr(failure, "payload_refused", None)
    return found if isinstance(found, list) else []


def _put_back_refused(
    state: "AgentState", queue: PendingStoreQueue, entries: list[dict], failure: Exception,
) -> None:
    """Put back facts whose every build was refused. They count no try while
    the refusals are young; then one a day, so they do not wait for ever."""
    now = time.time()
    young, due = [], []
    for entry in entries:
        entry["refusals"] = int(entry.get("refusals") or 0) + 1
        since = entry.setdefault("refused_since", now)
        last = entry.get("refused_counted_at", 0)
        if now - since > _REFUSED_MAX_AGE_S and now - last > _REFUSED_MAX_AGE_S:
            entry["refused_counted_at"] = now
            due.append(entry)
        else:
            young.append(entry)
    queue.put_back(young)
    logger.warning(
        "pending store: %d queued fact(s) refused before the send (%s)", len(entries), failure,
    )
    if due:
        _tell_dropped(state, _retry_later(queue, due)[1])


def _tell_dropped(state: "AgentState", dropped: int) -> None:
    if dropped:
        state.push_quota_notice(
            f"TotalReclaw: {dropped} waiting memory(ies) could not be saved after "
            f"{_DRAIN_MAX_ATTEMPTS} tries and were dropped."
        )


def _retry_later(queue: PendingStoreQueue, entries: list[dict]) -> tuple[int, int]:
    """Put *entries* back with one more attempt counted, dropping those
    that reach :data:`_DRAIN_MAX_ATTEMPTS`. Returns ``(kept, dropped)``."""
    retry = []
    for entry in entries:
        entry["attempts"] = int(entry.get("attempts") or 0) + 1
        if entry["attempts"] < _DRAIN_MAX_ATTEMPTS:
            retry.append(entry)
    queue.put_back(retry)
    return len(retry), len(entries) - len(retry)


def crystal_gate_passes(n_messages: int, n_stored_facts: int) -> bool:
    """Content-aware length gate for a session Crystal.

    Hard floor: < 2 turns (4 messages) is too thin to summarize. Between 4-7
    messages, still crystallize IF the session produced real content (>= 2
    stored facts) — a crisp 2-3 turn topical exchange (e.g. "book the Lisbon
    flight, aisle seat, under $400") deserves its own Crystal, not just loose
    atomic facts. 4+ turns always qualify.
    """
    if n_messages < 4:
        return False
    if n_messages < 8 and n_stored_facts < 2:
        return False
    return True


_SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+")


def _scrub_crystal(crystal, ledger: Optional[ForgetLedger], since: Optional[float] = None):
    """Remove the parts of a session Crystal that restate a forgotten fact or
    note a deletion. Of what was forgotten since *since* (this conversation),
    every mention counts. Returns the Crystal, or ``None`` when its narrative has
    nothing left (internal#605 / #640)."""
    has_entries = ledger is not None and len(ledger) > 0

    def _keep(text: str) -> bool:
        if is_forget_request(text):
            return False
        if not has_entries:
            return True
        embedding = None
        try:
            from totalreclaw.embedding import get_embedding
            embedding = get_embedding(text)
        except Exception:
            embedding = None
        return _restates_forgotten(text, embedding, ledger) is None

    # First the parts that only mention a forgotten fact (#934, core
    # ``clean_summary``), then the restatement rules per sentence.
    lists = ("key_outcomes", "open_threads", "lessons", "topics_discussed", "files_affected")
    meta = {n: getattr(crystal, n) for n in lists if getattr(crystal, n, None)}
    entries = forget_write.strict_since(_entries(ledger), since)
    cleaned = forget_write.clean_summary_parts(crystal.narrative.strip(), meta, entries)
    if cleaned is None:
        return None
    narrative, cleaned_meta = cleaned
    for name in meta:
        setattr(crystal, name, cleaned_meta.get(name) or [])

    sentences = [s for s in _SENTENCE_SPLIT.split(narrative) if s]
    kept = [s for s in sentences if _keep(s)]
    dropped = len(sentences) - len(kept)
    for name in ("key_outcomes", "open_threads", "lessons", "topics_discussed"):
        items = getattr(crystal, name, None) or []
        survivors = [i for i in items if _keep(i)]
        dropped += len(items) - len(survivors)
        setattr(crystal, name, survivors)
    if dropped:
        logger.info("Session Crystal: dropped %d part(s) about forgotten facts", dropped)
    if not kept:
        return None
    crystal.narrative = " ".join(kept)
    return crystal


#: Pinned facts a session Crystal is checked against, the closest first.
CRYSTAL_PIN_MAX_FACTS = 3
#: A pinned fact further away than this is about something else.
CRYSTAL_PIN_MIN_COSINE = 0.4
#: Memories read to find the pinned ones. The read fetches its candidates anyway.
CRYSTAL_PIN_READ = 100
#: Shortest time between two tries to check a summary that waits.
PIN_RETRY_GAP_S = 600.0
PIN_DROPPED_NOTICE = (
    "TotalReclaw: part of a session summary was not stored, because it disagrees with a "
    "pinned memory. If that memory is out of date, ask me to update or unpin it."
)


def _push_notice(state, notice: str) -> None:
    push = getattr(state, "push_quota_notice", None)
    if callable(push):
        push(notice)


PIN_GIVEN_UP_NOTICE = (
    "TotalReclaw: a session summary was not stored, because it could not be checked "
    "against your pinned memories."
)


class PinUnchecked(Exception):
    """A session Crystal could not be checked against the pinned facts."""

    #: Not the summary's fault (the vault gave no answer): the queue counts no try.
    no_try = False


def _drop_pin_conflicts(
    crystal, client, llm_config=None, deadline: Optional[float] = None, dropped: Optional[list] = None,
):
    """Remove the parts of a session Crystal that go against a pinned fact.

    A pin wins over automatic memory. Extracted facts are checked in
    ``detect_and_resolve_contradictions``; the Crystal is written from the whole
    conversation, so it can turn "maybe we move back" into a decision. One
    question per pinned fact, asked twice at most. The vault read and the
    questions end within :data:`PIN_CHECK_CYCLE_BUDGET_S` and, when given,
    before *deadline* (a ``time.monotonic()`` value).

    Returns the Crystal, or ``None`` when nothing of it may be stored; *dropped*
    gets one item when a part was left out. Every failure before a clear answer
    raises :class:`PinUnchecked`.
    """
    until = time.monotonic() + PIN_CHECK_CYCLE_BUDGET_S
    if deadline is not None:
        until = min(until, deadline)
    if until - time.monotonic() < PIN_CHECK_MIN_REMAINING_S:
        raise PinUnchecked
    try:
        return _check_against_pins(crystal, client, llm_config or detect_llm_config(), until, dropped)
    except (InterpreterShutdownError, PinUnchecked):
        raise
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise InterpreterShutdownError(str(e)) from e
        logger.info("Session Crystal: pinned facts not checked (%s)", type(e).__name__)
        raise PinUnchecked from e


def _words(text: str) -> set[str]:
    return {w for w in re.findall(r"\w+", text.lower()) if len(w) > 3} - {"user", "users"}


#: Vectors made here for pins that have none, once per process. Keyed by a hash
#: of the pin's text.
_PIN_VECTORS: dict[str, list[float]] = {}


def _pin_key(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


def _check_against_pins(crystal, client, llm_config, until: float, dropped: Optional[list]):
    from totalreclaw.embedding import get_embedding

    names = ("key_outcomes", "open_threads", "lessons")
    parts = [(None, x) for x in _SENTENCE_SPLIT.split(crystal.narrative.strip()) if x]
    parts += [(n, x) for n in names for x in getattr(crystal, n, None) or []]
    texts = [x for _, x in parts]
    def _vector(text: str):
        try:
            return get_embedding(text)
        except Exception as e:  # noqa: BLE001 - no model here: words find and choose the pins
            if is_interpreter_shutdown_error(e):
                raise
            return None

    embedding = _vector(crystal.narrative)
    try:
        found = run_sync(asyncio.wait_for(
            client.recall(" ".join(texts)[:1000], query_embedding=embedding, top_k=CRYSTAL_PIN_READ),
            max(0.0, until - time.monotonic()),
        ))
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            raise
        logger.info("Session Crystal: pinned facts not read (%s)", type(e).__name__)
        no_answer = PinUnchecked()
        no_answer.no_try = True
        raise no_answer from e
    pins = [r for r in found or [] if getattr(r, "pinned", False) is True and r.text]
    if not pins:
        return crystal
    vectors = [embedding] + ([_vector(x) for x in texts] if embedding is not None else [])
    said = _words(" ".join(texts))

    def _closeness(pin) -> tuple[bool, float]:  # (ranked by its vector, how close)
        def by_words() -> float:  # no vector: the pins that share the largest part of their words
            words = _words(pin.text)
            share = len(words & said) / max(1, len(words))
            return CRYSTAL_PIN_MIN_COSINE + share if share else 0.0

        if embedding is None:
            return False, by_words()

        def best(vector) -> Optional[float]:
            return max((c for c in (_cosine_or_none(v, vector) for v in vectors) if c is not None), default=None)

        score = best(getattr(pin, "embedding", None))
        if score is None:  # pinned where no vector was made: it is made here
            key = _pin_key(pin.text)
            vector = _PIN_VECTORS.get(key)
            # No new vector once the question needs the time: shared words then.
            if vector is None and until - time.monotonic() >= PIN_CHECK_TIMEOUT_S:
                vector = _vector(pin.text)
                if vector is not None:
                    _PIN_VECTORS[key] = vector
            score = best(vector)
        if score is not None:
            return True, score
        return False, by_words()

    # A pin ranked by its vector comes before one found by shared words only.
    ranked = sorted(((_closeness(p), p) for p in pins), key=lambda x: (not x[0][0], -x[0][1]))
    close = [p for (_, c), p in ranked if c >= CRYSTAL_PIN_MIN_COSINE][:CRYSTAL_PIN_MAX_FACTS]

    async def _ask() -> list:
        async def one(pin):
            for _ in range(2):
                left = until - time.monotonic()
                if left < PIN_CHECK_MIN_REMAINING_S:
                    break
                hit = await llm_parts_against_pin(
                    llm_config, pin.text, texts, timeout=min(PIN_CHECK_TIMEOUT_S, left)
                )
                if hit is not None:
                    return hit
            return None

        return await asyncio.gather(*(one(p) for p in close))

    against: set[int] = set()
    for pin, hit in zip(close, run_sync(_ask())):
        if hit is None:
            logger.info("Session Crystal: no answer about pinned fact %s", pin.id)
            raise PinUnchecked
        if hit:
            logger.info("Session Crystal: dropped %d part(s) against pinned fact %s", len(hit), pin.id)
        against |= hit
    if not against:
        return crystal
    if dropped is not None:
        dropped.append(True)
    kept = [part for i, part in enumerate(parts) if i not in against]
    for name in names:
        setattr(crystal, name, [x for n, x in kept if n == name])
    crystal.narrative = " ".join(x for n, x in kept if n is None)
    if not crystal.narrative:
        return None
    # Parts that are now next to each other are read as a whole again (#1066).
    return crystal if screen_summary(crystal.narrative, crystal.to_metadata())[0].is_allow else None


def _is_session_crystal(fact: dict) -> bool:
    meta = fact.get("extra_metadata")
    return isinstance(meta, dict) and meta.get("subtype") == "session_crystal"


def _queued_crystal(fact: dict) -> Crystal:
    """The :class:`Crystal` of a queued session-summary entry."""
    meta = fact.get("extra_metadata") or {}

    def _list(name: str) -> list[str]:
        value = meta.get(name)
        return [v for v in value if isinstance(v, str)] if isinstance(value, list) else []

    return Crystal(
        narrative=fact.get("text") or "",
        key_outcomes=_list("key_outcomes"),
        open_threads=_list("open_threads"),
        lessons=_list("lessons"),
        session_id=meta.get("session_id") or "",
        source_message_ids=_list("source_message_ids"),
        files_affected=_list("files_affected"),
        topics_discussed=_list("topics_discussed"),
    )


def _scrub_queued_crystal(fact: dict, ledger: Optional[ForgetLedger], since: float) -> Optional[dict]:
    """A queued session Crystal with the parts the user forgot since it was
    queued removed, or ``None`` when nothing is left (#749). Every mention
    counts of what was forgotten since *since*, also while it waited.

    The metadata is rebuilt with ``Crystal.to_metadata``, the producer
    ``session_debrief`` uses, so the stored Crystal matches one written at
    session end."""
    crystal = _queued_crystal(fact)
    crystal = _scrub_crystal(crystal, ledger, since)
    if crystal is None:
        return None
    return {**fact, "text": crystal.narrative, "extra_metadata": crystal.to_metadata()}


#: What became of a session summary: one word per :func:`session_debrief` run.
DEBRIEF_OUTCOMES = (
    "stored", "queued", "unconfirmed", "write_failed", "deferred", "failed",
    "model", "cut_off", "unreadable", "unknown", "nothing", "too_short", "sensitive", "forgotten",
    "pinned", "unchecked", "waiting",
    "not_configured", "group",
)


def session_debrief(
    state: "AgentState",
    stored_fact_texts: Optional[list[str]] = None,
    host_type: str = "chat",
    gate_already_passed: bool = False,
    session_id: Optional[str] = None,
    skip_reasons: Optional[list] = None,
    said_at: Optional[str] = None,
    pin_deadline: Optional[float] = None,
    outcome: Optional[list] = None,
) -> list[str]:
    """Run session debrief: generate one Crystal summary and store it.

    Replaces the old 5-item free-form debrief with a single structured
    Crystal (am-1). The Crystal is stored as v1 ``summary`` type with
    ``metadata.subtype="session_crystal"`` for filtered recall queries.

    Args:
        state: The AgentState instance (must be configured).
        stored_fact_texts: Optional list of already-stored fact texts for dedup.
        host_type: "chat" (Hermes/NanoClaw) or "coding" (OpenClaw/MCP).
        gate_already_passed: the length gate was decided earlier (a deferred
            Crystal re-run from the pending queue, #657); skip re-checking it
            against this run's possibly smaller fact list.
        session_id: tag the Crystal with this (original) session id instead of
            the active session's.
        skip_reasons: collects why the Crystal was not stored (``sensitive``,
            ``forgotten`` or ``pinned``), for a caller that tells the user.
        pin_deadline: ``time.monotonic()`` value after which no model is
            asked about pinned facts; the Crystal then waits in the retry
            queue (``waiting`` in *skip_reasons*).
        said_at: ISO 8601 time the messages were said, for a deferred Crystal.
            ``None`` (the live path) uses the time of the last turn.
        outcome: gets exactly one word of :data:`DEBRIEF_OUTCOMES`.

    Returns:
        List containing the Crystal fact id, or empty list on failure.
    """
    def done(word: str) -> None:
        assert word in DEBRIEF_OUTCOMES, word
        if outcome is not None:
            outcome.append(word)

    if not state.is_configured():
        done("not_configured")
        return []

    all_messages = state.get_all_messages()

    if stored_fact_texts is None:
        stored_fact_texts = []

    if not gate_already_passed and not crystal_gate_passes(len(all_messages), len(stored_fact_texts)):
        done("too_short")
        return []

    client = state.get_client()
    if not client:
        done("not_configured")
        return []

    stored_fact_ids: list[str] = []
    model_failed: list[str] = []
    said_at = said_at or _last_message_time(state)
    groups_token = GROUPS_IN_WORK.set(groups_of(all_messages))
    since = forget_write.conversation_since(all_messages, _epoch_of(said_at))
    try:
        # The prompt lists what was stored, not what was forgotten since.
        entries = _entries(_forget_ledger(client))
        stored_fact_texts = [t for t in stored_fact_texts if not forget_write.core_check(t, None, entries)]
        crystal = run_sync(generate_crystal(
            all_messages, stored_fact_texts, host_type=host_type,
            skip_depth_gate=True,  # passed above, with the forgotten facts counted
            said_at=said_at,
            failures=model_failed,
        ))
        if model_failed and skip_reasons is not None:
            skip_reasons.append("model")
        word = model_failed[0] if model_failed else "nothing"
        blocked = None
        if crystal:
            res, cleaned = screen_summary(crystal.narrative, crystal.to_metadata())
            if not res.is_allow:
                blocked = res
            for name, value in cleaned.items():
                if isinstance(value, list):
                    setattr(crystal, name, value)
        if crystal and blocked is not None:
            # PRD-04 DEP-4: the Crystal is written automatically, so it follows
            # the auto-extraction rule — skip it if its text is not ``allow``.
            # Log the decision + category only, never the text (#731).
            logger.info(
                "Session Crystal skipped: sensitive content (decision=%s category=%s)",
                blocked.decision,
                blocked.category,
            )
            crystal = None
            if skip_reasons is not None:
                skip_reasons.append("sensitive")
        if blocked is not None:
            word = "sensitive"
        if crystal:
            # The Crystal reads the whole conversation, including a fact the
            # user forgot mid-session (#605 / #640). Drop those parts.
            crystal = _scrub_crystal(crystal, _forget_ledger(client), since)
            if crystal is None:
                word = "forgotten"
                if skip_reasons is not None:
                    skip_reasons.append("forgotten")
        unchecked = False
        if crystal:
            dropped: list = []
            try:
                crystal = _drop_pin_conflicts(crystal, client, deadline=pin_deadline, dropped=dropped)
            except PinUnchecked:
                unchecked = True
            if dropped:
                _push_notice(state, PIN_DROPPED_NOTICE)
            if crystal is None:
                word = "pinned"
                if skip_reasons is not None:
                    skip_reasons.append("pinned")
        if crystal:
            # Tag the Crystal with the active conversation's session_id so it
            # groups with the same conversation's atomic facts in a vault reader
            # (SPA). ``to_metadata()`` only emits session_id when non-empty, so
            # this is a no-op when there's no active session.
            if not crystal.session_id and (session_id or state.session_id):
                crystal.session_id = session_id or state.session_id
            # The same rule as in ``screen_summary``, also for the id set here.
            if crystal.session_id and (checked := pii_check(crystal.session_id)).decision == "block":
                logger.info("Session Crystal: session id left out (category=%s)", checked.category)
                crystal.session_id = ""
            fields = {
                "importance": crystal.importance / 10.0,
                "fact_type": "summary",
                "provenance": "derived",
                "scope": "unspecified",
                "extra_metadata": crystal.to_metadata(),
            }
            # Cleaned above; checked again directly before the submit (#934).
            if not forget_write.screen_writes(
                [{"text": crystal.narrative, "extra_metadata": fields["extra_metadata"]}],
                _entries(_forget_ledger(client)),
                clean=False,
            )[0]:
                if skip_reasons is not None:
                    skip_reasons.append("forgotten")
                done("forgotten")
                return stored_fact_ids
            use = may_use(GROUPS_IN_WORK.get())
            if not use:
                word = "group"
                if use is not None:
                    logger.info("Session Crystal: a group is no longer allowed; not stored")
                elif _keep_for_later(client, [{"text": crystal.narrative, **fields}]):
                    word = "queued"
                if skip_reasons is not None:
                    skip_reasons.append("group")
                done(word)
                return stored_fact_ids
            if unchecked:
                # Not stored unchecked, not lost: the drain asks again.
                queue = _pending_store(client)
                if queue is not None:
                    queue.add([{"text": crystal.narrative, **fields}], reason="pin_unchecked")
                    logger.info("Session Crystal queued: not checked against pinned facts yet")
                word = "waiting" if queue is not None else "unchecked"
                if skip_reasons is not None:
                    skip_reasons.append(word)
                done(word)
                return stored_fact_ids
            word = "write_failed"
            try:
                fact_id = run_sync(
                    client.remember(crystal.narrative, source="hermes_debrief", **fields)
                )
                if fact_id:
                    stored_fact_ids.append(fact_id)
                    word = "stored"
                    logger.info("Session Crystal stored (id=%s, importance=%d)", fact_id, crystal.importance)
            except InterpreterShutdownError:
                raise
            except RelayWriteQuotaExceeded as e:
                # #749: keep it for later, like refused auto-extracted facts.
                kept = _handle_write_quota(
                    state, client, e, [{"text": crystal.narrative, **fields}],
                    what="the session Crystal",
                )
                word = "queued" if kept else "write_failed"
            except (RelayClientTooOld, RelayPayloadRefused) as e:
                # Too old, or a relay that reads no payload: the summary waits.
                queue = _pending_store(client)
                if queue is not None and queue.add(
                    [{"text": crystal.narrative, **fields}],
                    reason="client_too_old" if isinstance(e, RelayClientTooOld) else "refused",
                ):
                    word = "queued"
                    logger.info("Session Crystal queued: the relay refused the write")
                else:
                    logger.warning("Failed to store Crystal: %s", e)
            except Exception as e:
                if is_interpreter_shutdown_error(e):
                    raise InterpreterShutdownError(str(e)) from e
                kind = _write_outcome_kind(e)
                if kind and _queue_crystal(client, crystal, fields, e, kind):
                    # #646/#650: kept for the drain (see _queue_crystal)
                    word = "unconfirmed" if kind == "maybe" else "queued"
                else:
                    if kind == "maybe":  # sent, and no queue to check it later
                        word = "unknown"
                    logger.warning("Failed to store Crystal: %s", e)
        done(word)
    except InterpreterShutdownError:
        done("deferred")
        logger.warning(
            "TotalReclaw: session Crystal deferred — interpreter shutdown race; "
            "next session will re-run extract on the drained messages."
        )
    except Exception as e:
        if is_interpreter_shutdown_error(e):
            done("deferred")
            logger.warning(
                "TotalReclaw: session Crystal deferred — interpreter shutdown race."
            )
        else:
            done("failed")
            logger.warning("Session Crystal generation failed: %s", e)
    finally:
        GROUPS_IN_WORK.reset(groups_token)
    return stored_fact_ids
