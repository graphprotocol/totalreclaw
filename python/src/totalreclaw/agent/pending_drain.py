"""Cross-process drain queue for messages whose lifecycle extraction was
prevented by interpreter shutdown.

Background — issue #148
-----------------------
``hermes chat -q "<msg>"`` runs each turn in a fresh process. The Hermes
plugin's ``on_session_finalize`` hook fires from ``hermes_cli``'s
``atexit`` chain. By that point Python's ``concurrent.futures.thread``
module has already set its process-global ``_shutdown`` flag, so any
``ThreadPoolExecutor.submit`` (including the ones inside ``httpx``'s
anyio backend) raises::

    RuntimeError: cannot schedule new futures after interpreter shutdown

The persistent sync-loop runner detects this and raises
``InterpreterShutdownError``. Lifecycle hooks catch the error and
``enqueue_messages`` the unprocessed buffer here instead of dropping it.
On the next ``on_session_start`` (a healthy interpreter), the plugin
calls ``drain_pending`` and re-runs auto-extract on the recovered
messages so no facts are lost.

File layout
-----------
``~/.totalreclaw/pending-extract-<eoa>.sealed`` — one sealed local file per vault
(core ``seal_local_file``, role ``pending-extract``, #945). Inside it, JSONL,
one record per queued batch::

    {"owner": "<eoa-or-sa-hex>",
     "queued_at": "<iso8601>",
     "source_at": "<iso8601>",
     "session_id": "<original-session-id-or-empty>",
     "attempts": <int, optional>,
     "messages": [{"role": "...", "content": "..."}, ...]}

Conversation text is never written to disk in the clear. Without a vault key,
or with a ``totalreclaw-core`` that cannot seal, batches are held in this
process's memory only and are lost when it exits.

Older versions wrote ``.pending_extract.jsonl`` in plaintext. Whenever it
appears, this account's records are moved from it into the sealed file (written,
fsynced and read back before anything is removed). A record must have the
expected shape. Records of another account stay until that account is
configured. A file or line that cannot be read is kept, renamed aside with mode
0600.

The queue holds at most :data:`MAX_RECORDS` batches and :data:`MAX_BYTES` of
JSON; the oldest are dropped, with a WARNING.

``source_at`` (internal #834) is when the conversation the batch holds was
said, not when it was written to the queue. A batch that is journaled again
(a drain, a requeue) carries it unchanged, so a late drain stamps its facts
with the time of the turn and can tell they are older than facts stored
since. Absent on older records: the reader falls back to ``queued_at``.

``session_id`` records the source session's id (issue #494) so the
next-session drain can stamp re-extracted facts with the ORIGINAL
session, not the draining one. Absent on records written before #494 —
drain treats a missing/empty value as "no override" (legacy behavior).

``attempts`` (issue #604) counts failed extraction cycles caused by an LLM
upstream outage. It is written only when > 0; a missing, malformed, bool or
negative value reads back as 0, so older records stay valid.

Owner-keying lets a multi-account host (rare today; possible with future
profile-switching) drain only its own batches. The file lives in
``~/.totalreclaw`` rather than ``~/.hermes`` so non-Hermes integrations
(LangChain, custom agents) share the same recovery surface.

Failure semantics
-----------------
- Disk write failures are logged and swallowed. The lifecycle hook still
  surfaces a quota warning so the user knows extraction was lost; we do
  not want a disk-full condition to crash the chat process.
- Every read-modify-write holds ``.pending_extract.lock`` (also held by older
  versions while they append), so several processes can share the queue.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from pathlib import Path
from typing import Iterable, Optional, Union

from ..local_files import (
    LocalVault,
    SealedFile,
    aside_path,
    can_seal,
    file_lock,
    set_aside,
    write_atomic,
)

logger = logging.getLogger(__name__)

OwnerSpec = Union[str, Iterable[str]]

MAX_RECORDS = 500
MAX_BYTES = 8 * 1024 * 1024

# Batches that cannot go to disk (no vault key, or core cannot seal).
_MEMORY: list[dict] = []
_MEMORY_LOCK = threading.RLock()


def _pending_path() -> Path:
    return Path.home() / ".totalreclaw" / ".pending_extract.jsonl"


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _normalize_owners(owner: OwnerSpec) -> frozenset[str]:
    """Normalize an owner spec to a frozenset of lower-cased non-empty strings.

    Read-side helpers (``has_pending`` / ``drain_pending``) accept either a
    single owner string (legacy single-account API) or any iterable of
    owner strings (e.g. both EOA and SA for a single configured user — see
    issue #169). Empty / falsy entries are dropped, matching the legacy
    behavior of treating ``""`` as "no owner".
    """
    if isinstance(owner, str):
        return frozenset({owner.lower()}) if owner else frozenset()
    return frozenset(o.lower() for o in owner if o)


def is_durable(vault: Optional[LocalVault], path: Optional[Path] = None) -> bool:
    """True when a batch queued with *vault* goes to disk. False without a key,
    with a core that cannot seal, and while the queue file is one written by a
    newer version."""
    if vault is None or not can_seal(vault.eoa):
        return False
    return not _sealed(vault, path or _pending_path()).foreign_on_disk()


def clear_memory_queue() -> None:
    """Drop the in-memory batches (process shutdown does this; tests too)."""
    with _MEMORY_LOCK:
        _MEMORY.clear()


def _sealed(vault: LocalVault, pending: Path) -> SealedFile:
    eoa = vault.eoa.lower()
    return SealedFile(
        pending.parent / f"pending-extract-{eoa}.sealed",
        vault.key, "pending-extract", eoa,
    )


def _lock_path(pending: Path) -> Path:
    return pending.parent / ".pending_extract.lock"


def _dump(records: list[dict]) -> bytes:
    return "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records).encode("utf-8")


def _parse(raw: bytes) -> tuple[list[tuple[dict, bytes]], list[bytes]]:
    """``(records with their line, unreadable lines)``."""
    good: list[tuple[dict, bytes]] = []
    bad: list[bytes] = []
    for line in raw.split(b"\n"):
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line.decode("utf-8"))
        except ValueError:
            record = None
        if isinstance(record, dict) and isinstance(record.get("messages") or [], list):
            good.append((record, line))
        else:
            bad.append(line)
    return good, bad


def _importable(record: dict) -> bool:
    """The shape of a record in the old plaintext queue. Nothing vouches for
    that file, so anything else is kept aside, not imported."""
    messages = record.get("messages")
    return (
        isinstance(record.get("owner"), str)
        and isinstance(messages, list)
        and all(
            isinstance(m, dict) and isinstance(m.get("role"), str) and isinstance(m.get("content"), str)
            for m in messages
        )
    )


def _cap(records: list[dict]) -> list[dict]:
    """Drop the oldest batches over the limits; the newest one always stays."""
    sizes = [len(json.dumps(r, ensure_ascii=False).encode("utf-8")) + 1 for r in records]
    total, start = sum(sizes), 0
    while len(records) - start > 1 and (len(records) - start > MAX_RECORDS or total > MAX_BYTES):
        total -= sizes[start]
        start += 1
    if start:
        logger.warning("TotalReclaw: pending queue full; dropping the %d oldest batch(es)", start)
    return records[start:]


def _load(vault: LocalVault, pending: Path, accept: frozenset) -> Optional[list[dict]]:
    """The sealed records, after moving the old plaintext queue's batches for
    *accept* into them. ``None`` when the sealed file must not be touched.
    The caller holds the queue lock. Raises ``OSError`` on a failed write."""
    sealed = _sealed(vault, pending)
    status, plaintext = sealed.read()
    if status == "blocked":
        return None
    records = [r for r, _ in _parse(plaintext or b"")[0]]

    # A crashed older version may have left a plaintext rewrite temp. Its lines
    # are all still in the queue file (the rename never happened).
    for stale in pending.parent.glob(".pending_extract.*.tmp"):
        stale.unlink(missing_ok=True)
    try:
        raw = pending.read_bytes()
    except FileNotFoundError:
        return records
    except OSError:
        set_aside(pending)
        return records

    good, bad = _parse(raw)
    accept = accept | {vault.eoa.lower()}
    mine, others = [], []
    for record, line in good:
        if not _importable(record):
            bad.append(line)
        elif record["owner"].lower() in accept:
            mine.append(record)
        else:
            others.append(line)
    if not mine and not bad:
        return records

    # A crash after the sealed write and before the removal below leaves the
    # batches in both files: skip the ones already moved.
    moved = {json.dumps(r, sort_keys=True) for r in records}
    added = [r for r in mine if json.dumps(r, sort_keys=True) not in moved]
    if added:
        records = sorted(records + added, key=lambda r: str(r.get("queued_at") or ""))
        sealed.write_verified(_dump(records))
    if mine:
        logger.warning(
            "TotalReclaw: imported %d of %d batch(es) from the old plaintext queue. After the "
            "upgrade itself, this means an older client still writes it.", len(added), len(mine),
        )
    if bad:
        content = b"\n".join(bad) + b"\n"
        target = aside_path(pending, content)
        write_atomic(target, content)
        logger.warning(
            "TotalReclaw: %d unreadable line(s) of the old pending queue kept as %s",
            len(bad), target.name,
        )
    if others:
        write_atomic(pending, b"\n".join(others) + b"\n")
    else:
        pending.unlink(missing_ok=True)
    return records


def _save(vault: LocalVault, pending: Path, records: list[dict]) -> None:
    sealed = _sealed(vault, pending)
    if records:
        sealed.write(_dump(records))
    else:
        sealed.path.unlink(missing_ok=True)


def _nothing_on_disk(vault: LocalVault, pending: Path) -> bool:
    return not pending.exists() and not _sealed(vault, pending).path.exists()


def _matching(
    owner: OwnerSpec, path: Optional[Path], vault: Optional[LocalVault],
) -> list[dict]:
    """Every queued record of *owner*, on disk then in memory. Read-only."""
    accept = _normalize_owners(owner)
    if not accept:
        return []
    records: list[dict] = []
    pending = path or _pending_path()
    if is_durable(vault, pending):
        try:
            if not _nothing_on_disk(vault, pending):
                with file_lock(_lock_path(pending)):
                    records = _load(vault, pending, accept) or []
        except OSError as exc:
            logger.warning("TotalReclaw: failed to read pending queue: %s", type(exc).__name__)
    with _MEMORY_LOCK:
        records = records + list(_MEMORY)
    return [r for r in records if str(r.get("owner") or "").lower() in accept]


def enqueue_messages(
    owner: str,
    messages: list[dict],
    session_id: Optional[str] = None,
    path: Optional[Path] = None,
    attempts: int = 0,
    token: Optional[str] = None,
    crystal: bool = False,
    source_at: Optional[str] = None,
    vault: Optional[LocalVault] = None,
) -> bool:
    """Append a batch of unprocessed messages to the pending queue.

    ``vault`` seals the queue file (#945). Without it, or when core cannot
    seal, the batch is held in memory only (:func:`is_durable`).

    ``session_id`` is the id of the session whose extraction is being
    deferred. It is persisted so the next-session drain can stamp the
    re-extracted facts with the ORIGINAL session rather than the draining
    one (issue #494). ``None``/empty is stored as ``""`` and treated by the
    reader as "no session override".

    Returns ``True`` on success, ``False`` if the disk write fails. A
    ``False`` return is logged at WARNING; callers may use it to decide
    whether to surface a more aggressive user-visible warning.

    ``attempts`` is the number of failed extraction cycles so far (LLM
    outage retries, issue #604). Written only when > 0.

    ``token`` tags the record so its owner can later remove it with
    :func:`discard_record` once the work it stands for has landed (the
    journal-first pattern used by session finalize, #657). ``crystal`` marks a
    batch whose drain should also write a session Crystal.

    ``source_at`` (ISO 8601 UTC) is when the messages were said (#834). The
    default is now, which is right for a first journal write; a caller that
    queues a batch again passes the original value so it is never reset.

    Empty ``messages`` is a no-op (returns ``True``).
    """
    if not messages:
        return True

    try:
        record = {
            "owner": owner or "",
            "queued_at": _now_iso(),
            "source_at": source_at if isinstance(source_at, str) and source_at else _now_iso(),
            "session_id": session_id or "",
            "messages": messages,
        }
        if isinstance(attempts, int) and not isinstance(attempts, bool) and attempts > 0:
            record["attempts"] = attempts
        if token:
            record["token"] = token
        if crystal:
            record["crystal"] = True
        # A copy that is known to serialise, detached from the live buffer.
        record = json.loads(json.dumps(record, ensure_ascii=False))
        pending = path or _pending_path()
        if is_durable(vault, pending):
            with file_lock(_lock_path(pending)):
                records = _load(vault, pending, _normalize_owners(owner))
                if records is not None:
                    _save(vault, pending, _cap(records + [record]))
                    return True
        with _MEMORY_LOCK:
            _MEMORY[:] = _cap(_MEMORY + [record])
        return True
    except Exception as exc:
        logger.warning(
            "TotalReclaw: failed to enqueue pending extraction batch (%d msgs): %s",
            len(messages), type(exc).__name__,
        )
        return False


def _as_batch(record: dict) -> dict:
    attempts = record.get("attempts")
    if not isinstance(attempts, int) or isinstance(attempts, bool) or attempts < 0:
        attempts = 0
    source = record.get("source_at") or record.get("queued_at")
    return {
        "messages": record.get("messages") or [],
        "source_at": source if isinstance(source, str) and source else None,
        "session_id": record.get("session_id") or None,
        "attempts": attempts,
        "crystal": bool(record.get("crystal")),
    }


def _split(records: list[dict], accept: frozenset, limit: Optional[int]) -> tuple[list, list]:
    """``(taken, kept)``: the oldest matching records up to *limit*."""
    taken: list[dict] = []
    kept: list[dict] = []
    for r in records:
        match = str(r.get("owner") or "").lower() in accept
        if match and (limit is None or len(taken) < max(limit, 0)):
            taken.append(r)
        else:
            kept.append(r)
    return taken, kept


def drain_pending(
    owner: OwnerSpec,
    path: Optional[Path] = None,
    with_meta: bool = False,
    limit: Optional[int] = None,
    vault: Optional[LocalVault] = None,
) -> list:
    """Atomically read + remove all batches matching ``owner``.

    ``owner`` is either a single address string or any iterable of address
    strings — matching across the set lets a single user with both an EOA
    and a Smart Account drain entries written under either key. See issue
    #169 for the SA-vs-EOA queue-keying race this guards against.

    Returns a list of message-lists (one per enqueued batch, in arrival
    order). Non-matching batches stay in the file. The file is removed
    when empty.

    When ``with_meta`` is True, each element is instead a dict
    ``{"messages": [...], "session_id": <str-or-None>, "attempts": <int>}`` so the drain path
    can stamp re-extracted facts with the batch's original session id
    (issue #494). ``session_id`` is ``None`` for legacy pre-#494 records
    that lack the field. The default (``with_meta=False``) preserves the
    original message-list return shape for existing callers/tests.

    ``source_at`` (with ``with_meta``) is when the batch was said (#834);
    records written before it existed return their ``queued_at``.

    ``limit`` takes only the oldest ``limit`` matching batches and leaves the
    rest in the file (the background worker takes one at a time, #835). The
    whole read-modify-write runs under the queue's file lock.

    Drain on a missing or empty file returns ``[]`` without error — both
    conditions are normal (no prior shutdown loss, or another process
    already drained).
    """
    accept = _normalize_owners(owner)
    if not accept:
        return []
    taken: list[dict] = []
    pending = path or _pending_path()
    if is_durable(vault, pending):
        try:
            if not _nothing_on_disk(vault, pending):
                with file_lock(_lock_path(pending)):
                    records = _load(vault, pending, accept)
                    if records is not None:
                        taken, kept = _split(records, accept, limit)
                        if taken:
                            _save(vault, pending, kept)
        except OSError as exc:
            # ``taken`` may still be in the file: it is extracted again later,
            # and store-time dedup absorbs the repeat.
            logger.warning("TotalReclaw: failed to rewrite pending queue: %s", type(exc).__name__)
    with _MEMORY_LOCK:
        more, rest = _split(_MEMORY, accept, None if limit is None else limit - len(taken))
        _MEMORY[:] = rest
    taken += more
    batches = [_as_batch(r) for r in taken]
    return batches if with_meta else [b["messages"] for b in batches]


def discard_record(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> bool:
    """Remove the record(s) tagged ``token`` from the queue.

    Returns ``True`` when something was removed. Never raises: a failure to
    rewrite leaves the record in place, which costs a harmless re-extraction
    (the store-time dedup absorbs it) rather than a lost fact.
    """
    if not token:
        return False
    with _MEMORY_LOCK:
        before = len(_MEMORY)
        _MEMORY[:] = [r for r in _MEMORY if r.get("token") != token]
        removed = len(_MEMORY) != before
    pending = path or _pending_path()
    if not is_durable(vault, pending):
        return removed
    try:
        if _nothing_on_disk(vault, pending):
            return removed
        with file_lock(_lock_path(pending)):
            records = _load(vault, pending, frozenset()) or []
            kept = [r for r in records if r.get("token") != token]
            if len(kept) == len(records):
                return removed
            _save(vault, pending, kept)
            return True
    except Exception as exc:
        logger.warning("TotalReclaw: failed to discard pending record: %s", type(exc).__name__)
        return removed


def has_pending(
    owner: OwnerSpec, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> bool:
    """Is there at least one queued batch for ``owner``?

    ``owner`` accepts a single string or any iterable (see ``drain_pending``
    for the EOA/SA-spread rationale). Treats read errors as "no pending" rather
    than raising.
    """
    return bool(_matching(owner, path, vault))


def count_pending(
    owner: OwnerSpec, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> int:
    """How many queued batches match ``owner`` (0 on a missing or unreadable
    file). Same matching as :func:`has_pending`; for log lines only."""
    return len(_matching(owner, path, vault))


def pending_summary(
    owner: OwnerSpec, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> tuple[int, Optional[str]]:
    """``(count, oldest_source_at)`` of the batches queued for ``owner``.

    ``oldest_source_at`` is the smallest ``source_at`` (``queued_at`` for old
    records) as ISO 8601 text, ``None`` when nothing is queued. For the drain
    worker's log line (#835)."""
    records = _matching(owner, path, vault)
    times = [r.get("source_at") or r.get("queued_at") for r in records]
    return len(records), min((t for t in times if isinstance(t, str) and t), default=None)
