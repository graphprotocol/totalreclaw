"""Facts the user just curated through a tool (internal#847).

``totalreclaw_retype`` / ``set_scope`` / ``pin`` / ``unpin`` and an explicit
``totalreclaw_remember`` with ``replaces`` each write a NEW fact id. The next
auto-extraction cycle can read the user's own request ("classify that memory
under health") as a candidate and the write judge may call it an UPDATE of the
fact the user just curated. The curated-target guard in
``agent.lifecycle._protected_target_reason`` refuses that supersede while the
fact is in this ledger.

File: ``<state dir>/curated-facts.json`` holding
``{"v": 1, "entries": {"<fact_id>": {"at": <epoch seconds>, "via": "<op>"}}}``.
Fact ids, times and operation names only; never fact text. The tool call and
the extraction drain can run in different processes, so the read-modify-write
holds an exclusive ``flock`` on a sibling lock file and the file is replaced
atomically.

One file per state dir, not per account: fact ids are random UUIDs, so a
cross-account collision is not realistic, and the effect would be bounded to
2 h with the candidate still stored as new.
"""
from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import time
from pathlib import Path
from typing import Optional

from .forget_guard import _state_dir

try:  # pragma: no cover - platform dependent
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

CURATED_TTL_SECONDS = 24 * 3600
CURATED_MAX_ENTRIES = 512

_FILE_NAME = "curated-facts.json"
_LOCK_NAME = "curated-facts.lock"

_warned_corrupt = False
_warned_write = False


class CuratedLedgerError(Exception):
    """The ledger file exists but cannot be read. The guard fails closed."""


def _path() -> Path:
    return _state_dir() / _FILE_NAME


def _read_entries(path: Path) -> dict:
    """Entries dict; ``{}`` for a missing file; ``CuratedLedgerError`` otherwise."""
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return {}
    except OSError as e:
        raise CuratedLedgerError(type(e).__name__) from e
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception as e:  # noqa: BLE001 - bad UTF-8, bad JSON, absurd nesting: all corrupt
        raise CuratedLedgerError("corrupt") from e
    entries = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, dict):
        raise CuratedLedgerError("corrupt")
    clean = {}
    for fid, rec in entries.items():
        if not (isinstance(fid, str) and isinstance(rec, dict)):
            continue
        at = rec.get("at")
        if isinstance(at, bool) or not isinstance(at, (int, float)):
            continue
        try:
            at_f = float(at)  # a 400-digit int raises OverflowError
        except (OverflowError, ValueError):
            continue
        if not math.isfinite(at_f):  # NaN and +-inf are not times
            continue
        clean[fid] = {"at": at_f, "via": str(rec.get("via") or "")}
    return clean


def record(fact_id: str, via: str, *, now: Optional[float] = None) -> None:
    """Record that ``fact_id`` was just curated through ``via``. Never raises."""
    if not isinstance(fact_id, str) or not fact_id:
        return
    lock_fh = None
    try:
        directory = _state_dir()
        directory.mkdir(parents=True, exist_ok=True)
        if fcntl is not None:
            lock_fh = open(directory / _LOCK_NAME, "a+")
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        t = time.time() if now is None else float(now)
        path = directory / _FILE_NAME
        try:
            entries = _read_entries(path)
        except CuratedLedgerError:
            entries = {}  # a corrupt file is replaced by a fresh one
        entries = {k: v for k, v in entries.items() if t - v["at"] <= CURATED_TTL_SECONDS}
        entries[fact_id] = {"at": t, "via": str(via)}
        if len(entries) > CURATED_MAX_ENTRIES:
            keep = sorted(entries.items(), key=lambda kv: kv[1]["at"], reverse=True)[:CURATED_MAX_ENTRIES]
            entries = dict(keep)
        fd, tmp = tempfile.mkstemp(prefix=".curated-", suffix=".tmp", dir=str(directory))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump({"v": 1, "entries": entries}, fh)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except Exception as e:  # noqa: BLE001 - best effort, never changes a tool result
        global _warned_write
        if not _warned_write:
            _warned_write = True
            logger.warning(
                "curated ledger not written (%s); the state dir may be unwritable", type(e).__name__,
            )
        else:
            logger.debug("curated ledger write failed (%s)", type(e).__name__)
    finally:
        if lock_fh is not None:
            try:
                lock_fh.close()  # releases the flock
            except OSError:
                pass


def curated_at(fact_id: str) -> Optional[float]:
    """Epoch seconds when ``fact_id`` was curated, or None. Raises
    :class:`CuratedLedgerError` when the file is unreadable or corrupt."""
    global _warned_corrupt
    try:
        entries = _read_entries(_path())
    except CuratedLedgerError as e:
        if not _warned_corrupt:
            _warned_corrupt = True
            logger.warning("curated ledger unreadable (%s); treating targets as curated", e)
        else:
            logger.debug("curated ledger unreadable (%s)", e)
        raise
    rec = entries.get(str(fact_id))
    return rec["at"] if rec else None
