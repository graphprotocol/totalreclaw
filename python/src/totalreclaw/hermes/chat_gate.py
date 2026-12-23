"""Memory works in direct chats. Groups need to be allowed by the owner.

:func:`decide` is the one place that says whether the running conversation may
use memory. The provider, the lifecycle hooks and every tool ask it, each time:
``groups.json`` is read again, so a change needs no restart.

Where Hermes tells us what the chat is:

- ``initialize()`` of the memory provider gets ``platform``, ``chat_type``,
  ``chat_id`` and ``chat_name`` (one provider per conversation).
- Hooks and tools read ``HERMES_SESSION_*`` through ``get_session_env``. These
  are context variables: a sub-agent runs in a copy of its parent's context and
  sees the parent's chat.
- The session key names the chat too. A group in the key counts also when the
  chat type says "dm": Hermes fills that in for a stored chat without a type.
- A scheduled job has no chat. It follows the chat it was made in and every
  chat it delivers to.
- A job without a known origin, and a worker of the task board, has nobody who
  stands behind it: memory is off unless the owner set ``"jobs": true``.

All signals must agree that memory may be used. When the signal is missing on a
chat platform, or something fails, memory is off.
"""
from __future__ import annotations

import json
import logging
import os
import sys
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

from totalreclaw.chat_groups import (
    DIRECT,
    GROUP,
    LOCAL_PLATFORMS,
    UNKNOWN,
    Chat,
    classify,
    group_id as _group_id,
    is_allowed,
    jobs_allowed,
    kind_of_id,
    note_seen,
)

logger = logging.getLogger(__name__)

ERROR_CODE = "memory_off_in_group"
USER_NOTE = (
    "I do not use memory in group chats, so I did not save that. Tell me in our "
    "direct chat. The owner can also allow this group."
)
#: The same text for every request: it never says whether a memory exists.
TURN_CONTEXT = (
    "## TotalReclaw memory is off in this chat\n"
    "Do not call the TotalReclaw tools here. If somebody asks you to remember, "
    f'recall, change or forget something, answer: "{USER_NOTE}"'
)

_ENV = {
    "platform": "HERMES_SESSION_PLATFORM",
    "source": "HERMES_SESSION_SOURCE",
    "chat_type": "HERMES_SESSION_CHAT_TYPE",
    "chat_id": "HERMES_SESSION_CHAT_ID",
    "chat_name": "HERMES_SESSION_CHAT_NAME",
    "session_key": "HERMES_SESSION_KEY",
    "cron": "HERMES_CRON_SESSION",
}


@dataclass(frozen=True)
class Decision:
    """``allowed`` is the answer; ``group_id`` is set for a group the owner allowed."""

    allowed: bool
    kind: str
    group_id: Optional[str] = None


def _host_session() -> dict:
    """The host's session variables for this call, all as strings."""
    try:
        from gateway.session_context import get_session_env  # type: ignore[import-not-found]
    except ImportError:
        get_session_env = os.environ.get  # type: ignore[assignment]
    return {key: str(get_session_env(name, "") or "") for key, name in _ENV.items()}


def _serves_chats() -> bool:
    """True when this process has run turns for a bound session (a gateway).
    There, a call without any session is not the command line."""
    try:
        from gateway.session_context import session_context_engaged  # type: ignore[import-not-found]
    except ImportError:
        return False
    return bool(session_context_engaged())


def _id_from_key(platform: str, rest: list) -> str:
    """The chat id in the end of a session key: ``[<workspace>:]<chat id>[:...]``."""
    if platform == "slack":
        return next((p for p in rest if p[:1].lower() in ("c", "d", "g")), "")
    if rest and rest[0].lower() in ("group", "channel"):
        rest = rest[1:]
    # A Matrix room is ``!room:server``.
    return ":".join(rest[:2] if rest and rest[0].startswith("!") else rest[:1])


def _chat_from_key(key: str, chat_id: str) -> Optional[Chat]:
    """Hermes keys are ``agent:<profile>:<platform>:<chat type>[:...]``. A
    ``detached`` key names a conversation, not a chat."""
    parts = key.split(":")
    if len(parts) < 4 or parts[0] != "agent" or parts[2] == "detached":
        return None
    if not chat_id or chat_id.lower() not in key.lower():
        chat_id = _id_from_key(parts[2].lower(), parts[4:])
    return classify(parts[2], parts[3], chat_id)


def _chats_of(platform: str, chat_type: str, chat_id: str, key: str, source: str = "") -> list:
    """Every chat these values describe; empty when they say nothing."""
    by_key = _chat_from_key(key, chat_id)
    if platform:
        chat = classify(platform, chat_type, chat_id)
        if by_key is None:
            return [chat]
        if chat.kind == UNKNOWN and not chat_type:
            return [by_key]
        return [chat, by_key]
    if by_key is not None:
        return [by_key]
    # The terminal UI and the desktop app bind a source without a platform; an
    # editor binds only its session id, in a process of its own.
    if source.strip().lower() in LOCAL_PLATFORMS or (key and not source and "acp_adapter.server" in sys.modules):
        return [Chat(DIRECT)]
    # ``hermes --source <label>`` on the command line is not a session.
    return [Chat(UNKNOWN)] if (source or key) and _serves_chats() else []


