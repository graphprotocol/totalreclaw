"""
Import state persistence for background imports.

Reads/writes ~/.totalreclaw/import-state/<import_id>.json so that both
the plugin (TypeScript) and Hermes (Python) share the same state format.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import tempfile
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Iterator, List, Optional

IMPORT_STATE_DIR: Path = Path.home() / ".totalreclaw" / "import-state"
# 2h (#401, was 1h): the 2026-06-29 Gemini run showed individual batches
# taking 15+ min when nonce retries stacked; 1h produced false-positive
# stale-flagging on healthy long imports. 2h absorbs retry storms without
# masking genuinely-hung imports (which the abort flag handles explicitly).
STALE_THRESHOLD_SECONDS: int = 7200  # 2 hours
# #457b: a running import that made ZERO progress (batch_done==0) and hasn't
# updated in >10 min almost certainly had its spawning process exit (one-shot
# `hermes chat -q`) — the background task died with it. Distinct, shorter
# threshold than STALE_THRESHOLD_SECONDS (which covers a genuinely-hung import
# that IS making occasional progress) so we surface the orphan promptly instead
# of making the user wait 2h.
EARLY_STALE_THRESHOLD_SECONDS: int = 600  # 10 minutes


@dataclass
class ImportState:
    import_id: str
    source: str
    status: str  # pending | running | completed | failed | aborted
    started_at: str
    last_updated: str
    total_chunks: int = 0
    total_messages: int = 0
    batch_done: int = 0
    batch_total: int = 0
    facts_stored: int = 0
    facts_extracted: int = 0
    #: #457 accounting: session Crystals stored beyond the extracted atomic
    #: facts, so facts_stored ≈ facts_extracted + derived_facts − dups_skipped.
    derived_facts: int = 0
    dups_skipped: int = 0
    errors: List[str] = field(default_factory=list)
    file_path: Optional[str] = None
    estimated_total_facts: int = 0
    estimated_minutes: int = 0
    estimated_completion_iso: str = ""
    disclosure_confirmed: bool = False
    #: internal#418 — the LLM provider label the user was SHOWN when they
    #: consented to the disclosure. A persisted consent only authorizes
    #: extraction while the SAME provider is still configured; a later provider
    #: switch re-fires the disclosure instead of silently authorizing the new
    #: provider. None on pre-#418 records → treated as a mismatch → re-prompt
    #: once (never silently authorize).
    disclosure_provider: Optional[str] = None
    #: Set True once the agent has proactively told the user this import
    #: finished (the completion-notification one-shot). Prevents re-announcing
    #: the same completed import on every subsequent turn.
    announced: bool = False
    #: #1064: what the import has left (see ``BatchImportResult``).
    chunks_open: int = 0
    facts_not_stored: int = 0
    #: Parts skipped because an earlier import of this account did them.
    already_imported: int = 0
    #: Extracted memories left out as sensitive, per category (never a value).
    sensitive_left_out: int = 0
    sensitive_categories: dict = field(default_factory=dict)
    #: "date: title" of conversations with a given-up part.
    given_up_conversations: list = field(default_factory=list)
    #: The same for parts that are still open (at most 20).
    open_conversations: list = field(default_factory=list)
    #: ``import_batch`` only: what each call left, by its offset, so that a call
    #: that runs a range again replaces what was left there.
    left_by_offset: dict = field(default_factory=dict)


def _coerce_state(data: dict) -> "ImportState":
    """Build ImportState from a dict, tolerating unknown/legacy keys."""
    allowed = {f.name for f in __import__("dataclasses").fields(ImportState)}
    return ImportState(**{k: v for k, v in data.items() if k in allowed})


# A name that comes from a tool call becomes part of a file name, so it must be
# plain. ``fullmatch``: ``$`` would also accept a trailing line break.
_PLAIN_ID = re.compile(r"[A-Za-z0-9_-]+")
INVALID_IMPORT_ID_MESSAGE = "Invalid import id. Import tools accept only a plain import id."


# Names of the other files in the state folder. An import id must not start with
# one: its record would replace such a file.
_REGISTRY_PREFIX = "imported-conversations-"
_NUDGE_SENTINEL_NAME = "import-onboarding-nudge-shown"
_PARTS_PREFIX = "imported-parts-"
_SUMMARIES_PREFIX = "import-summaries-"
_RESERVED_PREFIXES = (
    _REGISTRY_PREFIX, _PARTS_PREFIX, _SUMMARIES_PREFIX, _NUDGE_SENTINEL_NAME,
)


def is_plain_import_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and _PLAIN_ID.fullmatch(value) is not None
        # Lower case: some file systems ignore case.
        and not value.lower().startswith(_RESERVED_PREFIXES)
    )


def _state_path(import_id: str) -> Path:
    if not is_plain_import_id(import_id):
        raise ValueError(INVALID_IMPORT_ID_MESSAGE)
    return IMPORT_STATE_DIR / f"{import_id}.json"


def _write_private(path: Path, text: str) -> None:
    """Write ``path`` in one step: folder 0700, file 0600."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path.parent, 0o700)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=".", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(temporary, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temporary)
        raise


