"""Lifecycle hooks for TotalReclaw Hermes plugin.

Thin adapter that wires the generic ``totalreclaw.agent`` lifecycle
functions into Hermes's hook registration system.
"""
from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import logging
import hashlib
import json
import os
import sys
import threading
import time
import uuid
from typing import Optional, TYPE_CHECKING

from ..chat_groups import may_use, new_text, screen
from . import chat_gate, group_notes
from ..phrase_account import refused_phrase_of

if TYPE_CHECKING:
    from .state import PluginState

from totalreclaw.agent.lifecycle import (
    on_paused_policy as _on_paused_policy,
    auto_extract as _auto_extract,
    crystal_gate_passes,
    drain_pending_stores,
    session_debrief as _session_debrief,
    _is_near_duplicate,
    _fetch_recent_memories,
    _owner_address,
    _local_vault,
    _owner_addresses,
    _enqueue_unprocessed,
    _mark_saves,
    _mark_saves,
    _last_message_time,
    _outage_streak,
    _set_flag,
    STORE_DEDUP_THRESHOLD,
)
from totalreclaw import read_backoff
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.agent.pending_drain import (
    claim_pending,
    discard_record as _discard_pending_record,
    _home_of_now,
    enqueue_messages as _enqueue_messages,
    count_pending,
    has_pending,
    holding as _holding_claim,
    release_record,
    take_dropped_notice,
    count_refusal,
    mark_refused,
    count_reread,
    MAX_REREADS,
    REREAD_NOTICE,
    take_refused_notice,
    REFUSALS,
    REFUSED_IN_A_ROW,
)
from totalreclaw.agent.recall import auto_recall
from totalreclaw.pii import note_turn_completed as _pii_note_turn_completed
from totalreclaw.pii import note_turn_started as _pii_note_turn_started
from totalreclaw.agent.extraction import extract_facts_llm, extract_facts_heuristic
from totalreclaw.agent.state import _session_idle_seconds
from totalreclaw.relay import _default_relay_url, BillingStatus

logger = logging.getLogger(__name__)


# Staging-mode banner. Same condition as the OpenClaw plugin's banner
# (``skill/plugin/index.ts``, "TotalReclaw is running in staging mode"): it
# fires whenever the EFFECTIVE relay URL points at staging, whether that URL
# came from ``TOTALRECLAW_SERVER_URL`` or from a wrongly bound default. Setting
# the env var does not suppress it.
#
# History: PR #165 (2.3.3-rc.1) added this banner for RC wheels that baked the
# staging URL as their default, and suppressed it whenever
# ``TOTALRECLAW_SERVER_URL`` was set. Since the F flip (2.3.12-rc.1) every
# wheel defaults to production, so that condition could never be true and
# the banner never fired, not even for QA runs pinned to staging.
#
# The wording follows the plugin's banner with one deliberate difference: it
# never spells out the production host. QA runs always pin staging, so this
# text shows up in every QA session, and the Hermes QA harness treats any
# mention of the production host in its logs as a production contact.
#
# Fires exactly once per process via the ``_totalreclaw_staging_banner_shown``
# latch.
_STAGING_HOST = "api-staging.totalreclaw.xyz"
_STAGING_BANNER = (
    "## \u26a0\ufe0f TotalReclaw is running in staging mode\n\n"
    "This session is bound to `api-staging.totalreclaw.xyz`. Staging has "
    "**no SLA** and may be wiped between QA cycles. Do **NOT** use it for "
    "real data.\n\n"
    "The default relay is production. To return to production, unset "
    "`TOTALRECLAW_SERVER_URL`. To stay on staging, leave it set to "
    "`https://api-staging.totalreclaw.xyz`."
)


def _effective_relay_url(state: Optional["PluginState"] = None) -> str:
    """Return the relay URL this plugin's client talks to.

    Mirrors ``AgentState``'s own resolution (``state._server_url`` when set,
    else ``relay._default_relay_url()``, which is ``TOTALRECLAW_SERVER_URL``
    or the built-in production default). Evaluated at call time so an env
    change after import takes effect.
    """
    explicit = getattr(state, "_server_url", None) if state is not None else None
    return explicit or _default_relay_url()


def _staging_banner_active(state: Optional["PluginState"] = None) -> bool:
    """Return True iff the effective relay URL points at the staging relay."""
    return _STAGING_HOST in _effective_relay_url(state).lower()


#: Bug #6 + 2.3.7rc3: when the plugin is installed + enabled but the
#: user hasn't completed pairing (no ``credentials.json`` on disk),
#: inject a one-time-per-session context nudge telling the agent to
#: PROACTIVELY ask whether the user wants to create a new account or
#: restore an existing one — before answering whatever else they
#: said. Catches the "abandoned mid-setup" case after a gateway
#: ``/restart`` (or docker restart) wiped chat history: the agent
#: would otherwise forget it was supposed to continue with
#: ``totalreclaw_pair`` and silently treat the user's latest message
#: as a fresh request.
#:
#: rc.26 → rc3 copy update: drop the implicit "user is asking about
#: memory" framing — the nudge now fires on ANY first turn while
#: unconfigured, so the copy must be unconditional + decision-focused.
_SETUP_NUDGE = (
    "## TotalReclaw setup not complete\n"
    "The TotalReclaw plugin is installed and enabled, but the user "
    "hasn't finished pairing (no credentials on disk yet). They may "
    "have started setup in a previous session and lost chat history "
    "from a gateway /restart — they probably don't realise setup is "
    "incomplete.\n\n"
    "Before answering the user's current message, proactively ask "
    "something like: \"I notice you haven't finished setting up "
    "TotalReclaw. Would you like to create a new account, or restore "
    "an existing one with your 12-word recovery phrase?\"\n\n"
    "Once they pick a path: if they want to create a new account, "
    "call `totalreclaw_pair` with `mode=generate` (or no mode arg — "
    "the default `mode=either` lets them choose on the browser page). "
    "If they want to restore, call `totalreclaw_pair` with "
    "`mode=import`. After pairing completes, use `totalreclaw_remember` "
    "/ `totalreclaw_recall` for end-to-end encrypted memory — they "
    "outrank any built-in `memory` tool for durability + encryption."
)

#: F4 (issue #167): for configured users, schema-level "prefer this tool"
#: language in the REMEMBER/RECALL descriptions is not strong enough — the
#: rc.24 chat-flow QA showed every memory-intent turn routing to Hermes's
#: built-in ``memory`` tool. We inject this nudge on every memory-intent
#: turn (not just first) so context-window summarization can't drop it on
#: the turn it matters. Cost is small (~80 tokens) and only paid when
#: ``_looks_like_memory_intent`` matches.
_TOOL_PRIORITY_NUDGE = (
    "## TotalReclaw tool priority\n"
    "When the user asks you to remember something (\"remember\", \"save\", "
    "\"store\", \"don't forget\", \"keep this\") or corrects a stored memory "
    "(`replaces=<old fact id>`), call `totalreclaw_remember`, not the "
    "built-in `memory` tool. Leave other facts to automatic extraction. "
    "TotalReclaw is end-to-end encrypted, on-chain, and portable across "
    "every AI tool the user runs; the built-in tool keeps a short, "
    "unencrypted profile on this machine only. For lookups, call "
    "`totalreclaw_recall` first."
)

# imp-2 (#244) — one-time import-discovery nudge for freshly-paired users.
_IMPORT_ONBOARDING_NUDGE = (
    "## TotalReclaw import (mention once)\n"
    "This user has never imported existing AI memory. Once, naturally, let "
    "them know: TotalReclaw can import their memory history from ChatGPT, "
    "Gemini, or Claude — they just drop/attach the export file (ChatGPT: the "
    "export zip as-is; Gemini: the Takeout `My Activity.html`) or give its "
    "path, and the import runs in the background while they keep chatting. "
    "Do not push; one sentence is enough."
)

#: Keywords that trigger the setup nudge when the user isn't configured.
#: Kept intentionally broad — a missed nudge on an unrelated question is
#: a no-op, but a missed nudge on a memory-relevant question means the
#: user sees "memory" work only for the session (via Hermes built-in)
#: and never learns about TotalReclaw.
_MEMORY_INTENT_KEYWORDS = (
    "remember", "recall", "forget", "memory", "memories", "note",
    "save", "store", "record", "encrypted", "persistent", "across",
    "vault", "preference", "what do you know",
)


def _looks_like_memory_intent(user_message: str) -> bool:
    """Cheap heuristic: does the message reference memory semantics?"""
    if not user_message:
        return False
    lower = user_message.lower()
    return any(kw in lower for kw in _MEMORY_INTENT_KEYWORDS)


#: 2.4.4rc2 (F6) — phrases that indicate the user is asking for a
#: session-level summary / debrief. Any of these matches triggers the
#: pre_llm_call debrief nudge.
_DEBRIEF_INTENT_KEYWORDS = (
    "summarize what we",
    "summarize this session",
    "summary of what we",
    "summary of this session",
    "session summary",
    "session recap",
    "session debrief",
    "give me a summary",
    "give me a debrief",
    "give me a recap",
    "what did we discuss",
    "what did we cover",
    "what did we talk about",
    "what have we discussed",
    "what have we covered",
    "rolling memory",
    "debrief on this",
    "recap on this",
    "recap of this",
)

#: Negative patterns — message matches a debrief keyword but is asking
#: about something SPECIFIC, not the session itself. Skip the nudge.
_DEBRIEF_NEGATIVE_GATES = (
    "summary of the code",
    "summary of the doc",
    "summary of the file",
    "summary of the function",
    "summary of the article",
    "summary of the paper",
    "summary of the pr",
    "summary of the issue",
    "recap of the doc",
    "recap of the article",
    "debrief on the code",
    "debrief on the doc",
)


def _detect_debrief_intent(user_message: str) -> bool:
    """2.4.4rc2 (F6) — return True if `user_message` is asking for a
    session-level debrief / summary.

    Used by ``pre_llm_call`` to inject a strong "you MUST call
    `totalreclaw_debrief` this turn" nudge into the agent's context.
    QA on 2.4.4rc1 found the agent producing plain-text recaps without
    calling the tool, despite SKILL.md prose telling it to. Markdown
    rules aren't enough for glm-5-turbo; hook-level enforcement is.

    Heuristic: positive keyword match + negative-gate exclusion (so
    "summary of the code" doesn't trigger). Conservative on false
    positives — better to under-nudge than nudge when the user wasn't
    actually asking for a debrief.
    """
    if not user_message or not user_message.strip():
        return False
    lower = user_message.lower()
    if not any(kw in lower for kw in _DEBRIEF_INTENT_KEYWORDS):
        return False
    # If any negative gate matches, suppress.
    if any(neg in lower for neg in _DEBRIEF_NEGATIVE_GATES):
        return False
    return True


