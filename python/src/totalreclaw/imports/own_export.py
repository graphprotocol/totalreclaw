"""Import of our own export files. Core reads the file and holds the plan rule.

The first call writes nothing: it says what the file holds and gives a token.
A call with that token writes, after the user answered in a later turn. A
memory the account already has is skipped, so running the same file again goes
on where the last run stopped. Forgotten and sensitive memories are left out
unless the user names them. No model is called. No memory text is logged.

Same words and rules as the MCP server's ``totalreclaw_import``.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import os
import secrets
import stat
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional

import totalreclaw_core

from .. import blind_tags, pii, userop
from ..claims_helper import CORE_ENTITY_TYPES, build_canonical_claim_v1
from ..client import BatchIds, BatchStoreError, batch_outcome_flags
from ..embedding import get_embedding
from ..forget_write import core_check, ledger_entries, write_hit
from ..operations import MAX_BATCH_BYTES, MAX_BATCH_GROUP_COUNT, estimate_payload_bytes
from ..agent.read_block import read_block_tool_payload
from ..relay import CLIENT_TOO_OLD_TEXT, RelayClientTooOld, RelayReadBlocked, RelayWriteQuotaExceeded
from ..unreachable import failure, leave_call
from ..write_gate import ledger_for
from .relay_wait import refused_wait, send_when_free
from .paths import own_export_refusal

logger = logging.getLogger(__name__)

SOURCE = "totalreclaw"
MAX_FILE_BYTES = 50 * 1024 * 1024
#: A check of the file that takes longer is given up: hosts stop waiting.
SORT_BUDGET_S = 40.0
#: After this long, a call reports and asks to be called again.
TIME_BUDGET_S = 40.0
LISTED = 20
#: Batch size for an import of an own export: fewer round trips for a large file.
IMPORT_BATCH_BYTES = 60_000
#: After this many refused one-memory sends with nothing stored between, stop.
SINGLE_REFUSALS = 2
#: More than this many memories to store: the import runs in the background.
INLINE_MAX = 24
_CATEGORY = "own_export_import"

ERRORS = {
    "not_json": "The file is not JSON. Import needs the JSON file that export writes; the Markdown one cannot be read back.",
    "not_a_totalreclaw_export": "This is not a TotalReclaw export file. Only TotalReclaw exports can be imported here.",
    "newer_version": "This export was written by a newer version of TotalReclaw. Update TotalReclaw, then import it.",
    "too_large": "The file is over 50 MB, too large to import.",
    "too_many_entries": "The file has more than 200,000 entries, too many to import.",
}
PLAN_REFUSALS = {
    "tier_unknown": "Your plan could not be checked, so nothing was imported. Try again later.",
    "limit_unknown": "Your plan's monthly limit could not be checked, so nothing was imported. Try again later.",
    "limit_reached": "This month's limit of your plan is used up, so nothing was imported. Run the import again after it resets.",
}

LIST_UNREADABLE = (
    "The list of forgotten memories cannot be read, so an import could bring back what you forgot. Nothing was "
    "imported. To repair: update TotalReclaw, and check that your user can read the forget-ledger files in {folder}. "
    "A file there ending in .unreadable-... is a damaged list: what is only in it cannot be checked, so move it out "
    "of that folder only if you accept that."
)

#: token -> what it was issued for, and what the user has already agreed to.
_grants: dict = {}
_token_key = secrets.token_bytes(32)


def clear_import_tokens() -> None:
    _grants.clear()


def _refuse(error: str, message: str) -> dict:
    return {"success": False, "imported": 0, "error": error, "message": message}


def _read_content(args: dict, exports_dir: str) -> Any:
    """The file's text, or the refusal to answer with."""
    given = args.get("file_path")
    if not isinstance(given, str) or not given:
        content = args.get("content")
        if isinstance(content, str) and content:
            return content
        return _refuse("invalid_input", "Give the path of the export file.")
    try:
        real = os.path.realpath(os.path.expanduser(given))
        checked = os.stat(real) if os.path.exists(real) else None
    except (OSError, ValueError):
        checked = None
    refusal = own_export_refusal(given, exports_dir)
    if refusal:
        return _refuse(*refusal)
    try:
        real = os.path.realpath(os.path.expanduser(given))
        fd = os.open(real, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as handle:
            found = os.fstat(handle.fileno())
            if not stat.S_ISREG(found.st_mode) or (checked and not os.path.samestat(checked, found)):
                return _refuse("file_not_read", "That path is not a file.")
            if found.st_size > MAX_FILE_BYTES:
                return _refuse("too_large", ERRORS["too_large"])
            return handle.read(MAX_FILE_BYTES).decode("utf-8", errors="replace")
    except FileNotFoundError:
        return _refuse("file_not_read", "There is no file at that path.")
    except (OSError, ValueError):
        return _refuse("file_not_read", "The file could not be read.")


def _strings(value: Any, out: list) -> None:
    """Every string, key and number of *value*: all of them are stored."""
    if isinstance(value, dict):
        for key, inner in value.items():
            out.append(str(key))
            _strings(inner, out)
    elif isinstance(value, list):
        for inner in value:
            _strings(inner, out)
    elif value is not None and not isinstance(value, bool):
        out.append(str(value))


def _other_texts(memory: dict) -> list[str]:
    """Every free text of a memory that is stored with it, besides text and reason."""
    out: list = []
    for key in ("agent_name", "session_id", "import_source", "metadata"):
        _strings(memory.get(key), out)
    for entity in memory.get("entities") or []:
        _strings([entity.get("name"), entity.get("role")], out)
    return [v for v in out if v]


def _checked(memory: dict):
    """The sensitive-data check of a memory: every free text of it as
    ``pii.check_memory`` reads them together; ids and fixed codes on their own."""
    free: list = []
    codes: list = []
    _strings(memory.get("agent_name"), free)
    for entity in memory.get("entities") or []:
        _strings([entity.get("name"), entity.get("role")], free)
    for key, value in (memory.get("metadata") or {}).items():
        _strings({key: value}, codes if key in pii._CODE_KEYS else free)
    _strings([memory.get("session_id"), memory.get("import_source")], codes)
    result = pii.check_memory(memory["text"], memory.get("reasoning"), [v for v in free if v])
    if result.decision == "block":
        return result
    return next((r for r in (pii.check(v) for v in codes if v) if r.decision == "block"), result)


def _time_of(value: Any) -> Optional[float]:
    if not isinstance(value, str):
        return None
    try:
        at = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).timestamp()


def _embed(text: str) -> Optional[list]:
    try:
        return get_embedding(text)
    except Exception as e:  # noqa: BLE001 - the word rules still apply
        logger.debug("import: embed failed: %s", type(e).__name__)
        return None


def _words(entries: list[dict]) -> list[dict]:
    """The list without its vectors: the word rules read none, and passing them to core is slow."""
    return [{k: v for k, v in e.items() if k != "embedding"} for e in entries]


