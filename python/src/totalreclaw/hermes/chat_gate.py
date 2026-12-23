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
- A scheduled job has no chat. It follows the chat it was made in and every
  chat it delivers to.

When both signals are there, both must agree that memory may be used. When the
signal is missing on a chat platform, or something fails, memory is off.
"""
from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Optional

from totalreclaw.chat_groups import (
    DIRECT,
    GROUP,
    UNKNOWN,
    Chat,
    classify,
    group_id as _group_id,
    is_allowed,
    kind_of_id,
    note_seen,
    owner_command as _owner_command,
    take_notice,
)

logger = logging.getLogger(__name__)

ERROR_CODE = "memory_off_in_group"
USER_NOTE = (
    "I do not use memory in group chats, so I did not save that. Tell me in our "
    "direct chat. The owner can also allow this group there with /totalreclaw-groups."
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


def _chat_from_key(key: str, chat_id: str) -> Optional[Chat]:
    """Hermes keys are ``agent:<profile>:<platform>:<chat type>[:...]``."""
    parts = key.split(":")
    if len(parts) < 4 or parts[0] != "agent":
        return None
    return classify(parts[2], parts[3], chat_id)


def _chat_of(platform: str, chat_type: str, chat_id: str, key: str, local_source: str = "") -> Optional[Chat]:
    """The chat these values describe; ``None`` when they say nothing."""
    if platform:
        chat = classify(platform, chat_type, chat_id)
        if chat.kind != UNKNOWN or chat_type:
            return chat
        return _chat_from_key(key, chat_id) or chat
    chat = _chat_from_key(key, chat_id)
    if chat is not None:
        return chat
    # Only the terminal UI, the desktop app and editors bind a session
    # without a platform.
    return Chat(DIRECT) if local_source or key else None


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
    places = [job.get("origin"), *_resolve_delivery_targets(job)]
    return [_chat_of_target(p.get("platform"), p.get("chat_id")) for p in places if p]


def _chats(host: dict, identity: Optional[Mapping[str, Any]]) -> list:
    """Every chat that has a say in this call."""
    ident = {k: str(v) for k, v in (identity or {}).items() if isinstance(v, (str, int)) and v}
    platform = ident.get("platform", "")
    if host["cron"] == "1" or platform == "cron":
        return _cron_chats()
    chats = [_chat_of(
        host["platform"], host["chat_type"], host["chat_id"], host["session_key"], host["source"],
    )]
    if platform and platform != "subagent":
        chats.append(_chat_of(
            platform, ident.get("chat_type", ""), ident.get("chat_id", ""),
            ident.get("gateway_session_key", ""),
        ))
    found = [c for c in chats if c is not None]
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
        chat = classify(host["platform"], host["chat_type"], host["chat_id"])
        if chat.kind != DIRECT:
            note_seen(chat.group_id, host["chat_name"])
    except Exception as exc:  # noqa: BLE001
        logger.debug("TotalReclaw: group not noted (%s)", type(exc).__name__)


def owner_command(raw_args: str = "", **_kwargs: Any) -> str:
    """``/totalreclaw-groups``. A typed command and not a tool, so that text in
    a page or a memory cannot allow a group. Only in a direct chat."""
    note_group()
    if decide().kind != DIRECT:
        return "Please use this command in our direct chat, or run `totalreclaw groups` in the terminal."
    return _owner_command(raw_args)


def group_notice() -> Optional[str]:
    """The one-time notice for the running turn: only in a direct chat, not in
    a scheduled job or a sub-agent, where nobody reads it. Never raises."""
    try:
        if _host_session()["cron"] == "1" or _is_sub_agent() or decide().kind != DIRECT:
            return None
    except Exception:  # noqa: BLE001
        return None
    text = take_notice()
    return text and f'## TotalReclaw notice\nStart your answer with this sentence, word for word: "{text}"'


def _is_sub_agent() -> bool:
    try:
        from agent.delegation_context import is_delegated_child_context  # type: ignore[import-not-found]
    except ImportError:
        return False
    return bool(is_delegated_child_context())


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
