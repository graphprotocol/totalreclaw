"""Facts waiting to be stored after the relay refused them for quota (#747).

When the relay refuses an auto-extracted batch, or the session-end Crystal
(#749), because the account's monthly write quota is used up, the facts are
kept here instead of being dropped.
They are stored later, once a write succeeds again (the allowance reset or the
user upgraded): see ``agent.lifecycle.drain_pending_stores``.

This is a different queue from ``agent.pending_drain``, which holds raw
*messages* whose extraction never ran (interpreter-shutdown race, #148) and
re-runs the LLM on them. Facts here are already extracted, filtered and
gated; draining them needs no LLM call.

File layout
-----------
One file per account: ``<state_dir>/pending-store-<eoa>.sealed`` (the EOA is
public, lowercase). It is a sealed local file (core ``seal_local_file``, role
``pending-store``, #945); the older ``pending-store-<eoa>.enc`` is imported
whenever it appears. A file that does not open is renamed aside, never
overwritten. It holds::

    {"v": 1, "entries": [{"queued_at": "<iso8601>", "reason": "write_quota",
                          "attempts": 0, "fact": {<remember_batch fact dict>},
                          "maybe_op": {<optional, see below>}}]}

``maybe_op`` (#646/#650) marks a fact whose UserOp was SENT but whose fate was
unknown when the call ended ("maybe stored"): ``{"hashes": [...], "nonce": n,
"sent_block": b, "fact_id": "<id>", "since": "<iso8601>"}``. The drain resolves
the op by hash before it writes the fact again, and puts the entry back with no
attempt counted while the op is still pending. Older versions ignore the key.

Same pattern as the forget ledger (``forget_guard.ForgetLedger``): fact text
is never written to disk in plaintext. The fact dict is stored without its
embedding (the drain recomputes it), so the file stays small, and with an
``extracted_at`` time so it keeps its original date. At most
:attr:`PendingStoreQueue.MAX_ENTRIES` entries are kept; the oldest go first.
"""
from __future__ import annotations

import dataclasses
import contextlib
import json
import logging
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Iterable, Iterator, Optional

from ..chat_groups import GROUPS_IN_WORK
from ..forget_guard import _state_dir
from ..local_files import account_files, EntryFile, LockBusy, heartbeat

logger = logging.getLogger(__name__)

# Keys copied from a ``remember_batch`` fact dict. ``embedding`` is left out
# on purpose: it is large and deterministic, so the drain recomputes it.
_FACT_KEYS = (
    "text",
    "importance",
    "fact_type",
    "entities",
    "confidence",
    "provenance",
    "scope",
    "reasoning",
    "volatility",
    "extra_metadata",
    "agent_name",
    "extracted_at",
    # An extracted UPDATE keeps the fact it replaces; the drain tombstones it
    # after the replacement lands (internal#804). Older entries lack it.
    "existingFactId",
    # A note kept beside a fact it may not replace: the drain's write gate must
    # not drop it as that fact's near duplicate (internal#928).
    "keptFactId",
)

#: A claim older than this is void: its process is taken to be gone.
CLAIM_TTL_S = 600.0
CLAIM_REFRESH_S = 200.0


def _claim_token(entry: dict) -> Optional[str]:
    claim = entry.get("claim")
    return claim.get("token") if isinstance(claim, dict) else None


def _claim_key(entry: dict) -> tuple[str, str]:
    return _claim_token(entry) or "", json.dumps(entry.get("fact"), sort_keys=True)


def _claimed(entry: dict, now: float) -> bool:
    claim = entry.get("claim")
    at = claim.get("at") if isinstance(claim, dict) else None
    return isinstance(at, (int, float)) and abs(now - at) < CLAIM_TTL_S


#: ``extracted_at`` format, the same as the write path's own timestamps.
_TIMESTAMP_FORMAT = "%Y-%m-%dT%H:%M:%S.000Z"


def _jsonable(value: Any) -> Any:
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return dataclasses.asdict(value)
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}
    return value


def _queueable(fact: dict) -> Optional[dict]:
    text = fact.get("text") if isinstance(fact, dict) else None
    if not isinstance(text, str) or not text.strip():
        return None
    return {k: _jsonable(fact[k]) for k in _FACT_KEYS if fact.get(k) is not None}