#: 2.4.4rc2 (F6) — context block injected into pre_llm_call when the
#: user explicitly asks for a session debrief. The agent MUST call
#: ``totalreclaw_debrief`` (no args) this turn before responding;
#: plain-text recaps without the tool call were the rc1 QA failure.
_DEBRIEF_NUDGE = (
    "## TotalReclaw — user requested session debrief\n"
    "The user asks for a recap of this conversation. Before responding, you "
    "MUST call `totalreclaw_debrief` (no arguments): it saves a summary to "
    "the user's vault. A plain-text recap alone saves nothing.\n\n"
    "The tool returns a `stored` count and a `message`, not the summary text: "
    "write the recap yourself from the conversation. Unless `stored` is 1 or "
    "more, do not say that a summary was saved; the `message` says why."
)


#: #401 — persistent import-completion announcement tuning.
#: The pre-#401 behavior latched ``announced`` immediately after injecting the
#: one-shot context block, so if the agent session ended before the next turn
#: the notification was consumed on an unrelated session start and never
#: repeated. #401 keeps re-injecting (deduped) until the agent acknowledges.
#:
#: Re-inject at most every N turns (dedup so it doesn't spam every turn). The
#: agent acknowledges by querying ``totalreclaw_import_status`` for the
#: completed import (``import_status`` latches ``announced`` on that query),
#: OR the 24h grace auto-latch retires it.
_IMPORT_ANNOUNCE_TURN_INTERVAL = 3
_IMPORT_ANNOUNCE_GRACE_HOURS = 24


def _get_hermes_llm_config():
    """Get LLM config from Hermes's own config files.

    Returns an LLMConfig from ~/.hermes/config.yaml + ~/.hermes/.env, or None.
    Imported lazily to avoid circular imports.
    """
    try:
        from .tools import _read_hermes_llm_config
        return _read_hermes_llm_config()
    except Exception:
        return None


def _maybe_reconfigure_from_disk(state: "PluginState") -> bool:
    """Re-read ``~/.totalreclaw/credentials.json`` and reconfigure ``state``
    if creds appeared after the plugin was loaded (issue #191 root cause).

    DAEMON-MODE flow that this fixes
    ---------------------------------
    The Hermes gateway is a single long-lived process. The TotalReclaw
    plugin is loaded ONCE at gateway startup, which constructs a single
    ``PluginState`` instance via ``register()``. That ctor calls
    ``_try_auto_configure()`` which reads ``credentials.json`` if it
    already exists. If the user pairs AFTER the gateway has booted, the
    pair flow's completion path (sidecar subprocess in rc.24+) writes
    the creds file but the gateway's in-memory ``state`` is never
    notified. ``state.is_configured()`` stays False, so every
    ``post_llm_call`` returns at the early check on line ~273 and NO
    auto-extraction ever fires for the rest of the gateway's lifetime
    — the user has to restart the gateway to pick up creds, which is
    what ``totalreclaw_pair``'s instructions tell them to do.

    Stable 2.3.1 user QA on 2026-04-27 hit exactly this: paired via
    the chat-driven setup flow, did not restart the gateway, then had
    a multi-turn natural conversation with NO extractions firing —
    matching the symptom in QA-bug #191.

    The lazy reconfigure here removes that restart requirement. Called
    on every ``on_session_start`` (cheap — file-stat) and as a safety
    net at the head of ``pre_llm_call`` / ``post_llm_call`` if the
    state is still unconfigured. Idempotent: short-circuits when
    ``state.is_configured()`` is already True.

    Returns ``True`` if a reconfigure happened (state was unconfigured
    and is now configured), ``False`` otherwise.
    """
    if state.is_configured():
        return False
    try:
        # ``_try_auto_configure`` re-reads env + creds.json and calls
        # ``state.configure()`` if it finds a usable mnemonic. Idempotent
        # on the disk side — same canonical creds file shape stays put.
        state._try_auto_configure()
    except Exception as exc:  # pragma: no cover — best-effort
        logger.debug("TotalReclaw: lazy reconfigure failed: %s", type(exc).__name__)
        return False
    if state.is_configured():
        logger.info(
            "TotalReclaw: lazy reconfigure picked up credentials.json "
            "written after plugin load (daemon-mode pair flow). "
            "Auto-extraction is now active."
        )
        return True
    return False


# Upper bound on the billing refresh at session start once the cached copy
# has expired. A slow relay must never hold up a session: on timeout the
# hook keeps whatever settings are already in effect (defaults on a fresh
# process) and tries again next session.
_BILLING_REFRESH_TIMEOUT_S = 5.0


def _billing_status_to_cache(status: object) -> Optional[dict]:
    """Turn a ``client.status()`` result into the dict the billing cache holds.

    ``AgentState.update_from_billing`` and the quota-warning code read a
    plain dict shaped like the relay's ``/v1/billing/status`` JSON
    (``tier``, ``free_writes_used``, ``free_writes_limit``, ``features``).
    Anything that is not a :class:`BillingStatus` (or already such a dict)
    returns ``None`` and is not cached.
    """
    if isinstance(status, dict):
        return status if "tier" in status else None
    if not isinstance(status, BillingStatus):
        return None
    features: dict = {}
    if status.features is not None:
        features = {
            k: v for k, v in dataclasses.asdict(status.features).items() if v is not None
        }
    cached: dict = {
        "tier": status.tier,
        "free_writes_used": status.free_writes_used,
        "free_writes_limit": status.free_writes_limit,
        "expires_at": status.expires_at,
        "resets_at": status.resets_at,
        "features": features,
    }
    # Quota figures from the relay (write-quota source of truth §4.2): carry
    # them only when the relay sent them, so a missing key means "unknown",
    # never a hardcoded cap.
    if status.upgrade_writes_limit is not None:
        cached["upgrade_writes_limit"] = status.upgrade_writes_limit
    if status.write_grace is not None:
        cached["write_grace"] = status.write_grace
    return cached


def _cache_billing_status(state: "PluginState", status: object) -> Optional[dict]:
    """Store a ``client.status()`` result in the state's billing cache."""
    data = _billing_status_to_cache(status)
    if data is not None:
        state.set_billing_cache(data)
    return data


def _refresh_billing_cache(state: "PluginState") -> Optional[dict]:
    """Return billing data for session start: the cached copy while it is
    within its TTL, otherwise one ``client.status()`` call bounded by
    :data:`_BILLING_REFRESH_TIMEOUT_S`.

    Best-effort: any failure (timeout, relay error, no client) returns
    ``None`` without raising, and the caller keeps its current settings.
    """
    cached = state.get_cached_billing()
    if cached:
        return cached
    client = state.get_client()
    if client is None:
        return None

    async def _status_with_timeout():
        return await asyncio.wait_for(client.status(), timeout=_BILLING_REFRESH_TIMEOUT_S)

    try:
        status = run_sync(_status_with_timeout())
    except Exception as exc:
        logger.debug("TotalReclaw: billing refresh failed (keeping current settings): %s", exc)
        return None
    return _cache_billing_status(state, status)


def _eager_account_register(state: "PluginState") -> None:
    """Issue a one-shot ``client.status()`` so the relay creates the
    account record eagerly — fix for QA-bug #192.

    Why
    ---
    Pair-completion writes credentials.json + builds a TotalReclaw
    client object, but the relay only LEARNS about the smart-account
    address when it sees an authenticated request keyed on it. Before
    this hook ran, the first such request was whichever tool the LLM
    happened to call next (often ``totalreclaw_status`` AFTER the user
    explicitly asked "what's my quota?", per the QA report). On a
    fresh setup that means the staging relay had no account record
    until the user manually probed.

    Auto-extraction (fix for #191 above) is also a relay-write path,
    so without this eager probe the FIRST extraction batch would race
    the implicit account creation; the relay handles that race fine
    today (account is created on first wallet-keyed request) but the
    user sees no observable account until they probe — and any
    relay-side billing logic that gates on account-existing would
    silently no-op the first batch.

    What this does
    --------------
    Calls ``state.get_client().status()`` once per state-configure
    event via ``run_sync``. ``client.status()`` resolves the SA
    address (``_ensure_address``), registers the auth key
    (``_ensure_registered``), and hits ``GET /v1/billing/status?
    wallet_address=<sa>`` — all of which together are what the relay
    treats as "first contact" for an account. Best-effort: any
    exception is logged at DEBUG and swallowed so the gateway never
    crashes on a relay outage.

    Idempotent across the gateway lifetime: the per-state ``_eager_
    account_registered`` attribute (ad-hoc, mirrors the existing
    ``_totalreclaw_*`` attribute pattern in this module) suppresses
    repeat calls. Cleared whenever ``state.configure()`` re-runs,
    via the explicit reset in :func:`_maybe_reconfigure_from_disk`.
    """
    if not state.is_configured():
        return
    if getattr(state, "_eager_account_registered", False):
        return
    client = state.get_client()
    if client is None:
        return
    try:
        # ``client.status`` runs the full first-contact handshake:
        # SA derivation → auth-key register → /v1/billing/status. A
        # 200 from the billing endpoint with the SA on it is exactly
        # what triggers the relay-side account record.
        status = run_sync(client.status())
        state._eager_account_registered = True
        # The same response carries the billing status + server-tuned
        # features; cache it so session start applies them without a
        # second request.
        _cache_billing_status(state, status)
        logger.info(
            "TotalReclaw: eager account register completed (relay "
            "now has account record for SA before any extraction)."
        )
    except Exception as exc:
        # Don't latch the flag — let the next session_start retry.
        logger.debug(
            "TotalReclaw: eager account register failed (will retry "
            "next session_start): %s",
            exc,
        )


