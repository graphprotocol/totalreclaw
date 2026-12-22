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
One file per account: ``<state_dir>/pending-store-<eoa>.enc`` (the EOA is
public). The file is a sealed local file (core ``seal_local_file``, role
``pending-store``, #945); a file in the older format (raw vault key, base64) is
rewritten on first read. It holds::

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
import json
import logging
import re
import time
from pathlib import Path
from typing import Any, Iterable, Optional

from ..forget_guard import _state_dir
from ..local_files import SealedFile, file_lock, set_aside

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
)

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


class PendingStoreQueue:
    """Encrypted, machine-local list of facts waiting to be stored."""

    VERSION = 1
    #: Twice the free tier's monthly allowance. A month of refused
    #: auto-extraction fits; beyond that the oldest facts are dropped.
    MAX_ENTRIES = 500

    def __init__(self, path: Path, encryption_key: bytes, owner: Optional[str] = None) -> None:
        self._path = Path(path)
        self._file = SealedFile(self._path, encryption_key, "pending-store", owner, legacy_text=True)
        self._lock_path = self._path.with_name(self._path.name + ".lock")

    @classmethod
    def for_owner(cls, owner: str, encryption_key: bytes) -> "PendingStoreQueue":
        name = re.sub(r"[^0-9a-z]", "", (owner or "default").lower()) or "default"
        return cls(_state_dir() / f"pending-store-{name}.enc", encryption_key, owner)

    @property
    def path(self) -> Path:
        return self._path

    # -- persistence --------------------------------------------------------

    def _load(self) -> list[dict]:
        with file_lock(self._lock_path):
            status, plaintext = self._file.read()
            if status != "ok":
                return []
            try:
                doc = json.loads(plaintext)
            except ValueError:
                # Kept aside; never crash the write path over it.
                set_aside(self._path)
                return []
        raw = doc.get("entries") if isinstance(doc, dict) else None
        if not isinstance(raw, list):
            return []
        return [e for e in raw if isinstance(e, dict) and isinstance(e.get("fact"), dict)]

    def _save(self, entries: list[dict]) -> bool:
        if not entries:
            try:
                self._path.unlink()
            except FileNotFoundError:
                pass
            except OSError as e:
                logger.warning("pending store: cannot remove %s: %s", self._path, e)
                return False
            return True
        body = json.dumps({"v": self.VERSION, "entries": entries}, separators=(",", ":"), ensure_ascii=False)
        try:
            self._file.write(body.encode("utf-8"))
            return True
        except OSError as e:
            logger.warning("pending store: cannot write %s: %s", self._path, e)
            return False

    # -- public API ---------------------------------------------------------

    def count(self) -> int:
        return len(self._load())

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
        never sent) attaches the ``maybe_op`` described in the module doc."""
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        extracted_at = time.strftime(_TIMESTAMP_FORMAT, time.gmtime())
        new = []
        maybe_list = list(maybe_ops) if maybe_ops is not None else []
        for i, fact in enumerate(facts):
            q = _queueable(fact)
            if q is not None:
                q.setdefault("extracted_at", extracted_at)
                entry = {"queued_at": now, "reason": reason, "attempts": 0, "fact": q}
                maybe = maybe_list[i] if i < len(maybe_list) else None
                if isinstance(maybe, dict) and maybe.get("hashes"):
                    entry["maybe_op"] = {**maybe, "since": maybe.get("since") or now}
                new.append(entry)
        if not new:
            return 0
        with file_lock(self._lock_path):
            entries = self._load() + new
            overflow = len(entries) - self.MAX_ENTRIES
            if overflow > 0:
                logger.warning(
                    "pending store: queue full (%d); dropping the %d oldest fact(s)",
                    self.MAX_ENTRIES, overflow,
                )
                entries = entries[overflow:]
            return len(new) if self._save(entries) else 0

    def take(self, limit: int) -> list[dict]:
        """Remove and return up to *limit* entries, oldest first. Hand back
        any that were not stored with :meth:`put_back`."""
        with file_lock(self._lock_path):
            entries = self._load()
            if not entries or limit <= 0:
                return []
            taken, rest = entries[:limit], entries[limit:]
            if not self._save(rest):
                return []
            return taken

    def put_back(self, entries: list[dict]) -> None:
        """Return *entries* to the front of the queue, in order."""
        if entries:
            with file_lock(self._lock_path):
                self._save((list(entries) + self._load())[: self.MAX_ENTRIES])
