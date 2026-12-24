"""Which chats may use memory.

Memory works in direct chats. Groups need to be allowed by the owner.

This module holds the two parts that do not depend on an agent host: what kind
of chat it is (:func:`classify`, :func:`kind_of_id`) and the two local files.
The cases are shared with the other clients in
``tests/parity/fixtures/chat-groups-v1.json``.

``groups.json`` (what is allowed) is written only when the owner allows or
blocks a group. ``groups-seen.json`` (what the owner can pick from) is written
by the agent hosts while they run. They are two files so that a host that notes
a group can never write back an old list of allowed groups.
"""
from __future__ import annotations

import contextvars
import json
import logging
import os
import re
import tempfile
import time
import unicodedata
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator, Optional

logger = logging.getLogger(__name__)

DIRECT = "direct"
GROUP = "group"
UNKNOWN = "unknown"

#: Hosts' own surfaces, where only the owner of the machine or account writes.
LOCAL_PLATFORMS = frozenset({"acp", "api_server", "cli", "desktop", "local", "tui"})
#: Platforms where "direct" means a chat with one person. Elsewhere the word can
#: stand for another agent or an open topic, so there it does not count.
PERSON_PLATFORMS = frozenset({
    "bluebubbles", "buzz", "dingtalk", "discord", "email", "feishu", "google_chat", "irc", "line", "matrix",
    "mattermost", "photon", "qqbot", "signal", "simplex", "slack", "sms", "teams", "telegram", "wecom",
    "wecom_callback", "weixin", "whatsapp", "whatsapp_cloud", "yuanbao",
})
_DIRECT_TYPES = frozenset({"dm", "direct"})
#: Platforms on which every address is one person.
_PERSONAL_PLATFORMS = frozenset({"email", "sms"})

GROUPS_FILENAME = "groups.json"
SEEN_FILENAME = "groups-seen.json"
MAX_SEEN = 20
_MAX_NAME = 40
_MAX_ID = 300
_STALE_LOCK_S = 10.0


@dataclass(frozen=True)
class Chat:
    """What a conversation is. ``group_id`` is what the owner can allow."""

    kind: str
    group_id: Optional[str] = None


def _clean(value: Any) -> str:
    return str(value).strip().lower() if value is not None else ""


_ADDRESS_WORDS = re.compile(r"^(group|channel|room|conversation|chat):")


def group_id(platform: Any, chat_id: Any) -> Optional[str]:
    """``<platform>:<chat id>``, lower case; ``None`` when a part is missing.
    The same group gets the same id on every host: words such as ``group:`` in
    front of the id are removed, and a topic or thread follows its group. A
    Discord thread is its own place."""
    p, c = _clean(platform), _clean(chat_id)
    c = _ADDRESS_WORDS.sub("", c.removeprefix(f"{p}:"))
    if p != "discord":
        c = re.sub(r":(topic|thread):.*$", "", c)
    return f"{p}:{c}" if p and c else None


def kind_of_id(platform: Any, chat_id: Any) -> Optional[str]:
    """What the id alone says; ``None`` when it does not tell."""
    p, c = _clean(platform), _clean(chat_id)
    if not c:
        return None
    if c.removeprefix(f"{p}:").startswith(("group:", "channel:")):
        return GROUP
    if p in _PERSONAL_PLATFORMS:
        return DIRECT
    if p == "telegram":
        if c.startswith("-"):
            return GROUP
        return DIRECT if c.isdigit() else None
    if p == "slack":
        return {"d": DIRECT, "c": GROUP, "g": GROUP}.get(c[0])
    if p.startswith("whatsapp"):
        if c.endswith("@g.us"):
            return GROUP
        return DIRECT if c.endswith(("@s.whatsapp.net", "@lid")) else None
    if p == "teams" and "@thread." in c:
        return GROUP  # Hermes says "dm" when Teams sends no type
    return None


def classify(platform: Any, chat_type: Any, chat_id: Any) -> Chat:
    """The chat behind a message, from what the host says about it."""
    p, t = _clean(platform), _clean(chat_type)
    gid = group_id(p, chat_id)
    if p in LOCAL_PLATFORMS and (not t or t in _DIRECT_TYPES):
        return Chat(DIRECT)
    if not t:
        return Chat(UNKNOWN, gid)
    if t not in _DIRECT_TYPES:
        return Chat(GROUP, gid)
    # The host says "direct". Hermes says that for a Slack group DM too, so on
    # Slack the id has to agree; elsewhere it only must not contradict.
    by_id = kind_of_id(p, chat_id)
    if by_id == GROUP:
        return Chat(GROUP, gid)
    if p not in PERSON_PLATFORMS or (p == "slack" and by_id != DIRECT):
        return Chat(UNKNOWN, gid)
    return Chat(DIRECT)