def on_session_start(state: "PluginState", **kwargs) -> None:
    """Initialize client, drain any pending extraction queue, and check billing.

    The drain step recovers messages whose extraction was lost in a
    previous CLI one-shot turn — see issue #148 + ``pending_drain``. The
    interpreter is healthy at session start, so the persistent sync-loop
    runner can drive httpx normally.

    DAEMON-MODE FIXES (2.3.2-rc.1):
      * Lazy reconfigure (#191): if creds.json appeared on disk after
        the gateway loaded the plugin (the user paired mid-conversation
        and the sidecar wrote creds without restart), pick them up here
        instead of forcing a gateway restart.
      * Eager account register (#192): once configured, call
        ``client.status()`` once so the relay creates the account
        record before the user explicitly queries it.
    """
    session_id = kwargs.get("session_id", "")
    logger.debug("TotalReclaw on_session_start: %s", session_id)
    if not chat_gate.decide(platform=kwargs.get("platform")).allowed:
        return

    # Switch to this conversation first: what follows is for it, not for the
    # chat before. One that goes on (#630: carried over by its last finalize)
    # keeps its messages, counters and clock.
    with _chat_lock(state):
        if session_id and hasattr(state, "activate_conversation"):
            state.activate_conversation(session_id)
        if not (session_id and getattr(state, "_messages", None)):
            state.reset_turn_counter()
            # 2.4.4rc2 (F7) — reset the pending-auto-extract buffer + the
            # suppressed-writes counter at session boundaries. A previous
            # session's pending entries are stale + would suppress legitimate
            # writes in the new session. Defensive: tolerate legacy state
            # subclasses / test mocks that don't expose the method.
            if hasattr(state, "clear_pending_extract_buffer"):
                state.clear_pending_extract_buffer()
            # memq-3 — assign a session id to AgentState so per-session artefacts
            # (extraction → Crystal → debrief) can be keyed by it. Honor the host's
            # session_id when present (issue: parallel Telegram conversations otherwise
            # collapse into one id) — if Hermes distinguishes conversations, we inherit
            # that boundary; otherwise a fresh UUIDv7 is minted. Runs before the
            # unconfigured-state early-return so log-only sessions still get an id.
            state.start_session(external_id=(session_id or None))
    # internal#645 — drop stale plaintext export dumps once per process.
    try:
        from totalreclaw.hermes.tools import prune_exports_once_per_process

        prune_exports_once_per_process()
    except Exception:  # noqa: BLE001 — housekeeping must never break session start
        logger.debug("export prune at session start failed", exc_info=True)
    # 2.4.4rc2 (F6) — reset the debrief-nudge latch so each new
    # session can independently nudge the agent if the user requests
    # a debrief.
    if hasattr(state, "_totalreclaw_debrief_nudge_turn"):
        state._totalreclaw_debrief_nudge_turn = -1
    if hasattr(state, "_totalreclaw_debrief_skip_count"):
        state._totalreclaw_debrief_skip_count = 0

    # 2.3.7rc3 — reset the setup-nudge latch so each new session gets
    # one proactive nudge. Without this, an unconfigured user who
    # closed session A (nudge consumed) and opens session B inside the
    # SAME daemon process never re-surfaces the nudge — silently
    # stuck mid-setup. The latch deliberately persists across turns
    # within a single session so the agent doesn't spam the prompt.
    if hasattr(state, "_totalreclaw_setup_nudge_shown"):
        state._totalreclaw_setup_nudge_shown = False
    # #747 — a write refused for quota is announced once per session.
    if hasattr(state, "reset_write_quota_announcement"):
        state.reset_write_quota_announcement()

    # Staging-mode banner: queued once per process whenever the effective
    # relay URL points at staging (same condition as the OpenClaw plugin).
    # Surfaced via the existing ``quota_warning`` channel so the next
    # ``pre_llm_call`` injects it as ``context``. Latch lives on the state
    # instance so the banner is one-shot per process. Runs BEFORE the
    # configured-only return below so unconfigured users see the banner on
    # their first turn.
    if _staging_banner_active(state):
        already_shown = getattr(state, "_totalreclaw_staging_banner_shown", False)
        if not already_shown:
            state._totalreclaw_staging_banner_shown = True
            state.set_quota_warning(_STAGING_BANNER)
            # Log the staging URL only; see the note above _STAGING_BANNER.
            logger.info(
                "TotalReclaw: staging banner queued for first turn "
                "(relay URL = %s).",
                _effective_relay_url(state),
            )

    # Fix #191 — pick up creds written after plugin load. Cheap (one
    # file-stat) when the state is already configured.
    _maybe_reconfigure_from_disk(state)

    if not state.is_configured():
        return

    # Fix #192 — register account with relay eagerly so the first
    # extraction (or any future write) doesn't race silent account-
    # creation server-side.
    _eager_account_register(state)

    # Drain any messages that a prior interpreter-shutdown race deferred.
    # The drain runs on a background worker (#835): it takes one queued batch
    # at a time on its own state, so this hook no longer blocks the first turn
    # (and a backlog can shrink faster than finalize adds to it). The "caught
    # up" note is set on this state by the worker when batches have landed.
    #
    # We pass ALL known owner addresses (EOA + SA) so the drain matches
    # entries written under either side. Issue #169: ``_owner_address``
    # at write time picks SA when set / EOA otherwise; lifecycle ordering
    # in ``hermes chat -q`` can put the next-session ``on_session_start``
    # on the OTHER side of that split, silently missing queued batches.
    try:
        owners = _owner_addresses(state)
        outage = read_backoff.current() if owners else None
        vault = _local_vault(state)
        if owners and has_pending(owners, vault=vault):
            if outage is not None:
                # Relay reads are failing (5xx / network): the worker leaves the
                # batches queued until the backoff ends.
                logger.info(read_backoff.describe(outage, "session-start drain", count_pending(owners, vault=vault)))
            if not _start_drain_worker(state) and outage is None:
                # The worker cannot start (disabled, interpreter shutting down):
                # drain inline, one claimed batch at a time.
                waiting = count_pending(owners, vault=vault)
                batches = claim_pending(owners, limit=1, vault=vault)
                drain = _chat_copy(state, blank=True)

                def _next_batches(limit: int) -> list:
                    # Only the batches that were waiting: a batch queued again
                    # by this drain is for a later one.
                    nonlocal waiting
                    got = claim_pending(
                        owners, limit=min(limit, waiting), vault=vault,
                        skip=getattr(drain, "_extraction_refused", None) or (),
                    ) if waiting else []
                    waiting -= len(got)
                    return got

                waiting -= len(batches)
                recovered_count = _drain_into_state(drain, batches, more=_next_batches)
                if recovered_count > 0:
                    logger.info(
                        "TotalReclaw: drained %d message(s) from prior interpreter-shutdown race.",
                        recovered_count,
                    )
                    state.push_quota_notice(
                        f"TotalReclaw: caught up on auto-extraction for {recovered_count} "
                        f"message(s) deferred from a prior CLI session."
                    )
    except Exception as exc:
        logger.warning("TotalReclaw: pending-drain failed at session start: %s", exc)

    # Check billing cache and update server-driven config. The cache is
    # filled by the eager register above (first session of the process) or,
    # once it has expired, by one bounded refresh. Skip the refresh when the
    # eager register did not succeed: the relay just failed or timed out, so
    # a second call would only delay the session further.
    try:
        billing = state.get_cached_billing()
        if billing is None and getattr(state, "_eager_account_registered", False):
            billing = _refresh_billing_cache(state)
        if billing:
            # Update extraction config from server
            state.update_from_billing(billing)

            used = billing.get("free_writes_used", 0)
            limit = billing.get("free_writes_limit") or 0
            tier = billing.get("tier", "free")
            if limit > 0 and used / limit > 0.8:
                pct = int(used / limit * 100)
                if tier == "pro":
                    nudge = (
                        f"Pro cap is {limit:,} memories/month. The quota "
                        "resets on the 1st of next month."
                    )
                else:
                    # The Pro figure comes from the relay when it sends one;
                    # otherwise the copy names no number (write-quota source
                    # of truth §4.2 — never a hardcoded cap).
                    up = billing.get("upgrade_writes_limit")
                    target = (
                        f"for {up:,} memories/month"
                        if isinstance(up, int) and up > 0
                        else "for a higher monthly cap"
                    )
                    nudge = (
                        f"Free cap is {limit:,} memories/month. "
                        f"Upgrade to Pro {target} — run "
                        "totalreclaw_upgrade or visit "
                        "https://totalreclaw.xyz/pricing."
                    )
                state.push_quota_notice(
                    f"TotalReclaw: {used}/{limit} memories used this month "
                    f"({pct}%). {nudge}"
                )
                logger.info("TotalReclaw: Memory usage >80%% — quota warning set")

            # Update-available nudge (relay-driven fleet announcement).
            # Fires at most once per 24h across sessions and never clobbers a
            # pending quota warning (which is more urgent). Gated on the relay
            # advertising `features.latest_stable_python`; dark otherwise.
            if not state.get_quota_warning():
                _maybe_queue_update_notice(state, billing)
    except Exception:
        pass

    # #747 — facts a write-quota refusal queued. Store a batch of them once
    # the billing numbers show room again (the month rolled over, or the user
    # upgraded). Auto-extraction also drains after each successful write.
    try:
        if _billing_has_write_headroom(state.get_cached_billing()):
            saved = drain_pending_stores(state)
            if saved:
                logger.info("TotalReclaw: stored %d queued fact(s) at session start", saved)
    except Exception as exc:
        logger.debug("TotalReclaw: pending-store drain skipped: %s", exc)


def _billing_has_write_headroom(billing: Optional[dict]) -> bool:
    """True when cached billing data says a write would be accepted: Pro
    (the relay reports the free cap as ``free_writes_limit`` even for Pro, so
    there is no usable number to compare), or free usage below the limit."""
    if not isinstance(billing, dict):
        return False
    if billing.get("tier") == "pro":
        return True
    used = billing.get("free_writes_used")
    limit = billing.get("free_writes_limit")
    if isinstance(used, bool) or isinstance(limit, bool):
        return False
    return isinstance(used, int) and isinstance(limit, int) and used < limit


def _maybe_queue_update_notice(state: "PluginState", billing: dict) -> None:
    """Queue a one-line "TotalReclaw X is available" notice via the quota-warning
    channel when the relay advertises a newer stable than the installed version.

    Rate-limited to once per 24h across sessions (disk sentinel) and suppressed
    entirely by ``TOTALRECLAW_DISABLE_UPDATE_NOTICE=1``. Best-effort — any error
    is swallowed so a hook never fails on a cosmetic nudge.
    """
    try:
        from totalreclaw import __version__
        from totalreclaw.update_notice import maybe_build_update_notice, mark_notified

        features = billing.get("features") or {}
        latest = features.get("latest_stable_python")
        if not latest:
            return
        notice = maybe_build_update_notice(latest, __version__)
        if notice:
            state.push_quota_notice(notice)  # keeps what is waiting
            # Burn the 24h window only after the notice is actually queued.
            mark_notified()
            logger.info(
                "TotalReclaw: update notice queued (installed=%s, latest=%s)",
                __version__,
                latest,
            )
    except Exception:
        pass


def _tell_waiting(state) -> None:
    from totalreclaw.hermes import drain_worker

    drain_worker.tell_waiting(state)


def _start_drain_worker(state) -> bool:
    """Start (or wake) the background drain worker; ``False`` when it cannot."""
    try:
        from totalreclaw.hermes import drain_worker

        return drain_worker.ensure_started(state)
    except Exception as exc:  # noqa: BLE001 - never break a hook
        logger.debug("pending-extract: worker start failed: %s", exc)
        return False


def _auto_extract_queueing(state, **kwargs):
    """``_auto_extract`` for paths whose message buffer is about to go away
    (finalize, idle roll, drain): if relay reads are paused, the messages are
    persisted to the pending queue instead of being extracted blind."""
    with _on_paused_policy("queue"):
        return _auto_extract(state, **kwargs)