def _restates(
    item: dict, entries: list[dict], words_only: bool = False, listed: Optional[tuple] = None,
) -> bool:
    """*words_only*: core's word rules, with no embedding (the preview). A text
    with no vector of its own is compared by its words."""
    memory = item["memory"]
    words, as_json = listed or (_words(entries), None)

    def hit(text: str, embedding: Optional[list]) -> bool:
        if words_only:
            return core_check(text, None, words, as_json) is not None
        return write_hit(text, embedding, entries if embedding else words) is not None

    if hit(memory["text"], item.get("embedding")):
        return True
    reason = memory.get("reasoning")
    if reason and not words_only:
        # The reason is prose of its own: also compared by meaning, sentence by sentence.
        if "reason_embedding" not in item:
            item["reason_embedding"] = _embed(reason)
        if write_hit(reason, item["reason_embedding"], entries) is not None:
            return True
    free = [reason, *_other_texts(memory)]
    return any(hit(t, None) for t in free if isinstance(t, str) and t)


def _facts_of(memory: dict, *, held: bool = False) -> dict:
    """What the same-memory rule compares, of a memory in a file or (*held*) in
    the account: in both, what an import of it would write."""
    kind = memory.get("type") or ("claim" if held else None)
    meta = memory.get("metadata") or {}
    at = _time_of(memory.get("created_at"))
    scope = memory.get("scope")
    return {
        "text": totalreclaw_core.normalize_text(memory.get("text") or ""),
        "type": kind,
        "summary": json.dumps(
            {k: v for k, v in meta.items() if k not in ("session_id", "import_source")},
            sort_keys=True, ensure_ascii=False, default=str,
        ),
        # A date in the future is not taken by the import, so it counts as none.
        "day": None if at is None or at > time.time()
        else datetime.fromtimestamp(at, timezone.utc).date().isoformat(),
        "pinned": bool(memory.get("pinned")),
        "scope": None if scope in (None, "unspecified") else scope,
        "reason": memory.get("reasoning") or None,
        "expires": _time_of(memory.get("expires_at")),
    }


def _same(a: dict, b: dict) -> bool:
    """One memory: the text and the type; a session summary also by its content
    and an episode by its day. A missing type or date matches every one."""
    if a["text"] != b["text"]:
        return False
    if a["type"] and b["type"] and a["type"] != b["type"]:
        return False
    if a["type"] == b["type"] == "summary" and a["summary"] != b["summary"]:
        return False
    if "episode" in (a["type"], b["type"]) and a["day"] and b["day"] and a["day"] != b["day"]:
        return False
    return True


def _says_more(new: dict, stored: dict) -> bool:
    """True if *new* has a detail that the stored copy does not have."""
    return (new["pinned"] and not stored["pinned"]) or any(
        new[k] is not None and new[k] != stored[k] for k in ("scope", "reason", "expires")
    )


class _Known:
    """Memories to compare with, found by their text."""

    def __init__(self) -> None:
        self._by_text: dict = {}

    def add(self, facts: dict, what: Any = True) -> None:
        self._by_text.setdefault(facts["text"], []).append((facts, what))

    def matches(self, facts: dict) -> list:
        return [(f, what) for f, what in self._by_text.get(facts["text"], []) if _same(facts, f)]


def _held(entries: list[dict]) -> "_Known":
    """The memories the account already has, read as a file is read so that
    both sides are compared in one form."""
    held = _Known()
    # In parts: the reader has limits of a file, and an account has none.
    for start in range(0, len(entries), 2000):
        part = entries[start:start + 2000]
        read = json.loads(totalreclaw_core.read_export_file(json.dumps({
            "format": "totalreclaw-export", "version": 1, "count": len(part), "facts": part,
        }, ensure_ascii=False, default=str)))
        if read.get("error"):  # never "nothing is there": that would store all twice
            raise RuntimeError(f"cannot compare with the account: {read['error']}")
        for memory in read.get("memories") or []:
            held.add(_facts_of(memory, held=True))
    return held


def _written_entry(blob: str) -> dict:
    claim = json.loads(blob)
    entry = {
        k: claim[k]
        for k in ("text", "type", "scope", "metadata", "reasoning", "created_at", "expires_at")
        if claim.get(k)
    }
    entry["pinned"] = claim.get("pin_status") == "pinned"
    return entry


def _forget_wish(memory: dict) -> bool:
    """Core refuses a text that reads like a wish to forget, whatever the list holds."""
    texts = [memory.get("text"), memory.get("reasoning"), *_other_texts(memory)]
    return any(
        (core_check(t, None, []) or {}).get("decision") == "request"
        for t in texts if isinstance(t, str) and t
    )


def _fill_missing(items: list[dict], can_be_stored) -> None:
    """An entry without a type takes the type of a later copy that has one, and
    an episode without a date the date of a later copy: else the second run of
    the same file finds no match for what was stored and stores it again. A
    copy that is left out gives nothing."""
    # Only these texts have something to fill: the check of a copy is not free.
    wanted = {
        i["facts"]["text"] for i in items
        if not i["facts"]["type"] or (i["facts"]["type"] == "episode" and not i["facts"]["day"])
    }
    typed: dict = {}  # text -> the nearest later memory with a type
    dated: dict = {}  # text -> the date of the nearest later episode or untyped entry
    for item in reversed(items):
        facts, memory = item["facts"], item["memory"]
        text = facts["text"]
        if text not in wanted:
            continue
        # Before it takes anything: what it gives to an earlier one is its own.
        gives = facts["type"] or facts["day"]
        gives = gives and can_be_stored(item)
        if not facts["type"] and text in typed:
            other = typed[text]
            memory = {**memory, "type": other["type"]}
            if other["type"] == "summary" and not memory.get("metadata"):
                memory["metadata"] = other.get("metadata")
        if memory.get("type") == "episode" and not facts["day"] and text in dated:
            memory = {**memory, "created_at": dated[text]}
        if memory is not item["memory"]:
            item["memory"], item["facts"] = memory, _facts_of(memory)
        if not gives:
            continue
        if item["facts"]["type"]:
            typed[text] = memory
        if item["facts"]["type"] in (None, "episode") and item["facts"]["day"]:
            dated[text] = memory["created_at"]


def _own_status(
    item: dict, entries: list, yes_sensitive: set, found: set, listed: Optional[tuple] = None,
) -> Optional[str]:
    """Why this memory is left out whatever else the file or account holds:
    ``expired``, ``forget_wish``, ``forgotten``, ``sensitive``, or None."""
    memory, n = item["memory"], item["n"]
    ends = _time_of(memory.get("expires_at"))
    if ends is not None and ends <= time.time():
        return "expired"
    # One that is too large to store is not read for sensitive data: no run
    # writes it, and the check of its parts takes long.
    known = item.get("checked")
    if known is None or known[0] is not memory:
        known = item["checked"] = (memory, _checked(memory) if _can_be_written(item) else None)
    checked = known[1]
    if checked and (checked.decision == "block" or checked.category == pii.FILTER_ERROR_CATEGORY):
        item["category"] = str(checked.category)  # its text is never quoted
    if _forget_wish(memory):  # its own reason: nothing was forgotten by it
        return "forget_wish"
    # The id of a file only leaves a memory out. It never releases an entry.
    if entries and (
        n in found
        or (bool(memory.get("id")) and any(e.get("id") == memory["id"] for e in entries))
        or _restates(item, entries, words_only=True, listed=listed)
    ):
        return "forgotten"
    # One that no run can store is reported as that (the write refuses it).
    if item.get("category") and n not in yes_sensitive:
        return "sensitive"
    return None