#: Held to read a record and write it again: the background import and the tool
#: calls are different threads, and a stop must not be written over.
STATE_LOCK = threading.RLock()


def write_import_state(state: ImportState) -> None:
    path = _state_path(state.import_id)
    from datetime import timezone, datetime
    state.last_updated = datetime.now(timezone.utc).isoformat()
    _write_private(path, json.dumps(asdict(state), indent=2))


def read_import_state(import_id: str) -> Optional[ImportState]:
    try:
        data = json.loads(_state_path(import_id).read_text(encoding="utf-8"))
        # A record answers only to its own id: a write goes to the id inside.
        if data.get("import_id") != import_id:
            return None
        return _coerce_state(data)
    except Exception:
        return None


def is_import_stale(state: ImportState) -> bool:
    try:
        from datetime import datetime, timezone
        last = datetime.fromisoformat(state.last_updated.replace("Z", "+00:00"))
        age = (datetime.now(timezone.utc) - last).total_seconds()
        return age > STALE_THRESHOLD_SECONDS
    except Exception:
        return False


def is_import_early_stale(state: ImportState) -> bool:
    """True for a ``running`` import stuck at ZERO progress past the 10-min
    early threshold — the orphaned-background-task signature (#457b).

    Only fires when ``batch_done == 0``: an import that has completed at least
    one batch is making progress and is governed by the 2h
    :data:`STALE_THRESHOLD_SECONDS` instead.
    """
    if state.status != "running" or state.batch_done != 0:
        return False
    try:
        from datetime import datetime, timezone
        last = datetime.fromisoformat(state.last_updated.replace("Z", "+00:00"))
        age = (datetime.now(timezone.utc) - last).total_seconds()
        return age > EARLY_STALE_THRESHOLD_SECONDS
    except Exception:
        return False


# ── #460: state-dir file discrimination ───────────────────────────────────
#
# IMPORT_STATE_DIR holds import-state RECORDS ({import_id}.json, JSON objects)
# alongside non-record sidecars — notably the #436 conversation registry
# ``imported-conversations-<source>.json`` (a JSON LIST) and the disclosure /
# nudge sentinels. A consumer that globs ``*.json`` and treats every hit as a
# state dict crashes on the list payload (``list.get`` → AttributeError, which
# an ``except (OSError, ValueError)`` misses) — it deterministically bricked
# import batch 2 and every re-import once the registry existed. ALL record
# scans now go through these guards so a registry file in the same directory
# can never be parsed as a state record.
_NON_STATE_JSON_PREFIXES = (_REGISTRY_PREFIX, _PARTS_PREFIX, _SUMMARIES_PREFIX)


def _is_state_record_file(path: Path) -> bool:
    """True only for a genuine ``{import_id}.json`` state record — excludes the
    #436 conversation-registry ledgers (and any future prefixed sidecar)."""
    name = path.name
    return name.endswith(".json") and not any(
        name.startswith(pfx) for pfx in _NON_STATE_JSON_PREFIXES
    )


