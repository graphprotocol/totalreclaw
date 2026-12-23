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
import tempfile
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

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
_MAX_NAME = 80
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


def seen_groups() -> list[dict]:
    """Groups a message came from, oldest first. Empty when unreadable."""
    try:
        entries = _read_list(seen_path(), "seen")
    except (OSError, ValueError, RecursionError):
        return []
    return [e for e in entries if isinstance(e, dict) and isinstance(e.get("id"), str)][-MAX_SEEN:]


_seen_lock = threading.Lock()


def note_seen(gid: Optional[str], name: Any = None) -> None:
    """Remember that a message came from group *gid*, for the owner's list.
    Writes only when the group, its name or the day is new. Never raises."""
    if not gid or len(gid) > _MAX_ID:
        return
    label = "".join(ch for ch in str(name or "") if ch.isprintable()).strip()[:_MAX_NAME]
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    try:
        with _seen_lock:
            seen = seen_groups()
            old = next((e for e in seen if e["id"] == gid), None)
            entry = {"id": gid, "name": label or str((old or {}).get("name") or ""), "date": today}
            if old == entry:
                return
            seen = [e for e in seen if e["id"] != gid] + [entry]
            _write_json(seen_path(), {"seen": seen[-MAX_SEEN:]})
    except Exception as exc:  # noqa: BLE001 - the list is a help, never a reason to fail
        logger.debug("TotalReclaw: group list not updated (%s)", type(exc).__name__)