def _id_in_key(platform: str, rest: list) -> str:
    """The chat id at the end of a session key: ``[<workspace>:]<chat id>[:...]``."""
    if platform == "slack":  # a workspace id (T... or E...) can come first
        return next((p for p in rest if p[:1] in ("c", "d", "g")), "")
    if rest and rest[0] in ("group", "channel"):
        rest = rest[1:]
    if platform == "discord" and rest[1:2] == ["thread"]:
        return ":".join(rest[:3])
    # ``!room:server`` and ``19:abc@thread.v2`` hold a colon.
    two = platform == "teams" or (rest and rest[0].startswith("!"))
    return ":".join(rest[:2 if two else 1])


def chat_of_key(key: Any, chat_id: Any = None) -> Optional[Chat]:
    """The chat that a session key names: ``agent:<profile>:<platform>:<type>[:...]``.
    ``None`` when the key does not tell. *chat_id* is what the host says about
    the chat; it is used when it stands in the key."""
    parts = _clean(key).split(":")
    if len(parts) < 4 or parts[0] != "agent":
        return None
    platform, word, rest = parts[2], parts[3], parts[4:]
    if platform in ("main", "detached", "subagent", "cron"):
        return None
    if platform in _DIRECT_TYPES:
        return Chat(DIRECT)
    if word.endswith("@g.us"):
        return classify(platform, GROUP, word)
    known = _clean(chat_id)
    if not known or f":{known}:" not in f":{':'.join(rest)}:":
        known = _id_in_key(platform, rest)
    return classify(platform, word, known)


def _today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _state_dir() -> Path:
    override = os.environ.get("TOTALRECLAW_STATE_DIR")
    return Path(override) if override else Path.home() / ".totalreclaw"


def groups_path() -> Path:
    return _state_dir() / GROUPS_FILENAME


def seen_path() -> Path:
    return _state_dir() / SEEN_FILENAME


def _read(path: Path, key: str, *, optional: bool = False) -> dict:
    """The file, with a list under *key*. Missing file, or *optional* and no
    such key: an empty list. Anything else raises ``ValueError`` or ``OSError``."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {key: []}
    if optional and isinstance(data, dict):
        data.setdefault(key, [])
    if not isinstance(data, dict) or not isinstance(data.get(key), list):
        raise ValueError(f"{path.name} has no list {key!r}")
    return data


_broken_logged = False


def _settings() -> Optional[dict]:
    """``groups.json``, or ``None`` when it is there but cannot be read. Then no
    group is allowed, but nothing that waits is given up either: an editor that
    is saving, or a comma too many, is not the owner's "no"."""
    global _broken_logged
    try:
        data = _read(groups_path(), "allowed", optional=True)
    except (OSError, ValueError, RecursionError) as exc:
        if not _broken_logged:
            _broken_logged = True
            logger.warning(
                "TotalReclaw: %s cannot be read (%s); memory is off in all groups until it can. What waits is kept",
                GROUPS_FILENAME, type(exc).__name__)
        return None
    _broken_logged = False
    return data


def _allowed_in(data: Optional[dict]) -> frozenset:
    return frozenset(_clean(e) for e in (data or {}).get("allowed", []) if isinstance(e, str) and e.strip())


def allowed_groups() -> frozenset:
    """The ids the owner allowed. Empty when the file is missing or unreadable."""
    return _allowed_in(_settings())


def jobs_allowed() -> bool:
    """The owner's switch ``"jobs": true`` for work that no chat stands behind."""
    return (_settings() or {}).get("jobs") is True


#: ``<platform>:?`` is a sender without an id: nobody can allow it.
NO_ID = ":?"


def is_allowed(gid: Optional[str]) -> bool:
    return bool(gid) and not gid.endswith(NO_ID) and gid in allowed_groups()


#: The owner's command in a direct chat.
COMMAND = "totalreclaw-groups"