def _can_be_written(item: dict) -> bool:
    try:
        return _storable(_record(item, None))
    except Exception:  # noqa: BLE001 - the write reports it
        return False


def _leave_out(out: dict, item: dict, status: str) -> None:
    if status in ("forgotten", "sensitive"):
        out[status].append(item)
    else:
        out["expired" if status == "expired" else "forget_wish"] += 1


def _copies(items: list[dict]) -> tuple[int, int]:
    """``(same, with other details)`` of the later copies waiting on *items*."""
    same = more = 0
    for item in items:
        for copy in item["copies"]:
            if _says_more(copy["facts"], item["facts"]):
                more += 1
            else:
                same += 1
    return same, more


def _sort(
    client, memories: list[dict], have: "_Known", unsure: "_Known", yes_sensitive: set, found: set,
) -> Optional[dict]:
    """*unsure*: writes that are not confirmed. *found*: places an earlier write
    of this import found to restate a forgotten memory. A later copy of a
    memory to store waits in that one's ``copies`` until it is stored. ``None``
    when the check takes longer than a call may."""
    started = time.monotonic()
    entries = ledger_entries(client)
    words = _words(entries)
    listed = (words, json.dumps(words))
    out: dict = {
        "to_store": [], "already_there": 0, "unsure": 0, "repeated": 0, "forgotten": [], "sensitive": [],
        "expired": 0, "other_marks": 0, "forget_wish": 0, "cannot": 0,
    }
    cached: list = [entries, listed]

    def status_now(item: dict) -> Optional[str]:
        """``_own_status`` against the forgotten list of this moment, which is
        written out again only when it has changed: a file can hold very many copies."""
        now = ledger_entries(client)
        if now != cached[0]:
            said = _words(now)
            cached[:] = [now, (said, json.dumps(said))]
        return _own_status(item, now, yes_sensitive, found, cached[1])

    out["status_of"] = status_now
    planned = _Known()
    items = [{"n": n, "memory": m, "facts": _facts_of(m), "copies": []} for n, m in enumerate(memories, start=1)]
    def can_be_stored(item: dict) -> bool:
        if time.monotonic() - started >= SORT_BUDGET_S:
            return False  # the loop below gives the check up
        return (_own_status(item, entries, yes_sensitive, found, listed) is None
                and _storable(_record(item, None)))

    _fill_missing(items, can_be_stored)
    for item in items:
        if time.monotonic() - started >= SORT_BUDGET_S:
            return None
        facts = item["facts"]
        held = have.matches(facts)
        if any(not _says_more(facts, f) for f, _ in held):
            out["already_there"] += 1
        elif unsure.matches(facts):  # not written again, and not counted as stored
            out["unsure"] += 1
        elif held:
            out["other_marks"] += 1
        elif first := planned.matches(facts):
            first[0][1]["copies"].append(item)
        else:
            status = _own_status(item, entries, yes_sensitive, found, listed)
            if status:  # left out, so the next copy is looked at on its own
                _leave_out(out, item, status)
                continue
            if not _can_be_written(item):  # it takes no place of the month's limit
                out["cannot"] += 1
                continue
            out["to_store"].append(item)
            # What it is written as, where the file does not say: a later entry
            # that is another memory must not count as a repeat of it.
            today = datetime.now(timezone.utc).date().isoformat()
            planned.add({**facts, "type": facts["type"] or "claim", "day": facts["day"] or today}, item)
    return out


KEEP_FILE = "Keep the file and import it again."

STOPS_WITH_HERMES = (
    "It stops if Hermes stops, and a one-shot command ends before it is done: use a chat that stays open."
)

REMEMBER_ONE = "To store a forgotten one anyway, the user can tell the agent to remember it."

MODEL_NOT_LOADED = (
    "The search model did not load, so nothing was imported. This is temporary: nothing is lost, keep the "
    "file and try again when the model has loaded."
)


def _ending(file: dict, sorted_: dict, cannot: int, pending: int) -> tuple[bool, bool, str]:
    """``(complete, finished, sentence)``. *pending*: memories not confirmed or
    not sent yet. complete: every memory of the file is stored and confirmed.
    finished: importing again changes nothing."""
    left_out = [
        (len(sorted_["forgotten"]), "you had forgotten"),
        (len(sorted_["sensitive"]), "with sensitive data"),
        (sorted_["expired"], "expired"),
        (file["rejected"], "that cannot be read from the file"),
        (cannot, "too long or not a valid memory"),
        (sorted_["other_marks"], "already there, with other details"),
        (sorted_["forget_wish"], "that read like a wish to forget something"),
    ]
    total = sum(n for n, _ in left_out)
    if pending:
        return False, False, KEEP_FILE
    if not total:
        return True, True, ""
    reasons = ", ".join(f"{n} {why}" for n, why in left_out if n)
    return False, True, f"Finished. {total} were left out: {reasons}. Importing again does not change this."


def _counts(file: dict, sorted_: dict) -> dict:
    same, more = _copies(sorted_["to_store"])
    memories = file["memories"]
    by_type: dict = {}
    for m in memories:
        by_type[m.get("type") or "not_said"] = by_type.get(m.get("type") or "not_said", 0) + 1
    out = {
        "in_file": len(memories) + file["rejected"],
        "by_type": by_type,
        # What the file claims about a memory's weight, for the user to see first.
        "marked_as": {
            "pinned": sum(bool(m.get("pinned")) for m in memories),
            "directives": sum(m.get("type") == "directive" for m in memories),
            "said_by_you": sum(m.get("source") == "user" for m in memories),
        },
        "already_in_your_account": sorted_["already_there"],
        "repeated_in_file": sorted_["repeated"] + same,
        "not_confirmed": sorted_["unsure"],
        "expired": sorted_["expired"],
        "cannot_be_read": file["rejected"],
        "other_details": sorted_["other_marks"] + more,
        "forget_wish_left_out": sorted_["forget_wish"],
        "forgotten_left_out": len(sorted_["forgotten"]),
    }
    out["sensitive_left_out"] = len(sorted_["sensitive"])
    if sorted_["sensitive"]:  # never the text: it holds what the filter keeps out
        out["sensitive"] = [{"n": i["n"], "category": i["category"]} for i in sorted_["sensitive"][:LISTED]]
    return out


# ── The time of the last send ────────────────────────────────────────────
# The index is behind for a while, and a new process does not know what an
# earlier one sent. The file holds the time only, in milliseconds; MCP and the
# OpenClaw plugin use the same file.

LAST_SEND_WAIT_S = 60.0
#: A send can take long: the time is written again while it runs.
SEND_NOTE_EVERY_S = 20.0
#: Another program that sends during the wait is waited for this often.
WAIT_ROUNDS = 3

WAITED_NOTE = "Waiting a moment until the last import is visible."
# A preview does not wait: a tool call has to answer in time.
NOT_COUNTED_NOTE = "Some memories of the last import may not be counted yet."