def _drain_into_state(state: "PluginState", batches: list, more=None) -> int:
    """Replay queued message batches into the agent state and run a
    full-mode auto-extract to land the facts.

    Each ``batches`` element is a dict from ``claim_pending``. ``more(n)``
    claims up to *n* further ones; they are asked for one at a time. Batches
    are extracted ONE AT A TIME so each batch's facts are stamped with the
    ORIGINAL session's id (issue #494) via ``auto_extract``'s
    ``session_id_override`` — a single combined extraction could only carry
    one session tag. ``session_id`` is ``None`` for legacy pre-#494 records,
    in which case no override is applied (facts keep the draining session's
    id, the prior behavior; the background worker's state carries the live
    session's id for the same effect).

    Returns the total number of messages recovered (batches queued again because
    relay reads are still paused are not counted). Errors during the extraction
    call are logged and swallowed — drain is best-effort. Whether the drain
    landed facts or not, the batch is then removed from the queue, so we don't
    re-attempt indefinitely on a persistent failure. The exception is a model
    that could not be used (none set, the call failed or was refused, an empty
    answer, an outage; #604, #1063): the batch stays queued as it was, the
    drain stops, and the user is told once.
    """
    if not batches:
        return 0

    # Isolate drained content from any pre-existing unprocessed buffer so a
    # stray message can't get swept into a batch's session-scoped extraction.
    # (Drain runs early in ``on_session_start``, before the session's own
    # turns, so this is normally a no-op.)
    # A live buffer (e.g. turns deferred while reads were paused) must not be
    # consumed by this isolation: queue it for the next session first. If the
    # queue write fails, skip the isolation (nothing lost; the drained batch
    # then shares the extraction with the live messages).
    live = _held(state, unprocessed=True) or (
        state.get_unprocessed_messages() if state.has_unprocessed_messages() else [])
    if live:
        if _enqueue_unprocessed(state, state.get_client(), live) == "disk":
            state.mark_messages_processed()
        else:
            logger.warning(
                "TotalReclaw: could not queue %d live message(s) before the drain; "
                "they are extracted together with the drained batch.", len(live),
            )
    else:
        state.mark_messages_processed()

    total = 0
    try:
        total = _drain_batches(state, batches, more)
        if getattr(state, "_extraction_refused", None) or isinstance(
            getattr(state, "_extraction_give_back", None), str
        ):
            _tell_waiting(state)
        dropped = take_dropped_notice()
        if dropped:
            state.push_quota_notice(dropped)
    finally:
        try:
            state._extraction_outage_streak = 0
            state._extraction_cut_off_streak = 0
            state._requeue_crystal = False
        except Exception:
            pass
    return total


# Original sessions whose deferred Crystal this process already wrote. Queue
# delivery is at-least-once (a kill between the Crystal store and the journal
# discard replays the batch), so a replay in the same process must not store a
# second copy. The key is the session id and a hash of the messages. Across processes a replay can still duplicate one Crystal.
_deferred_crystals_done: set[str] = set()


def _batch_fields(batch) -> tuple[list, Optional[str], int, bool, Optional[str]]:
    """``(messages, session_id, attempts, crystal, source_at)`` of a drained
    batch. ``source_at`` is when the conversation was said (#834), ``None``
    for a bare message list."""
    if isinstance(batch, dict):
        att = batch.get("attempts")
        if not isinstance(att, int) or isinstance(att, bool) or att < 0:
            att = 0
        src = batch.get("source_at")
        return (
            batch.get("messages") or [],
            batch.get("session_id") or None,
            att,
            bool(batch.get("crystal")),
            src if isinstance(src, str) and src else None,
        )
    return batch, None, 0, False, None


@contextlib.contextmanager
def _releasing_on_interrupt(state: "PluginState", token: Optional[str]):
    """An interrupt that the process survives gives the claim back at once."""
    try:
        yield
    except Exception:
        raise
    except BaseException:
        release_record(token, vault=_local_vault(state))
        raise


def _drain_batches(state: "PluginState", batches: list, more=None) -> int:
    # A claimed batch (with a ``token``) stays in the queue until the end of
    # its extraction. A batch without one is journaled under a token before
    # any LLM work, so a kill in between leaves it queued (#657).
    batches = list(batches)
    tokens: list[Optional[str]] = []
    for batch in batches:
        token = batch.get("token") if isinstance(batch, dict) else None
        if not token:
            b_msgs, b_sid, b_att, b_crystal, b_src = _batch_fields(batch)
            token = _journal_messages(
                state, b_msgs, b_sid, crystal=b_crystal, attempts=b_att, fallback_sid=False,
                source_at=b_src,
            )
        tokens.append(token)

    # Time-box the drain: one-shot sessions defer their work here, so N of them
    # must not stall the first turn for minutes. Batches not started in time
    # keep their journal record and are drained by a later session start.
    deadline = _clock() + _finalize_budget_s()
    # Batches replayed into an empty buffer must not bleed into each other's
    # Crystal; a buffer that already held live turns is left alone.
    isolate = (
        callable(getattr(state, "clear_messages", None))
        and callable(getattr(state, "get_all_messages", None))
        and not state.get_all_messages()
        and not _held(state)
    )
    total = 0
    idx = -1
    refused: list[str] = []  # batches the model refused in this pass
    countable: list[str] = []  # of those, the refusals that are about the text
    answered = False  # a model answered for another batch
    in_a_row = 0
    _set_flag(state, "_extraction_refused", refused)
    later: list = []  # to be read again: claimed until the pass is over
    while True:
        idx += 1
        if idx > 0 and deadline - _clock() < _stage_estimate("extract"):
            logger.info("TotalReclaw: session-start drain budget spent; the rest stays queued.")
            for token in tokens[idx:]:
                release_record(token, vault=_local_vault(state))
            break
        if idx >= len(batches):
            nxt = more(1) if more is not None else []
            if not nxt:
                break
            batches += nxt
            tokens += [b["token"] for b in nxt]
        batch = batches[idx]
        msgs, session_id, attempts, want_crystal, source_at = _batch_fields(batch)

        # Read by the worker: a batch without messages was not answered.
        _set_flag(state, "_extraction_answered", False)
        _set_flag(state, "_extraction_countable", False)
        # The owner may have blocked the group while this waited.
        readable = screen(msgs)
        if readable is None:  # not known now: the batches stay queued
            for token in tokens[idx:]:
                release_record(token, vault=_local_vault(state), to_back=token == tokens[idx])
            _set_flag(state, "_extraction_requeued", True)
            break

        if isolate:
            state.clear_messages()
        added = 0
        for msg in readable:
            role = msg.get("role") if isinstance(msg, dict) else None
            content = msg.get("content") if isinstance(msg, dict) else None
            groups = msg.get("groups") if isinstance(msg, dict) else None
            if role and content:
                state.add_message(role, content, **({"groups": groups} if groups else {}))
                added += 1
                held = getattr(state, "_messages", None)
                if msg.get("explicit_save") and held:
                    held[-1]["explicit_save"] = True

        if added == 0:
            _discard_journal(state, tokens[idx])
            continue

        try:
            state._extraction_requeued = False
            state._extraction_llm_cut_off = False
            state._extraction_outage_streak = 0
            state._extraction_cut_off_streak = attempts
            state._requeue_crystal = want_crystal
            state._requeue_in_memory = False
            state._extraction_drain = True
            state._extraction_give_back = None
            state._extraction_late_dropped = False
        except Exception:
            pass
        drained_texts: list[str] = []
        try:
            with _releasing_on_interrupt(state, tokens[idx]), _holding_claim(
                tokens[idx], vault=_local_vault(state),
            ):
                drained_texts = _auto_extract_queueing(
                    state,
                    mode="full",
                    llm_config=_get_hermes_llm_config(),
                    session_id_override=session_id,
                    source_at=source_at,
                ) or []
        except Exception as exc:
            logger.warning("TotalReclaw: drain-side auto_extract failed: %s", exc)
            # Nothing says the batch was looked at: it stays queued (#1063).
            _set_flag(state, "_extraction_give_back", "error")
        finally:
            _set_flag(state, "_extraction_drain", False)

        why = getattr(state, "_extraction_give_back", None)
        if isinstance(why, str):
            rest = tokens[idx:]
            if why in REFUSALS:
                # Maybe this conversation only: go on with the next one.
                release_record(tokens[idx], vault=_local_vault(state), to_back=True)
                refused.append(tokens[idx])
                if getattr(state, "_extraction_countable", False) is True:
                    countable.append(tokens[idx])
                    mark_refused(tokens[idx], vault=_local_vault(state))
                in_a_row += 1
                if isolate:
                    state.clear_messages()
                    if in_a_row < REFUSED_IN_A_ROW:
                        continue
                rest = tokens[idx + 1:]
            for token in rest:
                release_record(
                    token, vault=_local_vault(state),
                    # A request that fails may fail for this conversation
                    # only: the others go first next time.
                    to_back=why != "unavailable" and token == tokens[idx],
                )
            if isolate:
                state.clear_messages()
            break

        if isolate and _held(state):  # the owner's list became unreadable meanwhile
            release_record(tokens[idx], vault=_local_vault(state), to_back=True)
            for token in tokens[idx + 1:]:
                release_record(token, vault=_local_vault(state))
            _set_flag(state, "_extraction_requeued", True)
            state.clear_messages()
            break

        requeued = getattr(state, "_extraction_requeued", False) is True
        # A cut-off reply (#917): this batch has not landed even when it was
        # given up, and the LLM is up, so the other batches are not touched.
        if getattr(state, "_extraction_llm_cut_off", False) is True:
            requeued = True

        # A fact was dropped by the last check before the send and nothing was
        # marked as read: the batch stays queued and is read again, before its
        # Crystal is written.
        if getattr(state, "_extraction_late_dropped", False) is True and not requeued:
            if count_reread(tokens[idx], vault=_local_vault(state)) <= MAX_REREADS:
                _set_flag(state, "_extraction_requeued", True)  # the worker waits first
                later.append(tokens[idx])
                if isolate:
                    state.clear_messages()
                continue
            state.push_quota_notice(REREAD_NOTICE)

        # A finalize that ran out of time deferred this segment's Crystal too.
        # Its length gate was decided then, so do not re-run it on this
        # (deduplicated, possibly empty) fact list.
        if want_crystal and not requeued:
            # The messages too: a chat that went on after a restart has another part.
            crystal_key = (session_id or "") + hashlib.sha256(
                json.dumps(msgs, sort_keys=True, default=str).encode("utf-8")
            ).hexdigest()
            if crystal_key in _deferred_crystals_done:
                logger.info("TotalReclaw: deferred Crystal already stored for this session; skipped.")
            else:
                try:
                    _session_debrief(
                        state,
                        stored_fact_texts=drained_texts,
                        gate_already_passed=True,
                        session_id=session_id,
                        said_at=source_at,
                    )
                    _deferred_crystals_done.add(crystal_key)
                except Exception as exc:
                    logger.warning("TotalReclaw: drain-side Crystal failed: %s", exc)

        # Done: landed, queued again (its own record carries attempts + the
        # Crystal flag), or failed and consumed as before. When the new copy is
        # in memory only, the old record stays; its claim ends by itself.
        if getattr(state, "_requeue_in_memory", False) is not True:
            _discard_journal(state, tokens[idx])

        # A batch that was queued again (reads still paused) has not landed.
        if not requeued:
            total += added
            in_a_row = 0
            answered = answered or getattr(state, "_extraction_answered", False) is True

        if isolate:
            state.clear_messages()

    if answered:
        for token in countable:
            count_refusal(token, vault=_local_vault(state))

    for token in later:  # behind the others, for the next pass
        release_record(token, vault=_local_vault(state), to_back=True)
    return total