# --- text that waits ---------------------------------------------------------
# A message from a group carries ``groups``: the id of each group it belongs to
# and when it was said (ms since 1970; ``None``: not known; 0: while memory was
# off in that chat). A message of a
# direct chat carries nothing. So do facts and summaries that wait for a retry.

#: The groups whose messages the running extraction or summary reads. What a
#: retry queue keeps from it carries them (``agent.pending_store``).
GROUPS_IN_WORK: contextvars.ContextVar = contextvars.ContextVar("totalreclaw_groups_in_work", default=None)


def _since_in(data: dict) -> dict:
    """When the owner allowed each group, in ms since 1970."""
    since = data.get("since")
    return {
        _clean(g): at for g, at in (since if isinstance(since, dict) else {}).items()
        if type(at) in (int, float) and at > 0
    }


def _changed_at() -> int:
    """The last change of ``groups.json``, in ms: the time for a group that was
    allowed by hand."""
    return int(groups_path().stat().st_mtime * 1000)


def history_is_new(groups: dict) -> bool:
    """Was every message of a conversation said after its groups were allowed?
    *groups* holds the time of the oldest one. Never raises; a failure means no."""
    try:
        since = _since_in(_settings() or {})
        return all(said_after(at, since.get(g) or _changed_at()) for g, at in groups.items())
    except OSError:
        return False


def said_after(at: Any, since: Any) -> bool:
    """Text counts only if memory was on in its chat when it was said. *since*
    is when the owner allowed the group; without it there is no limit. Text
    without a time counts as older."""
    if at == 0:
        return False
    if not isinstance(since, (int, float)) or not since:
        return True
    return isinstance(at, (int, float)) and at > since


def may_use(groups: Any) -> Optional[bool]:
    """May text of these groups be read and stored now? ``None``: the file
    cannot be read, so keep the text and ask again later."""
    if not groups:
        return True
    data = _settings()
    if data is None:
        return None
    if not isinstance(groups, dict):
        return False
    allowed, since = _allowed_in(data), _since_in(data)
    return all(g in allowed and said_after(at, since.get(g)) for g, at in groups.items())


def screen(items: Iterable[Any]) -> Optional[list]:
    """*items* (messages, or entries of a queue) without those of a group that
    is not allowed now. ``None`` when that is not known for one of them."""
    kept = []
    for item in items:
        use = may_use(item.get("groups")) if isinstance(item, dict) else True
        if use is None:
            return None
        if use:
            kept.append(item)
    return kept


def groups_of(messages: Iterable[Any]) -> dict:
    """The groups these messages come from, each with the earliest time."""
    out: dict = {}
    for m in messages:
        groups = m.get("groups") if isinstance(m, dict) else None
        for g, at in (groups if isinstance(groups, dict) else {}).items():
            both = (at, out.get(g, at))  # 0 (memory was off) beats "not known"
            out[g] = 0 if 0 in both else None if None in both else min(both)
    return out


#: Hermes puts earlier messages of the channel in front of the new one.
_BEFORE_NEW_TEXT = ("\n[New message]\n", "\n[Current addressed message - answer only this unless it explicitly asks "
                    "you to use the observed context]\n")


def new_text(text: Any) -> Any:
    """The new message only, without what was said in the group before it."""
    if isinstance(text, str):
        for marker in _BEFORE_NEW_TEXT:
            text = text.rpartition(marker)[2]
    return text