def _iter_state_files() -> Iterator[Path]:
    """Yield Paths of genuine state-record files (registry ledgers excluded)."""
    try:
        for p in IMPORT_STATE_DIR.glob("*.json"):
            if _is_state_record_file(p):
                yield p
    except OSError:
        return


def iter_import_state_records() -> Iterator[ImportState]:
    """Yield an :class:`ImportState` for every parseable DICT record in the
    state dir, skipping registry ledgers and any non-dict / unreadable payload.

    This is the single safe entry point for "scan all import records" — every
    glob-based consumer routes through it so a non-record JSON file sharing the
    directory can never crash a scan (#460).
    """
    for p in _iter_state_files():
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if (
            not isinstance(data, dict)
            or data.get("import_id") != p.stem
            or not is_plain_import_id(p.stem)
        ):
            continue
        try:
            yield _coerce_state(data)
        except Exception:
            continue


def read_most_recent_active_import() -> Optional[ImportState]:
    """Return the most recently started running/pending import, or None."""
    try:
        candidates = [
            s for s in iter_import_state_records()
            # An own-export import is shown only to the chat that started it.
            if s.status in ("running", "pending") and s.source != "totalreclaw"
        ]
        if not candidates:
            return None
        return max(candidates, key=lambda s: s.started_at)
    except Exception:
        return None


def read_most_recent_import(max_age_hours: int = 48) -> Optional[ImportState]:
    """Return the most recent import of any status within the age window.

    Used by ``import_status()`` as a fallback when no active import is running
    and no explicit ``import_id`` was supplied (#401). Without this, a caller
    asking "how did the last import go?" after completion would get a blind
    ``no_active_import`` response because ``read_most_recent_active_import``
    only matches ``running``/``pending``. This surfaces the most recent
    completed/failed/aborted import so the agent can report final state.

    ``last_updated`` (not ``started_at``) is the sort key: a long-running
    import that finished 10 min ago is "more recent" than one that started
    later but is still mid-flight. Age is measured from ``last_updated`` so
    a completed import stays reportable for ``max_age_hours`` after it
    finished, not after it started.
    """
    try:
        from datetime import datetime, timezone, timedelta
        candidates: List[ImportState] = []
        cutoff = datetime.now(timezone.utc) - timedelta(hours=max_age_hours)
        for state in iter_import_state_records():
            if state.source == "totalreclaw":
                continue
            try:
                updated = datetime.fromisoformat(state.last_updated.replace("Z", "+00:00"))
            except Exception:
                continue
            if updated > cutoff:
                candidates.append(state)
        if not candidates:
            return None
        return max(candidates, key=lambda s: s.last_updated)
    except Exception:
        return None


def is_incomplete(state: ImportState) -> bool:
    """The import ended and left something out: parts, memories, or whole
    batches because it broke partway (#1064)."""
    return state.status == "failed" and bool(
        state.chunks_open or state.facts_not_stored or state.batch_done < state.batch_total
    )


def _same_import(state: ImportState) -> tuple:
    """What a second run of an import shares with the first: source and file."""
    path = state.file_path
    # A download gets a new temporary name on every run.
    if path and os.path.basename(path).startswith("totalreclaw-import-"):
        path = "<download>"
    return state.source, path


def read_completed_unannounced_imports() -> List[ImportState]:
    """Return finished imports the agent has not yet proactively reported:
    completed ones, and ones that ended with parts left (#1064). An incomplete
    one is left out once a later import of the same source and file has started:
    what that one says counts.

    Used by the Hermes ``pre_llm_call`` hook to inject a one-shot
    "import finished" note so the agent tells the user without being asked.
    """
    out: List[ImportState] = []
    try:
        records = list(iter_import_state_records())
        latest: dict = {}  # (source, file) -> start of its latest import that ran
        for state in records:
            # Not one that was refused before it started (nothing to do).
            if state.status != "failed" or state.total_chunks or state.batch_total:
                key = _same_import(state)
                latest[key] = max(latest.get(key, ""), state.started_at)
        for state in records:
            if state.announced:
                continue
            if state.status == "completed" or (
                is_incomplete(state) and state.started_at >= latest.get(_same_import(state), "")
            ):
                out.append(state)
    except Exception:
        pass  # best-effort — state dir missing/unreadable yields no imports
    return sorted(out, key=lambda s: s.last_updated)