def _last_send_path(client):
    ledger = client.forget_ledger.path  # the same folder and spelling of the account
    return ledger.with_name("import-last-send-" + ledger.stem.removeprefix("forget-ledger-"))


def _note_send(client, at: Optional[float] = None) -> Optional[str]:
    """Written in one step, so that no reader sees half a number. A failure is
    logged: the import goes on. Returns what was written."""
    try:
        path = _last_send_path(client)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as handle:
            noted = str(int((time.time() if at is None else at) * 1000))
            handle.write(noted)
        os.replace(temp, path)
        return noted
    except OSError as e:
        logger.warning("import: could not note the time of a send (%s)", type(e).__name__)
        return None


def _noted(client) -> Optional[str]:
    """What the file of the last send holds; None without a file."""
    try:
        return _last_send_path(client).read_text(encoding="ascii").strip()
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return ""


def _last_send_wait(client) -> tuple[float, bool]:
    """``(seconds until what an earlier import sent is visible, the noted time
    must be written anew)``. A time that cannot be read, or one in the future,
    counts as now."""
    noted = _noted(client)
    if noted is None:
        return 0.0, False
    now = time.time()
    try:
        at = int(noted) / 1000 if noted.isdigit() else None
    except (ValueError, OverflowError):
        at = None
    wrong = at is None or at > now
    return max(0.0, (now if wrong else at) + LAST_SEND_WAIT_S - now), wrong


async def _wait_for_last_send(client, stopped=None) -> Optional[bool]:
    """True if it waited, False if there was nothing to wait for, None while
    another program goes on sending."""
    waited = False
    for _ in range(WAIT_ROUNDS):
        noted = _noted(client)
        wait, wrong = _last_send_wait(client)
        if not wait:
            return waited
        waited = True
        logger.warning("import: %s", WAITED_NOTE)
        while wait > 0:  # in short steps where the wait can be stopped
            if stopped and stopped():
                return True
            step = wait if stopped is None else min(wait, 1.0)
            await asyncio.sleep(step)
            wait -= step
        if _noted(client) == noted:  # nothing was sent meanwhile
            if wrong:  # waited for once, not on every run
                _note_send(client, time.time() - LAST_SEND_WAIT_S)
            return True
    return None


class _Sends:
    """One run's view of the file: what it held when the run's wait ended, then
    what the run wrote. Anything else means another program is sending an import,
    and the run stops before its next send. It does not write over that
    program's time."""

    def __init__(self, client) -> None:
        self.client = client
        self.expected = _noted(client)
        self.seen = False

    def others(self) -> bool:
        self.seen = self.seen or _noted(self.client) != self.expected
        return self.seen

    def note(self) -> None:
        if not self.others():
            written = _note_send(self.client)
            if written is not None:  # not what the file holds now: another may have written since
                self.expected = written


async def _noting_sends(sends: _Sends, send) -> Any:
    """*send*, with the time of the last send kept up to date: before it, while
    it runs (the process can be stopped at any point) and after it."""

    async def tick() -> None:
        while True:
            await asyncio.wait([ended], timeout=SEND_NOTE_EVERY_S)
            if ended.done():
                return
            sends.note()

    ended = asyncio.get_running_loop().create_future()
    sends.note()
    ticker = asyncio.ensure_future(tick())
    try:
        return await send
    finally:
        ticker.cancel()
        ended.cancel()
        sends.note()


def _file_notes(file: dict, unreadable_now: int) -> list[str]:
    notes: list[str] = []
    memories = file["memories"]
    untyped = sum(not m.get("type") for m in memories)
    if file["incomplete"] == "unknown":
        none = untyped == len(memories) and not any(m.get("pinned") for m in memories)
        notes.append(
            "This file was made by an older version. It may not hold every memory"
            f"{', and it has no types or pins' if none else ''}."
        )
    if untyped:
        notes.append(f"{untyped} memories have no type in the file and are imported as claims.")
    lost = file.get("left_out") or {}
    if lost:
        parts = ", ".join(f"{field} ({n})" for field, n in lost.items())
        notes.append(f"Some values could not be read and are not imported: {parts}.")
    if file["incomplete"] == "yes":
        notes.append("The export says it is incomplete: not every memory is in this file.")
    if file["unreadable_at_export"]:
        notes.append(
            f"{file['unreadable_at_export']} memories could not be read when the file was exported and are not in it."
        )
    if unreadable_now:
        notes.append(f"{unreadable_now} memories in your account cannot be read, so copies of them are not detected.")
    return notes


def _cut_notes(items: list[dict]) -> list[str]:
    """What core does not keep of the memories to be stored."""
    entities = [_entities(i["memory"]) for i in items]
    lost = sum(n for _, n in entities)
    many = sum(len(good or []) > 8 for good, _ in entities)
    notes = []
    if many:
        notes.append(f"{many} memories have more than 8 entities; the first 8 are kept.")
    if lost:
        notes.append(f"{lost} names of people, places or things cannot be stored and are left out.")
    return notes


def _entities(memory: dict) -> tuple[Optional[list], int]:
    """The entities core accepts, and how many it does not."""
    given = memory.get("entities") or []
    good = [
        {k: v for k, v in e.items() if k != "role" or isinstance(v, str)}
        for e in given
        if isinstance(e.get("name"), str) and e.get("name") and e.get("type") in CORE_ENTITY_TYPES
    ]
    return good or None, len(given) - len(good)


def _storable(fact: dict) -> bool:
    """False for a memory that no run can store: core refuses it, or it alone
    is more than one send takes."""
    try:
        blob = build_canonical_claim_v1(
            {**fact, "type": fact["fact_type"], "source": fact["provenance"]}, importance=5,
            created_at=fact["extracted_at"], expires_at=fact["expires_at"], pin_status=fact["pin_status"],
            extra_metadata=fact["extra_metadata"], agent_name=fact["agent_name"], env_agent_name=False,
            whole_reason=True,
        )
    except Exception as e:  # noqa: BLE001
        logger.info("import: a memory is not valid (%s)", type(e).__name__)
        return False
    # Blob, one search tag per word, embedding.
    size = len(blob.encode("utf-8", "replace")) + 70 * len(set(fact["text"].split())) + 10_000
    return size <= userop.MAX_CALLDATA_BYTES


def _record(item: dict, embedding: Optional[list]) -> dict:
    """The ``remember_batch`` dict of one memory, with what the file says."""
    m = item["memory"]
    created = _time_of(m.get("created_at"))
    metadata = dict(m.get("metadata") or {})
    for key in ("import_source", "session_id"):
        if m.get(key):
            metadata[key] = m[key]
    fact = {
        "text": m["text"],
        "embedding": embedding,
        "importance": m.get("importance", 5),
        "fact_type": m.get("type") or "claim",
        "provenance": m.get("source") or "external",
        "scope": m.get("scope") or "unspecified",
        "reasoning": m.get("reasoning"),
        "volatility": m.get("volatility"),
        "entities": _entities(m)[0],
        "confidence": m.get("confidence", 0.85),
        # A date in the future is not taken: the memory is dated now.
        "extracted_at": m["created_at"] if created is not None and created <= time.time() else None,
        "expires_at": m.get("expires_at"),
        "pin_status": "pinned" if m.get("pinned") else None,
        "extra_metadata": metadata or None,
        "agent_name": m.get("agent_name"),
        "env_agent_name": False,
        "whole_reason": True,
    }
    return fact