def _write_json(path: Path, data: dict) -> None:
    """Replace *path* in one step, mode 0600."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)  # 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(data, indent=2, ensure_ascii=True) + "\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


@contextmanager
def _locked(path: Path) -> Iterator[None]:
    """The lock of *path* that all clients use: ``<file>.lock``, made only when
    it is not there. One older than 10 s was left behind by a crash. Raises
    ``FileExistsError`` when another writer keeps it."""
    lock = path.with_name(path.name + ".lock")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if _is_old(lock):
        # Two programs may see the same old lock. Only the one that makes the
        # guard file may remove it, and it looks at the lock again first.
        guard = lock.with_name(lock.name + ".take")
        if _is_old(guard):
            guard.unlink(missing_ok=True)
        _create(guard)
        try:
            if _is_old(lock):
                lock.unlink(missing_ok=True)
        finally:
            guard.unlink(missing_ok=True)
    for wait in (0.05, 0.1, 0.2, 0.4, None):
        try:
            _create(lock)
            break
        except FileExistsError:
            if wait is None:
                raise
            time.sleep(wait)
    try:
        yield
    finally:
        with suppress(OSError):  # what was written is written; a lock that stays gets old
            lock.unlink(missing_ok=True)


def _create(path: Path) -> None:
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))


def _is_old(path: Path) -> bool:
    try:
        return time.time() - path.stat().st_mtime > _STALE_LOCK_S
    except FileNotFoundError:
        return False


def _read_seen() -> dict:
    """``groups-seen.json`` with every field, also the ones this version does
    not know. Each entry has a number ``n``: "allow 2" means the group the owner
    saw as 2. Raises when the file is broken."""
    data = _read(seen_path(), "seen")
    seen = [dict(e) for e in data["seen"] if isinstance(e, dict) and isinstance(e.get("id"), str)]
    used = [e["n"] for e in seen if type(e.get("n")) is int]
    following = max([data["next"] if type(data.get("next")) is int else 1, *(n + 1 for n in used)])
    for e in seen:
        if type(e.get("n")) is not int:
            e["n"], following = following, following + 1
    return {**data, "seen": seen, "next": following}


def seen_groups() -> list[dict]:
    """Groups a message came from. Empty when unreadable."""
    try:
        return _read_seen()["seen"]
    except (OSError, ValueError, RecursionError):
        return []


def _replace_broken() -> dict:
    """Put a broken list aside as ``groups-seen.json.broken`` and start a new
    one. The numbers go on after the highest old one: a number that the owner
    saw never means another group. Raises when the file cannot be read."""
    text = seen_path().read_bytes().decode("utf-8", "replace")
    os.replace(seen_path(), seen_path().with_name(SEEN_FILENAME + ".broken"))
    logger.warning("TotalReclaw: %s was broken; a new list was started", SEEN_FILENAME)
    used = [int(n) for n in re.findall(r'"(?:n|next)"\s*:\s*(\d{1,9})', text)]
    return {"seen": [], "next": max(used, default=0) + 1}


def _clean_name(name: Any) -> str:
    """One short line without markup or links."""
    text = "".join(" " if unicodedata.category(ch)[0] == "C" or ch in "\u2028\u2029" else ch for ch in str(name or ""))
    text = re.sub(r"\b[a-z][a-z0-9+.-]*://\S*|www\.\S*", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"[<>\[\]()`*_~|#\"\\{}]", " ", text)
    return " ".join(text.split())[:_MAX_NAME]


def note_seen(gid: Optional[str], name: Any = None) -> None:
    """Remember that a message came from group *gid*, for the owner's list.
    Writes only when the group, its name or the day is new. A full list takes
    no new group, so that the groups already there stay. Never raises."""
    if not gid or len(gid) > _MAX_ID:
        return
    label = _clean_name(name)
    today = _today()

    def done(seen: list) -> bool:
        old = next((e for e in seen if e["id"] == gid), None)
        if old is None:
            return len(seen) >= MAX_SEEN
        return old.get("date") == today and label in ("", old.get("name"))

    try:
        try:
            if done(_read_seen()["seen"]):
                return
        except (ValueError, RecursionError):
            pass  # broken; replaced below
        with _locked(seen_path()):
            try:
                data = _read_seen()
            except (ValueError, RecursionError):
                data = _replace_broken()
            seen = data["seen"]
            if done(seen):
                return
            entry = next((e for e in seen if e["id"] == gid), None)
            if entry is None:
                entry = {"id": gid, "first": today, "n": data["next"]}
                data["next"] += 1
                seen.append(entry)
            entry.update(date=today, name=label or str(entry.get("name") or ""))
            _write_json(seen_path(), data)
    except Exception as exc:  # noqa: BLE001 - the list is a help, never a reason to fail
        logger.debug("TotalReclaw: group list not updated (%s)", type(exc).__name__)


#: So many turns get a notice at most, also when no answer shows it.
MAX_NOTICE_TURNS = 3
_told_broken: Optional[int] = None
_uncounted_turns = 0  # could not be written to disk
_broken_turns = (None, 0)  # which state of the broken file, turns


def _notice_turns(data: dict) -> int:
    turns = data.get("notice_tries")
    return turns if type(turns) is int else 0


def notice_given() -> None:
    """One more turn got the notice. The number is on disk, so a restart does
    not start again. Never raises."""
    global _uncounted_turns
    try:
        with _locked(seen_path()):
            data = _read_seen()
            _write_json(seen_path(), {**data, "notice_tries": _notice_turns(data) + 1})
    except Exception as exc:  # noqa: BLE001 - counted in this process
        _uncounted_turns += 1
        logger.debug("TotalReclaw: group notice not counted (%s)", type(exc).__name__)


def broken_notice_given() -> None:
    """One more turn got the notice about the file. Never raises."""
    global _broken_turns
    try:
        state = _changed_at()
    except OSError:
        return
    _broken_turns = (state, _broken_turns[1] + 1 if _broken_turns[0] == state else 1)
    if _broken_turns[1] >= MAX_NOTICE_TURNS:
        broken_notice_shown()


def broken_notice() -> Optional[str]:
    """What the owner has to know when ``groups.json`` cannot be read. None
    after :func:`broken_notice_shown`, until the file changes. Never raises."""
    try:
        if _settings() is not None or _told_broken == _changed_at():
            return None
    except OSError:
        return None
    return (
        f"I cannot read {GROUPS_FILENAME} in the TotalReclaw folder, so I use no memory in group chats until it is "
        "corrected. Nothing that waits is lost."
    )


def broken_notice_shown() -> None:
    global _told_broken
    try:
        _told_broken = _changed_at()
    except OSError:
        pass


def _open_notice() -> int:
    """How many groups the notice is about; 0 when it was shown or not due."""
    data = _read_seen()
    allowed = allowed_groups()
    if data.get("notice") or _notice_turns(data) + _uncounted_turns >= MAX_NOTICE_TURNS:
        return 0
    return sum(e["id"] not in allowed and not e["id"].endswith(NO_ID) for e in data["seen"])


def notice() -> Optional[str]:
    """The sentence that tells the owner about the rule, after a group that is
    not allowed was seen. None after :func:`notice_shown`. Never raises."""
    try:
        count = _open_notice()
    except (OSError, ValueError, RecursionError):
        return None
    if not count:
        return None
    groups = "1 group" if count == 1 else f"{count} groups"
    return (
        f"New: I no longer use memory in group chats. You use me in {groups}. "
        f"To allow one, send /{COMMAND}."
    )


def notice_shown() -> None:
    """The owner has read it: never show it again on this machine. Never raises."""
    try:
        if _read_seen().get("notice"):
            return
        with _locked(seen_path()):
            _write_json(seen_path(), {**_read_seen(), "notice": _today()})
    except Exception as exc:  # noqa: BLE001 - it is shown once more
        logger.debug("TotalReclaw: group notice not marked (%s)", type(exc).__name__)


# --- the owner's command ----------------------------------------------------

_HELP = "I know: list, allow <number>, block <number>, remove <number>, allow jobs, block jobs."


def _shown(gid: str) -> str:
    return "".join(ch if ch.isprintable() else "?" for ch in gid)


def _state(gid: str, on: bool) -> str:
    if gid.endswith(NO_ID):
        return "off. This sender gives no id, so I cannot allow it"
    return "on" if on else "off"


def _name(entry: dict) -> str:
    """The group chooses its name, so it always comes last."""
    return f" Name: {entry['name']}." if entry.get("name") else ""


def _list_text() -> str:
    allowed = allowed_groups()
    lines = ["Memory works in direct chats. Groups need to be allowed by the owner."]
    if _settings() is None:
        lines.append(f"{groups_path()} cannot be read. Until it is corrected, memory is off in all groups.")
    try:
        seen = _read_seen()["seen"]
    except (OSError, ValueError, RecursionError):
        seen = []
        lines.append(
            f"I cannot read the list of groups, {seen_path()}. Write to me in the group once, then try again. "
            "The full id of a group works without the list.")
    else:
        if not seen and not allowed:
            lines.append("I have not seen a group yet. Write to me in the group once, then try again.")
    lines += [
        f"{e['n']}. {_shown(e['id'])} (first seen {str(e.get('first') or e.get('date') or 'before')[:10]}): "
        f"{_state(e['id'], e['id'] in allowed)}.{_name(e)}"
        for e in seen
    ]
    lines += [f"{gid}: {_state(gid, True)}." for gid in sorted(allowed - {e["id"] for e in seen})]
    lines.append(f"Scheduled jobs: {'on' if jobs_allowed() else 'off'}.")
    if len(seen) >= MAX_SEEN:
        lines.append("The list is full. To make room: remove <number>.")
    return "\n".join([*lines, "To change one: allow <number> or block <number>."])


def _change_groups(change: Any) -> None:
    """Rewrite ``groups.json``. Other settings in it stay. A file that cannot be
    read raises: it is not replaced by a shorter list. ``since`` says when each
    group was allowed; a second "allow" does not change it."""
    with _locked(groups_path()):
        data = _read(groups_path(), "allowed", optional=True)
        before, since = _allowed_in(data), _since_in(data)
        by_hand = _changed_at() if before else 0
        change(data)
        now = int(time.time() * 1000)
        since = {g: since.get(g) or (by_hand if g in before else now) for g in sorted(_allowed_in(data))}
        if since or "since" in data:
            data["since"] = since
        _write_json(groups_path(), data)


def owner_command(args: Any = "") -> str:
    """``""`` lists the groups; ``allow N`` and ``block N`` change one, ``remove
    N`` blocks it and takes it off the list. *N* is the number from the list or
    the full id; a number is never used again for another group. ``allow jobs``
    and ``block jobs`` set the switch for jobs. The caller makes sure that the
    owner is asking."""
    answer = _run_command(args)
    if seen_groups():  # who uses the command knows the rule
        notice_shown()
    return answer


def _run_command(args: Any) -> str:
    words = str(args or "").split()
    if not words or words[0].lower() == "list":
        return _list_text()
    action, target = words[0].lower(), _clean(" ".join(words[1:])).rstrip(".")
    if action not in ("allow", "block", "remove") or not target:
        return _HELP
    on = action == "allow"
    if target == "jobs" and action != "remove":
        failed = _saved(lambda data: data.update(jobs=on))
        if not failed and jobs_allowed() != on:
            failed = f"Scheduled jobs: still {'off' if on else 'on'}. Please try again."
        return failed or (
            "Scheduled jobs: on. A job or a worker of the task board can now use your memory, also when I "
            "cannot tell who made it. Groups stay off unless you allow them."
            if on else "Scheduled jobs: off. A job uses memory only between direct chats."
        )
    # The same form as the gate asks for, so that "on" is true.
    platform, _, chat = target.partition(":")
    gid = group_id(platform, chat)
    entry = next((e for e in seen_groups() if str(e["n"]) == target or gid == e["id"]), None)
    if entry:
        gid = entry["id"]
    if not gid:
        problem = "This is no full id. It looks like telegram:-1001234567890." if ":" in target else (
            "There is no group with this number.")
        return f"{problem}\n{_list_text()}"
    label, name = _shown(gid), _name(entry or {})
    if on and gid.endswith(NO_ID):
        return f"{label}: {_state(gid, on)}.{name}"

    def change(data: dict) -> None:
        data["allowed"] = [e for e in data["allowed"] if not (isinstance(e, str) and _clean(e) == gid)]
        if on:
            data["allowed"].append(gid)

    failed = _saved(change)
    if failed:
        return failed
    if is_allowed(gid) != on:  # somebody else wrote the file, or it cannot be read
        return f"{label}: still {'off' if on else 'on'}. Please try again.{name}"
    if on:
        return (
            f"{label}: on. Everybody in this group who can talk to me can now read, change "
            f"and add to your memory.{name}"
        )
    if action == "block":
        return f"{label}: off. I no longer use memory there. What is already stored stays.{name}"
    try:
        with _locked(seen_path()):
            data = _read_seen()  # keeps ``next``: the number is not used again
            data["seen"] = [e for e in data["seen"] if e["id"] != gid]
            _write_json(seen_path(), data)
    except Exception as exc:  # noqa: BLE001
        logger.warning("TotalReclaw: %s not changed (%s)", SEEN_FILENAME, type(exc).__name__)
        return f"{label}: off. It is still on the list, because {seen_path()} cannot be read or written.{name}"
    return f"{label}: off and no longer on the list. It comes back, off, when somebody writes to me there.{name}"


def _saved(change: Any) -> Optional[str]:
    """None, or why nothing was changed."""
    try:
        _change_groups(change)
        return None
    except Exception as exc:  # noqa: BLE001
        logger.warning("TotalReclaw: %s not changed (%s)", GROUPS_FILENAME, type(exc).__name__)
        return f"Nothing was changed: {groups_path()} cannot be read or written."
