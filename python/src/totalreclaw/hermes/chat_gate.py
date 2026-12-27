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
- A job without a known origin or target, and a worker of the task board, has
  nobody who stands behind it: memory is off unless the owner set
  ``"jobs": true``.
- A message from another agent counts like a group: the answer goes to the
  sender. Its id is what the owner can allow (:func:`_sender`).

All signals must agree that memory may be used. When the signal is missing on a
chat platform, or something fails, memory is off.
"""
from __future__ import annotations

import importlib
import json
import logging
import os
import sys
import time
from collections import OrderedDict
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Mapping, Optional

from totalreclaw.unreachable import one_call
from totalreclaw.agent.llm_client import _read_hermes_env_file, several_profiles
from totalreclaw.forget_guard import _state_dir
from totalreclaw.pii import asking
from totalreclaw.chat_groups import (
    COMMAND,
    DIRECT,
    GROUP,
    GROUPS_FILENAME,
    LOCAL_PLATFORMS,
    UNKNOWN,
    Chat,
    broken_notice,
    broken_notice_given,
    broken_notice_shown,
    chat_of_key,
    classify,
    group_id as _group_id,
    history_is_new,
    is_allowed,
    jobs_allowed,
    kind_of_id,
    note_seen,
    notice,
    notice_given,
    notice_shown,
    owner_command as _owner_command,
)

logger = logging.getLogger(__name__)

ERROR_CODE = "memory_off_in_group"
USER_NOTE = (
    "I do not use memory in group chats, so I did not save that. Tell me in our "
    f"direct chat. To allow this group, the owner sends /{COMMAND} there."
)
#: Hermes does not say "one person", or the platform is not known for that.
UNKNOWN_NOTE = (
    "I cannot tell that this is a direct chat with one person, so I do not use "
    "memory here. The owner can allow this chat like a group, with "
    "`totalreclaw groups` in the terminal."
)
#: Not a setting: the owner cannot allow a chat that nobody names.
NO_CHAT_NOTE = (
    "I cannot use memory in this answer, because Hermes does not tell me which "
    "chat it belongs to. That does not mean that there are no memories. Please "
    "ask me in a normal message in our direct chat."
)
AGENT_NOTE = (
    "I do not use memory for a message from another agent. My owner can allow a "
    f"sender like a group, with /{COMMAND}."
)
JOB_NOTE = (
    "I do not use memory in this job, because it does not belong to a direct "
    f"chat. The owner can allow such jobs with /{COMMAND} allow jobs."
)

_ENV = {
    "platform": "HERMES_SESSION_PLATFORM",
    "source": "HERMES_SESSION_SOURCE",
    "chat_type": "HERMES_SESSION_CHAT_TYPE",
    "chat_id": "HERMES_SESSION_CHAT_ID",
    "chat_name": "HERMES_SESSION_CHAT_NAME",
    "user_id": "HERMES_SESSION_USER_ID",
    # Who wrote the message of this turn, in Hermes that tells it apart from
    # the user of the session.
    "actor_id": "HERMES_SESSION_ACTOR_ID",
    "user_id_alt": "HERMES_SESSION_USER_ID_ALT",
    "profile": "HERMES_SESSION_PROFILE",
    "session_key": "HERMES_SESSION_KEY",
    "cron": "HERMES_CRON_SESSION",
}


@dataclass(frozen=True)
class Decision:
    """``allowed`` is the answer; ``group_id`` is the group it is about."""

    allowed: bool
    kind: str
    group_id: Optional[str] = None
    #: A scheduled job or a worker of the task board, not a chat.
    job: bool = field(default=False, compare=False)
    #: Every allowed group that has a say in this call.
    groups: tuple = field(default=(), compare=False)
    #: Several profiles: memory is off here, and the chat is a group or can come from one.
    from_group: bool = field(default=False, compare=False)
    #: Several profiles: memory is off here, and would be on in this direct chat.
    direct: bool = field(default=False, compare=False)


_host_missing_logged = False

#: The kind of a conversation with another agent.
AGENT = "agent"
#: The kind of a conversation that was begun in another chat and goes on in the
#: app. Hermes does not say whether that chat was a group.
CONTINUED = "continued"
#: Who wrote the message of this turn, as Hermes tells the memory provider.
_author: ContextVar = ContextVar("totalreclaw_turn_author", default=None)
#: Set when another agent started this ``hermes chat`` for one message. Hermes
#: takes it away before the turn, so it is read when the plugin loads.
_STARTED_BY = os.environ.get("HERMES_TURN_AUTHOR", "")


def _gateway() -> Any:
    """The running gateway, also before its first turn. The module alone says
    nothing: the command line imports it too."""
    for name in ("gateway.run", "__main__"):  # ``python -m gateway.run``
        ref = getattr(sys.modules.get(name), "_gateway_runner_ref", None)
        if callable(ref) and ref() is not None:
            return ref()
    return None


def _gateway_runs() -> bool:
    return _gateway() is not None


def _host_session() -> tuple:
    """The host's session values for this call, all as strings, and whether
    this process serves chats. When it does, a call without any value is not
    the command line. When Hermes does not tell, it counts as serving chats."""
    global _host_missing_logged
    try:
        ctx = importlib.import_module("gateway.session_context")
        read, engaged = ctx.get_session_env, ctx.session_context_engaged
    except (ImportError, AttributeError) as exc:
        if not _host_missing_logged:
            _host_missing_logged = True
            logger.warning(
                "TotalReclaw: Hermes does not say which chat this is (%s); memory is off where that is "
                "not known", type(exc).__name__)
        return {**dict.fromkeys(_ENV, ""), "missing": "1"}, True
    serves = bool(engaged()) or _gateway_runs()
    bound = getattr(ctx, "bound_session_env", None)
    if bound is None and hasattr(ctx, "_VAR_MAP"):  # Hermes 0.22
        bound = lambda name: "" if (v := ctx._VAR_MAP[name].get()) is ctx._UNSET else v  # noqa: E731
    # A gateway that was started from a chat's shell or a job inherits the
    # values of that chat in its environment. They say nothing about this call.
    inherit = not serves or bound is None
    host = {}
    for key, name in _ENV.items():
        try:
            host[key] = str((read(name, "") if inherit else bound(name)) or "")
        except KeyError:  # a name this Hermes does not have
            host[key] = ""
    return host, serves


def turn_author(author_id: Any, name: Any, is_bot: Any) -> None:
    """Hermes tells the memory provider this at the start of each turn."""
    _author.set({"id": author_id, "name": name, "is_bot": is_bot})


def _agent(platform: str, who: Any) -> Chat:
    """Another agent. Without a name of its own (an ``ip:`` can be anybody's)
    the id is ``<platform>:?``, which the owner cannot allow."""
    who = str(who or "").strip()
    return Chat(AGENT, _group_id(platform, "?" if not who or who.startswith("ip:") else who))


def _sender(host: dict) -> tuple:
    """The other agent that wrote the message of this turn, and its name. Raises
    when Hermes says something that cannot be read."""
    # Set for every turn of the gateway, before the first hook.
    of_gateway = getattr(sys.modules.get("gateway.session_ingress"), "admission_author", None)
    found = [_author.get(), of_gateway.get() if of_gateway else None]
    if _STARTED_BY and not _gateway_runs():
        found.append({**json.loads(_STARTED_BY), "is_bot": True})
    author = next((a for a in found if a and a.get("is_bot")), None)
    who = str((author or {}).get("id") or "")
    if author is None or who.startswith("kanban:"):  # a worker of the task board, see _board_worker
        return None, ""
    if who.startswith("bot:"):
        return _agent("bot", who), author.get("name")
    return _agent("a2a" if host["source"] == "a2a" else host["platform"] or "bot", who), author.get("name")


def _chats_of(platform: str, chat_type: str, chat_id: str, key: str, user_id: str = "") -> list:
    """Every chat these values name; empty when they say nothing."""
    if "a2a" in (platform.strip().lower(), *key.split(":")[2:3]):
        # The other agent chooses the id of the conversation; Hermes checks who it is.
        return [_agent("a2a", user_id)]
    if key.split(":")[2:3] == ["detached"]:
        return [Chat(CONTINUED)]  # after ``/new`` in its chat
    by_key = chat_of_key(key, chat_id)
    chat = classify(platform, chat_type, chat_id) if platform else None
    if chat and by_key and not chat_type and chat.kind == UNKNOWN:
        chat = None  # the key says more
    return [c for c in (chat, by_key) if c]


def _bound_chats(host: dict, serves: bool) -> list:
    """What the session of this call says."""
    found = _chats_of(host["platform"], host["chat_type"], host["chat_id"], host["session_key"], host["user_id"])
    source, key = host["source"].strip().lower(), host["session_key"]
    if found or not (source or key):
        return found
    # The terminal UI and the desktop app bind a source without a platform; an
    # editor binds only its session id, in a process of its own.
    if source in LOCAL_PLATFORMS or (not source and "acp_adapter.server" in sys.modules):
        return [Chat(DIRECT)]
    # ``hermes --source <label>`` on the command line is no session. In the app
    # the source is the platform where the conversation was begun.
    return [Chat(CONTINUED if source else UNKNOWN)] if serves else []


def _chat_of_target(platform: Any, chat_id: Any) -> Chat:
    """The chat a scheduled job was made in or delivers to."""
    if str(platform).strip().lower() == "a2a":
        return _agent("a2a", "")  # only the id of the conversation is known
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
    # No origin: made on the command line, over HTTP, by a board worker or by
    # a background task of a group.
    origin = job.get("origin")
    source = _chat_of_target(origin.get("platform"), origin.get("chat_id")) if origin else Chat(UNKNOWN)
    targets, missing = [], False
    for failure in (False, True):  # a failure can be reported to another chat
        found = [t for t in _resolve_delivery_targets(job, for_failure=failure) if t]
        targets += [_chat_of_target(t.get("platform"), t.get("chat_id")) for t in found]
        missing |= not found and not _stays_local((failure and job.get("failure_deliver")) or job.get("deliver"))
    if not jobs_allowed():
        return [source, *targets, *([Chat(UNKNOWN)] if missing else [])]
    # The owner's switch stands in for what is not known, never for a group.
    return [Chat(DIRECT) if source.kind == UNKNOWN else source, *targets]


def _stays_local(deliver: Any) -> bool:
    """The answer goes to no chat, only into the job's own log."""
    lanes = deliver if isinstance(deliver, (list, tuple)) else [deliver]
    return all(str(lane or "local").strip().lower() == "local" for lane in lanes)


def _board_worker() -> bool:
    """Set in every worker of the task board and in all it starts. Nothing says
    who made the task, and a group can make one. A worker is a process of its
    own; a gateway that was started by one is not a worker."""
    return bool(os.environ.get("HERMES_KANBAN_TASK", "").strip()) and not _gateway_runs()


def _chats(host: dict, serves: bool, identity: Optional[Mapping[str, Any]], hint: str) -> list:
    """Every chat that has a say in this call."""
    if _board_worker() and not jobs_allowed():
        return [Chat(UNKNOWN)]
    ident = {k: str(v) for k, v in (identity or {}).items() if isinstance(v, (str, int)) and v}
    platform = ident.get("platform", "")
    if "cron" in (platform, hint) or host["cron"] == "1":
        return _cron_chats()
    found = _bound_chats(host, serves)
    # ``subagent`` and ``gateway`` name no chat: the parent's values count.
    # Hermes writes ``cli`` for an agent without a platform; in a gateway that
    # is no chat either.
    no_chat = ["subagent", "gateway"]
    if serves and not found and ("missing" not in host or _gateway_runs()):
        no_chat.append("cli")
    if platform and platform not in no_chat:
        found += _chats_of(
            platform, ident.get("chat_type", ""), ident.get("chat_id", ""),
            ident.get("gateway_session_key", ""), ident.get("user_id", ""),
        )
    if not found and hint not in no_chat:
        found = _chats_of(hint, "", "", "")
    if _board_worker():  # the switch stands in for the missing chat, never for a group
        return [c for c in found if c.kind == GROUP] or [Chat(DIRECT)]
    # Nothing is known. The command line is one process for one person; in a
    # gateway this is a background task whose chat cannot be found.
    return found or [Chat(UNKNOWN if serves else DIRECT)]


def chat_key(conversation_id: Optional[str]) -> tuple:
    """The chat of this call, for work that outlives a session: platform and
    chat id; the command line is one chat. A session id only when Hermes names
    no chat."""
    host, _ = _host_session()
    platform, chat_id = host.get("platform", ""), host.get("chat_id", "")
    if chat_id:
        return (platform, chat_id)
    if platform in ("", "cli") and "missing" not in host:
        return ("cli", "")
    return ("session", conversation_id)


#: The kind when one Hermes process serves several profiles.
PROFILES = "profiles"
PROFILES_CODE = "memory_off_several_profiles"
PROFILES_NOTE = (
    "This Hermes serves several profiles, so I do not use memory here. Run each "
    "profile alone: `gateway.standalone: true` in each other profile, and no "
    "`gateway.multiplex_profiles: true` in the default one."
)


def _profile_bound() -> bool:
    """Hermes says which profile this call is for."""
    override = getattr(sys.modules.get("hermes_constants"), "get_hermes_home_override", None)
    return bool(override and override())


#: What chooses the vault. The process has one value of each, for all profiles.
_VAULT_SETTINGS = (
    "TOTALRECLAW_CREDENTIALS_PATH", "TOTALRECLAW_STATE_DIR", "TOTALRECLAW_RECOVERY_PHRASE",
    "TOTALRECLAW_CREDENTIALS_PROVIDER", "TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH",
    "TOTALRECLAW_EXTERNAL_CREDENTIALS_JSON", "TOTALRECLAW_SERVER_URL",
)


def _same_vault() -> bool:
    """The profile of this call has the vault settings of the process. A failure
    means no."""
    try:
        constants = sys.modules["hermes_constants"]
        profile = Path(constants.get_hermes_home_override()).resolve()
        routing = getattr(constants, "get_routing_process_hermes_home", None)
        own = Path(routing() if routing else os.environ.get("HERMES_HOME") or "~/.hermes")
        own = own.expanduser().resolve()
        if profile == own:
            return True
        theirs = _read_hermes_env_file(profile / ".env")
        ours = _read_hermes_env_file(own / ".env")
        return all(
            theirs[k] == os.environ.get(k) if k in theirs else k not in ours
            for k in _VAULT_SETTINGS
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("TotalReclaw: cannot read the settings of this profile (%s)", type(exc).__name__)
        return False


#: The notice about several profiles is shown once in this time.
_NOTICE_EVERY_S = 86400
_NOTICE_FILE = "profiles_notice"
PROFILES_CHAT_NOTICE = (
    "## TotalReclaw automatic memory is off\n"
    "Tell the user, in one or two sentences: \"As soon as you have a second Hermes profile, "
    "TotalReclaw's automatic memory is off, unless each profile runs alone "
    "(`gateway.standalone: true` in each other profile, and `gateway.multiplex_profiles: true` "
    "removed from the default one). Tools that need no model still work.\""
)
_noticed_at = 0.0


def profiles_notice(chat: Decision) -> Optional[str]:
    """For a direct chat that lost automatic memory to several profiles: what to
    tell the user, at most once a day. ``None`` otherwise."""
    global _noticed_at
    if chat.kind != PROFILES or not chat.direct or chat.job:
        return None
    now = time.time()
    path = _state_dir() / _NOTICE_FILE
    try:
        if now - max(_noticed_at, path.stat().st_mtime) < _NOTICE_EVERY_S:
            return None
    except OSError:
        if now - _noticed_at < _NOTICE_EVERY_S:
            return None
    _noticed_at = now
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    except OSError as exc:
        logger.debug("TotalReclaw: notice not noted (%s)", type(exc).__name__)
    return PROFILES_CHAT_NOTICE


def decide(
    identity: Optional[Mapping[str, Any]] = None, platform: Any = None, explicit: bool = False,
) -> Decision:
    """May this conversation use memory? *identity* is what the provider's
    ``initialize()`` got; *platform* is what a turn hook got; *explicit* is a
    tool call. With several profiles in one process only a tool call whose
    profile is known may. Never raises; a failure means no."""
    chat = _decide_chat(identity, platform)
    if several_profiles() and not (explicit and _profile_bound() and _same_vault()):
        # The group rule is the same: a note from a group stays marked.
        return Decision(
            False, PROFILES, chat.group_id, chat.job, from_group=of_a_group(chat),
            direct=chat.allowed and not chat.groups,
        )
    return chat


def _decide_chat(identity: Optional[Mapping[str, Any]], platform: Any) -> Decision:
    """The answer of :func:`decide` by the chat alone."""
    # With ``plugins.isolation: host`` Hermes runs plugins in a process of their
    # own, and tells it nothing about the chat.
    if os.environ.get("HERMES_PLUGIN_HOST_PROCESS"):
        return Decision(False, UNKNOWN)
    try:
        host, serves = _host_session()
        hint = platform.strip().lower() if isinstance(platform, str) else ""
        job = _board_worker() or host["cron"] == "1" or "cron" in (hint, (identity or {}).get("platform"))
        groups = []
        chats = _chats(host, serves, identity, hint)
        sender, _ = _sender(host)
        # In a group everybody can write, also a bot of the platform. An agent
        # that Hermes itself brings gets the answer, wherever that is.
        if sender and (sender.group_id.startswith("bot:") or all(c.kind != GROUP for c in chats)):
            chats.append(sender)
        for chat in chats:
            if chat.kind == DIRECT:
                continue
            if not is_allowed(chat.group_id):
                return Decision(False, chat.kind, chat.group_id, job)
            groups.append(chat.group_id)
        return Decision(True, GROUP, groups[-1], job, tuple(groups)) if groups else Decision(True, DIRECT, None, job)
    except Exception as exc:  # noqa: BLE001 - fail closed
        logger.warning("TotalReclaw: cannot tell what chat this is (%s); memory is off for this call", type(exc).__name__)
        return Decision(False, UNKNOWN)


#: When the running turn of a conversation was said, and the oldest message in
#: its history, by session id and key.
_said_at: "OrderedDict[str, tuple]" = OrderedDict()
_MAX_TURNS = 1000


def _ms(timestamp: Any) -> Optional[int]:
    return int(timestamp * 1000) if isinstance(timestamp, (int, float)) and timestamp > 0 else None


def turn_began(session_id: Any = "", history: Any = None) -> None:
    """Note when this turn was said, before anything can change. A turn that
    was said while memory was off is not saved, also when the owner allows the
    group before the turn ends. Hermes gives the time of the message. Never
    raises."""
    try:
        # Hermes tells the author after this, and not in every turn. What is
        # there now is of an earlier one (see ``_asker``).
        author = _author.get()
        if author:
            author["earlier"] = True
        now = int(time.time() * 1000)
        # Hermes keeps the time of what a person said; a compaction's summary has none.
        times = [_ms(m.get("timestamp")) for m in history or [] if isinstance(m, dict) and m.get("role") == "user"]
        said = min((times[-1] if times else None) or now, now)
        _note_time(session_id, said, min([said, *(at or 0 for at in times[:-1])]))
    except Exception as exc:  # noqa: BLE001 - then the time is not known, which counts as older
        logger.debug("TotalReclaw: time of the turn not noted (%s)", type(exc).__name__)


def user_message(history: Any, turn_id: Any = None) -> Any:
    """What tells the user's message of this turn from the one before: its time,
    or the turn id of Hermes. ``""`` when Hermes started the turn itself or a
    sub-agent runs it, ``None`` when Hermes gives neither."""
    if _made_by_hermes(history) or _is_sub_agent():
        return ""
    said = [m.get("timestamp") for m in history or [] if isinstance(m, dict) and m.get("role") == "user"]
    return (said[-1] if said else None) or turn_id or None


def turn_was_off(session_id: Any = "") -> None:
    """This turn began while memory was off here."""
    _note_time(session_id, 0, 0)


def _turn_keys(session_id: Any) -> list:
    """The session id can change in a turn (compaction); the key does not."""
    return [k for k in (_host_session()[0]["session_key"], str(session_id or "")) if k]


def _note_time(session_id: Any, said: int, oldest: int) -> None:
    for key in _turn_keys(session_id):
        _said_at.pop(key, None)
        _said_at[key] = (said, oldest)
    while len(_said_at) > _MAX_TURNS:
        _said_at.popitem(last=False)


def turn_groups(chat: Decision, session_id: Any = "") -> dict:
    """What the messages of this turn carry (``chat_groups.may_use``)."""
    if not chat.groups:
        return {}
    return dict.fromkeys(chat.groups, _earliest(session_id, 0))


def _earliest(session_id: Any, which: int) -> Optional[int]:
    """A sub-agent's turn writes under the same key, so the earliest counts."""
    return min((_said_at[k][which] for k in _turn_keys(session_id) if k in _said_at), default=None)


def may_copy_note(chat: Decision, session_id: Any = "") -> bool:
    """Hermes writes its own notes from the whole conversation. When that holds
    text from a time when memory was off here, a note is not copied."""
    if not chat.allowed or not chat.groups:
        return chat.allowed
    return history_is_new(dict.fromkeys(chat.groups, _earliest(session_id, 1)))


def of_a_group(chat: Decision) -> bool:
    """Is this a group, a chat the owner can allow like one, or a conversation
    that can come from a group?"""
    return chat.kind in (GROUP, CONTINUED) or bool(chat.group_id) or chat.from_group


def sender_is_off() -> bool:
    """Did another agent that is not allowed write the message of this turn?"""
    try:
        sender, _ = _sender(_host_session()[0])
        return sender is not None and not is_allowed(sender.group_id)
    except Exception:  # noqa: BLE001 - memory is off for this turn too, see decide
        return True


def conversation_key() -> Optional[str]:
    """What stays the same when Hermes gives the conversation a new id. The
    command line has one conversation; a gateway without a key has many."""
    host, serves = _host_session()
    return host["session_key"] or (None if serves else "")


def note_group() -> None:
    """Put the group of the running turn on the owner's list. Never raises."""
    try:
        host, _ = _host_session()
        sender, name = _sender(host)
        if sender:
            note_seen(sender.group_id, name)
        if host["cron"] == "1" or not host["platform"]:
            return
        for chat in _bound_chats(host, True):
            if chat.kind != DIRECT:
                note_seen(chat.group_id, host["chat_name"])
    except Exception as exc:  # noqa: BLE001
        logger.debug("TotalReclaw: group not noted (%s)", type(exc).__name__)


def user_note(chat: Decision) -> str:
    """The sentence for the user. It never says whether a memory exists."""
    if chat.kind == PROFILES:
        return PROFILES_NOTE
    if chat.job:
        return JOB_NOTE
    if chat.kind == AGENT:
        return AGENT_NOTE
    if chat.kind == GROUP:
        return USER_NOTE
    return UNKNOWN_NOTE if chat.group_id else NO_CHAT_NOTE


def turn_context(chat: Decision) -> str:
    return (
        "## TotalReclaw memory is off in this chat\n"
        "Do not call the TotalReclaw tools here. If somebody asks you to remember, "
        f'recall, change or forget something, answer: "{user_note(chat)}" '
        "Never say that there are no memories."
    )


def refusal(chat: Decision) -> str:
    """What a tool answers instead of touching the vault."""
    code = PROFILES_CODE if chat.kind == PROFILES else ERROR_CODE
    return json.dumps({"error": code, "user_note": user_note(chat)})


NO_SENDER_NOTE = (
    "Nothing was changed. Hermes does not say who wrote this message, so a yes "
    "cannot be taken in this group. Tell the user that the owner can do this in "
    "a direct chat or in the terminal."
)


def _asker(shared: bool) -> str:
    """Who wrote the message of this turn, or ``""`` when Hermes does not say.
    *shared*: the chat is not a direct one."""
    try:
        author = _author.get()
        if author and author.get("earlier") and author.get("is_bot"):
            return ""  # nothing says that the agent wrote this message too
        host, _ = _host_session()
        sender, _ = _sender(host)
        if sender:
            return sender.group_id
        names = getattr(sys.modules.get("gateway.session_context"), "_VAR_MAP", {})
        if _ENV["actor_id"] in names:
            # Empty when the message of another person joined the turn.
            who = host["actor_id"].strip()
        else:
            # The user of the session. In a session that members share, a
            # message of another one can run or join under this name.
            who = host["user_id"].strip()
            # A session of one person ends with their id, which can hold a colon.
            own = tuple(f":{i}" for i in (who, host["user_id_alt"].strip()) if i)
            if shared and not (own and host["session_key"].endswith(own)):
                who = ""
        return f"{host['platform']}:{who}" if who else ""
    except Exception as exc:  # noqa: BLE001 - not known
        logger.debug("TotalReclaw: sender not known (%s)", type(exc).__name__)
        return ""


def as_asker(chat: Decision, handler: Callable[..., Any], args: Any, kwargs: dict) -> Callable[[], Any]:
    """The tool call, to be awaited, with the sender of this turn noted for its
    confirmations. Call it in the host's own context."""
    shared = bool(chat.groups)
    who = _asker(shared)

    async def run() -> Any:
        with asking(who, shared), one_call():
            result = await handler(args, **kwargs)
        return _no_yes_here(result) if shared and not who else result

    return run


def _no_yes_here(result: Any) -> Any:
    """A question that no later message could answer: say so instead."""
    try:
        out = json.loads(result)
        consent = out.pop("disclosure_token", None)  # an import, its message names it
        if consent:
            out["message"] = NO_SENDER_NOTE
        if not out.pop("confirm_token", None) and not consent:
            return result
    except (TypeError, ValueError, AttributeError):
        return result
    return json.dumps({**out, "next_step": NO_SENDER_NOTE})


def gated(handler: Callable[..., Any]) -> Callable[..., Any]:
    """*handler* (an async tool) behind the gate. The gate is asked when the
    host makes the call, in the host's own context."""

    async def _refuse(chat: Decision) -> str:
        return refusal(chat)

    def call(args: Any, **kwargs: Any) -> Any:
        chat = decide(explicit=True)
        return as_asker(chat, handler, args, kwargs)() if chat.allowed else _refuse(chat)

    return call


def owner_command(raw_args: str = "", platform: Any = None, **_kwargs: Any) -> str:
    """``/totalreclaw-groups``. A typed command and not a tool, so that text in
    a page or a memory cannot allow a group. Only in a direct chat."""
    note_group()
    if decide(platform=platform).kind != DIRECT:
        return "Please use this command in our direct chat, or run `totalreclaw groups` in the terminal."
    return _owner_command(raw_args)


def _is_sub_agent() -> bool:
    try:
        from agent.delegation_context import is_delegated_child_context  # type: ignore[import-not-found]
    except ImportError:
        return False
    return bool(is_delegated_child_context())


def _may_be_the_owner() -> bool:
    """Hermes names an owner only as an admin of direct chats
    (``allow_admin_from``). With such a list, the person who writes has to be
    on it; without one, everybody who may write directly counts."""
    runner = _gateway()
    if runner is None:
        return True
    try:
        from gateway.config import Platform  # type: ignore[import-not-found]
        from gateway.slash_access import policy_for_runner_source  # type: ignore[import-not-found]

        host, _ = _host_session()
        source = SimpleNamespace(platform=Platform(host["platform"]), chat_type="dm", profile=host["profile"])
        return bool(policy_for_runner_source(runner, source).is_admin(host["user_id"]))
    except Exception as exc:  # noqa: BLE001 - not told
        logger.debug("TotalReclaw: admins of this chat not known (%s)", type(exc).__name__)
        return True


def _open_notice(platform: Any, due: Any = notice) -> Optional[str]:
    """The notice, when it is due and the owner reads this turn: only in a
    direct chat, not in a scheduled job or a sub-agent. Never raises."""
    try:
        text = due()
        if not text or _is_sub_agent():
            return None
        chat = decide(platform=platform)
        return text if chat.kind == DIRECT and not chat.job and _may_be_the_owner() else None
    except Exception:  # noqa: BLE001
        return None


def _made_by_hermes(history: Any) -> bool:
    """Hermes starts turns itself: a finished background command, a message of
    another plugin, a heartbeat. They run in the chat they belong to and answer
    there, so the chat decides about memory. But nobody wrote, so they are no
    place for a notice."""
    last = history[-1] if isinstance(history, list) and history else None
    return isinstance(last, dict) and bool(last.get("display_kind"))


def group_notice(platform: Any = None, history: Any = None) -> Optional[str]:
    """What a turn gets to tell the owner about the rule. It comes in every
    turn until an answer names the command (:func:`answer_given`) or the owner
    uses it, three times at most."""
    if _made_by_hermes(history):
        return None
    text, given = _open_notice(platform, broken_notice), broken_notice_given
    if not text:
        text, given = _open_notice(platform), notice_given
    if not text:
        return None
    given()
    return f'## TotalReclaw notice\nStart your answer with this sentence, word for word: "{text}"'


def answer_given(answer: Any, platform: Any = None) -> None:
    """After a turn: did the owner get to read the notice?"""
    if not isinstance(answer, str):
        return
    if GROUPS_FILENAME in answer and _open_notice(platform, broken_notice):
        broken_notice_shown()
    elif f"/{COMMAND}" in answer and _open_notice(platform):
        notice_shown()