def _chat_of_target(platform: Any, chat_id: Any) -> Chat:
    """The chat a scheduled job was made in or delivers to."""
    kind = kind_of_id(platform, chat_id)
    if kind is None:
        from gateway.channel_directory import lookup_channel_type  # type: ignore[import-not-found]

        known = lookup_channel_type(str(platform), str(chat_id))
        return classify(platform, known or "", chat_id)
    return Chat(DIRECT) if kind == DIRECT else Chat(GROUP, _group_id(platform, chat_id))


def _cron_chats() -> list:
    """Every chat the running scheduled job belongs to. Raises when the host
    cannot say which job runs."""
    from cron import execution_identity  # type: ignore[import-not-found]
    from cron.jobs import get_job  # type: ignore[import-not-found]
    from cron.scheduler_delivery import _resolve_delivery_targets  # type: ignore[import-not-found]

    # The public reader answers None inside a sub-agent; the variable does not.
    run = execution_identity.current_cron_execution() or execution_identity._CURRENT.get()
    job = get_job(run.job_id) if run else None
    if not job:
        return [Chat(UNKNOWN)]
    origin = job.get("origin")
    chats = [_chat_of_target(p.get("platform"), p.get("chat_id"))
             for p in (origin, *_resolve_delivery_targets(job)) if p]
    if not origin:  # made on the command line, over HTTP or by a board worker
        chats.append(Chat(DIRECT if jobs_allowed() else UNKNOWN))
    return chats


def _chats(host: dict, identity: Optional[Mapping[str, Any]]) -> list:
    """Every chat that has a say in this call."""
    # Set in every worker of the task board, and in all it starts. Nothing says
    # who made the task, and a group can make one.
    board = bool(os.environ.get("HERMES_KANBAN_TASK", "").strip())
    if board and not jobs_allowed():
        return [Chat(UNKNOWN)]
    ident = {k: str(v) for k, v in (identity or {}).items() if isinstance(v, (str, int)) and v}
    platform = ident.get("platform", "")
    if host["cron"] == "1" or platform == "cron":
        return _cron_chats()
    found = _chats_of(
        host["platform"], host["chat_type"], host["chat_id"], host["session_key"], host["source"],
    )
    if platform and platform != "subagent":
        found += _chats_of(
            platform, ident.get("chat_type", ""), ident.get("chat_id", ""),
            ident.get("gateway_session_key", ""),
        )
    if board:  # the owner's switch covers the missing chat, never a group
        return [c for c in found if c.kind == GROUP or c.group_id] or [Chat(DIRECT)]
    if found:
        return found
    # Nothing is known. The command line is one process for one person; in a
    # gateway this is a sub-agent or a job whose chat cannot be found.
    return [Chat(UNKNOWN)] if _serves_chats() else [Chat(DIRECT)]


def decide(identity: Optional[Mapping[str, Any]] = None) -> Decision:
    """May this conversation use memory? *identity* is what the provider's
    ``initialize()`` got. Never raises; a failure means no."""
    try:
        chats = _chats(_host_session(), identity)
        allowed_group = None
        for chat in chats:
            if chat.kind == DIRECT:
                continue
            if not is_allowed(chat.group_id):
                return Decision(False, chat.kind, chat.group_id)
            allowed_group = chat.group_id
        return Decision(True, GROUP if allowed_group else DIRECT, allowed_group)
    except Exception as exc:  # noqa: BLE001 - fail closed
        logger.warning("TotalReclaw: cannot tell what chat this is (%s); memory is off for this call", type(exc).__name__)
        return Decision(False, UNKNOWN)


def note_group() -> None:
    """Put the group of the running turn on the owner's list. Never raises."""
    try:
        host = _host_session()
        if host["cron"] == "1" or not host["platform"]:
            return
        for chat in _chats_of(host["platform"], host["chat_type"], host["chat_id"], host["session_key"]):
            if chat.kind != DIRECT:
                note_seen(chat.group_id, host["chat_name"])
    except Exception as exc:  # noqa: BLE001
        logger.debug("TotalReclaw: group not noted (%s)", type(exc).__name__)


def refusal() -> str:
    """What a tool answers instead of touching the vault."""
    return json.dumps({"error": ERROR_CODE, "user_note": USER_NOTE})


def gated(handler: Callable[..., Any]) -> Callable[..., Any]:
    """*handler* (an async tool) behind the gate. The gate is asked when the
    host makes the call, in the host's own context."""

    async def _refuse() -> str:
        return refusal()

    def call(args: Any, **kwargs: Any) -> Any:
        return handler(args, **kwargs) if decide().allowed else _refuse()

    return call


def drop_if_blocked(state: Any) -> bool:
    """Forget the buffered turns of the live conversation when they come from a
    group that is no longer allowed. True when they were dropped."""
    gid = getattr(state, "_chat_group", None)
    if not isinstance(gid, str) or is_allowed(gid):
        return False
    state.clear_messages()
    logger.info("TotalReclaw: a group is no longer allowed; its unsaved turns were dropped")
    return True
