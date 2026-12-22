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
``~/.totalreclaw/.pending_extract.jsonl`` — append-only JSONL keyed by
owner address. Each line carries::

    {"owner": "<eoa-or-sa-hex>",
     "queued_at": "<iso8601>",
     "source_at": "<iso8601>",
     "session_id": "<original-session-id-or-empty>",
     "attempts": <int, optional>,
     "messages": [{"role": "...", "content": "..."}, ...]}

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
- Drain reads the entire file into memory, returns the matching batches,
  and atomically rewrites the file with non-matching ones. If the rewrite
  fails the original file is preserved (next drain will re-attempt).
- Malformed JSONL lines are dropped on drain with a debug log; they would
  block all future drains otherwise.
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import tempfile
import time
from pathlib import Path
from typing import Iterable, Iterator, Optional, Union

try:  # POSIX only; elsewhere the queue lock is a no-op
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

OwnerSpec = Union[str, Iterable[str]]


def _pending_path() -> Path:
    return Path.home() / ".totalreclaw" / ".pending_extract.jsonl"


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


@contextlib.contextmanager
def _queue_lock(pending: Path) -> Iterator[None]:
    """Hold an exclusive ``flock`` on ``.pending_extract.lock`` (next to the
    queue file) for one read-modify-write (#835): a gateway, a CLI process and
    the drain worker can share the file. ``flock`` locks per open file, so it
    also serialises threads of one process. A no-op where ``fcntl`` is missing
    or the lock file cannot be opened (the queue then works as before)."""
    if fcntl is None:
        yield
        return
    fh = None
    try:
        pending.parent.mkdir(parents=True, exist_ok=True)
        fh = open(pending.parent / ".pending_extract.lock", "a")
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
    except Exception as exc:  # noqa: BLE001 - never block the queue on its lock
        logger.debug("TotalReclaw: pending-queue lock unavailable: %s", exc)
        if fh is not None:
            try:
                fh.close()
            except Exception:
                pass
            fh = None
    try:
        yield
    finally:
        if fh is not None:
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            finally:
                fh.close()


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