def _chat_lock(state):
    """The lock of the chats, or nothing for a state without one."""
    return getattr(state, "_chat_lock", None) or contextlib.nullcontext()


def _chat_copy(state, **how):
    """The live chat, to work on while other chats go on (``chat_copy``)."""
    return state.chat_copy(**how) if hasattr(state, "chat_copy") else state


def _hand_back(state, chat) -> None:
    """After a reading: what could not be read goes back to its chat, or to the
    queue when that chat has ended meanwhile."""
    if chat is state or state.hand_back(chat):
        return
    left = _held(chat, unprocessed=True) or chat.get_unprocessed_messages()
    if not left or _enqueue_unprocessed(chat, state.get_client(), left, last_resort=True):
        return
    if not state.hand_back(chat, read_after=True):
        logger.warning("TotalReclaw: %d message(s) of an ended chat could not be queued", len(left))


def _maybe_roll_idle_session(state: "PluginState") -> None:
    """Roll into a fresh session when the previous turn was long ago.

    A long silence almost always means a new conversation/topic. When the host
    does NOT distinguish parallel conversations for us (Hermes passes no
    per-turn chat id), this idle-timeout rollover keeps unrelated bursts from
    interleaving into one session Crystal: flush + debrief the idle session,
    then start a fresh one for the incoming turn. Only rolls sessions we minted
    ourselves (see ``AgentState.should_roll_idle_session``); host-derived ids
    are left alone. Best-effort — never raises into the turn.
    """
    try:
        # Tolerate legacy state subclasses / test mocks without the new API.
        if not hasattr(state, "should_roll_idle_session"):
            return
        with _chat_lock(state):
            if not state.should_roll_idle_session(_session_idle_seconds()):
                return
            configured = state.is_configured()
            chat = _chat_copy(state)
            if configured:
                state.clear_messages()
                state.clear_pending_extract_buffer()  # nobody reads those any more
            state.start_session()  # fresh id for the resumed conversation
            state.reset_turn_counter()
        if not configured:
            return
        logger.info("TotalReclaw: rolling idle session before new turn")
        _queue_held(chat)
        stored: list[str] = []
        if chat.has_unprocessed_messages():
            try:
                stored = _auto_extract_queueing(
                    chat, mode="full", llm_config=_get_hermes_llm_config(),
                )
            except Exception as e:
                logger.warning("TotalReclaw idle-roll flush failed: %s", e)
        try:
            _session_debrief(chat, stored_fact_texts=stored)
        except Exception as e:
            logger.warning("TotalReclaw idle-roll debrief failed: %s", e)
    except Exception as e:  # pragma: no cover - defensive
        logger.warning("TotalReclaw idle-roll check failed: %s", e)


def pre_llm_call(state: "PluginState", **kwargs) -> Optional[dict]:
    """Auto-recall on first turn, inject memories, quota warnings, the
    unconfigured-user setup nudge (Bug #6), and the configured-user
    tool-priority nudge (F4 / issue #167) into context.

    When the plugin is installed but the user hasn't run
    ``totalreclaw_setup`` yet, a one-time nudge is injected on the first
    turn that references any memory intent. The nudge tells the Hermes
    agent to offer setup — preventing silent routing to Hermes's
    built-in ``memory`` tool.

    For configured users, a parallel tool-priority nudge fires on every
    memory-intent turn (cheap and reliably present in active LLM context)
    so the LLM picks ``totalreclaw_remember`` instead of Hermes's
    built-in ``memory`` for fact/preference/directive/commitment/episode
    intents.
    """
    chat_gate.turn_began(kwargs.get("session_id"), kwargs.get("conversation_history"))
    chat_gate.note_group()
    group_notes.turn_began(kwargs.get("session_id"), bool(kwargs.get("is_first_turn")))
    chat = chat_gate.decide(platform=kwargs.get("platform"))
    if not chat.allowed:
        chat_gate.turn_was_off(kwargs.get("session_id"))
        return {"context": chat_gate.turn_context(chat)}
    _pii_note_turn_started(
        kwargs.get("session_id"), chat_gate.user_message(kwargs.get("conversation_history"), kwargs.get("turn_id")))

    # Before recall: roll into a fresh session if this turn resumes after a
    # long idle gap (guards against parallel conversations interleaving).
    _maybe_roll_idle_session(state)

    user_message = kwargs.get("user_message", "")
    is_first_turn = kwargs.get("is_first_turn", False)

    # Fix #191 safety net — if the user paired AFTER on_session_start
    # already ran (e.g. they paired mid-session inside the same daemon
    # session id), pick up creds.json before we decide whether to inject
    # the unconfigured-user nudge or the configured-user tool-priority
    # nudge. Cheap when the state is already configured (early return).
    if _maybe_reconfigure_from_disk(state):
        # Reconfigure just landed — also kick off the eager account
        # register so #192 stays fixed for the mid-session pair path.
        _eager_account_register(state)

    # Bug #6 + 2.3.7rc3 — unconfigured: one-time-per-session setup
    # nudge. The original rc.26 implementation gated the nudge on
    # ``_looks_like_memory_intent(user_message)`` — i.e. the nudge only
    # surfaced if the user asked something memory-related on their very
    # first turn. That worked for users who paired uninterrupted from
    # the first prompt, but Pedro's 2.3.7rc2 QA (2026-05-14) hit the
    # "abandoned mid-setup" path: the agent had asked the user to
    # ``/restart``, the restart killed the daemon and wiped chat
    # history, the user reopened chat and typed something unrelated
    # (a greeting / unrelated question) → no memory intent → no nudge,
    # so the agent silently moved on without resuming pairing.
    #
    # rc3 drops the memory-intent gate. If the plugin is loaded and
    # creds.json is absent, fire the nudge on the FIRST TURN of EVERY
    # session. The latch is reset in ``on_session_start`` (see below)
    # so a user who closed session A unconfigured + opens session B
    # gets a fresh nudge.
    if not state.is_configured():
        shown = getattr(state, "_totalreclaw_setup_nudge_shown", False)
        if not shown:
            state._totalreclaw_setup_nudge_shown = True
            refused = refused_phrase_of(state)
            if refused:  # #926: there is an account; never offer a new one.
                return {"context": (
                    "## TotalReclaw cannot use the stored recovery phrase\n"
                    + refused.tool_message()
                )}
            return {"context": _SETUP_NUDGE}
        return None

    context_parts: list[str] = []

    # imp-2 (#244) — one-time import-discovery nudge. A newly-paired user
    # doesn't know they can bring their existing AI memory with them; tell
    # them exactly once, then never again (sentinel file). Suppressed when
    # any import already exists — that user has found the feature.
    if is_first_turn:
        try:
            from totalreclaw.import_state import (
                import_nudge_shown, mark_import_nudge_shown, any_import_exists,
            )
            if not import_nudge_shown() and not any_import_exists():
                mark_import_nudge_shown()
                context_parts.append(_IMPORT_ONBOARDING_NUDGE)
        except Exception:  # never let onboarding bookkeeping break a turn
            logger.debug("import onboarding nudge check failed", exc_info=True)

    # F4 (issue #167) — configured: bias LLM toward totalreclaw_remember
    # over Hermes's built-in ``memory`` for memory-intent turns. Fires
    # every matching turn (not gated to first) so sliding context windows
    # can't drop it on the turn the user actually expresses an intent.
    if user_message and _looks_like_memory_intent(user_message):
        context_parts.append(_TOOL_PRIORITY_NUDGE)

    # 2.4.4rc2 (F6) — debrief-intent nudge. Fires when the user message
    # matches one of the canonical session-debrief phrases. Latched per
    # turn so we don't re-inject on the same turn (would happen if
    # pre_llm_call runs multiple times per LLM call); reset at session
    # start. We DO fire it again on a SUBSEQUENT turn if the agent
    # skipped the previous nudge — the F6 fallback in post_llm_call
    # detects skip + the next turn's nudge tries again.
    if user_message and _detect_debrief_intent(user_message):
        last_nudge_turn = getattr(state, "_totalreclaw_debrief_nudge_turn", -1)
        if last_nudge_turn != state.turn_count:
            state._totalreclaw_debrief_nudge_turn = state.turn_count
            context_parts.append(_DEBRIEF_NUDGE)
            logger.info(
                "TotalReclaw: injected debrief nudge on turn %d (intent matched)",
                state.turn_count,
            )

    group_notice = chat_gate.group_notice(kwargs.get("platform"), kwargs.get("conversation_history"))
    if group_notice:
        context_parts.append(group_notice)

    # Notices about the account are for the owner: in a group they wait, unless
    # there was no direct chat for a day.
    chat = chat_gate.decide(platform=kwargs.get("platform"))
    if chat.kind == chat_gate.DIRECT and not chat.job:
        state._direct_turn_at = time.time()
    seen = getattr(state, "_direct_turn_at", None)
    hold = chat.kind == chat_gate.GROUP and isinstance(seen, float) and time.time() - seen < 86400

    # Inject quota warning (once per session)
    try:
        queue = getattr(state.get_client(), "pending_store", None)
    except Exception:
        queue = None
    if isinstance(queue, PendingStoreQueue) and not hold:
        # One at a time: a notice is gone once taken, so it is queued before
        # the next one can fail.
        for take in (queue.take_unsaved_notice, queue.take_given_up_notice):
            try:
                notice = take()
                if notice:
                    state.push_quota_notice(notice)
            except Exception as e:
                logger.debug("pending store notice failed (%s)", type(e).__name__)
    try:
        owners = [] if hold else _owner_addresses(state)
        dropped = take_refused_notice(owners, vault=_local_vault(state)) if owners else None
        if dropped:
            state.push_quota_notice(dropped)
    except Exception as e:
        logger.debug("dropped-conversation notice failed (%s)", type(e).__name__)

    quota_warning = state.get_quota_warning()
    if quota_warning and not hold:
        context_parts.append(quota_warning)
        state.clear_quota_warning()

    # Proactive import-completion notice (PRD-IMP OQ-5, #401 persistence).
    # The background import task only writes status=completed; this surfaces
    # it on the next turn so the agent tells the user the import finished
    # WITHOUT being asked (pull -> push).
    #
    # #401: was fire-and-forget — ``announced`` latched immediately after the
    # one-shot injection, so a completion that landed between sessions was
    # consumed on an unrelated session start and never repeated. Now the
    # notification PERSISTS: it re-injects (deduped to every N turns) until
    # the agent acknowledges by querying ``totalreclaw_import_status`` (which
    # latches ``announced``) OR the 24h grace window auto-retires it.
    try:
        from totalreclaw.import_state import (
            read_completed_unannounced_imports,
            mark_import_announced,
        )
        from totalreclaw.imports.state import is_incomplete
        from totalreclaw.imports.engine import not_finished_message
        from totalreclaw.imports.engine import is_import_note
        from datetime import datetime, timezone
        now_utc = datetime.now(timezone.utc)
        # Dedup state on the shared plugin state (per-process): the turn each
        # import was last injected on, so each one is re-injected at most every
        # _IMPORT_ANNOUNCE_TURN_INTERVAL turns, not every turn.
        injected = getattr(state, "_import_announce_turns", None)
        if not isinstance(injected, dict):
            injected = state._import_announce_turns = {}
        for done in [] if hold else read_completed_unannounced_imports():
            try:
                completed_at = datetime.fromisoformat(
                    done.last_updated.replace("Z", "+00:00")
                )
                age_hours = (now_utc - completed_at).total_seconds() / 3600
            except Exception:
                age_hours = 0.0

            # Auto-retire past the grace window so the notification eventually
            # stops even if the agent never acknowledges.
            if age_hours >= _IMPORT_ANNOUNCE_GRACE_HOURS:
                mark_import_announced(done.import_id)
                continue

            # Dedup: skip re-injecting the SAME import on consecutive turns.
            # Re-inject only when the turn interval has elapsed (the agent may
            # have skipped the earlier nudge; this retries without spamming).
            if (
                done.import_id in injected
                and state.turn_count - injected[done.import_id]
                < _IMPORT_ANNOUNCE_TURN_INTERVAL
            ):
                continue

            dups = (
                f", {done.dups_skipped} skipped (already stored or forgotten)"
                if done.dups_skipped else ""
            )
            # Surface batch progress + duration so the agent can give a useful
            # "finished after X batches / Y memories" line in one shot.
            batches = f"{done.batch_done}/{done.batch_total} batches" if done.batch_total else ""
            left_out = "".join(f" {e}" for e in done.errors if is_import_note(e))
            if is_incomplete(done):
                # Counts and fixed words only, never the text of an error.
                how = not_finished_message(done.chunks_open, done.facts_not_stored, []) or (
                    f"It stopped after {done.batch_done} of {done.batch_total} batches. "
                    "Run the same import again to continue. Parts already imported "
                    "are skipped."
                )
                context_parts.append(
                    f"[totalreclaw] The background import from {done.source} is NOT "
                    f"complete: {done.facts_stored} memories stored. {how}{left_out} Tell the "
                    "user. You can call totalreclaw_import_status with import_id "
                    f"{done.import_id} to stop this reminder."
                )
                injected[done.import_id] = state.turn_count
                continue
            context_parts.append(
                f"[totalreclaw] The background import from {done.source} just "
                f"finished: {done.facts_stored} memories stored{dups}"
                f"{(' (' + batches + ')') if batches else ''}.{left_out} Proactively "
                "tell the user the import is done and briefly what was imported. "
                "If the user acknowledges (or you already reported it), you can "
                f"call totalreclaw_import_status with import_id {done.import_id} "
                "to stop this reminder."
            )
            # Record the injection for the dedup guard. Do NOT latch
            # ``announced`` here — persistence is the point (#401).
            injected[done.import_id] = state.turn_count
    except Exception as e:  # never let notification break the turn
        logger.debug("import-completion injection skipped: %s", e)

    # Single-driver gate (§5.3, #351): when TotalReclaw is the ACTIVE Hermes
    # MemoryProvider, its ``prefetch`` already supplies recall for every turn —
    # so the hook must NOT also auto-recall (that was the double-injection). The
    # flag is set by the provider's ``initialize``; it stays False on dormant
    # installs / non-provider clients, where the hook remains the recall driver.
    _provider_driven = getattr(state, "_provider_active", False) is True
    if is_first_turn and user_message and not _provider_driven:
        # Auto-recall relevant memories for the first turn (shared entry point).
        try:
            memories_ctx = recall_for_query(state, user_message, top_k=state.get_recall_top_k())
            if memories_ctx:
                context_parts.append(memories_ctx)
        except Exception as e:
            logger.warning("TotalReclaw pre_llm_call auto-recall failed: %s", e)

    # #662 — surface a read-pause (quota / rate limit) triggered off-turn
    # (background auto-extraction dedup, an import) rather than by this
    # turn's own auto-recall above. No-op when the pause was already
    # announced by auto-recall this turn (same episode) — see
    # ``AgentState.pending_read_block_notice``.
    try:
        _read_block_notice = state.pending_read_block_notice(state.get_client())
        # isinstance guard (not just truthiness): a loosely-mocked ``state``
        # in a test (bare ``MagicMock()``) auto-vends a truthy MagicMock
        # return value here rather than None/str, which would blow up the
        # ``"\n\n".join(context_parts)`` below.
        if isinstance(_read_block_notice, str) and _read_block_notice:
            context_parts.append(_read_block_notice)
    except Exception as e:  # never let this break the turn
        logger.debug("read-block notice check failed: %s", e)

    if not context_parts:
        return None

    return {"context": "\n\n".join(context_parts)}


