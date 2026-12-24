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
claims them (``claim_pending``) and re-runs auto-extract on the recovered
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
     "home": "<Hermes home the chat came from>",
     "attempts": <int, optional>,
     "messages": [{"role": "...", "content": "..."}, ...]}

Conversation text is never written to disk in the clear. Without a vault key,
or with a ``totalreclaw-core`` that cannot seal, batches are held in this
process's memory only and are lost when it exits.

Older versions wrote ``.pending_extract.jsonl`` in plaintext. Whenever it
holds records of this account, it is renamed to ``...jsonl.importing`` (a
version that takes no lock, such as 2.6.0, may write at any moment) and the
records are moved into the sealed file: written, fsynced and read back before
anything is removed. Messages without text content are skipped. Records of
another account are appended back and stay until that account is configured.
A line that cannot be used is kept, sealed, as ``...jsonl.unreadable-*``.
This import ends with Hermes 2.9.0.

A batch is never removed before its work is done. Taking it (:func:`claim_pending`)
marks the record with a claim (token and time) and leaves it in the file;
:func:`discard_record` removes it at the end. Other drainers skip a claimed
record. A claim older than :data:`CLAIM_TTL_S` is void, so a killed process
costs a repeat (store-time dedup absorbs it), never a loss.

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

``attempts`` (issue #604) counts extraction replies that were cut off; an
outage is no try (#1063). It is written only when > 0; a missing, malformed, bool or
negative value reads back as 0, so older records stay valid.

Owner-keying lets a multi-account host (rare today; possible with future
profile-switching) drain only its own batches. The file lives in
``~/.totalreclaw`` rather than ``~/.hermes`` so non-Hermes integrations
(LangChain, custom agents) share the same recovery surface.

Failure semantics
-----------------
- A failed disk write keeps the new batch in memory, with a WARNING; a
  disk-full condition must not crash the chat process. After a failed rewrite
  no batch is claimed from disk for 1, 5, then 15 minutes.
- A read error, a lock that stays busy for 5 s, or a link or other special
  file leaves the file as it is; it is tried again at the next call.
- Every read-modify-write holds ``.pending_extract.lock``, so several
  processes can share the queue. Hermes 2.6.0 takes no lock: see the import
  above.
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import ContextManager, Iterable, Optional, Union

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None  # type: ignore[assignment]

from ..local_files import (
    STALE_TEMP_S,
    LocalVault,
    LockBusy,
    SealedFile,
    aside_path,
    can_seal,
    file_lock,
    heartbeat,
    lexists,
    open_regular,
    read_regular,
    remove_stale_temps,
    warn_unreadable,
)

logger = logging.getLogger(__name__)

OwnerSpec = Union[str, Iterable[str]]

MAX_RECORDS = 500
MAX_BYTES = 8 * 1024 * 1024

#: Claims without an end after which a batch is not taken again.
MAX_CLAIMS = 5
#: A claim older than this is void. A batch that takes long refreshes it.
CLAIM_TTL_S = 600.0
CLAIM_REFRESH_S = 200.0
#: Waits after a failed rewrite of the queue file, so that a full disk does
#: not send the same batch to the model again and again.
_WRITE_BACKOFF_S = (60.0, 300.0, 900.0)
_write_failures = 0
_write_retry_at = 0.0

# Batches that cannot go to disk (no vault key, or core cannot seal).
_MEMORY: list[dict] = []
_MEMORY_LOCK = threading.RLock()

#: Names the process that wrote a copy of a chat it still has (``copy=True``).
#: That process holds a lock on a file of its own until it ends, however it
#: ends. While it lives nobody reads the copy; after that it is a batch like any
#: other. Where files cannot be locked, only the writer itself leaves it alone.
WRITER_KEY = "writer"
_WRITER_ID = re.compile(r"[0-9a-f]{32}")
#: directory -> (id of this process there, its locked file)
_writers: dict[Path, tuple[str, int]] = {}


def _writer_file(directory: Path, writer: str) -> Path:
    return directory / f".pending_extract.writer-{writer}.lock"


def _lives(path: Path) -> bool:
    """Is the process that locked *path* still there?"""
    if fcntl is None:
        return False
    try:
        fd = open_regular(path, os.O_RDWR)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)  # shared: readers do not see each other
        return False
    except BlockingIOError:
        return True
    except OSError:
        return False
    finally:
        os.close(fd)


def _this_writer(directory: Path) -> str:
    """The id of this process. The caller holds the lock of the queue."""
    if directory not in _writers:
        for old in directory.glob(".pending_extract.writer-*.lock"):
            if not _lives(old):
                old.unlink(missing_ok=True)
        writer = uuid.uuid4().hex
        fd = open_regular(_writer_file(directory, writer), os.O_RDWR | os.O_CREAT)
        with contextlib.suppress(OSError, AttributeError):  # no file locks here
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _writers[directory] = (writer, fd)
    return _writers[directory][0]


def _forget_writers() -> None:
    """In a forked child: these files are the parent's."""
    for _, fd in _writers.values():
        with contextlib.suppress(OSError):
            os.close(fd)
    _writers.clear()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_forget_writers)