def _refused_before_sending(error: BatchStoreError, n: int) -> bool:
    """Nothing of the batch reached the chain, and not for a busy relay or an
    old client."""
    return (
        not error.maybe_ops and error.too_old is None and not any(error.batch_results)
        and set(error.unsent) == set(range(n)) and not refused_wait(error)[0]
    )


async def _write(
    client, items: list[dict], status_of, sends: _Sends, run: Optional["_Run"] = None,
) -> dict:
    """Writes *items* in order until done, a failure, or the time is up. A
    background *run* has no time limit, waits out a busy relay, can be stopped
    and is told how far it is."""
    account = str(client._wallet_address)
    budget = float("inf") if run else TIME_BUDGET_S

    def stopped() -> bool:
        return bool(run and run.halted())

    started = time.monotonic()
    out: dict = {
        "stored": 0, "forgotten": [], "not_stored": 0, "cannot": 0, "unconfirmed": 0, "left": 0,
        "error": None, "other_sending": False, "no_vector": 0, "already": 0, "unsure": 0, "also_left_out": [], "marked": 0,
    }
    items = list(items)
    tags = blind_tags.tag_counter(getattr(client, "_keys", None))
    nxt = 0
    held = 0
    cap = IMPORT_BATCH_BYTES  # back to the usual size once a batch is refused

    async def store(batch: list, check_again) -> Any:
        nonlocal cap

        def send_at(size: int) -> Any:
            return _noting_sends(sends, client.remember_batch(
                batch, source="import", max_batch_bytes=size, max_single_refusals=SINGLE_REFUSALS,
                on_operation=sends.note, stop_if=sends.others,  # asked directly before each send
            ))

        try:
            return await send_at(cap)
        except BatchStoreError as e:
            if (cap == MAX_BATCH_BYTES or getattr(e, "refusing_all", False) or sends.others()
                    or not _refused_before_sending(e, len(batch))):
                raise
            cap = MAX_BATCH_BYTES
            logger.warning("import: a large batch was refused, going on with smaller ones")
            check_again()  # the new send has new ids: an earlier stop is gone
            return await send_at(cap) if batch else BatchIds([], [])

    def take_next_copy(item: dict) -> None:
        """*item* is not stored for a reason of its own: its next copy is
        looked at on its own."""
        copies, item["copies"] = item["copies"], []
        while copies:
            copy = copies.pop(0)
            status = status_of(copy)
            if status is None:
                copy["copies"] = copies
                items.insert(nxt, copy)
                return
            out["also_left_out"].append((copy, status))

    while nxt < len(items):
        if stopped() or (nxt and time.monotonic() - started >= budget):
            break
        if sends.others():
            out["other_sending"] = True
            break
        # One full batch, cut by size as remember_batch cuts it.
        sending: list[dict] = []
        facts: list[dict] = []
        size = 0
        while nxt < len(items) and len(facts) < MAX_BATCH_GROUP_COUNT:
            # Read before each memory: the check against a long list takes time.
            if stopped() or (nxt and time.monotonic() - started >= budget):
                break
            item, place = items[nxt], nxt
            try:
                embedding = item.get("embedding") or _embed(item["memory"]["text"])
                item["embedding"] = embedding
                fact = _record(item, embedding)
                estimate = estimate_payload_bytes(fact, tags)
                if facts and size + estimate > cap:
                    break
                nxt += 1
                # Directly before the send: nothing the user forgot meanwhile.
                entries = ledger_entries(client)
                if entries and _restates(item, entries):
                    out["forgotten"].append(item)
                    take_next_copy(item)
                    continue
                if not _storable(fact):
                    out["cannot"] += 1
                    take_next_copy(item)
                    continue
                out["no_vector"] += not embedding
                size += estimate
                facts.append(fact)
                sending.append(item)
            except Exception as e:  # noqa: BLE001 - one memory must not stop the rest
                nxt = place + 1
                out["not_stored"] += 1
                take_next_copy(item)
                logger.warning("import: could not prepare a memory (%s)", type(e).__name__)
        if client.forget_ledger.unreadable:
            out["not_stored"] += len(facts)
            break
        if not facts:
            continue
        error: Optional[BaseException] = None
        tried = False

        def check_again() -> None:
            """Before the same memories are sent once more: the user may have
            forgotten one or changed the account."""
            if stopped() or str(client._wallet_address) != account:
                raise _Stopped()
            entries = ledger_entries(client)
            if client.forget_ledger.unreadable:
                raise _Stopped()
            pending = ledger_for(client).pending_ids()
            confirmed, waiting = [], []
            for fact_id, blob, _ in ledger_for(client).blobs():
                (waiting if fact_id in pending else confirmed).append(_written_entry(blob))
            written, unsure_now = _held(confirmed), _held(waiting)
            for item, fact in list(zip(sending, facts)):
                forgotten = bool(entries) and _restates(item, entries)
                held = written.matches(item["facts"])
                unsure = unsure_now.matches(item["facts"])
                if forgotten or held or unsure:
                    sending.remove(item)
                    facts.remove(fact)
                    if forgotten:
                        out["forgotten"].append(item)
                        take_next_copy(item)
                    elif held:  # another write of this process stored it
                        item["done"] = True
                        all_said = any(not _says_more(item["facts"], f) for f, _ in held)
                        out["already" if all_said else "marked"] += 1
                    else:
                        out["unsure"] += 1

        async def send() -> Any:
            nonlocal tried
            if tried:  # after a pause
                check_again()
                if not facts:
                    return BatchIds([], [])
            tried = True
            return await store(facts, check_again)

        try:
            sent = await (send() if run is None else send_when_free(
                send, wait=True, stopped=stopped, on_pause=run.pause, on_busy=lambda _: None,
            ))
            results = list(sent.batch_results)
        except Exception as e:  # noqa: BLE001 - reported to the user below
            error = e
            results = list(getattr(e, "batch_results", None) or [])
        results += [None] * (len(facts) - len(results))
        unsure: set = set()
        if error is not None:
            for op in batch_outcome_flags(error)[1]:
                unsure.update(op.get("indices") or [])
        for pos, (item, fact_id) in enumerate(zip(sending, results)):
            if fact_id:
                item["done"] = True
                out["stored"] += 1
            elif pos in unsure:
                out["unconfirmed"] += 1
            elif error is not None and sends.others():
                held += 1  # not sent: another program began to send
                out["other_sending"] = True
            else:
                out["not_stored"] += 1
        if run is not None:
            run.progress(nxt, out["stored"])
        if out["other_sending"]:
            break
        if error is not None:
            out["error"] = error
            break
    out["left"] = len(items) - nxt + held
    # A later copy counts as repeated only now that the first one is stored.
    out["repeated"], out["more"] = _copies([i for i in items if i.get("done")])
    out["waiting"] = sum(len(i["copies"]) for i in items if not i.get("done"))
    return out