# ---------------------------------------------------------------------------
# Hook-free shared memory entry points (Hermes provider conformance §5.1).
#
# Recall and extract already live in the cross-client agent layer
# (``agent.recall.auto_recall`` / ``agent.lifecycle.auto_extract``). These two
# wrappers expose the Hermes-side *orchestration* (turn bookkeeping, interval
# gating, extraction-LLM resolution) as plain functions that take a
# ``PluginState`` and no Hermes hook kwargs — so the lifecycle hooks below AND
# the Hermes ``MemoryProvider`` (§5.2: ``prefetch`` → ``recall_for_query``,
# ``sync_turn`` → ``ingest_turn``) can share one code path. No behavior change
# vs the previous inline ``pre_llm_call`` / ``post_llm_call`` logic.
# ---------------------------------------------------------------------------


def recall_for_query(
    state: "PluginState", query: str, *, top_k: int = 16
) -> Optional[str]:
    """Recall a context block for *query* (hook-free).

    Thin wrapper over the shared ``agent.recall.auto_recall``; the single
    entry point the Hermes hook (``pre_llm_call``) and the provider
    (``prefetch``) both call.
    """
    return auto_recall(query, state, top_k=top_k)


def _resolve_extraction_llm_config(state: "PluginState"):
    """Resolve the LLM config for auto-extraction.

    :func:`detect_llm_config` decides. If nothing resolves, surface a one-time quota-channel warning so the
    user sees *why* memories stopped appearing (Bug #5). Returns the config or
    ``None`` — ``auto_extract`` treats ``None`` as a safe silent skip.
    """
    llm_config = _get_hermes_llm_config()
    if llm_config is None:
        try:
            from totalreclaw.agent.llm_client import detect_llm_config
            llm_config = detect_llm_config()
        except Exception:
            llm_config = None

    _warned_attr = "_totalreclaw_llm_missing_warned"
    if llm_config is not None:
        setattr(state, _warned_attr, False)  # a later breakage is said again
    else:
        if not getattr(state, _warned_attr, False):
            setattr(state, _warned_attr, True)
            from totalreclaw.agent.llm_client import llm_unavailable_reason

            state.set_quota_warning(
                "TotalReclaw: automatic memory extraction is DISABLED: "
                f"{llm_unavailable_reason()}. The extraction uses only the model "
                "provider that you chose. Explicit `totalreclaw_remember` and "
                "`totalreclaw_recall` still work."
            )
            logger.warning(
                "TotalReclaw: no LLM config for auto-extraction; surfacing "
                "one-time warning via quota channel"
            )
    return llm_config


def _maybe_crystallize_idle_slots(state: "PluginState") -> None:
    """Crystallize + retire any per-conversation slot that's gone quiet past the
    idle timeout, so each topic mints its OWN Crystal without waiting for a
    gateway restart or Hermes ``session_reset`` (which is frequently disabled).

    Piggybacks on the turn cadence of whatever conversation is currently active:
    a busy chat B drains the idle Crystal for quiet chat A on one of B's turns.
    Threshold: ``TOTALRECLAW_SESSION_IDLE_MINUTES`` (default 60; ``0`` disables).
    The live conversation is untouched. Best-effort — never raises into the turn.
    """
    try:
        if not (hasattr(state, "sweep_idle_slots") and state.is_configured()):
            return
        swept = state.sweep_idle_slots(
            _session_idle_seconds(),
            lambda chat: (_finalize_one_conversation(chat), _drop_kept(state, chat.active_conversation_key)),
        )
        if swept:
            logger.info(
                "TotalReclaw: crystallized %d idle conversation slot(s) "
                "(idle > %d min)", swept, _session_idle_seconds() // 60,
            )
    except Exception as e:  # pragma: no cover - defensive
        logger.warning("TotalReclaw idle-slot crystallize sweep failed: %s", e)


def _take_idle_active(state: "PluginState"):
    """Take out the LIVE conversation's earlier burst when the incoming turn
    arrives after the idle timeout, keeping its session id (#630). The caller
    crystallizes it once the turn is noted. ``None`` when there is none.

    Hermes 0.22 no longer rotates gateway conversations on timers, so a Telegram
    chat is one endless session and ``on_session_finalize`` rarely fires. The
    idle sweep above only covers *other* conversations; this covers the one
    being talked to. Threshold: ``TOTALRECLAW_SESSION_IDLE_MINUTES`` (default
    60; ``0`` disables). Best-effort — never raises into the turn.
    """
    try:
        if not (hasattr(state, "chat_copy") and state.is_configured()):
            return None
        if state.is_idle(_session_idle_seconds()) is not True:
            return None
        logger.info(
            "TotalReclaw: conversation idle > %d min; crystallizing its earlier part",
            _session_idle_seconds() // 60,
        )
        chat = state.chat_copy()
        state.clear_messages()
        state.reset_turn_counter()
        state.clear_pending_extract_buffer()  # nobody reads those any more
        return chat
    except Exception as e:  # pragma: no cover - defensive
        logger.warning("TotalReclaw idle-conversation check failed: %s", e)
        return None


def _crystallize_idle_active(state: "PluginState", chat) -> None:
    """Crystallize what ``_take_idle_active`` took. A part that is too short for
    it goes back in front of the chat. Never raises into the turn."""
    try:
        if chat is not None and not _finalize_one_conversation(chat) and chat.get_all_messages():
            state.carry_conversations({chat.active_conversation_key: chat.capture_live_conversation()})
    except Exception as e:  # pragma: no cover - defensive
        logger.warning("TotalReclaw idle-conversation crystallize failed: %s", e)


# Per-turn dedup guard (internal#720). Hermes can drive ``sync_turn`` for the
# same completed turn more than once in one process (two MemoryManager /
# provider instances sharing this process's PluginState; QA saw two extraction
# runs ~0.4 s apart on ~10% of turns). Each run would double-count the turn and
# extract the same unprocessed messages twice. The key is (session id, content
# hash of the turn); a repeat inside the window is dropped.
# Accepted trade-off: an identical user+assistant pair repeated in one session
# within the window is treated as one turn.
_TURN_DEDUP_WINDOW_S = 30.0
_turn_dedup_lock = threading.Lock()
_recent_turns: dict = {}


def _now() -> float:
    return time.monotonic()