def _live_writers(records: list[dict], directory: Path) -> set:
    named = {r.get(WRITER_KEY) for r in records} - {None}
    mine = _writers.get(directory, ("",))[0]
    return {
        w for w in named
        if isinstance(w, str) and _WRITER_ID.fullmatch(w) and (w == mine or _lives(_writer_file(directory, w)))
    }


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
    if vault is None:
        return False
    sealed = _sealed(vault, path or _pending_path())
    if can_seal(vault.eoa) and not sealed.foreign_on_disk():
        return True
    if lexists(sealed.path):
        warn_unreadable(sealed.path)
    return False


def clear_memory_queue() -> None:
    """Drop the in-memory batches (process shutdown does this; tests too)."""
    with _MEMORY_LOCK:
        _MEMORY.clear()
    _note_write(True)


def _note_write(ok: bool) -> None:
    global _write_failures, _write_retry_at
    if ok:
        _write_failures, _write_retry_at = 0, 0.0
        return
    _write_retry_at = time.monotonic() + _WRITE_BACKOFF_S[min(_write_failures, len(_WRITE_BACKOFF_S) - 1)]
    _write_failures += 1


def _claimed(record: dict, now: float) -> bool:
    at = record.get("claim")
    return isinstance(at, (int, float)) and abs(now - at) < CLAIM_TTL_S


def _claims(record: dict) -> int:
    """Claims of this batch that did not end (the process was killed)."""
    n = record.get("claims")
    return n if isinstance(n, int) and not isinstance(n, bool) and n > 0 else 0


_warned_stuck: set[str] = set()


def _stuck(record: dict) -> bool:
    """A batch that was claimed :data:`MAX_CLAIMS` times without an end. It
    stays in the file and is not taken again."""
    if _claims(record) < MAX_CLAIMS or _claimed(record, time.time()):
        return False
    key = str(record.get("token"))
    if key not in _warned_stuck:
        _warned_stuck.add(key)
        logger.warning(
            "TotalReclaw: a queued batch was started %d times and never finished. It is kept "
            "in the pending queue file and is not tried again.", MAX_CLAIMS,
        )
    return True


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


def _importable(record: dict) -> Optional[dict]:
    """A record of the old plaintext queue in a usable shape, else ``None``.
    Nothing vouches for that file. Messages without text content are skipped."""
    messages = record.get("messages")
    if not isinstance(record.get("owner"), str) or not isinstance(messages, list):
        return None
    usable = [
        m for m in messages
        if isinstance(m, dict) and isinstance(m.get("role"), str) and isinstance(m.get("content"), str)
    ]
    if not usable:
        return None
    if len(usable) != len(messages):
        logger.warning(
            "TotalReclaw: skipped %d message(s) without text in an old queued batch",
            len(messages) - len(usable),
        )
    out = {**record, "messages": usable}
    out.pop("claim", None)
    out.pop("claims", None)
    return out


