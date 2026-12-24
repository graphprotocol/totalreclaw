"""Notes Hermes wrote in a group stay out of the vault.

Hermes keeps its own notes (``USER.md``, ``MEMORY.md``) and
:mod:`.memory_reconcile` copies them later, when the chat they came from is no
longer known. This module watches Hermes' ``memory`` tool, also in Hermes'
background review, which no memory provider sees. An entry that appears while
memory is off for the group, or while the conversation still holds text from
such a time, is remembered by its hash and never copied. So is one from a
conversation that was begun in another chat and goes on in the app. Where Hermes
names no chat and nothing says that the conversation came from a group, nothing
is copied at that moment, but a later direct chat may copy it.

``hermes-group-notes.json`` (mode 0600) holds the hashes, no text.
"""
from __future__ import annotations

import json
import logging
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Iterable, Optional

from ..chat_groups import _state_dir, _write_json
from ..local_files import file_lock
from . import chat_gate

logger = logging.getLogger(__name__)

FILENAME = "hermes-group-notes.json"
_MAX_HASHES = 5000
#: A ``memory`` call that never reports its end stops counting after this.
_MAX_CALL_S = 600.0

_lock = threading.Lock()
_running: dict = {}  # call -> (start, keys before)
_unsaved: set = set()  # hashes that could not be written to disk
_blind = False


def _path() -> Path:
    return _state_dir() / FILENAME


def _load() -> tuple:
    """The hashes, and whether the file is broken. Of a broken file every hash
    that is still in it counts."""
    try:
        text = _path().read_bytes().decode("utf-8", "replace")
    except FileNotFoundError:
        return [], False
    try:
        hashes = json.loads(text)["hashes"]
        if isinstance(hashes, list):
            return [h for h in hashes if isinstance(h, str)], False
    except (ValueError, KeyError, TypeError, RecursionError):
        pass
    return re.findall(r"\b[0-9a-f]{64}\b", text), True


def _entries() -> list:
    from . import memory_reconcile as mr

    folder = mr._hermes_home() / "memories"
    return [raw for name in mr.TARGET_FILES.values() for raw in mr.read_entries(folder / name)]


def keys_of(entries: Iterable[str]) -> set:
    """The hashes the later copy asks for. A note with Hermes' separator inside
    is several entries in the file."""
    from . import memory_reconcile as mr

    parts = [mr.scrub(part).strip() for raw in entries for part in (raw, *raw.split(mr.ENTRY_DELIMITER))]
    return {mr.entry_key(part) for part in parts if part}


def _current_keys() -> set:
    return keys_of(_entries())


def _planned(args: Any) -> list:
    """The entries this call asks for. When the owner approves notes first
    (``memory.write_approval``), Hermes writes them after the call."""
    if not isinstance(args, dict):
        return []
    operations = args.get("operations")
    out = []
    for op in operations if isinstance(operations, list) else [args]:
        text = (op.get("content") or op.get("new_text")) if isinstance(op, dict) else None
        if not isinstance(text, str) or not text.strip() or op.get("action") == "remove":
            continue
        old = op.get("old_text")
        if op.get("action") == "patch" and isinstance(old, str) and old:
            out += [entry.replace(old, text) for entry in _entries() if old in entry]
        else:
            out.append(text)
    return out


def remember(keys: Iterable[str]) -> None:
    """Never copy the entries with these hashes. Never raises."""
    new = set(keys)
    if not new:
        return
    with _lock:
        _unsaved.update(new)
        try:
            with file_lock(_path().with_suffix(".lock")):
                known, broken = _load()
                if broken:
                    shutil.copy(_path(), _path().with_name(FILENAME + ".broken"))
                    logger.warning("TotalReclaw: %s was broken; a new one was started", FILENAME)
                known += sorted(_unsaved - set(known))
                _write_json(_path(), {"hashes": known[-_MAX_HASHES:]})
            _unsaved.clear()
        except Exception as exc:  # noqa: BLE001 - kept in memory, tried again with the next note
            logger.warning("TotalReclaw: %s not updated (%s)", FILENAME, type(exc).__name__)


def cannot_watch() -> None:
    """Hermes did not take the hooks, so nobody knows which chat a note is
    from: copy none."""
    global _blind
    _blind = True


def excluded() -> Optional[set]:
    """Hashes that are not copied. ``None``: not known right now, copy nothing."""
    now = time.monotonic()
    with _lock:
        for call in [c for c, (start, _) in _running.items() if now - start > _MAX_CALL_S]:
            del _running[call]
        if _running or _blind:
            return None
        try:
            return set(_load()[0]) | _unsaved
        except Exception as exc:  # noqa: BLE001
            logger.warning("TotalReclaw: %s cannot be read (%s); notes are not copied", FILENAME, type(exc).__name__)
            return None


def _planned_keys(args: Any) -> set:
    try:
        return keys_of(_planned(args))
    except Exception:  # noqa: BLE001 - the files cannot be read; the entry itself is known
        operations = args.get("operations") if isinstance(args, dict) else None
        texts = [op.get("content") or op.get("new_text")
                 for op in (operations if isinstance(operations, list) else [args])
                 if isinstance(op, dict) and op.get("action") != "remove"]
        return keys_of(t for t in texts if isinstance(t, str))


def before_tool(
    tool_name: str = "", session_id: str = "", tool_call_id: str = "", args: Any = None, **_kwargs: Any,
) -> None:
    """``pre_tool_call``. Returns nothing: it never blocks or changes a call."""
    if tool_name != "memory":
        return
    chat = chat_gate.decide()
    if not chat_gate.of_a_group(chat) or chat_gate.may_copy_note(chat, session_id):
        return
    with _lock:
        _running[(session_id, tool_call_id)] = (time.monotonic(), None)
    # Marked now, so that a call whose end is never reported leaves its mark.
    remember(_planned_keys(args))
    try:
        keys = _current_keys()
    except Exception:  # noqa: BLE001 - then only what the call asks for is marked
        keys = None
    with _lock:
        _running[(session_id, tool_call_id)] = (time.monotonic(), keys)


def after_tool(
    tool_name: str = "", session_id: str = "", tool_call_id: str = "", args: Any = None, **_kwargs: Any,
) -> None:
    """``post_tool_call``: what is new in the files came from this chat."""
    if tool_name != "memory":
        return
    call = (session_id, tool_call_id)
    with _lock:
        started = _running.get(call)
    if started is None:
        return
    try:
        new = _current_keys() - started[1] if started[1] is not None else set()
        remember(new | _planned_keys(args))
    except Exception as exc:  # noqa: BLE001
        logger.warning("TotalReclaw: a note of a group was not marked (%s)", type(exc).__name__)
    finally:
        with _lock:
            _running.pop(call, None)