def mark_import_announced(import_id: str) -> None:
    """Latch a completed import as announced so it is not reported twice."""
    with STATE_LOCK:
        state = read_import_state(import_id)
        if state is not None and not state.announced:
            state.announced = True
            write_import_state(state)


# ── imp-2 (#244): one-time import-onboarding nudge bookkeeping ────────────

def import_nudge_shown() -> bool:
    """True once the one-time import-discovery nudge has been emitted."""
    return (IMPORT_STATE_DIR / _NUDGE_SENTINEL_NAME).exists()


def mark_import_nudge_shown() -> None:
    """Latch the one-time import-discovery nudge (never emitted again)."""
    try:
        _write_private(IMPORT_STATE_DIR / _NUDGE_SENTINEL_NAME, "1")
    except OSError:
        pass  # best-effort — a missed latch means one extra nudge, not a failure


def any_import_exists() -> bool:
    """True if any import (running or finished) has ever been recorded.

    Counts only genuine state records — a #436 conversation-registry ledger in
    the same dir must NOT read as "an import exists" (it would make the
    onboarding nudge think the user already imported). (#460)
    """
    return any(True for _ in _iter_state_files())


# ── F2 (#436): per-source imported-conversation registry ──────────────────
#
# Re-imports RE-EXTRACT via the LLM, and paraphrase gives every fact a fresh
# text fingerprint — so text-fingerprint dedup can never catch a re-import.
# The durable fix records which SOURCE conversations have already been
# imported (by ``conversation_id``) and drops their chunks before extraction
# on any later run. Persisted per source so ChatGPT / Claude registries don't
# collide. Gemini exports carry no conversation_id and are unaffected.


def _registry_path(prefix: str, source: str):
    # Reference IMPORT_STATE_DIR late (module global) so tests that
    # monkeypatch it take effect — same pattern as the state helpers.
    if not is_plain_import_id(source):
        raise ValueError("Invalid import source.")
    return IMPORT_STATE_DIR / f"{prefix}{source}.json"


def _load_registry(prefix: str, source: str) -> set:
    try:
        raw = _registry_path(prefix, source).read_text(encoding="utf-8")
        data = json.loads(raw)
        if isinstance(data, list):
            return {str(x) for x in data}
    except Exception:
        pass  # best-effort — missing/corrupt registry means "nothing imported yet"
    return set()


def _record_registry(prefix: str, source: str, ids) -> bool:
    """``False`` when the ids could not be written."""
    new_ids = {str(x) for x in (ids or [])}
    if not new_ids:
        return True
    try:
        path = _registry_path(prefix, source)
        merged = sorted(_load_registry(prefix, source) | new_ids)
        _write_private(path, json.dumps(merged))
    except (OSError, ValueError):
        return False
    return True


def _account_tag(account: str) -> str:
    """Short hash of the account, for a file name. Never the address itself."""
    if not account:
        return ""
    return "--" + hashlib.sha256(account.lower().encode()).hexdigest()[:16]


def load_imported_conversations(source: str, account: str = "") -> set:
    """Return the set of ``conversation_id``s *account* already imported from
    *source*. Without an account: the old list, which names none.

    Tolerates a missing or corrupt registry file (returns an empty set) so a
    damaged registry degrades to "nothing imported yet" rather than raising.
    """
    return _load_registry(_REGISTRY_PREFIX, source + _account_tag(account))


def record_imported_conversations(source: str, ids, account: str = "") -> None:
    """Add ``ids`` to the imported-conversation registry of *account*.

    Idempotent: merges with the existing registry and de-duplicates. Writes
    the union back as a JSON list. Best-effort — an IO error is swallowed
    (a missed record means at worst a future re-import re-processes that
    conversation, never data loss).
    """
    _record_registry(_REGISTRY_PREFIX, source + _account_tag(account), ids)