def _identity(record: dict) -> str:
    return json.dumps({k: v for k, v in record.items() if k not in ("claim", "claims", "token")}, sort_keys=True)


def _queued_at(record: dict) -> str:
    return str(record.get("queued_at") or "")


def _home_of_now() -> str:
    from .llm_client import _hermes_home

    return os.path.realpath(_hermes_home())


def _own_home(record: dict, home: str) -> bool:
    """A batch is worked on only under the Hermes home it came from, so its
    chat goes to that home's provider. Old records name none: the default."""
    stored = record.get("home")
    if not isinstance(stored, str) or not stored:
        stored = os.path.realpath(Path.home() / ".hermes")
    return stored == home


def _in_memory(accept: frozenset) -> list[dict]:
    """The batches of *accept* held in memory. The caller holds ``_MEMORY_LOCK``."""
    return [r for r in _MEMORY if str(r.get("owner") or "").lower() in accept]


def _drop_from_memory(written: list[dict]) -> None:
    """The caller holds ``_MEMORY_LOCK``."""
    ids = {id(r) for r in written}
    _MEMORY[:] = [r for r in _MEMORY if id(r) not in ids]


#: Batches the queue limit dropped and the user was not told about yet.
_dropped: list[int] = []
_told_dropped = False


def take_dropped_notice() -> Optional[str]:
    """One notice per process once the queue limit dropped batches: none of
    them had been extracted (#1063)."""
    global _told_dropped
    if not _dropped or _told_dropped:
        return None
    _told_dropped = True
    return (
        "TotalReclaw: the queue of conversations waiting for memory extraction is full. "
        "The oldest were dropped and will not be added to memory."
    )


def _cap(records: list[dict], live: Iterable[str] = ()) -> list[dict]:
    """Drop batches over the limits: first the copies of chats that a process
    in *live* still has (nothing is lost by that now), then the oldest. The
    last one always stays."""
    sizes = [len(json.dumps(r, ensure_ascii=False).encode("utf-8")) + 1 for r in records]
    copies = [i for i, r in enumerate(records) if r.get(WRITER_KEY) in live]
    total, gone = sum(sizes), set()
    for i in copies + [i for i in range(len(records)) if i not in copies]:
        left = len(records) - len(gone)
        if left <= 1 or (left <= MAX_RECORDS and total <= MAX_BYTES):
            break
        total -= sizes[i]
        gone.add(i)
    lost = len(gone.difference(copies))
    if lost:
        logger.warning("TotalReclaw: pending queue full; dropping the %d oldest batch(es)", lost)
        _dropped.append(lost)
    return [r for i, r in enumerate(records) if i not in gone]


def _staged(pending: Path) -> Path:
    return pending.with_name(pending.name + ".importing")


def _sweep_temps(vault: LocalVault, pending: Path) -> None:
    """Remove temp files left by a killed write, the old plaintext rewrite temp
    included. A fresh one may belong to a process that is writing now."""
    for stale in pending.parent.glob(".pending_extract.*.tmp"):
        if ".unreadable-" not in stale.name:
            with contextlib.suppress(OSError):
                if time.time() - stale.lstat().st_mtime > STALE_TEMP_S:
                    stale.unlink()
    remove_stale_temps(_sealed(vault, pending).path)


def _read_old(path: Path) -> Optional[bytes]:
    try:
        return read_regular(path)
    except FileNotFoundError:
        return None
    except OSError as e:
        logger.warning("TotalReclaw: cannot read %s (%s); left as it is", path.name, type(e).__name__)
        return None


def _split_old(raw: bytes, accept: frozenset) -> tuple[list[dict], list[bytes], list[bytes]]:
    """``(records of accept, lines of other accounts, unusable lines)``."""
    good, bad = _parse(raw)
    mine: list[dict] = []
    others: list[bytes] = []
    for record, line in good:
        usable = _importable(record)
        if usable is None:
            bad.append(line)
        elif usable["owner"].lower() in accept:
            mine.append(usable)
        else:
            others.append(line)
    return mine, others, bad