def _places(value: Any) -> set:
    if not isinstance(value, list):
        return set()
    out = set()
    for n in value:
        try:
            number = int(n)
        except (TypeError, ValueError, OverflowError):
            continue
        if number > 0:
            out.add(number)
    return out


def _report(file: dict, sorted_: dict, written: dict, over: int, notes: list, monthly: dict,
            background: bool = False) -> dict:
    """The answer about what a write did."""
    # The copies of a memory over the month's limit wait with it.
    cut_off = sorted_["to_store"][len(sorted_["to_store"]) - over:] if over else []
    waiting = written["waiting"] + sum(len(i["copies"]) for i in cut_off)
    sorted_["to_store"] = []  # their copies are counted from the write now
    sorted_["repeated"] += written["repeated"]
    sorted_["other_marks"] += written["more"] + written["marked"]
    for item, status in written["also_left_out"]:
        _leave_out(sorted_, item, status)
    sorted_["already_there"] += written["already"]
    sorted_["unsure"] += written["unsure"]
    left = written["left"] + over + waiting
    failed = written["not_stored"] + written["unconfirmed"]
    found = written["forgotten"]  # by meaning: the preview compares words only
    sorted_["forgotten"] = sorted_["forgotten"] + found
    pending = sorted_["unsure"] + left + failed
    cannot = sorted_["cannot"] + written["cannot"]
    complete, finished, ending = _ending(file, sorted_, cannot, pending)
    if written["no_vector"]:
        notes.append(
            f"{written['no_vector']} memories were stored without a search vector (the model gave none "
            "for them), so they are found less well."
        )
    error = written["error"]
    stored = written["stored"]
    if error is not None:
        logger.warning("import: stopped (%s)", type(error).__name__)
    logger.info("import: stored %d, left %d, failed %d", stored, left, failed)

    if written["other_sending"]:
        message = (
            f"Stopped: another program is sending an import. {stored} are stored. Wait for it, "
            "then import the same file again later."
        )
    elif isinstance(error, RelayWriteQuotaExceeded):
        message = (
            f"Stopped: this month's limit is reached. {stored} are stored. Run the same import "
            "after the limit resets; it goes on from here."
        )
    elif isinstance(error, RelayClientTooOld) or isinstance(getattr(error, "too_old", None), RelayClientTooOld):
        message = f"{CLIENT_TOO_OLD_TEXT} {stored} are stored."
    elif getattr(error, "refusing_all", False):
        message = (
            f"The memory service refused the memories that were sent. {stored} are stored. "
            "Keep the file and try again later."
        )
    elif getattr(error, "sign_in", None) is not None:
        message = f"{error.sign_in} {stored} are stored."
        if written["unconfirmed"]:
            message += f" {written['unconfirmed']} were sent and are not confirmed: they may be stored."
    elif background:
        message = f"{stored} are stored; the import stopped before the end."
    elif failed:
        message = (
            f"Not finished: {stored} are stored, {failed} failed or are unconfirmed. "
            "Run the same import again later; it skips what is stored."
        )
    elif written["left"]:
        message = (
            f"{stored} stored so far. Call again now with the same file_path and the new confirm_token to go on."
        )
    elif over:
        message = f"{stored} are stored. {over} do not fit in this month's limit: run the same import after it resets."
    else:
        message = f"{stored} memories imported."
    message = f"{message} {ending}".rstrip()
    if sorted_["forgotten"]:
        message += f" {REMEMBER_ONE}"

    return {
        "success": stored > 0 or not (failed or cannot or written["other_sending"]),
        "complete": complete,
        "finished": finished,
        "imported": stored,
        "not_stored": written["not_stored"],
        "unconfirmed": written["unconfirmed"],
        "cannot_be_stored": cannot,
        "not_yet_imported": left,
        **_counts(file, sorted_),
        "monthly": monthly,
        "notes": notes,
        "message": message,
    }


async def import_own_export(
    client, args: dict, conversation_id: Optional[str], exports_dir: str,
    chat: Optional[tuple] = None, still_paired=None,
) -> dict:
    """``totalreclaw_import_from`` with source ``totalreclaw``."""
    held: list = []  # (release, import id) of a run, until a background run takes it
    try:
        return await _import(client, args, conversation_id, exports_dir, chat, still_paired, held)
    finally:
        if held:
            held.pop()[0]()