def old_conversation_list_undecided(source: str, account: str) -> bool:
    """True when there is an old list and *account* has no list of its own, so
    the caller has to find out from the vault whether the old one is its."""
    return (
        bool(account)
        and not _registry_path(_REGISTRY_PREFIX, source + _account_tag(account)).exists()
        and bool(load_imported_conversations(source))
    )


def start_conversation_list(source: str, account: str, ids) -> None:
    """Write the list of *account*, also an empty one: the decision about the
    old list is taken once. Raises when it cannot be written."""
    path = _registry_path(_REGISTRY_PREFIX, source + _account_tag(account))
    _write_private(path, json.dumps(sorted(ids)))


def load_imported_parts(source: str) -> set:
    """Hashes of the export parts that are fully stored (#1064)."""
    return _load_registry(_PARTS_PREFIX, source)


def record_imported_parts(source: str, keys) -> None:
    _record_registry(_PARTS_PREFIX, source, keys)


def load_summary_sessions(kind: str, source: str, account: str) -> set:
    """Session ids of an export: ``kind`` ``"open"`` has memories and may need a
    summary, ``"done"`` has one, may have one, or needs none (#1099)."""
    return _load_registry(f"{_SUMMARIES_PREFIX}{kind}-", source + _account_tag(account))


def record_summary_sessions(kind: str, source: str, account: str, ids) -> bool:
    return _record_registry(f"{_SUMMARIES_PREFIX}{kind}-", source + _account_tag(account), ids)


# ── One running import per source and account ─────────────────────────────

_RUNNING_HERE: set = set()  # for systems without file locks


def lock_running_import(source: str, account: str, import_id: str):
    """Take the "an import runs" lock. Returns ``(release, None)``, or
    ``(None, id of the running import)``. The system frees the lock when the
    process ends, so a stopped import never blocks the next one."""
    try:
        import fcntl
    except ImportError:  # pragma: no cover — Windows
        fcntl = None
    name = _registry_path(".running-", source + _account_tag(account)).with_suffix(".lock")
    name.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if fcntl is None:  # pragma: no cover
        if name in _RUNNING_HERE:
            return None, ""
        _RUNNING_HERE.add(name)
        return (lambda: _RUNNING_HERE.discard(name)), None
    descriptor = os.open(name, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        running = os.read(descriptor, 200).decode("utf-8", "replace")
        os.close(descriptor)
        return None, running
    except OSError:  # this file system has no locks
        pass
    try:
        os.ftruncate(descriptor, 0)
        os.write(descriptor, import_id.encode("utf-8"))
    except BaseException:
        os.close(descriptor)
        raise
    held = [descriptor]

    def release() -> None:
        # Once: a later call would close whatever has that number then.
        while held:
            with contextlib.suppress(OSError):
                os.close(held.pop())  # closing frees the lock

    return release, None


def other_import_runs(source: str, account: str) -> bool:
    """True while a process holds the run lock of another source for *account*."""
    try:
        import fcntl
    except ImportError:  # pragma: no cover — Windows
        return False
    own = f".running-{source}{_account_tag(account)}.lock"
    for name in IMPORT_STATE_DIR.glob(f".running-*{_account_tag(account)}.lock"):
        if name.name == own:
            continue
        try:
            descriptor = os.open(name, os.O_RDWR)
        except OSError:
            continue
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except OSError:  # this file system has no locks
            pass
        finally:
            os.close(descriptor)
    return False


#: A part whose answer could not be used this often is given up.
MAX_PART_TRIES = 5


def load_part_tries(source: str) -> dict:
    """Part key -> runs in which its answer could not be used."""
    tries: dict = {}
    for entry in _load_registry("import-summaries-tries-", source):
        key = entry.partition(":")[0]
        tries[key] = tries.get(key, 0) + 1
    return tries


def record_part_tries(source: str, counts: dict) -> None:
    """``counts``: part key -> the number this failed run makes it."""
    _record_registry("import-summaries-tries-", source, [f"{k}:{n}" for k, n in counts.items()])