def _append_back(pending: Path, lines: list[bytes]) -> None:
    """Put other accounts' lines back in the old queue. Appended, never
    rewritten: an older version may be writing the file.

    A narrow window remains, for other accounts' lines only: an older version
    that rewrites the file at this exact moment can drop them."""
    present = set((_read_old(pending) or b"").split(b"\n"))
    data = b"".join(line + b"\n" for line in lines if line not in present)
    if not data:
        return
    with os.fdopen(open_regular(pending, os.O_WRONLY | os.O_APPEND | os.O_CREAT), "ab") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())


def _import_staged(
    vault: LocalVault, pending: Path, accept: frozenset, records: list[dict],
) -> list[dict]:
    """Move the renamed old queue into *records* and remove it."""
    staged = _staged(pending)
    raw = _read_old(staged)
    if raw is None:
        return records
    mine, others, bad = _split_old(raw, accept)
    # A crash after the sealed write and before the removal below leaves the
    # batches in both files: skip the ones already moved.
    moved = {_identity(r) for r in records}
    added = [r for r in mine if _identity(r) not in moved]
    if added:
        records = _cap(sorted(records + added, key=_queued_at))
        _sealed(vault, pending).write_verified(_dump(records))
    if mine:
        logger.warning(
            "TotalReclaw: imported %d of %d batch(es) from the old plaintext queue. After the "
            "upgrade itself, this means an older client still writes it.", len(added), len(mine),
        )
    if bad:
        content = b"\n".join(bad) + b"\n"
        target = aside_path(pending, content)
        eoa = vault.eoa.lower()
        SealedFile(target, vault.key, "pending-extract", eoa).write(content)
        logger.warning(
            "TotalReclaw: %d unreadable line(s) of the old pending queue kept, sealed, as %s",
            len(bad), target.name,
        )
    if others:
        _append_back(pending, others)
    staged.unlink(missing_ok=True)
    return records


def _load(vault: LocalVault, pending: Path, accept: frozenset) -> Optional[list[dict]]:
    """The sealed records, after moving the old plaintext queue's batches for
    *accept* into them. ``None`` when the sealed file must not be touched.
    The caller holds the queue lock. Raises ``OSError`` on a failed write."""
    sealed = _sealed(vault, pending)
    status, plaintext = sealed.read()
    if status == "blocked":
        return None
    records = [r for r, _ in _parse(plaintext or b"")[0]]
    _sweep_temps(vault, pending)
    accept = accept | {vault.eoa.lower()}
    # The import of the old plaintext queue ends with Hermes 2.9.0.
    if lexists(_staged(pending)):  # an import that was cut short
        records = _import_staged(vault, pending, accept, records)
        if lexists(_staged(pending)):
            return records
    raw = _read_old(pending)
    if raw is not None:
        mine, _, bad = _split_old(raw, accept)
        if mine or bad:
            os.replace(pending, _staged(pending))
            records = _import_staged(vault, pending, accept, records)
    return records


def _save(vault: LocalVault, pending: Path, records: list[dict]) -> None:
    sealed = _sealed(vault, pending)
    if records:
        sealed.write(_dump(records))
    else:
        sealed.path.unlink(missing_ok=True)