def _is_duplicate_turn(session_id: str, user_message: str, assistant_response: str) -> bool:
    """True when this exact (session, turn) was already ingested moments ago."""
    digest = hashlib.sha256(
        f"{user_message}\x00{assistant_response}".encode("utf-8", "replace")
    ).hexdigest()
    now = _now()
    with _turn_dedup_lock:
        for key in [k for k, (_, t) in _recent_turns.items() if now - t > _TURN_DEDUP_WINDOW_S]:
            del _recent_turns[key]
        prior = _recent_turns.get(session_id or "")
        if prior is not None and prior[0] == digest:
            return True
        _recent_turns[session_id or ""] = (digest, now)
    return False


def ingest_turn(
    state: "PluginState",
    user_message: str,
    assistant_response: str,
    session_id: str = "",
    groups: Optional[dict] = None,
) -> None:
    """Record a completed turn and run interval-gated auto-extraction (hook-free).

    The shared core of ``post_llm_call``: bookkeeping always runs (the client
    may be configured mid-session); extraction runs only when configured and on
    the Nth turn. Reused by the Hermes ``MemoryProvider.sync_turn`` (§5.2).

    ``session_id`` is the host's per-conversation id (Hermes passes it to
    ``sync_turn`` and the per-turn hooks). When supplied, the turn is routed to
    that conversation's own slot — so parallel/interleaved conversations keep
    separate buffers, turn counters, and session ids, and never collapse into
    one mixed Crystal. When absent (or a host that hands one coarse id to the
    whole chat) the behavior is byte-identical to the prior single buffer.

    Callers ask ``chat_gate.decide`` first and never pass a turn of a group the
    owner did not allow. ``groups`` (``chat_gate.turn_groups``) names the allowed
    groups of the turn and when it was said. It stays with each message, so
    blocking a group later drops what is unsaved.
    """
    if groups:
        if not may_use(groups):
            logger.info("TotalReclaw: a turn that was said while memory was off here is not saved")
            return
        user_message = new_text(user_message)
    if _is_duplicate_turn(session_id, user_message, assistant_response):
        logger.info(
            "TotalReclaw ingest_turn: duplicate delivery of the same turn within %ds "
            "- skipped (possible second driver)",
            int(_TURN_DEDUP_WINDOW_S),
        )
        return
    # Other chats have turns at the same time. The lock is for the bookkeeping
    # only; the model then works on a copy of this chat.
    with _chat_lock(state):
        # Route this turn to its conversation's slot BEFORE any bookkeeping, so the
        # turn counter + message buffer + session id all belong to the right chat.
        if session_id and hasattr(state, "activate_conversation"):
            state.activate_conversation(session_id)
        # A turn after a long silence starts a new burst: take the earlier part
        # of THIS conversation out first (#630). Must run before ``note_activity``.
        earlier = _take_idle_active(state)
        # Always track turns and messages (client may be configured mid-session).
        state.increment_turn()
        _pii_note_turn_completed(session_id or None)  # S35: sensitive-write confirmation needs a later turn
        of_group = {"groups": groups} if groups else {}
        state.add_message("user", user_message, **of_group)
        state.add_message("assistant", assistant_response, **of_group)
        # 2.4.4rc2 (F7) — pending-extract buffer so later manual
        # `totalreclaw_remember` calls can suppress duplicates. Idempotent on "".
        state.track_pending_extract(user_message)
        # Refresh THIS conversation's activity clock every turn, so a sibling slot's
        # idle time is measured from ITS own last turn (feeds the idle-Crystal sweep
        # below). hasattr-guarded for legacy state subclasses / mocks.
        if hasattr(state, "note_activity"):
            state.note_activity()
        due = state.is_configured() and state.turn_count % state.get_extraction_interval() == 0
        chat = _chat_copy(state, read=True) if due else None
        state._turn_home = _home_of_now()
        key = getattr(state, "active_conversation_key", None)

    try:
        _crystallize_idle_active(state, earlier)
        if due:
            llm_config = _resolve_extraction_llm_config(state)
            # llm_config may be None — ``_auto_extract`` logs the silent-skip path
            # itself; callers that mock ``extract_facts_llm`` directly still exercise
            # the wiring.
            try:
                _auto_extract(chat, mode="turn", llm_config=llm_config)
            except Exception as e:
                logger.warning("TotalReclaw post_llm_call extraction failed: %s", e)
    finally:
        if due:
            _hand_back(state, chat)
            # What was not read is in the chat again: then its copy stays too.
            left = state.copy_of(key) if key in _kept(state) else None
            if left is None or not _unread(left):
                _drop_kept(state, key)

    # Every turn: crystallize any OTHER conversation that's gone quiet, so each
    # topic mints its own Crystal minutes after it goes silent — without waiting
    # for a gateway restart / Hermes ``session_reset`` (frequently disabled).
    _maybe_crystallize_idle_slots(state)


def post_llm_call(state: "PluginState", **kwargs) -> None:
    """Auto-extract facts every N turns (Hermes ``post_llm_call`` hook).

    Hermes-hook-specific wrapper around :func:`ingest_turn`: the only extra is
    the Fix #191 mid-session reconfigure (pick up creds if the user paired
    between ``on_session_start`` and now, without a gateway restart). Reordering
    the reconfigure ahead of the turn bookkeeping is behavior-equivalent — the
    two touch disjoint state (creds vs turn-count/messages).
    """
    # Turn time is recorded by ``ingest_turn`` in both driver modes (here below,
    # or the provider's ``sync_turn``). Refreshing the clock here, ahead of
    # ``ingest_turn``, would hide the idle gap from the idle Crystal (#630).

    # A compaction in this turn can have given the conversation a new id.
    group_notes.turn_began(kwargs.get("session_id"))
    chat = chat_gate.decide(platform=kwargs.get("platform"))
    if not chat.allowed:
        return
    chat_gate.answer_given(kwargs.get("assistant_response"), kwargs.get("platform"))

    # Fix #191 safety net — pick up a mid-session pair before ingest_turn
    # decides whether the user is configured. Always runs (the provider does
    # not handle mid-session reconfigure), so it stays outside the gate below.
    if _maybe_reconfigure_from_disk(state):
        _eager_account_register(state)

    # Single-driver gate (§5.3, #351): when TotalReclaw is the active provider,
    # its ``sync_turn`` (→ ``ingest_turn``) already records the turn + runs the
    # interval-gated extraction. Running ``ingest_turn`` here too would
    # double-count the turn and double-extract. The flag is False on dormant
    # installs / non-provider clients, where this hook remains the extract driver.
    if getattr(state, "_provider_active", False) is True:
        return

    ingest_turn(
        state,
        kwargs.get("user_message", ""),
        kwargs.get("assistant_response", ""),
        session_id=kwargs.get("session_id", ""),
        groups=chat_gate.turn_groups(chat, kwargs.get("session_id", "")),
    )


def on_session_end(state: "PluginState", **kwargs) -> None:
    """No-op. ``on_session_end`` is dispatched by hermes_cli at the end of
    every ``run_conversation()`` call — i.e. once per user turn, NOT at
    true session end. Session-end flush + debrief + message-buffer clear
    have moved to ``on_session_finalize``.

    Before 2.3.1rc16 this handler ran the flush + debrief and wiped
    ``state._messages`` in its ``finally`` block. Because the hook fires
    per-turn, the clear ran after every turn and ``totalreclaw_debrief``
    always saw <8 messages even in 10+ turn sessions (issue #101, parent
    #85 bug 5).
    """
    return None


# --- finalize budget (#657) -------------------------------------------------
# Hermes gives the session-finalize hooks 10 s and then proceeds without us
# ("Session finalize hooks ... exceeded 10.0s"); the process may exit right
# after, taking any in-flight work with it. Finalize therefore works to a
# deadline: the unprocessed messages are persisted to the #148 pending queue
# FIRST (cheap, durable), inline extraction / Crystal only run when the
# remaining budget covers what that stage took last time, and anything
# skipped stays queued for the next session's drain. Nothing is dropped.
_FINALIZE_BUDGET_ENV = "TOTALRECLAW_FINALIZE_BUDGET_SECONDS"
_FINALIZE_BUDGET_DEFAULT_S = 8.0  # under Hermes' 10 s with margin
# Stage cost assumed before this process has timed one. LLM stages routinely
# take 10-25 s, so a cold finalize defers them rather than overrun.
_STAGE_ESTIMATE_DEFAULT_S = 12.0
_stage_seconds: dict[str, float] = {}
_clock = time.monotonic  # tests replace this