def enqueue_messages(
    owner: str,
    messages: list[dict],
    session_id: Optional[str] = None,
    path: Optional[Path] = None,
    attempts: int = 0,
    token: Optional[str] = None,
    crystal: bool = False,
    source_at: Optional[str] = None,
) -> bool:
    """Append a batch of unprocessed messages to the pending queue.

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

    pending = path or _pending_path()
    try:
        pending.parent.mkdir(parents=True, exist_ok=True)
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
        with _queue_lock(pending):
            with pending.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record, ensure_ascii=False) + "\n")
            try:
                pending.chmod(0o600)
            except OSError:
                pass
        return True
    except Exception as exc:
        logger.warning(
            "TotalReclaw: failed to enqueue pending extraction batch (%d msgs): %s",
            len(messages), exc,
        )
        return False


def drain_pending(
    owner: OwnerSpec,
    path: Optional[Path] = None,
    with_meta: bool = False,
    limit: Optional[int] = None,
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
    pending = path or _pending_path()
    if not pending.exists():
        return []
    with _queue_lock(pending):
        return _drain_pending_locked(owner, pending, with_meta, limit)


def _drain_pending_locked(
    owner: OwnerSpec, pending: Path, with_meta: bool, limit: Optional[int],
) -> list:
    if not pending.exists():
        return []

    accept = _normalize_owners(owner)

    keep_lines: list[str] = []
    drained: list = []
    try:
        raw = pending.read_text(encoding="utf-8")
    except Exception as exc:
        logger.warning("TotalReclaw: failed to read pending queue: %s", exc)
        return []

    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except Exception:
            logger.debug("TotalReclaw: skipping malformed pending line (%d chars)", len(line))
            continue
        if not isinstance(record, dict):
            continue

        rec_owner = (record.get("owner", "") or "").lower()
        rec_msgs = record.get("messages") or []
        if not isinstance(rec_msgs, list):
            continue

        if rec_owner in accept and limit is not None and len(drained) >= max(limit, 0):
            keep_lines.append(line)  # over the limit: stays queued, in order
        elif rec_owner in accept:
            if with_meta:
                rec_sid = record.get("session_id") or None
                rec_att = record.get("attempts")
                if not isinstance(rec_att, int) or isinstance(rec_att, bool) or rec_att < 0:
                    rec_att = 0
                rec_src = record.get("source_at") or record.get("queued_at")
                drained.append({
                    "messages": rec_msgs,
                    "source_at": rec_src if isinstance(rec_src, str) and rec_src else None,
                    "session_id": rec_sid,
                    "attempts": rec_att,
                    "crystal": bool(record.get("crystal")),
                })
            else:
                drained.append(rec_msgs)
        else:
            keep_lines.append(line)

    if not drained:
        return []

    try:
        if keep_lines:
            tmp = tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8",
                dir=str(pending.parent), prefix=".pending_extract.", suffix=".tmp",
                delete=False,
            )
            try:
                tmp.write("\n".join(keep_lines) + "\n")
                tmp.flush()
                os.fsync(tmp.fileno())
            finally:
                tmp.close()
            os.replace(tmp.name, str(pending))
            try:
                pending.chmod(0o600)
            except OSError:
                pass
        else:
            pending.unlink()
    except Exception as exc:
        logger.warning(
            "TotalReclaw: drained %d batch(es) but failed to rewrite queue file: %s",
            len(drained), exc,
        )

    return drained


def discard_record(token: str, path: Optional[Path] = None) -> bool:
    """Remove the record(s) tagged ``token`` from the queue.

    Returns ``True`` when something was removed. Never raises: a failure to
    rewrite leaves the record in place, which costs a harmless re-extraction
    (the store-time dedup absorbs it) rather than a lost fact.
    """
    if not token:
        return False
    pending = path or _pending_path()
    if not pending.exists():
        return False
    try:
        with _queue_lock(pending):
            return _discard_record_locked(token, pending)
    except Exception as exc:
        logger.warning("TotalReclaw: failed to discard pending record: %s", exc)
        return False


def _discard_record_locked(token: str, pending: Path) -> bool:
    try:
        raw = pending.read_text(encoding="utf-8")
        keep: list[str] = []
        removed = False
        for line in raw.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            try:
                rec = json.loads(stripped)
            except Exception:
                keep.append(stripped)
                continue
            if isinstance(rec, dict) and rec.get("token") == token:
                removed = True
                continue
            keep.append(stripped)
        if not removed:
            return False
        if keep:
            tmp = tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8",
                dir=str(pending.parent), prefix=".pending_extract.", suffix=".tmp",
                delete=False,
            )
            try:
                tmp.write("\n".join(keep) + "\n")
                tmp.flush()
                os.fsync(tmp.fileno())
            finally:
                tmp.close()
            os.replace(tmp.name, str(pending))
            try:
                pending.chmod(0o600)
            except OSError:
                pass
        else:
            pending.unlink()
        return True
    except Exception as exc:
        logger.warning("TotalReclaw: failed to discard pending record: %s", exc)
        return False


def has_pending(owner: OwnerSpec, path: Optional[Path] = None) -> bool:
    """Cheap predicate: is there at least one queued batch for ``owner``?

    ``owner`` accepts a single string or any iterable (see ``drain_pending``
    for the EOA/SA-spread rationale).

    Used by ``on_session_start`` to skip the (slightly costly) drain path
    when the file is missing. Treats read errors as "no pending" rather
    than raising.
    """
    pending = path or _pending_path()
    if not pending.exists():
        return False
    try:
        raw = pending.read_text(encoding="utf-8")
    except Exception:
        return False

    accept = _normalize_owners(owner)
    if not accept:
        return False
    # Case-insensitive substring scan — queue records are written
    # JSON-canonically with `"owner": "0x..."` (lower-case). Matching
    # against the lowered raw text avoids parsing every line.
    raw_lc = raw.lower()
    return any(f'"owner": "{addr}"' in raw_lc for addr in accept)


def count_pending(owner: OwnerSpec, path: Optional[Path] = None) -> int:
    """How many queued batches match ``owner`` (0 on a missing or unreadable
    file). Same matching as :func:`has_pending`; for log lines only."""
    pending = path or _pending_path()
    if not pending.exists():
        return 0
    try:
        raw = pending.read_text(encoding="utf-8")
    except Exception:
        return 0
    accept = _normalize_owners(owner)
    if not accept:
        return 0
    n = 0
    for line in raw.lower().splitlines():
        if any(f'"owner": "{addr}"' in line for addr in accept):
            n += 1
    return n


def pending_summary(owner: OwnerSpec, path: Optional[Path] = None) -> tuple[int, Optional[str]]:
    """``(count, oldest_source_at)`` of the batches queued for ``owner``.

    ``oldest_source_at`` is the smallest ``source_at`` (``queued_at`` for old
    records) as ISO 8601 text, ``None`` when nothing is queued. Read-only, for
    the drain worker's log line (#835)."""
    pending = path or _pending_path()
    accept = _normalize_owners(owner)
    if not accept or not pending.exists():
        return 0, None
    try:
        raw = pending.read_text(encoding="utf-8")
    except Exception:
        return 0, None
    n = 0
    oldest: Optional[str] = None
    for line in raw.splitlines():
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if not isinstance(rec, dict) or (rec.get("owner", "") or "").lower() not in accept:
            continue
        n += 1
        at = rec.get("source_at") or rec.get("queued_at")
        if isinstance(at, str) and at and (oldest is None or at < oldest):
            oldest = at
    return n, oldest