def _nothing_on_disk(vault: LocalVault, pending: Path) -> bool:
    _sweep_temps(vault, pending)
    return not any(map(lexists, (pending, _staged(pending), _sealed(vault, pending).path)))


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
    now, home, live = time.time(), _home_of_now(), _live_writers(records, pending.parent)
    return [
        r for r in records
        if str(r.get("owner") or "").lower() in accept and not _claimed(r, now) and not _stuck(r)
        and _own_home(r, home)
        and not r.get(DROPPED_KEY) and r.get(WRITER_KEY) not in live
    ]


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
    copy: bool = False,
    home: Optional[str] = None,
) -> Optional[str]:
    """Append a batch of unprocessed messages to the pending queue.

    ``vault`` seals the queue file (#945). Without it, or when core cannot
    seal, the batch is held in memory only (:func:`is_durable`).

    ``session_id`` is the id of the session whose extraction is being
    deferred. It is persisted so the next-session drain can stamp the
    re-extracted facts with the ORIGINAL session rather than the draining
    one (issue #494). ``None``/empty is stored as ``""`` and treated by the
    reader as "no session override".

    Returns where the batch is: ``"disk"``, ``"memory"`` (the disk write
    failed or is not possible; the batch is lost when this process exits) or
    ``None`` (not kept at all). Only ``"disk"`` means saved.

    ``attempts`` is the number of failed extraction cycles so far (LLM
    outage retries, issue #604). Written only when > 0.

    ``token`` tags the record so its owner can later remove it with
    :func:`discard_record` once the work it stands for has landed (the
    journal-first pattern used by session finalize, #657). ``crystal`` marks a
    batch whose drain should also write a session Crystal.

    ``source_at`` (ISO 8601 UTC) is when the messages were said (#834). The
    first journal write passes the time of the last turn, a caller that queues a
    batch again the original value. Without one it is now.

    ``copy``: this process still has the chat. The batch is read after this
    process ended (:data:`WRITER_KEY`), and is kept on disk or not at all.
    ``home`` is the Hermes home of the messages; without one, that of this call.

    Empty ``messages`` is a no-op (returns ``"disk"``: nothing to save).
    """
    if not messages:
        return "disk"

    _retry_discards()
    try:
        record = {
            "owner": owner or "",
            "queued_at": _now_iso(),
            "source_at": source_at if isinstance(source_at, str) and source_at else _now_iso(),
            "session_id": session_id or "",
            "home": home or _home_of_now(),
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
            try:
                with file_lock(_lock_path(pending)):
                    accept = _normalize_owners(owner)
                    records = _load(vault, pending, accept)
                    if records is not None:
                        if copy:
                            record[WRITER_KEY] = _this_writer(pending.parent)
                        with _MEMORY_LOCK:
                            held = _in_memory(accept | {vault.eoa.lower()})
                            if held:
                                records = sorted(records + held, key=_queued_at)
                            records = _cap(records + [record], _live_writers(records + [record], pending.parent))
                            _save(vault, pending, records)
                            _drop_from_memory(held)
                        _note_write(True)
                        return "disk" if records[-1] is record else None  # a copy can be over the limit
            except OSError as exc:
                if copy:
                    return None  # the caller says it
                logger.warning(
                    "TotalReclaw: cannot write the pending queue (%s); %d message(s) are kept in "
                    "memory only and lost when this process exits.", type(exc).__name__, len(messages),
                )
        if copy:
            return None
        with _MEMORY_LOCK:
            _MEMORY[:] = _cap(_MEMORY + [record])
        return "memory"
    except Exception as exc:
        logger.warning(
            "TotalReclaw: failed to enqueue pending extraction batch (%d msgs): %s",
            len(messages), type(exc).__name__,
        )
        return None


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


def _take(
    owner: OwnerSpec, path: Optional[Path], limit: Optional[int],
    vault: Optional[LocalVault], remove: bool, skip: Iterable[str] = (),
) -> list[dict]:
    """Claim (or remove) the oldest unclaimed batches of *owner*, disk first."""
    accept = _normalize_owners(owner)
    if not accept:
        return []
    now, home = time.time(), _home_of_now()

    def pick(records: list[dict], room: Optional[int]) -> list[dict]:
        live = _live_writers(records, pending.parent)
        found = [
            r for r in records
            if str(r.get("owner") or "").lower() in accept and not _claimed(r, now)
            and not _stuck(r) and not r.get(DROPPED_KEY) and r.get("token") not in skip
            and r.get(WRITER_KEY) not in live
            and _own_home(r, home)
            and (remove or not _refused_lately(r, now))
        ]
        # A batch that may have killed a process goes behind the others.
        found.sort(key=_claims)
        return found if room is None else found[: max(room, 0)]

    def mark(chosen: list[dict]) -> list[dict]:
        batches = []
        for r in chosen:
            batch = _as_batch(r)
            r.pop(WRITER_KEY, None)  # its writer is gone
            if not remove:
                # A void claim is taken over under a new token: its first
                # owner can no longer finish or release it.
                if "claim" in r or "token" not in r:
                    r["token"] = uuid.uuid4().hex
                r["claim"] = now
                r["claims"] = _claims(r) + 1
                batch["token"] = r["token"]
            batches.append(batch)
        return batches

    taken: list[dict] = []
    pending = path or _pending_path()
    if is_durable(vault, pending) and time.monotonic() >= _write_retry_at:
        try:
            mine = accept | {vault.eoa.lower()}
            with _MEMORY_LOCK:
                waiting = bool(_in_memory(mine))
            if waiting or not _nothing_on_disk(vault, pending):
                with file_lock(_lock_path(pending)):
                    records = _load(vault, pending, accept)
                    if records is not None:
                        with _MEMORY_LOCK:
                            held = _in_memory(mine)
                            if held:  # copies: a failed write must leave them unclaimed
                                records = sorted(records + [dict(r) for r in held], key=_queued_at)
                            chosen = pick(records, limit)
                            if chosen or held:
                                batches = mark(chosen)
                                if remove:
                                    gone = {id(r) for r in chosen}
                                    records = [r for r in records if id(r) not in gone]
                                _save(vault, pending, _cap(records, _live_writers(records, pending.parent)) if held else records)
                                _drop_from_memory(held)
                                _note_write(True)
                                taken = batches
        except LockBusy as exc:
            logger.warning("TotalReclaw: %s; nothing taken from the pending queue", exc)
        except OSError as exc:
            _note_write(False)
            logger.warning("TotalReclaw: failed to rewrite pending queue: %s", type(exc).__name__)
    with _MEMORY_LOCK:
        chosen = pick(_MEMORY, None if limit is None else limit - len(taken))
        taken += mark(chosen)
        if remove:
            gone = {id(r) for r in chosen}
            _MEMORY[:] = [r for r in _MEMORY if id(r) not in gone]
    return taken


RELEASE_TRIES = 3
#: token -> arguments of a give-back that the stored queue did not take.
_unreleased: dict[str, tuple] = {}


def claim_pending(
    owner: OwnerSpec, path: Optional[Path] = None, limit: Optional[int] = None,
    vault: Optional[LocalVault] = None, skip: Iterable[str] = (),
) -> list[dict]:
    """Claim the oldest batches of ``owner`` for work. They stay queued.

    ``owner`` is one address or any iterable of them (the EOA and the Smart
    Account of one user, issue #169). Each batch is a dict ``{"messages",
    "session_id", "attempts", "crystal", "source_at", "token"}``:
    ``session_id`` is the deferred session (issue #494, ``None`` for old
    records), ``source_at`` when the messages were said (#834).

    Call :func:`discard_record` with the token when the work is done, or
    :func:`release_record` to put it back. Hold :func:`holding` while working.
    ``limit`` takes only the oldest ``limit`` batches (#835). Never raises for
    a missing, busy or unreadable file.
    """
    for token, args in list(_unreleased.items()):
        del _unreleased[token]
        release_record(token, *args)
    _retry_discards()
    return _take(owner, path, limit, vault, remove=False, skip=skip)


def drain_pending(
    owner: OwnerSpec,
    path: Optional[Path] = None,
    with_meta: bool = False,
    limit: Optional[int] = None,
    vault: Optional[LocalVault] = None,
) -> list:
    """Read and **remove** the oldest batches of ``owner``. For tools and tests:
    a process killed after this has lost them. Work goes through
    :func:`claim_pending`.

    Returns a list of message lists, or with ``with_meta`` the batch dicts of
    :func:`claim_pending` without a token.
    """
    batches = _take(owner, path, limit, vault, remove=True)
    return batches if with_meta else [b["messages"] for b in batches]


def _change(
    token: str, path: Optional[Path], vault: Optional[LocalVault], edit, to_back: bool = False,
    failed: Optional[list] = None,
) -> bool:
    """Apply *edit* (record -> record or ``None`` to remove) to the record(s)
    tagged *token*. True when one was found and the change is stored.
    ``to_back`` moves them behind the other records. ``failed`` gets an item
    when the stored queue could not be changed."""
    def apply(records: list[dict]) -> tuple[list[dict], bool]:
        out, moved, found = [], [], False
        for r in records:
            if r.get("token") != token:
                out.append(r)
                continue
            found = True
            new = edit(r)
            if new is not None:
                (moved if to_back else out).append(new)
        return out + moved, found

    if not token:
        return False
    with _MEMORY_LOCK:
        records, done = apply(_MEMORY)
        _MEMORY[:] = records
    pending = path or _pending_path()
    if not is_durable(vault, pending):
        return done
    try:
        if _nothing_on_disk(vault, pending):
            return done
        with file_lock(_lock_path(pending)):
            records, found = apply(_load(vault, pending, frozenset()) or [])
            if found:
                _save(vault, pending, records)
                _note_write(True)
                done = True
    except LockBusy as exc:
        logger.warning("TotalReclaw: %s; the pending record is tried again later", exc)
        if failed is not None:
            failed.append(True)
    except Exception as exc:
        _note_write(False)
        logger.warning("TotalReclaw: failed to change pending record: %s", type(exc).__name__)
        if failed is not None:
            failed.append(True)
    return done


def discard_record(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> bool:
    """Remove the record(s) tagged ``token`` from the queue: its work is done.

    Returns ``True`` when something was removed. Never raises: a failure to
    rewrite leaves the record in place and is tried again at the next use of
    the queue. A process that ends before that costs a harmless re-extraction
    (the store-time dedup absorbs it) rather than a lost fact.
    """
    _retry_discards()
    failed: list = []
    done = _change(token, path, vault, lambda r: None, failed=failed)
    if failed:
        _undiscarded[token] = (path, vault)
    return done


#: token -> arguments of a discard that the stored queue did not take.
_undiscarded: dict[str, tuple] = {}


def _retry_discards() -> None:
    for token, (path, vault) in list(_undiscarded.items()):
        failed: list = []
        _change(token, path, vault, lambda r: None, failed=failed)
        if failed:
            return
        _undiscarded.pop(token, None)


#: Answers that can be about one conversation: the drain goes on with the next
#: batch, up to ``REFUSED_IN_A_ROW`` of them.
REFUSALS = ("error", "empty")
REFUSED_IN_A_ROW = 3
#: A batch with this many counted refusals is dropped, at most one counted per
#: ``REFUSED_GAP_S``. The caller counts one only when the model refused this
#: text and answered for another batch in the same run.
REFUSED_RUNS = 3
REFUSED_GAP_S = 24 * 3600.0
#: Marks what stays of a dropped batch until the user was told.
DROPPED_KEY = "dropped_untold"
REFUSED_NOTICE = (
    "TotalReclaw: the model refused a waiting conversation several times while others worked. "
    "It was dropped and will not be added to memory."
)


def _refused_lately(record: dict, now: float) -> bool:
    """Did the model refuse this batch's text within ``REFUSED_GAP_S``? It is
    not taken again until then, so it holds back no other batch."""
    at = record.get("refused_last")
    return isinstance(at, (int, float)) and 0 <= now - at < REFUSED_GAP_S


def mark_refused(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> None:
    """Note that the model refused this batch's text just now."""
    _change(token, path, vault, lambda r: {**r, "refused_last": time.time()})


def count_refusal(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> bool:
    """Count one refusal of the batch. ``True`` when that was the last one and
    the batch was dropped. A batch that holds a save the user asked for is
    never dropped, and one that somebody is reading is left alone."""
    dropped: list = []

    def edit(r: dict) -> Optional[dict]:
        if "claim" in r or any(isinstance(m, dict) and m.get("explicit_save") for m in r.get("messages") or []):
            return r
        at = r.get("refused_at")
        if isinstance(at, (int, float)) and 0 <= time.time() - at < REFUSED_GAP_S:
            return r
        refused = r.get("refused")
        refused = (refused if isinstance(refused, int) else 0) + 1
        if refused >= REFUSED_RUNS:
            dropped.append(True)
            return {
                "owner": r.get("owner"), "token": r.get("token"), "queued_at": r.get("queued_at"),
                "messages": [], DROPPED_KEY: True,
            }
        return {**r, "refused": refused, "refused_at": time.time()}

    stored = _change(token, path, vault, edit)
    if stored and dropped:
        logger.warning("TotalReclaw: dropped a batch the model refused %d times", REFUSED_RUNS)
    return bool(stored and dropped)


#: How often a batch is read again after a forget dropped one of its facts.
MAX_REREADS = 3
REREAD_NOTICE = (
    "TotalReclaw: something from an earlier conversation may not have been saved, because "
    "memories were forgotten while it was being saved."
)


def count_reread(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> int:
    """Count one more read of the batch and return how many there were (0 when
    the queue could not be changed)."""
    count: list = []

    def edit(r: dict) -> dict:
        n = r.get("rereads")
        count.append((n if isinstance(n, int) else 0) + 1)
        return {**r, "rereads": count[-1]}

    _change(token, path, vault, edit)
    return count[-1] if count else 0


def take_refused_notice(
    owner: OwnerSpec, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> Optional[str]:
    """The notice about a dropped batch, once, for the turn that shows it. It
    waits in the queue until then, so a restart does not lose it."""
    accept = _normalize_owners(owner)

    def told(r: dict) -> bool:
        return bool(r.get(DROPPED_KEY)) and str(r.get("owner") or "").lower() in accept

    with _MEMORY_LOCK:
        found = any(told(r) for r in _MEMORY)
        _MEMORY[:] = [r for r in _MEMORY if not told(r)]
    pending = path or _pending_path()
    if accept and is_durable(vault, pending):
        try:
            if not _nothing_on_disk(vault, pending):
                with file_lock(_lock_path(pending)):
                    records = _load(vault, pending, accept) or []
                    kept = [r for r in records if not told(r)]
                    if len(kept) != len(records):
                        _save(vault, pending, kept)
                        found = True
        except (LockBusy, OSError) as exc:
            logger.warning("TotalReclaw: failed to read pending queue: %s", type(exc).__name__)
    return REFUSED_NOTICE if found else None


def release_record(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
    attempts: Optional[int] = None, to_back: bool = False,
) -> bool:
    """Give up the claim on ``token`` without doing the work, in place, or
    behind the other batches with ``to_back``."""
    def edit(r: dict) -> dict:
        if "claim" in r:  # given back on purpose: that claim ended
            r = {**r, "claims": _claims(r) - 1}
        r = {k: v for k, v in r.items() if k != "claim"}
        if attempts is not None:
            r["attempts"] = attempts
        return r

    for _ in range(RELEASE_TRIES):
        failed: list = []
        done = _change(token, path, vault, edit, to_back, failed)
        if not failed:
            return done
    # Still claimed, and the claim counts: given back before the next claim.
    _unreleased[token] = (path, vault, attempts, to_back)
    return False


def holding(
    token: str, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> ContextManager[None]:
    """Keep the claim on ``token`` fresh while its batch is being worked on."""
    def refresh() -> None:
        _change(token, path, vault, lambda r: {**r, "claim": time.time()} if "claim" in r else r)

    return heartbeat(refresh, CLAIM_REFRESH_S)


def has_pending(
    owner: OwnerSpec, path: Optional[Path] = None, vault: Optional[LocalVault] = None,
) -> bool:
    """Is there at least one unclaimed batch for ``owner``?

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