async def _import(client, args, conversation_id, exports_dir, chat, still_paired, held) -> dict:
    if pii.refuses_questions():
        return _refuse(
            "no_confirmations",
            "Nothing was imported: this service cannot ask you to confirm it.",
        )
    content = _read_content(args, exports_dir)
    if not isinstance(content, str):
        return content
    file = json.loads(totalreclaw_core.read_export_file(content))
    if file.get("error"):
        return _refuse(file["error"], ERRORS.get(file["error"], "The file cannot be imported."))

    await client._ensure_address()
    ledger_entries(client)  # reads the list
    if client.forget_ledger.unreadable:
        folder = client.forget_ledger.path.parent
        return _refuse("forgotten_list_unreadable", LIST_UNREADABLE.format(folder=folder))
    account = str(client._wallet_address)
    run = _runs.get(account)
    if run is not None and run.running():
        if not run.mine(conversation_id, chat):
            return _refuse("import_already_running", ALREADY_RUNNING)
        return _progress_answer(run)
    digest = hmac.new(
        _token_key, f"{account}\0{content}".encode("utf-8", "replace"), hashlib.sha256
    ).hexdigest()
    if run is not None and not run.told and run.digest == digest and run.mine(conversation_id, chat):
        del _runs[account]
        return _answer_of(run)
    given = args.get("confirm_token")
    grant = _grants.get(given) if isinstance(given, str) else None
    valid = bool(
        grant and grant["digest"] == digest and grant["conversation"] == conversation_id
        and time.time() - grant["at"] < pii.CONFIRM_TOKEN_TTL_SECONDS
        and pii._same_person(grant["asker"])
    )
    yes_sensitive = _places(args.get("include_sensitive"))
    agreed_sensitive: set = set()
    if valid:
        agreed_sensitive = grant["sensitive"]
        # A yes is a later message of the user. Going on with what was agreed is not a new one.
        if not grant["confirmed"] or yes_sensitive - agreed_sensitive:
            reason = pii.confirmations.redeem(given, _CATEGORY, digest, conversation_id)
            if reason == "same_turn":
                return _refuse(
                    "confirmation_too_soon",
                    "Show the user what is in the file and what is left out, and ask. "
                    "Call again only after they answer in a later message.",
                )
            valid = reason is None
            if valid:
                agreed_sensitive = agreed_sensitive | yes_sensitive

    asker = pii._asker.get()
    # Only a run waits.
    early = not valid and _last_send_wait(client)[0] > 0
    waited = False

    async def proceed(background: Optional["_Run"] = None):
        """Reads the account, and then previews or writes."""
        sends = _Sends(client)  # from here on, only this run may send
        unreadable: list[str] = []
        existing = await client.export_all(unreadable=unreadable)
        # Also what this process wrote and the index may not show yet.
        # Of them, only a confirmed write counts as stored.
        pending = ledger_for(client).pending_ids()
        confirmed, waiting = [], []
        for fact_id, blob, _ in ledger_for(client).blobs():
            (waiting if fact_id in pending else confirmed).append(_written_entry(blob))
        have = _held(list(existing) + confirmed)
        unsure = _held(waiting)
        # Without a valid token nothing is left in by name: the preview lists it all.
        sorted_ = _sort(
            client, file["memories"], have, unsure,
            agreed_sensitive if valid else set(),
            grant["found"] if valid else set(),
        )
        if sorted_ is None:
            return _refuse(
                "check_took_too_long",
                "Checking this file takes too long. Nothing was imported. Split the file and import the parts.",
            )

        try:
            status = await client.status()
            tier, limit, used = status.tier, status.free_writes_limit, status.free_writes_used
        except Exception as e:  # noqa: BLE001 - the gate then refuses
            logger.warning("import: no billing answer (%s)", type(e).__name__)
            tier = limit = used = None
        gate = json.loads(totalreclaw_core.own_export_gate(True, tier, limit, used, len(sorted_["to_store"])))

        found_before = set(grant["found"]) if valid else set()

        def issue(confirmed: bool, found: set = frozenset()) -> str:
            token = pii.confirmations.issue(_CATEGORY, digest, conversation_id)
            _grants[token] = {
                "digest": digest, "conversation": conversation_id, "asker": asker,
                "at": time.time(), "confirmed": confirmed,
                "sensitive": set(agreed_sensitive) if confirmed else set(),
                "found": found_before | set(found),
            }
            while len(_grants) > pii.CONFIRM_TOKEN_MAX_LIVE:
                _grants.pop(next(iter(_grants)))
            return token

        def token(confirmed: bool) -> dict:
            if background is None:
                return {"confirm_token": issue(confirmed)}
            # Made when the answer is read: a yes counts only after a message
            # the user writes once the list is there.
            background.token = lambda: issue(confirmed)
            return {}

        def monthly(fits: int, over: int) -> dict:
            return {"limit": limit, "used": used, "this_import_uses": fits, "do_not_fit": over}

        notes = _file_notes(file, len(unreadable))
        if waited:
            notes.insert(0, WAITED_NOTE)
        if early:
            notes.insert(0, NOT_COUNTED_NOTE)
        to_store = sorted_["to_store"]
        if ledger_entries(client):
            notes.append(
                "Memories you forgot are checked by their words now. A last check by meaning runs during "
                "the import, so a few more may be left out then."
            )
        if not to_store:
            left_out = sorted_["forgotten"] or sorted_["sensitive"]
            complete, finished, ending = _ending(file, sorted_, sorted_["cannot"], sorted_["unsure"])
            if sorted_["forgotten"]:
                notes.append(REMEMBER_ONE)
            return {
                "success": not sorted_["cannot"], "complete": complete, "finished": finished,
                "imported": 0, "cannot_be_stored": sorted_["cannot"], **_counts(file, sorted_),
                **(token(False) if left_out else {}),
                "notes": notes,
                "message": f"There is nothing new to import from this file. {ending}".rstrip(),
            }
        if not gate.get("allowed"):
            return {
                "success": False, "complete": False, "finished": False, "imported": 0, "error": gate.get("reason"),
                **_counts(file, sorted_),
                "to_import": len(to_store),
                "message": PLAN_REFUSALS.get(gate.get("reason"), "Your plan does not allow this import."),
            }
        fits = gate.get("fits", len(to_store))
        over = len(to_store) - fits

        notes += _cut_notes(to_store[:fits])
        if not valid:
            if sorted_["forgotten"]:
                notes.append(REMEMBER_ONE)
            return {
                "success": True, "preview": True, "imported": 0, **_counts(file, sorted_),
                "cannot_be_stored": sorted_["cannot"],
                "to_import": len(to_store), "monthly": monthly(fits, over), "notes": notes,
                "confirm_token": issue(False),
                "next_step": (
                    "Nothing was imported yet. Tell the user these numbers and ask. Only after they answer "
                    "in a later message, call again with the same file_path and this confirm_token. To also "
                    "store a sensitive memory that was left out, the user must name it: pass its n in "
                    "include_sensitive."
                ),
            }

        try:
            get_embedding("ready")
        except Exception as e:  # noqa: BLE001 - nothing is written without the model
            logger.warning("import: the search model did not load (%s)", type(e).__name__)
            return {
                "success": False, "complete": False, "finished": False, "imported": 0,
                "error": "model_not_loaded", **token(True), "message": MODEL_NOT_LOADED,
            }
        if background is not None:  # the run that waited goes on with the writes
            items = to_store[:fits]
            background.total = len(items)
            _save(background.import_id, total_chunks=len(items), batch_total=len(items))
            written = await _write(client, items, sorted_["status_of"], sends, background)
            return _report(
                file, sorted_, written, over, notes, {**monthly(fits, over), "this_import_uses": written["stored"]},
                background=background.halted() and written["left"] > 0,
            )
        if len(to_store[:fits]) > INLINE_MAX:
            return _start(client, file, sorted_, to_store[:fits], sends, over, notes, monthly(fits, over),
                          digest, conversation_id, account, chat, still_paired, held)
        written = await _write(client, to_store[:fits], sorted_["status_of"], sends)
        out = _report(file, sorted_, written, over, notes, monthly(written["stored"], over))
        if out["not_yet_imported"] or written["not_stored"] or written["unconfirmed"] or written["forgotten"]:
            out["confirm_token"] = issue(True, {i["n"] for i in written["forgotten"]})
        return out

    if valid:
        # Before the wait, so that no import of this computer sends during it.
        import_id = str(uuid.uuid4())
        release = _take_lock(client, import_id)
        if release is None:
            return _refuse("import_already_running", ALREADY_RUNNING)
        held.append((release, import_id))
        # A run that has to wait runs in the background, whatever its size: a
        # call that waits is given up by the host.
        if _last_send_wait(client)[0]:
            waited = True

            async def wait_and_go(run: "_Run") -> dict:
                if await _wait_for_last_send(client, run.halted) is None:
                    return _refuse("import_already_running", ALREADY_RUNNING)
                if run.halted():
                    return {
                        "success": False, "imported": 0, "complete": False, "finished": False,
                        "message": f"The import stopped before anything was stored. {KEEP_FILE}",
                    }
                return await proceed(run)

            run = _Run(import_id, account, conversation_id, asker, len(file["memories"]), digest=digest,
                       chat=chat or ("session", conversation_id), paired=still_paired)
            _launch(run, wait_and_go, held.pop()[0])  # the run releases the lock
            progress = _progress_answer(run)
            progress["message"] = f"{progress['message']} {STOPS_WITH_HERMES}"
            return {**progress, "notes": [WAITED_NOTE]}
    return await proceed()


# ── A large import runs in the background ─────────────────────────────────


class _Stopped(Exception):
    """A repeated send that must not happen."""