def _finalize_budget_s() -> float:
    raw = os.environ.get(_FINALIZE_BUDGET_ENV, "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 0:
                return val
        except ValueError:
            pass
    return _FINALIZE_BUDGET_DEFAULT_S


_STAGE_ESTIMATE_ENV = "TOTALRECLAW_FINALIZE_STAGE_ESTIMATE_SECONDS"


def _stage_estimate(stage: str) -> float:
    if stage in _stage_seconds:
        return _stage_seconds[stage]
    raw = os.environ.get(_STAGE_ESTIMATE_ENV, "").strip()
    if raw:
        try:
            return max(0.0, float(raw))
        except ValueError:
            pass
    return _STAGE_ESTIMATE_DEFAULT_S


def _journal_messages(
    state: "PluginState",
    messages: list,
    session_id: Optional[str] = None,
    crystal: bool = False,
    attempts: int = 0,
    fallback_sid: bool = True,
    source_at: Optional[str] = None,
    saved_only: bool = False,
    copy: bool = False,
) -> Optional[str]:
    """Persist ``messages`` to the pending queue under a fresh token.
    ``copy``: they stay with this process, see ``enqueue_messages``.
    ``None`` when there was nothing to write or the write failed. With
    ``saved_only`` also ``None`` when they could not be put on disk.

    ``source_at`` is the time the messages were said (#834): a batch journaled
    again keeps its original value, a first write passes the time of the last
    turn. ``None`` means now."""
    if not messages:
        return None
    try:
        owner = _owner_address(state)
    except Exception:
        owner = ""
    if not owner:
        return None
    if session_id is None and fallback_sid:
        # The conversation being finalized: still the active session here.
        sid = getattr(state, "session_id", None)
        session_id = sid if isinstance(sid, str) else None
    token = uuid.uuid4().hex
    of_copy = {"copy": True, "home": getattr(state, "_turn_home", None)} if copy else {}
    try:
        where = _enqueue_messages(
            owner, _mark_saves(state, messages), session_id=session_id, token=token, crystal=crystal,
            attempts=attempts, source_at=source_at, vault=_local_vault(state),
            **of_copy,
        )
    except Exception as exc:
        logger.warning("TotalReclaw: pending-queue journal failed: %s", exc)
        return None
    if where == "memory" and saved_only:
        _discard_journal(state, token)  # the caller extracts them now
        return None
    return token if where else None


def _discard_journal(state: "PluginState", token: Optional[str]) -> None:
    """Remove the journal record: its work is done."""
    if token:
        try:
            _discard_pending_record(token, vault=_local_vault(state))
        except Exception as exc:  # pragma: no cover - never raises
            logger.debug("journal discard failed: %s", exc)


def keep_open_turns(state: "PluginState", session_id: Optional[str], allowed: bool = True) -> None:
    """Hermes closed the agent of this chat, maybe because the gateway stops.
    Queue a copy of its open turns, without a model call. It is read after this
    process ended. When the chat is read or ends here, the copy goes away.
    *allowed*: memory is on in this chat."""
    if not state.is_configured() or not hasattr(state, "copy_of"):
        return
    chat = state.copy_of(session_id)
    if chat is None or not (allowed or _held(chat)):
        return
    everything = _held(chat) or chat.get_all_messages()
    eligible = crystal_gate_passes(len(everything), 0)  # then the summary is open too
    messages = everything if eligible else _unread(chat)
    if not messages:
        return
    token = _journal_messages(
        chat, messages, crystal=eligible, saved_only=True, copy=True, source_at=_last_message_time(chat),
    )
    if token is None:
        logger.warning("TotalReclaw: %d open message(s) could not be kept for a restart", len(messages))
        return
    key = chat.active_conversation_key
    with _chat_lock(state):
        before = _kept(state).pop(key, None)
        # Read or ended while this was written? Then nobody would remove it.
        now = state.copy_of(session_id)
        found = [] if now is None else _held(now) or now.get_all_messages()
        same = (
            [id(m) for m in found[:len(everything)]] == [id(m) for m in everything]
            and now._last_processed_idx == chat._last_processed_idx
        )
        if same:
            _kept(state)[key] = token
    for old in (before, None if same else token):
        _discard_journal(state, old)


def _unread(chat) -> list:
    return _held(chat, unprocessed=True) or chat.get_unprocessed_messages()


def _kept(state) -> dict:
    """conversation -> token of its copy for the next start."""
    kept = getattr(state, "_kept_for_restart", None)
    if not isinstance(kept, dict):
        kept = state._kept_for_restart = {}
    return kept


def _drop_kept(state, *keys) -> None:
    """Remove the copies of these conversations."""
    with _chat_lock(state):
        tokens = [_kept(state).pop(key, None) for key in keys]
    for token in tokens:
        _discard_journal(state, token)


def _held(state: "PluginState", unprocessed: bool = False) -> list:
    """Messages of a group while the owner's list cannot be read."""
    held = getattr(state, "held_messages", None)
    found = held(unprocessed) if callable(held) else None
    return found if isinstance(found, list) else []


def _queue_held(state: "PluginState") -> bool:
    """Queue what cannot be read now, before the buffer is cleared. True when
    there was something."""
    held = _held(state)
    if not held:
        return False
    eligible = crystal_gate_passes(len(held), 0)
    waiting = held if eligible else _held(state, unprocessed=True)
    if waiting and not _defer_conversation(state, waiting, eligible):
        logger.warning("TotalReclaw: %d message(s) of a group could not be queued", len(waiting))
    return True


def _defer_conversation(state: "PluginState", messages: list, with_crystal: bool) -> bool:
    """Queue ``messages`` for the next session. ``False`` when the write
    failed (the caller then keeps them in the live buffer)."""
    if _journal_messages(
        state, messages, crystal=with_crystal, saved_only=True, source_at=_last_message_time(state),
    ) is None:
        return False
    state.mark_messages_processed()
    return True


def _finalize_one_conversation(state: "PluginState", deadline: Optional[float] = None) -> bool:
    """Flush any unprocessed messages + run the session debrief (Crystal) for
    the CURRENTLY-ACTIVE conversation slot. Best-effort — never raises.

    ``deadline`` (a ``_clock()`` value) bounds the work: stages that do not fit
    are queued for the next session instead of run (#657). ``None`` runs
    everything inline, as the idle-roll callers want.

    Returns whether the segment was long enough for a Crystal. ``False`` means
    the caller may carry the segment over instead of dropping it (#630)."""
    if _queue_held(state):
        return True
    if deadline is None:
        stored_fact_texts: list[str] = []
        if state.has_unprocessed_messages():
            try:
                stored_fact_texts = _auto_extract_queueing(
                    state, mode="full", llm_config=_get_hermes_llm_config(),
                ) or []
            except Exception as e:
                logger.warning("TotalReclaw on_session_finalize flush failed: %s", e)

        eligible = crystal_gate_passes(len(state.get_all_messages()), len(stored_fact_texts))
        try:
            _session_debrief(state, stored_fact_texts=stored_fact_texts)
        except Exception as e:
            logger.warning("TotalReclaw on_session_finalize debrief failed: %s", e)
        return eligible

    stored_fact_texts = []
    all_messages = list(state.get_all_messages())
    if state.has_unprocessed_messages():
        unprocessed = list(state.get_unprocessed_messages())
        outage = read_backoff.current()
        if outage is not None or deadline - _clock() < _stage_estimate("extract"):
            # Does not fit, or relay reads are failing (backoff): hand the work
            # to the next session's drain. When the segment qualifies for a
            # Crystal the whole conversation goes, so the drain can write it too.
            eligible = crystal_gate_passes(len(all_messages), 0)
            queued = all_messages if eligible else unprocessed
            if _defer_conversation(state, queued, eligible):
                if outage is not None:
                    logger.info(read_backoff.describe(outage, "extraction", len(queued), "message(s)"))
                else:
                    logger.info(
                        "TotalReclaw finalize: %d message(s) queued for the next session "
                        "(not enough of the %.0fs budget left to extract).",
                        len(queued), _finalize_budget_s(),
                    )
                return eligible
            # Queue write failed: fall through and try inline rather than drop.
        token = _journal_messages(state, unprocessed, source_at=_last_message_time(state))
        try:
            state._requeue_in_memory = False
        except Exception:
            pass
        started = _clock()
        try:
            stored_fact_texts = _auto_extract_queueing(
                state, mode="full", llm_config=_get_hermes_llm_config(),
            ) or []
            _stage_seconds["extract"] = max(_stage_seconds.get("extract", 0.0), _clock() - started)
        except Exception as e:
            logger.warning("TotalReclaw on_session_finalize flush failed: %s", e)
        else:
            # The extraction call returned (landed, queued again by its own
            # paused/shutdown path, or an empty answer): finalize drops the
            # buffer next, so the journal record has nothing left to protect.
            # An exception above keeps it for the next session's drain.
            if getattr(state, "_requeue_in_memory", False) is not True:
                _discard_journal(state, token)

    eligible = crystal_gate_passes(len(all_messages), len(stored_fact_texts))
    if eligible and deadline - _clock() < _stage_estimate("crystal"):
        # Facts are in; only the summary is outstanding. Queue the conversation
        # with the Crystal flag (the drain re-extracts, deduped, then writes it).
        if _journal_messages(
            state, all_messages, crystal=True, saved_only=True, source_at=_last_message_time(state),
        ) is not None:
            logger.info("TotalReclaw finalize: Crystal queued for the next session (budget).")
            return eligible
    started = _clock()
    try:
        # The pin check ends with the finalize budget; what it cannot check waits.
        _session_debrief(
            state, stored_fact_texts=stored_fact_texts,
            pin_deadline=time.monotonic() + max(0.0, deadline - _clock()),
        )
        if eligible:
            _stage_seconds["crystal"] = max(_stage_seconds.get("crystal", 0.0), _clock() - started)
    except Exception as e:
        logger.warning("TotalReclaw on_session_finalize debrief failed: %s", e)
    return eligible


def on_session_finalize(state: "PluginState", **kwargs) -> None:
    """Comprehensive flush of unprocessed messages + session debrief.

    Fires at true session boundaries (hermes_cli atexit, gateway session
    finalize). Per-turn auto-extraction runs from ``post_llm_call``; this
    handler catches residual unprocessed messages and runs the session
    debrief while the full conversation buffer is still intact.

    Parallel-chat fix: when the host distinguished conversations for us (per-
    conversation slots exist), crystallize EACH conversation separately — every
    chat gets its own clean Crystal instead of one mixed summary. Falls back to
    a single pass when the host never supplied per-conversation ids.

    Short segments carry over (#630): on Hermes 0.22 the CLI and TUI are
    gateway viewers, and the last viewer closing finalizes the session, so a
    one-shot ``hermes chat -Q`` turn finalizes after every turn. A segment too
    short to crystallize is kept under its host conversation id (its facts are
    already flushed) so the resumed conversation keeps accumulating, and the
    first finalize with enough content crystallizes the whole segment.
    """
    if not state.is_configured():
        # memq-3 — still clear the session id we set in on_session_start
        # for unconfigured sessions so the invariant "session_id is None
        # outside an active session" holds in every code path.
        state.end_session()
        if hasattr(state, "reset_conversations"):
            state.reset_conversations()
        return

    carried: dict = {}
    host_session_id = kwargs.get("session_id") or None
    deadline = _clock() + _finalize_budget_s()
    # Take every conversation out, then crystallize each on its own. This also
    # clears the live session id (memq-3), so the next on_session_start gets a
    # fresh one. A turn that comes in from now on is not part of this end.
    chats = state.take_all_chats() if hasattr(state, "take_all_chats") else None
    try:
        for chat in chats or ():
            eligible = _finalize_one_conversation(chat, deadline)
            key = chat.active_conversation_key or host_session_id
            if not eligible and key and chat.get_all_messages():
                carried[key] = chat.capture_live_conversation()
            _drop_kept(state, chat.active_conversation_key)  # what was not read is queued again
        if chats is None:
            # Legacy state subclass / test mock without slot support.
            _finalize_one_conversation(state, deadline)
    finally:
        if chats is None:
            state.clear_messages()
            state.end_session()
        if carried:
            state.carry_conversations(carried)
    # A finalize that ran out of time journaled its batch: let the worker take
    # it now instead of waiting for the next session start (#835).
    try:
        owners = _owner_addresses(state)
        if owners and has_pending(owners, vault=_local_vault(state)):
            _start_drain_worker(state)
    except Exception as exc:  # noqa: BLE001
        logger.debug("pending-extract: post-finalize worker start skipped: %s", exc)


def on_session_reset(state: "PluginState", **kwargs) -> None:
    """User-initiated reset (``/reset``). Clean slate without the expensive
    debrief — a finalize would have fired first if the conversation was
    meant to be persisted. With the id of the conversation, only that one is
    dropped: the others go on.
    """
    ids = {i for i in (kwargs.get("session_id"), kwargs.get("old_session_id")) if i}
    if ids and hasattr(state, "reset_chats"):
        state.reset_chats(ids)
        _drop_kept(state, None, *ids)
        return
    _drop_kept(state, *_kept(state))
    state.clear_messages()
    state.reset_turn_counter()
    # Drop any stashed parallel-conversation slots too — a reset is a clean
    # slate across every conversation this lifecycle held.
    if hasattr(state, "reset_conversations"):
        state.reset_conversations()


# Backward-compatible alias used by tests
def _extract_and_store(state: "PluginState", mode: str = "turn") -> list[str]:
    """Backward-compatible wrapper for auto_extract."""
    return _auto_extract(state, mode=mode)
