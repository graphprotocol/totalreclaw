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

import json
import logging
import os
import re
import tempfile
import time
import unicodedata
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator, Optional

logger = logging.getLogger(__name__)

DIRECT = "direct"
GROUP = "group"
UNKNOWN = "unknown"

#: Hosts' own surfaces, where only the owner of the machine or account writes.
LOCAL_PLATFORMS = frozenset({
    "acp", "api_server", "cli", "codex", "desktop", "gateway", "kanban", "local", "oneshot", "tool", "tui",
})
_DIRECT_TYPES = frozenset({"dm", "direct"})
#: Platforms on which every address is one person.
_PERSONAL_PLATFORMS = frozenset({"email", "sms"})

GROUPS_FILENAME = "groups.json"
SEEN_FILENAME = "groups-seen.json"
MAX_SEEN = 20
#: The owner's command in a direct chat.
COMMAND = "totalreclaw-groups"
_MAX_NAME = 40
_STALE_LOCK_S = 10.0
_MAX_ID = 300


@dataclass(frozen=True)
class Chat:
    """What a conversation is. ``group_id`` is what the owner can allow."""

    kind: str
    group_id: Optional[str] = None


def _clean(value: Any) -> str:
    return str(value).strip().lower() if value is not None else ""


def group_id(platform: Any, chat_id: Any) -> Optional[str]:
    """``<platform>:<chat id>``, lower case; ``None`` when a part is missing."""
    p, c = _clean(platform), _clean(chat_id)
    return f"{p}:{c}" if p and c else None


def kind_of_id(platform: Any, chat_id: Any) -> Optional[str]:
    """What the id alone says; ``None`` when it does not tell."""
    p, c = _clean(platform), _clean(chat_id)
    if not c:
        return None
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
    if p == "slack" and by_id != DIRECT:
        return Chat(UNKNOWN, gid)
    return Chat(DIRECT)


def _today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _state_dir() -> Path:
    override = os.environ.get("TOTALRECLAW_STATE_DIR")
    return Path(override) if override else Path.home() / ".totalreclaw"


def groups_path() -> Path:
    return _state_dir() / GROUPS_FILENAME


def seen_path() -> Path:
    return _state_dir() / SEEN_FILENAME


def _read_list(path: Path, key: str) -> list:
    """The list under *key*. Missing file: empty. Anything else that is not a
    list raises ``ValueError`` or ``OSError``."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    value = data.get(key) if isinstance(data, dict) else None
    if not isinstance(value, list):
        raise ValueError(f"{path.name} has no list {key!r}")
    return value


def allowed_groups() -> frozenset:
    """The ids the owner allowed. Empty when the file is missing or unreadable."""
    try:
        entries = _read_list(groups_path(), "allowed")
    except (OSError, ValueError, RecursionError) as exc:
        logger.warning("TotalReclaw: %s cannot be read (%s); memory is off in all groups", GROUPS_FILENAME, type(exc).__name__)
        return frozenset()
    return frozenset(_clean(e) for e in entries if isinstance(e, str) and e.strip())


def is_allowed(gid: Optional[str]) -> bool:
    return bool(gid) and gid in allowed_groups()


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
    seen = [dict(e) for e in _read_list(seen_path(), "seen") if isinstance(e, dict) and isinstance(e.get("id"), str)]
    data = json.loads(seen_path().read_text(encoding="utf-8")) if seen_path().exists() else {}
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
        if done(_read_seen()["seen"]):
            return
        with _locked(seen_path()):
            data = _read_seen()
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


def take_notice() -> Optional[str]:
    """The sentence that tells the owner about the rule: once per machine,
    after a group that is not allowed was seen. Never raises."""
    def due(data: dict) -> int:
        allowed = allowed_groups()
        return 0 if data.get("notice") else sum(e["id"] not in allowed for e in data["seen"])

    try:
        if not due(_read_seen()):
            return None
        with _locked(seen_path()):
            data = _read_seen()
            count = due(data)
            if not count:
                return None
            data["notice"] = _today()
            _write_json(seen_path(), data)
    except Exception as exc:  # noqa: BLE001
        logger.debug("TotalReclaw: group notice skipped (%s)", type(exc).__name__)
        return None
    groups = "1 group" if count == 1 else f"{count} groups"
    return (
        f"New: I no longer use memory in group chats. You use me in {groups}. "
        f"To allow one, send /{COMMAND}."
    )


# --- the owner's command ----------------------------------------------------


def _label(entry: dict) -> str:
    platform, _, chat = entry["id"].partition(":")
    return f"{entry.get('name') or chat} ({platform.capitalize()})"


def _list_text() -> str:
    allowed = allowed_groups()
    seen = seen_groups()
    lines = [f"{e['n']}. {_label(e)}: {'on' if e['id'] in allowed else 'off'}." for e in seen]
    lines += [f"{gid}: on." for gid in sorted(allowed - {e["id"] for e in seen})]
    head = "Memory works in direct chats. Groups need to be allowed by the owner."
    if not lines:
        return f"{head}\nI have not seen a group yet. Write to me in the group once, then try again."
    if len(seen) >= MAX_SEEN:
        lines.append("The list is full. Another group can be named by its id: allow <platform>:<chat id>.")
    return "\n".join([head, *lines, "To change one: allow <number> or block <number>."])


def owner_command(args: Any = "") -> str:
    """``""`` lists the groups; ``allow N`` and ``block N`` change one. *N* is
    the number from the list or the full id. The caller makes sure that the
    owner is asking."""
    words = str(args or "").split()
    if not words or words[0].lower() == "list":
        return _list_text()
    action, target = words[0].lower(), _clean(" ".join(words[1:])).rstrip(".")
    if action not in ("allow", "block") or not target:
        return "I know: list, allow <number>, block <number>."
    entry = next((e for e in seen_groups() if target in (str(e["n"]), e["id"])), None)
    gid = entry["id"] if entry else target
    platform, _, chat = gid.partition(":")
    if entry is None and not (platform and chat):
        return "There is no group with this number.\n" + _list_text()
    label = _label(entry or {"id": gid})
    try:
        with _locked(groups_path()):
            # An unreadable file raises here: it is not replaced by a shorter list.
            allowed = [e for e in _read_list(groups_path(), "allowed") if isinstance(e, str) and _clean(e) != gid]
            if action == "allow":
                allowed.append(gid)
            # Other clients keep more settings in this file; they stay.
            data = json.loads(groups_path().read_text(encoding="utf-8")) if groups_path().exists() else {}
            _write_json(groups_path(), {**data, "allowed": allowed})
    except Exception as exc:  # noqa: BLE001
        logger.warning("TotalReclaw: %s not changed (%s)", GROUPS_FILENAME, type(exc).__name__)
        return f"Nothing was changed: {groups_path()} cannot be read or written."
    if action == "block":
        return f"{label}: off. I no longer use memory there. What is already stored stays."
    return (
        f"{label}: on. Everybody in this group who can talk to me can now read, change "
        "and add to your memory."
    )