@dataclass
class _Run:
    """One background import. Held in memory only: after a restart nothing goes
    on by itself, and a new yes is needed."""

    import_id: str
    account: str
    conversation: Optional[str]
    asker: tuple
    total: int
    #: The direct chat that said yes. It stays the same when the session changes.
    chat: tuple = ()
    paired: Any = None
    paused: bool = False
    digest: str = ""
    done: int = 0
    stored: int = 0
    stop: bool = False
    answer: Optional[dict] = None
    task: Any = None
    #: Makes the confirm_token of the answer, once somebody reads it.
    token: Any = None
    #: The end was given: the next import of the file starts again.
    told: bool = False

    def mine(self, conversation_id: Optional[str], chat: Optional[tuple] = None) -> bool:
        """The chat, and the person, that said yes."""
        return self.chat == (chat or ("session", conversation_id)) and pii._same_person(self.asker)

    def halted(self) -> bool:
        """Aborted, or another account was paired meanwhile."""
        return self.stop or bool(self.paired and not self.paired())

    def pause(self, seconds: Optional[float]) -> None:
        self.paused = seconds is not None

    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def progress(self, done: int, stored: int) -> None:
        self.done, self.stored = done, stored
        _save(self.import_id, batch_done=done, facts_stored=stored)


#: account -> its latest background import of this process
_runs: dict[str, _Run] = {}

ALREADY_RUNNING = "An import is already running. Wait until it ends."


def running_here() -> bool:
    return any(run.running() for run in _runs.values())


def _save(import_id: str, **changes) -> None:
    """The record holds counts and ids, never memory text."""
    from .state import STATE_LOCK, read_import_state, write_import_state

    try:
        with STATE_LOCK:
            record = read_import_state(import_id)
            if record is not None:
                for key, value in changes.items():
                    setattr(record, key, value)
                write_import_state(record)
    except OSError as e:
        logger.warning("import: could not save the progress (%s)", type(e).__name__)


def _progress_answer(run: _Run) -> dict:
    busy = "The memory service is busy; it goes on after a pause. " if run.paused else ""
    return {
        "success": True, "status": "running", "import_id": run.import_id, "done": run.done,
        "total": run.total, "imported": run.stored, "complete": False, "finished": False,
        "message": (
            f"Running, {run.done:,} of {run.total:,}, NOT finished. Call this again later to see the "
            f"progress. {busy}{KEEP_FILE}"
        ),
    }


def _answer_of(run: _Run) -> dict:
    if run.running():
        return _progress_answer(run)
    if run.token and not run.stop:
        run.answer["confirm_token"], run.token = run.token(), None
    run.told = True
    return {"import_id": run.import_id, **(run.answer or {})}


def status_of(
    import_id: Optional[str], conversation_id: Optional[str], chat: Optional[tuple] = None,
) -> Optional[dict]:
    """The progress or the result, only for the chat that said yes."""
    for run in _runs.values():
        if (import_id is None or run.import_id == import_id) and run.mine(conversation_id, chat):
            return _answer_of(run)
    return None


def abort(import_id: str, conversation_id: Optional[str], chat: Optional[tuple] = None) -> Optional[dict]:
    for run in _runs.values():
        if run.import_id == import_id and run.mine(conversation_id, chat):
            if not run.running():
                return _answer_of(run)
            run.stop = True
            _drop_grants(run.digest)
            return {
                "aborted": True, "import_id": import_id, "facts_already_stored": run.stored,
                "message": f"The import stops after the batch it is sending. {KEEP_FILE}",
            }
    return None


def _drop_grants(digest: str) -> None:
    """No yes given before stands after a start or an abort."""
    for token in [t for t, grant in _grants.items() if grant["digest"] == digest]:
        del _grants[token]


def _take_lock(client, import_id: str):
    """The release of the one-import-at-a-time lock, or ``None`` while another
    import runs, in this process or another one."""
    from totalreclaw.hermes import import_tools

    from .state import lock_running_import, other_import_runs

    if any(not task.done() for task in list(import_tools._BG_TASKS.values())) or running_here():
        return None
    eoa = getattr(client, "eoa_address", None)
    eoa = eoa if isinstance(eoa, str) else ""
    release, _ = lock_running_import(SOURCE, eoa, import_id)
    if release is not None and other_import_runs(SOURCE, eoa):
        release()
        return None
    return release


def _launch(run: "_Run", answer, release) -> None:
    """Starts *run*: ``answer(run)`` in the background, under the lock that
    *release* frees. No yes given before stands from here on."""
    from totalreclaw.agent.loop_runner import submit_background

    from .state import ImportState, write_import_state

    _drop_grants(run.digest)
    now = datetime.now(timezone.utc).isoformat()

    async def work() -> None:
        leave_call()  # a silent read of the call that started it is not its own
        try:
            run.answer = await answer(run)
        except Exception as e:  # noqa: BLE001 - as a call of this import answers it
            logger.error("totalreclaw_import_from failed: %s", type(e).__name__)
            said = read_block_tool_payload(e, None) if isinstance(e, RelayReadBlocked) else failure(e)
            run.answer = {
                "success": False, "imported": run.stored, "complete": False, "finished": False, **said,
            }
        finally:
            end()

    def end() -> None:
        """However the run ended, also before its first step."""
        if run.answer is None:
            run.answer = {
                "success": False, "status": "stopped", "imported": run.stored, "complete": False,
                "finished": False, "message": f"The import stopped: {run.stored} are stored. {KEEP_FILE}",
            }
        finished = run.answer.get("finished", False)
        run.answer.setdefault("status", "stopped" if run.halted() and not finished else "done")
        _save(run.import_id, status="completed" if finished else "aborted" if run.stop else "failed",
              facts_stored=run.stored)

    def done(task) -> None:
        if task.cancelled() and run.answer is None:
            end()
        release()

    try:
        # announced: no other chat is told about this import.
        write_import_state(ImportState(
            import_id=run.import_id, source=SOURCE, status="running", started_at=now, last_updated=now,
            total_chunks=run.total, batch_total=run.total, announced=True,
        ))
        coro = work()
        try:
            run.task = submit_background(coro)
        except Exception:
            coro.close()
            raise
    except BaseException:
        release()
        raise
    _runs[run.account] = run
    run.task.add_done_callback(done)


def _start(client, file, sorted_, items, sends, over, notes, monthly, digest, conversation_id, account,
           chat, still_paired, held) -> dict:
    release, import_id = held.pop()  # the run releases it when it ends
    run = _Run(import_id, account, conversation_id, pii._asker.get(), len(items), digest=digest,
               chat=chat or ("session", conversation_id), paired=still_paired)

    async def write(run: "_Run") -> dict:
        written = await _write(client, items, sorted_["status_of"], sends, run)
        return _report(file, sorted_, written, over, notes, {**monthly, "this_import_uses": written["stored"]},
                       background=run.halted() and written["left"] > 0)

    _launch(run, write, release)
    return {**_progress_answer(run), "monthly": monthly, "notes": notes, "message": (
        f"The import started and runs in the background: 0 of {run.total:,}, NOT finished. Call this "
        f"again later to see the progress. {STOPS_WITH_HERMES} {KEEP_FILE}"
    )}