#: Entries that could not be written, per queue file, and how many of them the
#: user has not been told about.
_UNWRITTEN: dict[str, list[dict]] = {}
_UNTOLD: dict[str, int] = {}
#: Facts that fell out of a full queue and the user was not told about.
_OVERFLOWED: dict[str, int] = {}
_UNWRITTEN_LOCK = threading.Lock()


#: In the ``fact`` of an entry that is only a note to the user (see ``give_up``).
def account_unsaved(account: str) -> bool:
    """True while a queued fact of *account* is held in memory only."""
    with _UNWRITTEN_LOCK:
        return any(_UNWRITTEN.get(path) for path in account_files(account))


def drop_account(account: str) -> None:
    with _UNWRITTEN_LOCK:
        for path in account_files(account):
            for table in (_UNWRITTEN, _UNTOLD, _OVERFLOWED, _TOLD):
                table.pop(path, None)


_GIVEN_UP_KEY = "given_up"

#: Notes this process has told, by queue path: removed at its next take.
_TOLD: dict[str, set[tuple]] = {}


def _note_key(entry: dict) -> tuple:
    return entry.get("queued_at"), entry["fact"][_GIVEN_UP_KEY]


_SET_ASIDE_KEY = "set_aside"


def _set_aside(entry: dict) -> bool:
    """Kept in the file, never sent again."""
    return entry.get(_SET_ASIDE_KEY) is True


def _held(entry: dict, now: float) -> bool:
    """Waits out a refused payload (``held_until``, at most an hour ahead)."""
    until = entry.get("held_until")
    return isinstance(until, (int, float)) and 0 < until - now <= 3600


def _given_up(entry: dict) -> bool:
    return _GIVEN_UP_KEY in entry.get("fact", {})


class PendingStoreQueue:
    """Encrypted, machine-local list of facts waiting to be stored."""

    VERSION = 1
    #: Twice the free tier's monthly allowance. A month of refused
    #: auto-extraction fits; beyond that the oldest facts are dropped.
    MAX_ENTRIES = 500

    def __init__(
        self, path: Path, encryption_key: bytes, owner: Optional[str] = None,
        legacy_path: Optional[Path] = None,
    ) -> None:
        self._file = EntryFile(
            Path(path), Path(legacy_path or path), encryption_key, "pending-store", owner,
            identity=lambda e: json.dumps([e.get("queued_at"), e.get("fact")], sort_keys=True),
            order=lambda e: str(e.get("queued_at") or ""),
        )
        #: ``(claim token, fact)`` of entries whose put_back was not stored.
        self._unreleased: set[tuple[str, str]] = set()

    @classmethod
    def for_owner(
        cls, owner: str, encryption_key: bytes, state_dir: Optional[Path] = None
    ) -> "PendingStoreQueue":
        name = re.sub(r"[^0-9a-z]", "", (owner or "default").lower()) or "default"
        directory = state_dir or _state_dir()
        return cls(
            directory / f"pending-store-{name}.sealed", encryption_key, owner,
            legacy_path=directory / f"pending-store-{name}.enc",
        )

    @property
    def path(self) -> Path:
        return self._file.path

    # -- persistence --------------------------------------------------------

    def _load(self) -> list[dict]:
        return [e for e in self._file.load() if isinstance(e.get("fact"), dict)]

    def _save(self, entries: list[dict]) -> bool:
        try:
            self._file.save(entries, keep_empty=False)
            return True
        except OSError as e:
            logger.warning("pending store: cannot write (%s)", type(e).__name__)
            return False

    # -- public API ---------------------------------------------------------

    def count(self) -> int:
        """Entries waiting, claimed ones and unwritten ones included."""
        return sum(
            not _given_up(e) and not _set_aside(e) for e in self._load() + self._unwritten()
        )

    def _unwritten(self) -> list[dict]:
        return list(_UNWRITTEN.get(str(self.path)) or [])

    def _written(self, done: list[dict]) -> None:
        ids = {id(e) for e in done}
        with _UNWRITTEN_LOCK:
            left = [e for e in _UNWRITTEN.get(str(self.path)) or [] if id(e) not in ids]
            _UNWRITTEN[str(self.path)] = left
            _UNTOLD[str(self.path)] = min(_UNTOLD.get(str(self.path), 0), len(left))

    def _keep(self, new: list[dict]) -> None:
        with _UNWRITTEN_LOCK:
            _UNWRITTEN[str(self.path)] = ((_UNWRITTEN.get(str(self.path)) or []) + new)[-self.MAX_ENTRIES:]
            _UNTOLD[str(self.path)] = _UNTOLD.get(str(self.path), 0) + len(new)

    def take_unsaved_notice(self) -> Optional[str]:
        """One plain sentence about facts held in memory only, or ``None``.
        Each fact is reported once."""
        n = _UNTOLD.pop(str(self.path), 0)
        if not n:
            return None
        return (
            f"TotalReclaw: {n} memory fact(s) could not be saved on this computer. They are kept "
            "in memory only and are lost if Hermes stops before they can be written."
        )

    def take_overflow_notice(self) -> Optional[str]:
        """One sentence about facts that no longer fitted, or ``None``."""
        n = _OVERFLOWED.pop(str(self.path), 0)
        if not n:
            return None
        return (
            f"TotalReclaw: the list of memories waiting to be saved is full "
            f"({self.MAX_ENTRIES}). The {n} oldest were dropped and will not be saved."
        )

    def add(
        self,
        facts: Iterable[dict],
        *,
        reason: str,
        maybe_ops: Optional[Iterable[Optional[dict]]] = None,
    ) -> int:
        """Append *facts* (``remember_batch`` dicts). Returns how many were
        written; ``0`` on a disk failure. Over :attr:`MAX_ENTRIES`, the
        oldest entries are dropped (logged).

        A fact without ``extracted_at`` is stamped with the current time, so
        when it is stored later its ``created_at`` is when it was said, not
        when the queue drained (#749): the vault then groups it with its
        conversation.

        ``maybe_ops`` (aligned with *facts*, ``None`` for a fact that was
        never sent) attaches the ``maybe_op`` described in the module doc.

        ``groups``: the group chats the facts come from and when it was said.
        The drain drops the entry when one of them is not allowed any more."""
        groups = GROUPS_IN_WORK.get()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        extracted_at = time.strftime(_TIMESTAMP_FORMAT, time.gmtime())
        new = []
        maybe_list = list(maybe_ops) if maybe_ops is not None else []
        for i, fact in enumerate(facts):
            q = _queueable(fact)
            if q is not None:
                q.setdefault("extracted_at", extracted_at)
                entry = {"queued_at": now, "reason": reason, "attempts": 0, "fact": q}
                if groups:
                    entry["groups"] = dict(groups)
                maybe = maybe_list[i] if i < len(maybe_list) else None
                if isinstance(maybe, dict) and maybe.get("hashes"):
                    entry["maybe_op"] = {**maybe, "since": maybe.get("since") or now}
                new.append(entry)
        if not new:
            return 0
        try:
            with self._file.lock():
                held = self._unwritten()
                entries = self._load() + held + new
                overflow = len(entries) - self.MAX_ENTRIES
                if overflow > 0:
                    logger.warning(
                        "pending store: queue full (%d); dropping the %d oldest fact(s)",
                        self.MAX_ENTRIES, overflow,
                    )
                    entries = entries[overflow:]
                    with _UNWRITTEN_LOCK:
                        key = str(self.path)
                        _OVERFLOWED[key] = _OVERFLOWED.get(key, 0) + overflow
                if self._save(entries):
                    self._written(held)
                    return len(new)
        except LockBusy as e:
            logger.warning("pending store: %s; %d fact(s) kept in memory", e, len(new))
        self._keep(new)
        return 0

    def take(self, limit: int, *, with_held: bool = False) -> list[dict]:
        """Claim and return up to *limit* entries, oldest first. They stay in
        the file until :meth:`finish`; hand back any that were not stored with
        :meth:`put_back`. An entry that gets neither (the process was killed)
        is taken again after :data:`CLAIM_TTL_S`. ``with_held``: also take
        entries that wait out a refused payload."""
        try:
            with self._file.lock():
                held = self._unwritten()
                # Copies: a claim that is not saved must not stay on a held entry.
                entries = [dict(e) for e in self._load() + held]
                now = time.time()
                token = uuid.uuid4().hex
                taken = [
                    e for e in entries
                    if not _claimed(e, now) and not _given_up(e) and not _set_aside(e)
                    and (with_held or not _held(e, now))
                ][: max(limit, 0)]
                for entry in taken:
                    entry["claim"] = {"token": token, "at": now}
                if not taken or not self._save(entries):
                    return []
                self._written(held)
                return [dict(e) for e in taken]
        except LockBusy as e:
            logger.warning("pending store: %s; nothing taken", e)
            return []

    def put_back(self, entries: list[dict]) -> bool:
        """Release claimed *entries* where they are, with their changes. An
        entry already released or finished is ignored; one that was never taken
        is added at the front.

        ``False`` when that could not be written. :meth:`finish` then leaves
        these entries in the file, and their claim ends after
        :data:`CLAIM_TTL_S`."""
        if not entries:
            return True
        claimed = {_claim_key(e) for e in entries if _claim_token(e)}
        try:
            with self._file.lock():
                stored = self._load()
                new = []
                for entry in entries:
                    token = _claim_token(entry)
                    back = {k: v for k, v in entry.items() if k != "claim"}
                    if token is None:
                        new.append(back)
                        continue
                    for i, old in enumerate(stored):
                        if _claim_token(old) == token and old.get("fact") == entry.get("fact"):
                            stored[i] = back
                            break
                if self._save((new + stored)[: self.MAX_ENTRIES]):
                    self._unreleased -= claimed
                    return True
        except LockBusy as e:
            logger.warning("pending store: %s; the entries are tried again later", e)
        self._unreleased |= claimed
        return False

    def give_up(self, entry: dict, fact_id: str) -> bool:
        """Replace the claimed *entry*, a forgotten fact that could not be
        removed, by a note to tell the user. The note holds the id, no text."""
        note = {"queued_at": entry.get("queued_at"), "fact": {_GIVEN_UP_KEY: fact_id}}
        try:
            with self._file.lock():
                stored = self._load()
                for i, old in enumerate(stored):
                    if _claim_token(old) == _claim_token(entry) and old.get("fact") == entry.get("fact"):
                        stored[i] = note
                        break
                else:
                    stored.append(note)
                return self._save(stored)
        except LockBusy as e:
            logger.warning("pending store: %s; %s is tried again later", e, fact_id)
            return False

    def set_aside(self, entry: dict) -> None:
        """Keep the claimed *entry* and never take it again."""
        entry[_SET_ASIDE_KEY] = True
        self.put_back([entry])

    def take_given_up_notice(self) -> Optional[str]:
        """One sentence about forgotten memories that are still stored, or
        ``None``.

        A note is removed at the take after the one that told it, so a restart
        in between tells it again instead of losing it."""
        key = str(self.path)
        try:
            if not any(self._file.stamp()):  # no file: no note, and no lock
                return None
            with self._file.lock():
                told = _TOLD.get(key, set())  # in the lock: tell a note once
                stored = self._load()
                notes = {_note_key(e): e["fact"][_GIVEN_UP_KEY] for e in stored if _given_up(e)}
                ids = [fact_id for note, fact_id in notes.items() if note not in told]
                kept = [e for e in stored if not (_given_up(e) and _note_key(e) in told)]
                removed = len(kept) == len(stored) or self._save(kept)
                _TOLD[key] = set(notes) if not removed else set(notes) - told
        except (LockBusy, OSError):
            return None  # next turn
        if not ids:
            return None
        return (
            f"TotalReclaw: {len(ids)} memory(ies) you asked to forget could not be removed and "
            f"are still stored (id: {', '.join(ids)}). Tell the user. They can ask to forget "
            "them again."
        )

    def finish(self, entries: list[dict]) -> None:
        """Remove the *entries* whose claim is still held: their work is done.
        Not those a failed :meth:`put_back` was meant to release."""
        tokens = {_claim_token(e) for e in entries} - {None}
        if not tokens:
            return
        try:
            with self._file.lock():
                stored = self._load()
                kept = [
                    e for e in stored
                    if _claim_token(e) not in tokens or _claim_key(e) in self._unreleased
                ]
                if len(kept) != len(stored):
                    self._save(kept)
        except LockBusy as e:
            logger.warning("pending store: %s; the entries are tried again later", e)

    @contextlib.contextmanager
    def holding(self, entries: list[dict]) -> Iterator[None]:
        """Keep the claim on *entries* fresh while they are being stored."""
        tokens = {_claim_token(e) for e in entries} - {None}

        def refresh() -> None:
            with self._file.lock():
                stored = self._load()
                for entry in stored:
                    if _claim_token(entry) in tokens:
                        entry["claim"]["at"] = time.time()
                self._save(stored)

        with heartbeat(refresh, CLAIM_REFRESH_S):
            yield
