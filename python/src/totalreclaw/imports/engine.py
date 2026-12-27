"""
Agent-agnostic batch import engine for TotalReclaw.

Orchestrates the full import pipeline: parse -> batch -> extract -> embed -> store.

Any Python agent can use this engine. It requires:
  1. A ``TotalReclaw`` client instance (handles crypto, storage, embedding)
  2. An ``llm_extract`` callable for LLM-based fact extraction from conversation chunks

Usage::

    from totalreclaw.import_engine import ImportEngine
    from totalreclaw import TotalReclaw

    client = TotalReclaw(recovery_phrase="...")
    engine = ImportEngine(client=client, llm_extract=my_extraction_fn)

    # Dry run -- see what would be imported
    estimate = engine.estimate(source="gemini", file_path="/path/to/file.html")

    # Process one batch
    result = await engine.process_batch(
        source="gemini", file_path="/path/to/file.html",
        offset=0, batch_size=25,
    )
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import time
import uuid
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Callable, Awaitable, Optional

from totalreclaw.imports.relay_wait import clock_in, send_when_free
from .adapters import (
    get_adapter,
    list_sources,
    AdapterParseResult,
    BatchImportResult,
    NormalizedFact,
    ConversationChunk,
)
from .state import MAX_PART_TRIES
from .smart import (
    PROFILE_BATCH_SIZE,
    SmartImportContext,
    chunk_skip_reason,
    run_smart_import_pipeline,
)

logger = logging.getLogger(__name__)

# ── Constants ────────────────────────────────────────────────────────────────

EXTRACTION_RATIO = 2.5     # Average facts per conversation chunk (empirical)
# Tuned from the 2026-06-29 Gemini run (1,344 chunks / 54 batches / 5h 27m blind
# extraction): observed ~48.7s per chunk sequential wall-clock (#401). Was 75s
# (pre-#401), which over-estimated by ~50%.
SECONDS_PER_CHUNK_SEQ = 50  # Sequential wall-clock per LLM extraction (empirical)
SECONDS_PER_USEROP = 0.5   # Estimated seconds per on-chain UserOp write
SECONDS_PROFILING = 1200   # Estimated seconds for one-time smart-import profiling (~20 min)
# Per-batch UserOp overhead (nonce retries / resubmission). Derived from the
# 2026-06-29 run: ~12 retry events across 54 batches ≈ 15s amortised per batch
# (#401). Added to each batch's estimated wall-clock in ``estimate()``.
USEROP_OVERHEAD_PER_BATCH = 15
DEFAULT_BATCH_SIZE = 25    # Chunks per batch
CHUNK_SIZE = 20            # Messages per conversation chunk (matches adapters)
INTER_CHUNK_DELAY = 2.0    # Seconds between LLM extraction calls (rate-limit mitigation)

# Max concurrent LLM extractions within one import batch (#392 Part 1). A
# semaphore bounds concurrency, not request rate, so INTER_CHUNK_DELAY pacing
# is retained inside each permit to avoid glm/zai 429s. Env-tunable
# (TOTALRECLAW_IMPORT_CONCURRENCY), conservative default. Clamped to [1, 10].
IMPORT_CONCURRENCY_DEFAULT = 4


def _import_concurrency() -> int:
    """Resolve import extraction concurrency from env, clamped to [1, 10]."""
    import os
    raw = os.environ.get("TOTALRECLAW_IMPORT_CONCURRENCY")
    if not raw:
        return IMPORT_CONCURRENCY_DEFAULT
    try:
        return max(1, min(10, int(raw)))
    except (TypeError, ValueError):
        return IMPORT_CONCURRENCY_DEFAULT


# internal#448: byte-capped batching + halve-on-simfail now live in the SHARED
# operations layer (totalreclaw.operations) so client.remember_batch — and thus
# every on-chain write caller — inherits them. This module re-exports the
# legacy underscored names so existing tests that import / patch
# ``totalreclaw.import_engine.{_estimate_payload_bytes,_group_payloads_by_size,
# _MAX_BATCH_BYTES,IMPORT_MAX_BATCH_SIZE}`` keep working unchanged. The values
# and the est>=real logic are byte-identical to the rc4 (internal#435) originals.
from totalreclaw import blind_tags as _blind_tags  # noqa: E402
from totalreclaw import forget_write  # noqa: E402
from totalreclaw.agent.llm_client import LLMTruncatedError  # noqa: E402
from totalreclaw.relay import (  # noqa: E402
    CLIENT_TOO_OLD_TEXT,
    RelayClientTooOld,
    RelayWriteQuotaExceeded,
)
from totalreclaw.userop import UserOpAmbiguousError  # noqa: E402
from totalreclaw.write_gate import ledger_for, register_writes, store_unblocked  # noqa: E402
from totalreclaw.operations import (  # noqa: E402,F401  (re-exports used by tests)
    estimate_payload_bytes as _estimate_payload_bytes,
    group_payloads_by_size as _group_payloads_by_size,
    MAX_BATCH_BYTES as _MAX_BATCH_BYTES,
    MAX_BATCH_GROUP_COUNT as IMPORT_MAX_BATCH_SIZE,
    group_and_store_adaptive,
    is_duplicate_rejection,
    store_fact_batch,
)

# Gnosis mainnet chain ID — the Pro-tier chain where batched UserOps are
# economically meaningful. Free-tier (Base Sepolia, 84532) falls back to
# per-fact submission per the spec §5 chain-gate. Per PRD-IMP, imports run
# Pro-only, so this gate evaluates true in practice; the explicit check keeps
# the cost claim self-verifying and tolerates future free-tier import flows.
_GNOSIS_CHAIN_ID = 100

# #356 — Crystal (session-summary) constants. One Crystal per imported
# conversation: a `type="summary"` claim whose metadata.subtype="session_crystal"
# ties it (+ the conversation's atomic facts) to a shared session_id. The SPA
# renders this as a session card headline; the atomic facts sit beneath.
_CRYSTAL_IMPORTANCE = 8           # anchored "high" per the v1 importance rubric
_METADATA_SUBTYPE_SESSION_CRYSTAL = "session_crystal"
# Valid v1 MemorySource for imported memories (the old "import" was not a valid
# MemorySource — see #356 Problem 2).
_IMPORT_PROVENANCE = "external"
# internal#473 — private per-fact marker stamping the conversation_id a fact was
# extracted from, threaded through to the store so the store phase can report
# which conversations ACTUALLY durably stored (extraction success no longer
# implies a store — the on-chain submit can still raise/revert). Carried on the
# fact dict and the prepared payload; the real store reads only known keys, so a
# stray private key is harmless. Crystals (session summaries) carry no single
# conversation_id and are left unmarked — recording tracks per-conversation facts.
_IMPORT_CONV_KEY = "__import_conv_id__"
# #1064: private markers that travel with a fact through the store phase: the
# part (chunk index) it came from, and its number within one store call.
_IMPORT_PART_KEY = "__import_part__"
_IMPORT_NO_KEY = "__import_no__"

ALLOWANCE_USED_UP = "the monthly memory allowance is used up"
RELAY_BUSY = "the relay asks to wait: run it again after {}"
CUT_OFF_ANSWER = "the model's reply was cut off (another model may help)"


class ExtractionFailed(RuntimeError):
    """The extractor got no usable answer for a part (#1064). The part stays
    open. An answer with no facts is not this: return ``[]`` for it."""

    reason = "the model gave no usable answer"


class NoExtractionModel(ExtractionFailed):
    reason = "no model is configured for extraction"


class EmptyExtractionAnswer(ExtractionFailed):
    reason = "the model gave an empty answer"


class ModelErrorAnswer(ExtractionFailed):
    """An error object in place of an answer, such as "overloaded"."""

    reason = "the model answered with an error"


class UnreadableExtractionAnswer(ExtractionFailed):
    reason = "the model's reply could not be read (another model may help)"


def _part_key(client, source: str, chunk) -> str:
    """Identify one part of an export for the "already imported" registry: the
    account, the source, the conversation and the messages."""
    owner = getattr(client, "eoa_address", None)
    blob = json.dumps([
        owner if isinstance(owner, str) else "",
        source,
        getattr(chunk, "conversation_id", None),
        [
            [m.get("role"), m.get("text", m.get("content"))]
            for m in chunk.messages
        ],
    ], ensure_ascii=False, default=str)
    return hashlib.sha256(blob.encode("utf-8", "replace")).hexdigest()


def left_out_message(categories: dict) -> str:
    """What the user is told about memories the sensitive-data check left out."""
    if not categories:
        return ""
    kinds = ", ".join(f"{name}: {n}" for name, n in sorted(categories.items()))
    return (
        f"{sum(categories.values())} extracted memories were left out because they "
        f"look sensitive ({kinds}). They were not stored."
    )


_NOTE_STARTS = (
    "Conversations without a summary: ",
    "Summaries that may not be stored (write not confirmed): ",
    "Given up after ",
)


def _date_title(chunk) -> tuple[str, str]:
    date = str(getattr(chunk, "timestamp", None) or "")[:10]
    return date, str(getattr(chunk, "title", "") or "")


def _conversation_name(date: str, title: str) -> str:
    return f"{date or 'no date'}: {title or 'no title'}"


def _given_up_dates(given_up: list[tuple[str, str]]) -> str:
    """The dates of the given-up conversations. No titles: the note is stored."""
    dates = sorted({date for date, _title in given_up if date})
    if not dates:
        return "conversations without a date"
    shown = ", ".join(dates[:5]) + (f" and {len(dates) - 5} more dates" if len(dates) > 5 else "")
    return f"conversations of {shown}"


def import_note(no_summary: int, unsure: int = 0, given_up: Optional[list] = None) -> str:
    """One line about what an import leaves out for good."""
    bits = []
    if no_summary:
        bits.append(f"{_NOTE_STARTS[0]}{no_summary}. Their memories are stored.")
    if unsure:
        bits.append(f"{_NOTE_STARTS[1]}{unsure}.")
    if given_up:
        bits.append(
            f"{_NOTE_STARTS[2]}{MAX_PART_TRIES} unusable answers: parts of "
            f"{_given_up_dates(given_up)}. Nothing was stored from those parts, and those "
            "conversations have no summary. To try them again, import the same file again "
            "and ask to include what was given up."
        )
    return " ".join(bits)


def is_import_note(line: str) -> bool:
    return line.startswith(_NOTE_STARTS)


def not_finished_message(
    parts_open: int, facts_not_stored: int, reasons: list[str],
) -> Optional[str]:
    """What the user is told about an import that has something left."""
    if not parts_open and not facts_not_stored:
        return None
    bits = []
    if parts_open:
        bits.append(f"{parts_open} part(s) of the import are not finished")
    if facts_not_stored:
        bits.append(f"{facts_not_stored} extracted memories were not stored")
    why = "; ".join(dict.fromkeys(reasons))
    return (
        f"{' and '.join(bits)}{': ' + why if why else ''}. Run the same import "
        "again to continue. Parts already imported are skipped."
    )


def _uuid7() -> str:
    """Return a UUIDv7 (time-ordered) string.

    Python's stdlib has no ``uuid.uuid7`` before 3.14, so we build one: 48-bit
    big-endian Unix-ms timestamp, version nibble 7, RFC-4122 variant, the rest
    random. Time-ordered so a vault reader can sort sessions chronologically
    without a separate timestamp. Encrypted-blob-only — never on-chain.
    """
    import os
    import uuid

    unix_ms = int(time.time() * 1000) & ((1 << 48) - 1)
    b = bytearray(unix_ms.to_bytes(6, "big") + os.urandom(10))
    b[6] = (b[6] & 0x0F) | 0x70  # version 7
    b[8] = (b[8] & 0x3F) | 0x80  # RFC-4122 variant
    return str(uuid.UUID(bytes=bytes(b)))


def _session_id_for(sess_i: int, chunks: list, part_keys: list[str]) -> str:
    """The id of one session of an export: the same in every run over the same
    export, so that an import that goes on keeps its sessions together. UUIDv7
    layout, with the time of the session's first chunk; a time without a zone
    is read as UTC. ``sess_i`` tells sessions apart that share one straddling
    chunk."""
    try:
        stamp = str(chunks[0].timestamp).replace("Z", "+00:00")
        when = datetime.fromisoformat(stamp)
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        # To the day only: the id is shown with recalled memories.
        unix_ms = max(0, int(when.timestamp()) // 86400 * 86_400_000)
    except (IndexError, ValueError, TypeError, OverflowError):
        unix_ms = 0
    digest = hashlib.sha256(json.dumps([sess_i, part_keys]).encode()).digest()
    b = bytearray((unix_ms & ((1 << 48) - 1)).to_bytes(6, "big") + digest[:10])
    b[6] = (b[6] & 0x0F) | 0x70  # version 7
    b[8] = (b[8] & 0x3F) | 0x80  # RFC-4122 variant
    return str(uuid.UUID(bytes=bytes(b)))


def _as_str_list(v) -> list:
    """Coerce an LLM-returned value into a clean list[str] (≤8 entries)."""
    if not isinstance(v, list):
        return []
    out = [str(x).strip() for x in v if isinstance(x, (str, int, float)) and str(x).strip()]
    return out[:8]


def _derive_title_from_facts(facts: list[dict], max_len: int = 60) -> str:
    """Derive a Crystal title from the highest-importance extracted fact.

    This is the fallback used when the LLM is unavailable or returns bad JSON.
    Picks the fact with the highest importance score and truncates to max_len
    chars. The result is a specific, fact-grounded headline rather than a
    generic "Gemini session" or chunk title.
    """
    if not facts:
        return "Imported session"
    # Sort by importance descending; break ties by fact text length (prefer
    # longer, more specific descriptions over short generic ones).
    best = max(facts, key=lambda f: (f.get("importance", 5), len(f.get("text", ""))))
    text = (best.get("text") or "").strip()
    if not text:
        return "Imported session"
    if len(text) <= max_len:
        return text
    # Truncate at a word boundary
    truncated = text[:max_len].rsplit(" ", 1)[0]
    return (truncated + "…") if truncated else text[:max_len]


def _extract_json_object(raw: str):
    """Best-effort parse of the first top-level JSON object in *raw*.

    LLMs often wrap JSON in prose / code fences; grab the outermost
    ``{ ... }`` and parse it. Returns the dict or None.
    """
    import json

    if not raw:
        return None
    start = raw.find("{")
    end = raw.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return None
    try:
        obj = json.loads(raw[start:end + 1])
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


class ImportEngine:
    """Agent-agnostic batch import engine.

    Parameters
    ----------
    client : TotalReclaw
        A configured TotalReclaw client instance.
    llm_extract : callable, optional
        Async callable with signature::

            async (messages: list[dict], timestamp: str) -> list[dict]
            async (messages: list[dict], timestamp: str, *,
                   enriched_system_prompt: str | None) -> list[dict]

        Each returned dict should have: ``text``, ``type``, ``importance`` (1-10).
        If not provided, conversation-based sources (ChatGPT, Claude, Gemini)
        will not be extractable -- only pre-structured sources (Mem0) will work.
        Smart-import (imp-4) calls this callable with a profile-enriched
        system prompt via the ``enriched_system_prompt`` keyword; callables
        that don't accept the kwarg are still invoked (introspection
        fallback) so existing integrations keep working.
    llm_completion : callable, optional
        Async callable with signature ``async (prompt: str) -> str | None``.
        Used by the smart-import profile + triage passes to call the LLM
        directly with a self-contained prompt. When omitted, smart-import
        is disabled and the engine falls back to blind extraction (same
        behavior as core wheels < 2.2.0).
    enable_smart_import : bool, default True
        Master switch for the smart-import pipeline. Set to ``False`` to
        force blind extraction even when ``llm_completion`` is wired (used
        by tests + as a safety hatch).
    base_extraction_prompt : str, optional
        Extraction system prompt to enrich. When omitted, the engine
        resolves ``EXTRACTION_SYSTEM_PROMPT`` from
        :mod:`totalreclaw.agent.extraction` lazily so callers don't have
        to import it. Tests can inject a stub here to avoid the lazy
        import.
    """

    def __init__(
        self,
        client,  # TotalReclaw instance
        llm_extract: Optional[Callable[..., Awaitable[list[dict]]]] = None,
        *,
        llm_completion: Optional[Callable[[str], Awaitable[Optional[str]]]] = None,
        enable_smart_import: bool = True,
        base_extraction_prompt: Optional[str] = None,
    ):
        self._client = client
        self._llm_extract = llm_extract
        self._llm_completion = llm_completion
        self._enable_smart_import = enable_smart_import
        self._base_extraction_prompt = base_extraction_prompt
        #: Cached smart-import context — built once per engine instance on
        #: the first ``process_batch`` call with chunk-based content. None
        #: until the pipeline has run; ``_smart_import_attempted`` is the
        #: sentinel that distinguishes "not yet tried" from "tried, fell
        #: back" (the latter caches a None so we don't retry per batch).
        self._smart_ctx: Optional[SmartImportContext] = None
        self._smart_import_attempted: bool = False
        #: Cached introspection of whether ``llm_extract`` accepts the
        #: ``enriched_system_prompt`` kwarg. Computed on first call.
        self._llm_extract_accepts_enriched: Optional[bool] = None
        #: Cached semantic session assignments: list of sessions, each a list of
        #: chunk indices. Computed once per ImportEngine instance on the first
        #: ``_process_chunk_batch`` call (embedding all chunks is expensive).
        #: None means "not yet computed".
        self._session_assignments: Optional[list[list[int]]] = None
        #: Cached turn counts per session (parallel to _session_assignments).
        #: Used to detect singleton sessions (< 2 turns = no Crystal).
        self._session_turn_counts: Optional[list[int]] = None
        #: #368 Part 2 (straddle fidelity) — per-turn straddle map. chunk_idx ->
        #: ordered list of (session_idx, [message indices]) for chunks whose turns
        #: span more than one session. Chunks NOT in this dict do not straddle and
        #: extract as a whole (behaviour-preserving). session_idx indexes into
        #: _session_assignments / _session_ids. Empty unless core exposes per-turn
        #: message ranges (`ParsedTurn.chunk_msg_start/end`).
        self._chunk_straddle_slices: dict[int, list[tuple[int, list[int]]]] = {}
        #: Cached STABLE session_id per session (parallel to
        #: _session_assignments). Minted ONCE in _get_session_assignments and
        #: reused across every batch — so a session whose chunks straddle a
        #: batch boundary keeps a single session_id (was a per-batch regen bug).
        self._session_ids: Optional[list[str]] = None
        #: Cross-batch accumulation state for Crystal emission. A session can
        #: span multiple _process_chunk_batch calls; we accumulate its facts
        #: and only emit its Crystal once, on whichever batch completes it.
        #: #1064 — chunk indices that are finished (across all batches):
        #: extracted, and every fact stored or already in the vault.
        self._done_chunks: set[int] = set()
        #: session_id -> list of extracted facts seen so far across batches:
        self._session_facts_accum: dict[str, list[dict]] = {}
        #: session_ids whose Crystal has already been emitted (emit-once guard):
        self._crystallized_session_ids: set[str] = set()
        #: parts whose facts this engine holds, and sessions it asked the
        #: model about in this pass (a summary is tried once per run).
        self._parts_in_memory: set[str] = set()
        self._summaries_asked: set[str] = set()
        #: over all batches: summaries with a write of unknown fate, and parts
        #: given up after :data:`MAX_PART_TRIES` unusable answers.
        self._summaries_unsure: set[str] = set()
        self._given_up: set[str] = set()
        #: part key -> (date, title) of its conversation, for the user.
        self._given_up_names: dict[str, tuple[str, str]] = {}
        #: the user asked to read given-up parts again.
        self.retry_given_up = False
        #: the model gave a usable answer in this pass over the export.
        self._model_answered = False
        #: set by a background run: an aborted import writes no more.
        self.should_stop: Optional[Callable[[], bool]] = None
        #: sessions of the last store call with a write of unknown fate.
        self._may_be_stored: set[str] = set()
        #: #436 — conversation_ids this engine run has already recorded into
        #: the per-source imported-conversation registry. Prevents re-writing
        #: the registry for a conversation on every subsequent batch once it
        #: has been marked complete.
        self._recorded_conversations: set[str] = set()
        #: #1064 — facts of the last store call that are not in the vault, and
        #: whether the relay refused that call for the monthly allowance.
        self._not_stored: list[dict] = []
        self._quota_refused = False
        self._client_too_old = False
        #: Set by the background driver: wait when the relay answers 429.
        self.wait_for_relay = False
        #: Called with the seconds of a pause, and with ``None`` after it.
        self.on_relay_pause: Optional[Callable[[Optional[float]], None]] = None
        #: The time after which to go on, once a 429 stopped the writes.
        self._relay_busy: Optional[str] = None
        #: category -> facts of the last store call left out as sensitive.
        self._sensitive: dict[str, int] = {}

    # ── Estimate ─────────────────────────────────────────────────────────

    def estimate(
        self,
        source: str,
        file_path: Optional[str] = None,
        content: Optional[str] = None,
    ) -> dict:
        """Parse the source file and return an import estimate (no side effects).

        Returns a dict with:
            source, total_chunks, total_facts (pre-structured), total_messages,
            estimated_facts, estimated_user_ops, estimated_minutes, batch_size,
            num_batches, warnings, errors, has_chunks, has_facts, source_metadata
        """
        adapter = get_adapter(source)
        parsed = adapter.parse(content=content, file_path=file_path)

        has_chunks = len(parsed.chunks) > 0
        has_facts = len(parsed.facts) > 0

        total_chunks = len(parsed.chunks)
        total_facts = len(parsed.facts)

        # Estimate how many facts the LLM will extract from chunks
        estimated_from_chunks = int(math.ceil(total_chunks * EXTRACTION_RATIO))
        estimated_facts = total_facts + estimated_from_chunks

        # How many items need processing in batches
        processable = total_chunks if has_chunks else total_facts
        num_batches = max(1, int(math.ceil(processable / DEFAULT_BATCH_SIZE)))

        # Time estimate. Two regimes with very different cost profiles:
        #
        #  • Blind chunk extraction (ChatGPT/Claude/Gemini conversation
        #    imports): each batch runs ceil(chunks / concurrency) LLM
        #    extraction waves × per-chunk wall-clock plus on-chain UserOp
        #    writes, and a one-time profiling pass (#373) calibrates the
        #    extractor on the first batch.
        #
        #  • Pre-structured facts (mem0): facts are already atomic and are
        #    stored directly via client.remember with NO LLM extraction and
        #    NO profiling — the only real cost is the on-chain UserOp writes.
        #    Applying the profiling constant + per-chunk extraction wall-clock
        #    here made a 3-fact import read as ~21 min (#407); the true cost
        #    is a handful of seconds of on-chain writes.
        if has_chunks:
            conc = _import_concurrency()
            chunks_per_batch = min(DEFAULT_BATCH_SIZE, processable)
            extraction_waves = math.ceil(chunks_per_batch / conc)
            extraction_per_batch = extraction_waves * SECONDS_PER_CHUNK_SEQ
            userop_per_batch = (
                math.ceil(estimated_from_chunks / num_batches / IMPORT_MAX_BATCH_SIZE)
                * SECONDS_PER_USEROP
            )
            # Per-batch wall-clock = extraction waves + UserOp writes + amortised
            # nonce-retry/resubmission overhead (#401). The overhead constant
            # captures the observed ~12 retry events / 54 batches from the
            # 2026-06-29 run and is added unconditionally (retries happen on
            # nearly every batch in practice).
            per_batch_s = (
                extraction_per_batch
                + userop_per_batch
                + USEROP_OVERHEAD_PER_BATCH
            )
            # The profiling pass is one LLM call per 50 chunks to profile, one
            # per 50 to triage and one merge; SECONDS_PROFILING is its ceiling
            # for a large import. A small import makes two calls, not 20 min.
            groups = math.ceil(total_chunks / PROFILE_BATCH_SIZE)
            profiling_calls = 2 * groups + (1 if groups > 1 else 0)
            profiling_s = min(SECONDS_PROFILING, profiling_calls * SECONDS_PER_CHUNK_SEQ)
            estimated_minutes = round(
                (profiling_s + num_batches * per_batch_s) / 60, 1
            )
        else:
            # Pre-structured facts: on-chain UserOp writes only (one UserOp per
            # fact) plus the amortised nonce-retry/resubmission overhead per
            # processing batch. No profiling, no LLM extraction.
            userop_s = total_facts * SECONDS_PER_USEROP
            estimated_minutes = round(
                (userop_s + num_batches * USEROP_OVERHEAD_PER_BATCH) / 60, 1
            )

        return {
            "source": source,
            "total_chunks": total_chunks,
            "total_facts": total_facts,
            "total_messages": parsed.total_messages,
            "estimated_facts": estimated_facts,
            "estimated_user_ops": estimated_facts,  # 1 UserOp per fact
            "estimated_minutes": estimated_minutes,
            "batch_size": DEFAULT_BATCH_SIZE,
            "num_batches": num_batches,
            "has_chunks": has_chunks,
            "has_facts": has_facts,
            "warnings": parsed.warnings,
            "errors": parsed.errors,
            "source_metadata": parsed.source_metadata,
        }

    # ── Process Batch ────────────────────────────────────────────────────

    async def process_batch(
        self,
        source: str,
        file_path: Optional[str] = None,
        content: Optional[str] = None,
        offset: int = 0,
        batch_size: int = DEFAULT_BATCH_SIZE,
    ) -> BatchImportResult:
        """Process one batch of an import.

        Parses the source, slices items at [offset:offset+batch_size],
        extracts facts (via LLM for chunks, directly for pre-structured),
        embeds them, and stores via client.remember().

        Call repeatedly with increasing offset until result.is_complete is True.
        """
        start_ms = _now_ms()
        self._relay_busy = None
        errors: list[str] = []

        # Parse
        adapter = get_adapter(source)
        parsed = adapter.parse(content=content, file_path=file_path)

        if parsed.errors and not parsed.facts and not parsed.chunks:
            return BatchImportResult(
                success=False,
                batch_offset=offset,
                batch_size=batch_size,
                chunks_processed=0,
                total_chunks=0,
                facts_extracted=0,
                facts_stored=0,
                remaining_chunks=0,
                is_complete=True,
                errors=parsed.errors,
                duration_ms=_now_ms() - start_ms,
            )

        has_chunks = len(parsed.chunks) > 0

        # Nothing can be saved, so nothing is given to the model.
        from totalreclaw.agent.lifecycle import client_refused

        if self._client_too_old or client_refused(self._client):
            total = len(parsed.chunks) if has_chunks else len(parsed.facts)
            rest = max(total - offset, 0)
            return BatchImportResult(
                success=False,
                client_too_old=True,
                batch_offset=offset,
                batch_size=batch_size,
                chunks_processed=0,
                total_chunks=total,
                facts_extracted=0,
                facts_stored=0,
                remaining_chunks=rest,
                is_complete=False,
                not_finished=not_finished_message(rest, 0, [CLIENT_TOO_OLD_TEXT]),
                errors=[CLIENT_TOO_OLD_TEXT],
                duration_ms=_now_ms() - start_ms,
            )

        if has_chunks:
            return await self._process_chunk_batch(
                parsed, offset, batch_size, start_ms, source,
            )
        else:
            return await self._process_fact_batch(
                parsed, offset, batch_size, start_ms, source,
            )

    # ── Internal: Chunk Batch (conversation-based sources) ───────────────

    async def _process_chunk_batch(
        self,
        parsed: AdapterParseResult,
        offset: int,
        batch_size: int,
        start_ms: int,
        source: str = "",
    ) -> BatchImportResult:
        """Process a batch of conversation chunks via LLM extraction with
        semantic session grouping.

        Semantic session grouping (feat/semantic-session-grouping):
        Instead of treating each chunk as its own session (the old #356 approach
        that created one Crystal per 30-min window), we now:

          1. Flatten ALL chunks (not just the current batch slice) into an ordered
             turn stream: each chunk's messages are paired as user→assistant turns
             with the chunk's timestamp for the time-gap check.
          2. Embed each turn's ``prompt + " " + reply`` text via the local Harrier
             model (L2-normalised 640d vectors — identical to the production
             recall path).
          3. Call ``segment_sessions(timestamps, embeddings, 1800, 0.55)`` to
             group turns into semantic sessions via centroid-walk segmentation.
          4. For each semantic session:
               - If it has ≥2 turns: mint one UUIDv7 ``session_id``, tag all
                 facts with it, and emit ONE Crystal.
               - If it has exactly 1 turn (singleton): tag facts with
                 ``source=external`` + ``import_source`` ONLY — no
                 ``session_id``, no Crystal. Singletons are typically standalone
                 one-off queries; emitting a Crystal for them would create noise.
          5. Segmentation runs once per ImportEngine instance and is cached.
             Store batching (Gnosis UserOps) is unaffected.

        The slice [offset:offset+batch_size] controls WHICH CHUNKS are extracted
        in this call (rate-limit / multi-call resume), but segment_sessions is
        computed over the FULL chunk list and its result is cached — so a session
        that spans multiple batches gets a single session_id regardless of how
        many process_batch() calls it takes to exhaust the chunks.
        """
        total_chunks = len(parsed.chunks)
        batch = parsed.chunks[offset:offset + batch_size]
        chunks_processed = len(batch)
        remaining = max(0, total_chunks - offset - chunks_processed)
        is_complete = (offset + chunks_processed) >= total_chunks

        if not batch:
            return BatchImportResult(
                success=True,
                batch_offset=offset,
                batch_size=batch_size,
                chunks_processed=0,
                total_chunks=total_chunks,
                facts_extracted=0,
                facts_stored=0,
                remaining_chunks=remaining,
                is_complete=True,
                duration_ms=_now_ms() - start_ms,
            )

        if not self._llm_extract:
            return BatchImportResult(
                success=False,
                batch_offset=offset,
                batch_size=batch_size,
                chunks_processed=0,
                total_chunks=total_chunks,
                facts_extracted=0,
                facts_stored=0,
                remaining_chunks=remaining,
                is_complete=True,
                errors=[
                    "No llm_extract callable provided. Conversation-based "
                    "sources require an LLM for fact extraction."
                ],
                chunks_open=total_chunks - offset,
                not_finished=not_finished_message(
                    total_chunks - offset, 0, [NoExtractionModel.reason],
                ),
                open_reasons=[NoExtractionModel.reason],
                duration_ms=_now_ms() - start_ms,
            )

        # Smart-import (imp-4): build profile + triage decisions from the
        # FULL chunks list so context spans the whole file. Runs once per
        # ImportEngine instance and is cached for later batches.
        smart_ctx = await self._maybe_run_smart_import(parsed.chunks)
        chunks_skipped = 0

        # ── Semantic session grouping ─────────────────────────────────────────
        # Compute (or reuse cached) session assignments for ALL chunks.
        # Segmentation runs at TURN granularity (one user→assistant exchange per
        # turn), then maps turn-sessions back to chunk-sessions. When the adapter
        # exposes a flat per-turn view (`parsed.turns`, #368 Part 2) those turns
        # carry real per-turn timestamps; otherwise `_get_session_assignments`
        # re-derives turns from the chunk message lists (chunk-timestamp
        # approximation). See that method for the full contract.
        session_assignments = await self._get_session_assignments(
            parsed.chunks, getattr(parsed, "turns", None)
        )

        # Build a map: chunk_global_index -> (session_id, is_singleton).
        # is_singleton is True when the session has < 2 TURNS (not chunks).
        # CRITICAL: session_ids come from the CACHED self._session_ids (minted
        # once in _get_session_assignments), NOT regenerated here — otherwise a
        # session straddling a batch boundary would get a different id per batch
        # and its facts would never group together. Same applies to turn counts.
        turn_counts = self._session_turn_counts or []
        # Ids that depend on the export and not on the run (#1099).
        all_keys = [_part_key(self._client, source, c) for c in parsed.chunks]
        session_ids = []
        for sess_i, indices in enumerate(session_assignments):
            inside = [i for i in indices if i < len(parsed.chunks)]
            session_ids.append(_session_id_for(
                sess_i, [parsed.chunks[i] for i in inside], [all_keys[i] for i in inside],
            ))
        self._session_ids = session_ids
        session_is_singleton: dict[int, bool] = {}  # chunk_index -> bool
        session_id_map: dict[int, str] = {}  # chunk_index -> session_id (shared)
        # chunk_index -> session index (into session_assignments), for accum keys
        chunk_to_session_idx: dict[int, int] = {}
        for sess_i, sess_chunk_indices in enumerate(session_assignments):
            sid = session_ids[sess_i] if sess_i < len(session_ids) else _uuid7()
            turn_count = turn_counts[sess_i] if sess_i < len(turn_counts) else len(sess_chunk_indices)
            singleton = turn_count < 2
            for idx in sess_chunk_indices:
                # #368 Part 2 — a straddling chunk appears under multiple
                # sessions; its per-chunk map entry is only a fallback and is
                # never consulted for straddling chunks (they route through
                # _chunk_straddle_slices, keyed by session index below).
                session_is_singleton.setdefault(idx, singleton)
                session_id_map.setdefault(idx, sid)
                chunk_to_session_idx.setdefault(idx, sess_i)

        # #368 Part 2 — resolve sid + singleton BY SESSION INDEX for the straddle
        # path (a straddling chunk's slices each belong to a distinct session).
        straddle_slices = self._chunk_straddle_slices or {}

        def _sid_for_session(sess_i: int) -> Optional[str]:
            return session_ids[sess_i] if sess_i < len(session_ids) else None

        def _singleton_for_session(sess_i: int) -> bool:
            return (turn_counts[sess_i] if sess_i < len(turn_counts) else 2) < 2

        facts_extracted = 0
        errors: list[str] = []
        chunks_with_no_facts = 0
        extraction_failures = 0
        all_extracted: list[dict] = []
        # Per-chunk "0 facts" diagnostics (issue #389 follow-up).
        chunk_diagnostics: list[dict] = []
        reason_counts: dict[str, int] = {}

        # Extraction phase (#392 Part 1: concurrent). Two passes:
        #   1. Sequentially decide which chunks to extract (smart-import SKIP
        #      decisions are made up-front so chunks_skipped is right and
        #      skipped chunks never reach the LLM).
        #   2. Fire the LLM extractions concurrently under a bounded semaphore,
        #      then accumulate results IN CHUNK-INDEX ORDER (asyncio.gather
        #      preserves input order regardless of completion order), so the
        #      #376 diagnostics, session/Crystal tagging, and per-chunk error
        #      reporting behave exactly as the sequential version did.
        # #436 — re-import guard. Drop chunks whose conversation is already in
        # the per-source imported-conversation registry BEFORE extraction, so
        # a re-import never re-calls the LLM or re-writes the same facts. Each
        # distinct dropped conversation is counted once into
        # ``conversations_skipped``. Gemini (no conversation_id) is unaffected.
        from .state import (
            load_imported_conversations,
            load_imported_parts,
            load_part_tries,
            record_part_tries,
            old_conversation_list_undecided,
            record_imported_conversations,
            load_summary_sessions,
            record_imported_parts,
            record_summary_sessions,
            start_conversation_list,
        )
        # The list of imported conversations belongs to one account.
        owner = getattr(self._client, "eoa_address", None)
        account = owner if isinstance(owner, str) else ""
        if source and old_conversation_list_undecided(source, account):
            # An old list names no account. It is this account's when the vault
            # holds memories imported from this source; then re-extracting them
            # would store them twice. Otherwise another account wrote it.
            try:
                held = await self._client.export_all()
                mine = any(f.get("import_source") == source for f in held)
                start_conversation_list(
                    source, account,
                    load_imported_conversations(source) if mine else [],
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "import: could not check the old import list (%s)", type(exc).__name__,
                )
                reason = "the vault could not be checked against an older import list"
                message = not_finished_message(total_chunks - offset, 0, [reason])
                return BatchImportResult(
                    success=False,
                    batch_offset=offset,
                    batch_size=batch_size,
                    chunks_processed=0,
                    total_chunks=total_chunks,
                    facts_extracted=0,
                    facts_stored=0,
                    remaining_chunks=0,
                    is_complete=True,
                    errors=[message],
                    chunks_open=total_chunks - offset,
                    not_finished=message,
                    open_reasons=[reason],
                    duration_ms=_now_ms() - start_ms,
                )
        imported_convs = load_imported_conversations(source, account) if source else set()
        # #1064: parts an earlier run finished, also inside a conversation that
        # is still open. Extracting them again would store a second wording.
        imported_parts = load_imported_parts(source) if source else set()
        tries = load_part_tries(source) if source else {}
        if offset == 0:  # a new pass over the export
            self._given_up.clear()
            self._given_up_names.clear()
        part_keys: dict[int, str] = {}
        chunks_already_imported = 0
        skipped_conv_ids: set[str] = set()

        enriched = smart_ctx.enriched_system_prompt if smart_ctx else None
        # Extraction UNIT = (global_index, chunk_to_extract, session_id,
        # is_singleton). A non-straddling chunk yields one unit (whole chunk); a
        # straddling chunk (#368 Part 2) yields one unit per session-slice.
        to_extract: list[tuple[int, ConversationChunk, Optional[str], bool]] = []
        for i, chunk in enumerate(batch):
            global_index = offset + i
            conv_id = getattr(chunk, "conversation_id", None)
            if conv_id and conv_id in imported_convs:
                logger.info(
                    "import: skipping already-imported conversation %s "
                    "(chunk %d/%d)", conv_id, global_index + 1, total_chunks,
                )
                skipped_conv_ids.add(conv_id)
                chunks_already_imported += 1
                self._done_chunks.add(global_index)
                continue
            part_keys[global_index] = all_keys[global_index]
            if part_keys[global_index] in imported_parts:
                chunks_already_imported += 1
                self._done_chunks.add(global_index)
                continue
            if not self.retry_given_up and tries.get(part_keys[global_index], 0) >= MAX_PART_TRIES:
                self._give_up(part_keys.pop(global_index), chunk)  # not finished
                continue
            if smart_ctx is not None:
                if chunk_skip_reason(global_index, smart_ctx.decisions) is not None:
                    # The reason is model text about the conversation: not logged.
                    logger.info(
                        "import: skipping chunk %d/%d (triage: skip)",
                        global_index + 1, total_chunks,
                    )
                    chunks_skipped += 1
                    # Finished for this run; not recorded as a part.
                    self._done_chunks.add(global_index)
                    continue

            slices = straddle_slices.get(global_index)
            if slices:
                # Straddling chunk: one sub-chunk per session-slice.
                for sess_i, msg_indices in slices:
                    sub = self._subchunk(chunk, msg_indices)
                    if sub is None:
                        continue
                    to_extract.append((
                        global_index, sub,
                        _sid_for_session(sess_i),
                        _singleton_for_session(sess_i),
                    ))
            else:
                to_extract.append((
                    global_index, chunk,
                    session_id_map.get(global_index),
                    session_is_singleton.get(global_index, True),
                ))

        conversations_skipped = len(skipped_conv_ids)

        concurrency = _import_concurrency()
        sem: Optional[asyncio.Semaphore] = asyncio.Semaphore(concurrency) if concurrency > 1 else None

        async def _extract_one(chunk: ConversationChunk):
            if sem is not None:
                # Concurrent: the semaphore bounds in-flight requests and
                # natural LLM latency paces the refill, so no artificial delay
                # (it would just serialize waves). glm/zai tolerate the small
                # concurrency burst; dial TOTALRECLAW_IMPORT_CONCURRENCY=1 to
                # fall back to the paced sequential path if a provider 429s.
                async with sem:
                    return await self._extract_from_chunk(chunk, enriched_system_prompt=enriched)
            # Sequential fallback (concurrency == 1): keep the original
            # inter-call pacing so a conservative setting still rate-limits.
            if INTER_CHUNK_DELAY > 0:
                await asyncio.sleep(INTER_CHUNK_DELAY)
            return await self._extract_from_chunk(chunk, enriched_system_prompt=enriched)

        # return_exceptions so one chunk's failure doesn't cancel the batch.
        raw_results = await asyncio.gather(
            *[_extract_one(chunk) for _, chunk, _, _ in to_extract],
            return_exceptions=True,
        )

        # #1064: a part is all or nothing. When one slice of a straddling chunk
        # failed, the others are dropped and the whole part runs again later.
        failed_parts: dict[int, str] = {}
        unusable: set[int] = set()  # the model answered, and not usably
        for (global_index, _, _, _), res in zip(to_extract, raw_results):
            if isinstance(res, BaseException):
                extraction_failures += 1
                if isinstance(res, (UnreadableExtractionAnswer, LLMTruncatedError)):
                    unusable.add(global_index)
                failed_parts[global_index] = (
                    res.reason if isinstance(res, ExtractionFailed)
                    else CUT_OFF_ANSWER if isinstance(res, LLMTruncatedError)
                    else f"extraction failed ({type(res).__name__})"
                )
                if len(errors) < 20:
                    errors.append(
                        f"Extraction failed for chunk {global_index}: {type(res).__name__}"
                    )

        for (global_index, chunk, session_id, is_singleton), res in zip(to_extract, raw_results):
            if global_index in failed_parts:
                continue

            extracted, zero_reason = res
            if not extracted:
                chunks_with_no_facts += 1
                chunk_diagnostics.append({
                    "index": global_index,
                    "title": chunk.title,
                    "reason": zero_reason,
                })
                reason_counts[zero_reason] = reason_counts.get(zero_reason, 0) + 1
            else:
                # The store phase reports by these markers which parts and
                # conversations are in the vault.
                for f in extracted:
                    f[_IMPORT_PART_KEY] = global_index
                cid = (
                    getattr(parsed.chunks[global_index], "conversation_id", None)
                    if global_index < len(parsed.chunks) else None
                )
                if cid:
                    for f in extracted:
                        f[_IMPORT_CONV_KEY] = cid
            facts_extracted += len(extracted)

            if is_singleton:
                # Singleton: external provenance + import_source, NO session_id,
                # NO Crystal. This matches the spec for standalone quick queries.
                for f in extracted:
                    f["provenance"] = _IMPORT_PROVENANCE
                    meta = f.get("extra_metadata")
                    if not isinstance(meta, dict):
                        meta = {}
                    if source:
                        meta["import_source"] = source
                    f["extra_metadata"] = meta
            else:
                # Multi-turn session: tag with the STABLE session_id +
                # provenance, and accumulate facts cross-batch so the
                # Crystal (emitted on the batch that completes the session)
                # summarizes the WHOLE session, not just this batch's slice.
                for f in extracted:
                    self._tag_import_fact(f, session_id, source)
                if session_id is not None:
                    self._session_facts_accum.setdefault(session_id, []).extend(extracted)

            all_extracted.extend(extracted)


        self._parts_in_memory.update(
            all_keys[gi] for gi, _, _, _ in to_extract if gi not in failed_parts
        )
        if offset == 0:
            self._summaries_asked.clear()  # a new pass over the export
            self._model_answered = False
        turn_counts = self._session_turn_counts or []
        #: session ids that get a summary: multi-turn sessions, by index.
        summary_sessions = {
            sess_i: session_ids[sess_i]
            for sess_i, indices in enumerate(session_assignments)
            if sess_i < len(session_ids)
            and (turn_counts[sess_i] if sess_i < len(turn_counts) else len(indices)) >= 2
        }

        def _mark_open(parts: list[int]) -> bool:
            """"A summary is due", on disk no later than the part itself, so
            that a stop cannot hide that it is missing."""
            return not source or record_summary_sessions("open", source, account, [
                sid for sess_i, sid in summary_sessions.items()
                if self._session_facts_accum.get(sid)
                and set(parts) & set(session_assignments[sess_i])
            ])

        batch_parts = range(offset, offset + chunks_processed)
        # An answer that cannot be used counts against a part only when the
        # model answered usably for another one: else it is the model that fails.
        # (A part with almost no text is not sent to the model.)
        if any(
            gi not in failed_parts and sum(len(m.get("text") or "") for m in c.messages) >= 20
            for gi, c, _, _ in to_extract
        ):
            self._model_answered = True
        if not self._model_answered:
            unusable.clear()
        if source:
            record_part_tries(source, {
                all_keys[gi]: tries.get(all_keys[gi], 0) + 1 for gi in unusable
            })
        for gi in unusable:
            if tries.get(all_keys[gi], 0) + 1 >= MAX_PART_TRIES:
                self._give_up(all_keys[gi], parsed.chunks[gi])
        extracted_parts = {gi for gi, _, _, _ in to_extract}
        recorded: set[int] = set()

        def _record_finished(not_stored: list[dict]) -> None:
            """A part is recorded as soon as all of it is stored, so that a
            stopped import does not extract it again (#1099). Triage-skipped
            parts are not recorded: nothing was extracted."""
            unfinished = set(failed_parts) | {f.get(_IMPORT_PART_KEY) for f in not_stored}
            now = [
                i for i in part_keys
                if i in batch_parts and i not in unfinished and i not in recorded
            ]
            if not _mark_open(now):
                return  # the parts stay open
            recorded.update(now)
            self._done_chunks.update(now)
            if source:
                record_imported_parts(
                    source, [part_keys[i] for i in now if i in extracted_parts],
                )

        _record_finished(all_extracted)  # parts with nothing to store

        # Store the facts first: what is finished depends on the result.
        facts_stored, store_errors, dups_skipped, _ = await self._store_facts_chunked(
            all_extracted, on_write=_record_finished,
        )
        errors.extend(store_errors)
        quota_refused = self._quota_refused
        facts_not_stored = len(self._not_stored)
        sensitive = dict(self._sensitive)

        _record_finished(self._not_stored)  # also when nothing was written
        chunks_open = sum(
            1 for i in batch_parts
            if i not in self._done_chunks and all_keys[i] not in self._given_up
        )

        # ── Crystal emission (cross-batch complete) ───────────────────────────
        # Emit ONE Crystal per multi-turn session, exactly once, on whichever
        # batch finishes the session (all of its chunks extracted and stored).
        # An open session gets its Crystal from the run that finishes it, so a
        # second run does not add a second one.
        recorded_parts = load_imported_parts(source) if source else set()
        if source:
            self._crystallized_session_ids |= load_summary_sessions("done", source, account)

        def _skipped(idx: int) -> bool:
            return smart_ctx is not None and chunk_skip_reason(idx, smart_ctx.decisions) is not None

        def _finished(idx: int) -> bool:
            return (
                idx in self._done_chunks or all_keys[idx] in recorded_parts or _skipped(idx)
                or getattr(parsed.chunks[idx], "conversation_id", None) in imported_convs
            )

        complete = {
            sess_i: sid for sess_i, sid in summary_sessions.items()
            if all(_finished(i) for i in session_assignments[sess_i] if i < len(all_keys))
        }
        crystals_to_emit: list[dict] = []
        nothing_to_write: list[str] = []
        for sess_i, sid in complete.items():
            if quota_refused or self._client_too_old or self._relay_busy or self._stopped():
                break  # no write gets through, so the model is not asked either
            if sid in self._crystallized_session_ids or sid in self._summaries_asked:
                continue
            indices = [i for i in session_assignments[sess_i] if i < len(all_keys)]
            # A summary of only a part of the session is not written: the facts
            # of an earlier run are not here.
            if not all(all_keys[i] in self._parts_in_memory or _skipped(i) for i in indices):
                continue

            sess_facts = self._session_facts_accum.get(sid, [])
            if not sess_facts:
                # Session complete but produced no facts (all extractions empty
                # or skipped): no summary is due.
                nothing_to_write.append(sid)
                continue

            # Use the session's OWN stable id (by session index), NOT
            # session_id_map[first_chunk] — a straddling chunk appears under
            # multiple sessions (#368 Part 2).
            self._summaries_asked.add(sid)
            try:
                crystal = await self._make_crystal(
                    [parsed.chunks[i] for i in indices], sess_facts, sid, source,
                )
                if crystal is not None:
                    crystals_to_emit.append(crystal)
                else:
                    nothing_to_write.append(sid)
            except Exception as e:
                logger.debug("Crystal emission failed for session %s: %s", sid, e)

        def _mark_done(ids) -> None:
            self._crystallized_session_ids.update(ids)
            if source:
                record_summary_sessions("done", source, account, ids)

        _mark_done(nothing_to_write)
        crystals_stored = 0
        if crystals_to_emit:
            emitted = {c["extra_metadata"]["session_id"] for c in crystals_to_emit}
            try:
                crystals_stored, crystal_errors, crystal_dups, _ = (
                    await self._store_facts_chunked(crystals_to_emit)
                )
            except asyncio.CancelledError:
                _mark_done(emitted)  # sent or about to be: never a second one
                raise
            errors.extend(crystal_errors)
            dups_skipped += crystal_dups
            for cat, n in self._sensitive.items():
                sensitive[cat] = sensitive.get(cat, 0) + n
            quota_refused = self._quota_refused
            facts_stored += crystals_stored
            # A summary is marked when it is in the vault, or may be (a second
            # one must not be written), or is left out.
            self._summaries_unsure |= emitted & self._may_be_stored
            _mark_done(
                emitted
                - ({f["extra_metadata"]["session_id"] for f in self._not_stored}
                   - self._may_be_stored)
            )
        # The memories themselves are stored; this does not keep them open.
        due = load_summary_sessions("open", source, account) if source else set()
        summary_note = import_note(sum(
            1 for sid in complete.values()
            if sid in due and sid not in self._crystallized_session_ids
        ), len(self._summaries_unsure), list(self._given_up_names.values()))
        if summary_note:
            errors.append(summary_note)

        # Record conversations whose every chunk is finished.
        if source:
            conv_to_indices: dict[str, list[int]] = {}
            for idx, c in enumerate(parsed.chunks):
                cid = getattr(c, "conversation_id", None)
                if cid:
                    conv_to_indices.setdefault(cid, []).append(idx)
            newly_complete = [
                cid for cid, indices in conv_to_indices.items()
                if cid not in self._recorded_conversations
                and cid not in imported_convs
                and all(ix in self._done_chunks for ix in indices)
            ]
            if newly_complete:
                record_imported_conversations(source, newly_complete, account)
                self._recorded_conversations.update(newly_complete)

        reasons = list(failed_parts.values())
        if self._client_too_old:
            reasons.append(CLIENT_TOO_OLD_TEXT)
        elif quota_refused:
            reasons.append(ALLOWANCE_USED_UP)
        elif self._relay_busy:
            reasons.append(RELAY_BUSY.format(self._relay_busy))
        elif facts_not_stored:
            reasons.append("the store refused or failed a write")
        not_finished = not_finished_message(chunks_open, facts_not_stored, reasons)
        if not_finished:
            errors.insert(0, not_finished)

        attempted = chunks_processed - chunks_skipped - chunks_already_imported
        if extraction_failures > 0:
            errors.insert(0, f"{extraction_failures} chunk(s) failed during LLM extraction")
        zero_summary = _summarize_zero_fact_reasons(reason_counts)
        if attempted > 0 and chunks_with_no_facts >= attempted and facts_extracted == 0:
            errors.insert(0,
                f"All {attempted} extracted chunks produced 0 facts — {zero_summary}. "
                "Set TOTALRECLAW_LOG=DEBUG to log per-chunk extractor responses, "
                "or inspect chunk_diagnostics for which chunks failed and why."
            )
        elif chunks_with_no_facts > 0:
            errors.append(
                f"{chunks_with_no_facts}/{attempted} chunks produced 0 facts — {zero_summary}. "
                "Set TOTALRECLAW_LOG=DEBUG to log per-chunk extractor responses, "
                "or inspect chunk_diagnostics for which chunks failed and why."
            )

        smart_import_summary = None
        if smart_ctx is not None:
            smart_import_summary = {
                "extract_count": smart_ctx.extract_count,
                "skip_count": smart_ctx.skip_count,
                "profile_duration_ms": smart_ctx.duration_ms,
            }

        return BatchImportResult(
            success=facts_stored > 0 or (not errors and chunks_with_no_facts == 0),
            chunks_open=chunks_open,
            facts_not_stored=facts_not_stored,
            quota_exceeded=quota_refused,
            client_too_old=self._client_too_old,
            relay_busy=bool(self._relay_busy),
            not_finished=not_finished,
            open_reasons=list(dict.fromkeys(reasons)),
            chunks_already_imported=chunks_already_imported,
            sensitive_left_out=sum(sensitive.values()),
            sensitive_categories=sensitive,
            left_out_note=left_out_message(sensitive),
            summary_note=summary_note,
            given_up_conversations=list(dict.fromkeys(
                _conversation_name(*name) for name in self._given_up_names.values()
            )),
            open_conversations=list(dict.fromkeys(
                _conversation_name(*_date_title(parsed.chunks[i])) for i in batch_parts
                if i not in self._done_chunks and all_keys[i] not in self._given_up
            ))[:20],
            batch_offset=offset,
            batch_size=batch_size,
            chunks_processed=chunks_processed,
            total_chunks=total_chunks,
            facts_extracted=facts_extracted,
            facts_stored=facts_stored,
            remaining_chunks=remaining,
            is_complete=is_complete,
            errors=errors,
            duration_ms=_now_ms() - start_ms,
            dups_skipped=dups_skipped,
            chunks_skipped=chunks_skipped,
            conversations_skipped=conversations_skipped,
            derived_facts=crystals_stored,
            smart_import=smart_import_summary,
            chunk_diagnostics=chunk_diagnostics or None,
        )

    # ── Internal: Fact Batch (pre-structured sources) ────────────────────

    async def _process_fact_batch(
        self,
        parsed: AdapterParseResult,
        offset: int,
        batch_size: int,
        start_ms: int,
        source: str = "",
    ) -> BatchImportResult:
        """Process a batch of pre-structured facts (Mem0, MCP Memory, etc.).

        #356: fact-based sources have no conversation boundaries, so (per the
        spec) we don't mint per-conversation sessions or Crystals here — but we
        still stamp external provenance + ``import_source`` so the SPA badges
        "Imported from <source>". Conversation sources (Crystals) are the
        priority and get the full treatment in ``_process_chunk_batch``.
        """
        total = len(parsed.facts)
        batch = parsed.facts[offset:offset + batch_size]
        processed = len(batch)
        remaining = max(0, total - offset - processed)
        is_complete = (offset + processed) >= total

        if not batch:
            return BatchImportResult(
                success=True,
                batch_offset=offset,
                batch_size=batch_size,
                chunks_processed=0,
                total_chunks=total,
                facts_extracted=0,
                facts_stored=0,
                remaining_chunks=remaining,
                is_complete=True,
                duration_ms=_now_ms() - start_ms,
            )

        # Convert NormalizedFact dataclass instances to the dict shape the
        # store helper expects. Routes through the chunked-batch helper:
        # one ≤15-fact remember_batch UserOp on Gnosis, per-fact remember()
        # everywhere else (spec §5).
        fact_dicts = [
            {
                'text': fact.text,
                'type': fact.type,
                'importance': fact.importance,
                # #356 — external provenance + provider badge (no session/Crystal
                # for flat fact sources).
                'provenance': _IMPORT_PROVENANCE,
                'extra_metadata': ({'import_source': source} if source else None),
            }
            for fact in batch
        ]
        # Pre-structured facts carry no conversation_id, so the store-result
        # conversation set (internal#473 4th return) is intentionally ignored
        # here — there is no per-conversation ledger to record for flat sources.
        facts_stored, errors, dups_skipped, _stored_conv_ids = await self._store_facts_chunked(fact_dicts)
        facts_not_stored = len(self._not_stored)
        why = "the store refused or failed a write"
        if self._client_too_old:
            why = CLIENT_TOO_OLD_TEXT
        elif self._quota_refused:
            why = ALLOWANCE_USED_UP
        elif self._relay_busy:
            why = RELAY_BUSY.format(self._relay_busy)
        not_finished = not_finished_message(0, facts_not_stored, [why])
        if not_finished:
            errors.insert(0, not_finished)

        return BatchImportResult(
            success=facts_stored > 0 or not errors,
            facts_not_stored=facts_not_stored,
            quota_exceeded=self._quota_refused,
            client_too_old=self._client_too_old,
            relay_busy=bool(self._relay_busy),
            not_finished=not_finished,
            sensitive_left_out=sum(self._sensitive.values()),
            sensitive_categories=dict(self._sensitive),
            left_out_note=left_out_message(self._sensitive),
            batch_offset=offset,
            batch_size=batch_size,
            chunks_processed=processed,
            total_chunks=total,
            facts_extracted=processed,
            facts_stored=facts_stored,
            remaining_chunks=remaining,
            is_complete=is_complete,
            errors=errors,
            duration_ms=_now_ms() - start_ms,
            dups_skipped=dups_skipped,
        )

    # ── Internal Helpers ─────────────────────────────────────────────────

    @staticmethod
    def _subchunk(chunk: ConversationChunk, msg_indices: list[int]) -> Optional[ConversationChunk]:
        """Build a sub-chunk containing only ``msg_indices`` of ``chunk`` (#368 Part 2).

        Used to split a chunk that straddles a session boundary into per-session
        slices for extraction. Preserves title, timestamp, and conversation_id.
        Returns None if the slice is empty.
        """
        msgs = getattr(chunk, "messages", None) or []
        picked = [msgs[i] for i in msg_indices if 0 <= i < len(msgs)]
        if not picked:
            return None
        return ConversationChunk(
            title=getattr(chunk, "title", "") or "",
            messages=picked,
            timestamp=getattr(chunk, "timestamp", None),
            conversation_id=getattr(chunk, "conversation_id", None),
        )

    async def _extract_from_chunk(
        self,
        chunk: ConversationChunk,
        enriched_system_prompt: Optional[str] = None,
    ) -> tuple[list[dict], Optional[str]]:
        """Call the llm_extract callable to extract facts from a conversation chunk.

        Converts the chunk's messages to the format expected by the extractor:
        [{"role": "user"|"assistant", "content": "..."}]

        When ``enriched_system_prompt`` is provided AND the configured
        ``llm_extract`` callable accepts the ``enriched_system_prompt``
        kwarg, the prompt is forwarded so the LLM extraction uses the
        smart-import profile context (matches the plugin's call shape in
        ``extractFacts(messages, 'full', existing, enrichedSystemPrompt)``).
        Otherwise the kwarg is silently dropped so older callables keep
        working unchanged.

        Returns ``(valid_facts, reason)`` where ``reason`` is None when facts
        were produced, otherwise a ``REASON_*`` constant explaining why this
        chunk yielded nothing (issue #389 follow-up) — used to populate
        ``BatchImportResult.chunk_diagnostics``.
        """
        # Normalize message format (adapters use 'text', extractors use 'content')
        messages = [
            {"role": m.get("role", "user"), "content": m.get("text", m.get("content", ""))}
            for m in chunk.messages
        ]

        timestamp = chunk.timestamp or ""
        if enriched_system_prompt and self._extractor_accepts_enriched_kwarg():
            extracted = await self._llm_extract(
                messages, timestamp, enriched_system_prompt=enriched_system_prompt,
            )
        else:
            extracted = await self._llm_extract(messages, timestamp)

        # Validate and normalize extracted facts. Track why candidates are
        # dropped so an empty result can be classified (issue #389).
        valid: list[dict] = []
        dropped_text = 0
        dropped_importance = 0
        dropped_nondict = 0
        for item in (extracted or []):
            if not isinstance(item, dict):
                dropped_nondict += 1
                continue
            text = str(item.get("text", "")).strip()
            if len(text) < 5:
                dropped_text += 1
                continue

            fact_type = str(item.get("type", "fact"))
            valid_types = {"fact", "preference", "decision", "episodic", "goal", "context", "summary", "rule"}
            if fact_type not in valid_types:
                fact_type = "fact"

            importance = item.get("importance", 5)
            try:
                importance = max(1, min(10, int(importance)))
            except (ValueError, TypeError):
                importance = 5

            # Skip low-importance facts (same threshold as auto-extraction)
            if importance < 6:
                dropped_importance += 1
                continue

            valid.append({
                "text": text[:512],
                "type": fact_type,
                "importance": importance,
            })

        reason = _classify_zero_fact_reason(
            len(valid), len(extracted or []), dropped_text, dropped_importance, dropped_nondict,
        )
        return valid, reason

    # ── Smart-import helpers (imp-4) ────────────────────────────────────

    def _extractor_accepts_enriched_kwarg(self) -> bool:
        """Introspect ``self._llm_extract`` to detect ``enriched_system_prompt``.

        Cached on the engine instance so we pay the ``inspect`` cost once.
        Callables defined as ``async def fn(messages, timestamp, **kwargs)``
        also count — ``**kwargs`` swallows arbitrary kwargs, so we should
        forward in that case too.
        """
        if self._llm_extract_accepts_enriched is not None:
            return self._llm_extract_accepts_enriched

        accepts = False
        try:
            import inspect

            sig = inspect.signature(self._llm_extract)
            for param in sig.parameters.values():
                if param.name == "enriched_system_prompt":
                    accepts = True
                    break
                if param.kind is inspect.Parameter.VAR_KEYWORD:
                    accepts = True
                    break
        except (TypeError, ValueError):
            # Builtins / C-level callables / partials without a signature.
            # Safe default is "doesn't accept" so we keep the 2-arg shape.
            accepts = False

        self._llm_extract_accepts_enriched = accepts
        return accepts

    async def _maybe_run_smart_import(
        self,
        chunks: list[ConversationChunk],
    ) -> Optional[SmartImportContext]:
        """Build (or return cached) smart-import context for the current import.

        Runs once per ``ImportEngine`` instance. Subsequent batches reuse
        the cached context — a small optimisation over the plugin which
        rebuilds the profile on every batch call (the plugin keeps engine
        lifecycle short; in Hermes the engine survives the full background
        import task so caching is correct).
        """
        if self._smart_import_attempted:
            return self._smart_ctx
        self._smart_import_attempted = True

        if not self._enable_smart_import:
            logger.info("smart_import: disabled via enable_smart_import=False")
            return None

        if self._llm_completion is None:
            return None

        base_prompt = self._base_extraction_prompt
        if base_prompt is None:
            # Lazy import — avoids forcing the agent.extraction module load
            # path on callers that don't use smart-import (e.g. Mem0-only
            # fact imports, tests with a stub base_extraction_prompt).
            try:
                from totalreclaw.agent.extraction import EXTRACTION_SYSTEM_PROMPT
                base_prompt = EXTRACTION_SYSTEM_PROMPT
            except Exception as e:  # noqa: BLE001
                logger.info(
                    "smart_import: could not resolve EXTRACTION_SYSTEM_PROMPT (%s); "
                    "falling back to blind extraction", e,
                )
                return None

        self._smart_ctx = await run_smart_import_pipeline(
            chunks=chunks,
            llm_completion=self._llm_completion,
            base_extraction_prompt=base_prompt,
            logger_override=logger,
        )
        return self._smart_ctx

    @staticmethod
    def _turns_from_parsed(turns: Optional[list]) -> Optional[list]:
        """Adapt the adapter's flat ``ParsedTurn`` list to the internal
        ``(chunk_index, ts_float_or_None, text, msg_range_or_None)`` tuples used
        for segmentation.

        Returns None when no usable per-turn data is available (``turns`` is
        None/empty), signalling the caller to fall back to re-deriving turns
        from chunk message lists (the pre-#368-Part-2 path).

        Uses each turn's REAL ``ts_unix`` (None stays None — a 0-gap to the
        previous turn, never epoch-0) and its authoritative ``chunk_index``.
        ``msg_range`` is ``(chunk_msg_start, chunk_msg_end)`` when core exposes
        the #368 Part 2 range fields, else None (whole-chunk assignment, no
        straddle-splitting).
        """
        if not turns:
            return None
        out: list[tuple[int, object, str, Optional[tuple[int, int]]]] = []
        for t in turns:
            ci = getattr(t, "chunk_index", None)
            if ci is None:  # malformed / older shape — bail to chunk re-derivation
                return None
            ts = getattr(t, "ts_unix", None)
            ts_float = float(ts) if ts is not None else None
            text = (getattr(t, "text", "") or "").strip()[:1000]
            ms = getattr(t, "chunk_msg_start", None)
            me = getattr(t, "chunk_msg_end", None)
            msg_range = (ms, me) if ms is not None and me is not None else None
            out.append((ci, ts_float, text, msg_range))
        return out or None

    @staticmethod
    def _turns_from_chunks(chunks: list) -> list:
        """Fallback: re-derive ``(chunk_index, ts_float, text, (msg_start,
        msg_end))`` turns from the chunk message lists.

        Retained for sources/older core wheels that don't expose a flat per-turn
        view. Pairs messages user->assistant within each chunk; a chunk with no
        user message becomes one turn spanning all its messages. Each turn also
        records its message-index range within the chunk so straddle-splitting
        works on this path too. Prefers a per-message ``timestamp`` when present
        (some adapters carry it), else the chunk timestamp.
        """
        from datetime import datetime

        def _parse_ts(raw):
            if not raw:
                return None
            try:
                return datetime.fromisoformat(str(raw).replace("Z", "+00:00")).timestamp()
            except Exception:
                return None

        turns_seq: list[tuple[int, object, str, tuple[int, int]]] = []
        for chunk_idx, chunk in enumerate(chunks):
            chunk_ts = _parse_ts(getattr(chunk, "timestamp", None))

            msgs = getattr(chunk, "messages", None) or []
            produced_for_chunk = False
            # Pair messages: user -> assistant. Skip unpaired trailing messages.
            i = 0
            while i < len(msgs):
                m = msgs[i]
                role = (m.get("role") or "user") if isinstance(m, dict) else "user"
                if role == "user":
                    msg_start = i
                    text_u = (m.get("text") or m.get("content") or "") if isinstance(m, dict) else str(m)
                    turn_ts = _parse_ts(m.get("timestamp")) if isinstance(m, dict) else None
                    text_a = ""
                    if i + 1 < len(msgs):
                        next_m = msgs[i + 1]
                        next_role = (next_m.get("role") or "assistant") if isinstance(next_m, dict) else "assistant"
                        if next_role == "assistant":
                            text_a = (next_m.get("text") or next_m.get("content") or "") if isinstance(next_m, dict) else str(next_m)
                            i += 2
                        else:
                            i += 1
                    else:
                        i += 1
                    combined = (text_u + " " + text_a).strip()[:1000]
                    turns_seq.append((chunk_idx, turn_ts if turn_ts is not None else chunk_ts,
                                      combined, (msg_start, i)))
                    produced_for_chunk = True
                else:
                    i += 1

            # If no user messages found, treat the whole chunk as a single turn.
            if not produced_for_chunk:
                all_text = " ".join(
                    (m.get("text") or m.get("content") or "") if isinstance(m, dict) else str(m)
                    for m in msgs
                ).strip()[:1000]
                turns_seq.append((chunk_idx, chunk_ts, all_text, (0, len(msgs))))

        return turns_seq

    async def _get_session_assignments(
        self,
        chunks: list,
        turns: Optional[list] = None,
    ) -> list[list[int]]:
        """Compute (or return cached) semantic session assignments for all chunks.

        TURN-BASED SEGMENTATION: We flatten the conversation into individual
        turns (one user->assistant exchange each) and run ``segment_sessions``
        over turns, then map turn-level sessions back to CHUNK-level sessions
        (chunks are the extraction unit). The turn-level approach means:
          - Two 2-turn chunks close in time = 4 turns in potentially 1 session
          - A single-turn chunk = 1 turn = singleton session (no Crystal)

        Turn source (#368 Part 2): when the adapter supplies a flat ``turns``
        list (Gemini, via ``totalreclaw_core.parse_gemini``), we use it directly
        — each turn carries its OWN timestamp and its ``chunk_index`` (the chunk
        holding its first message), so segmentation runs at true turn granularity.
        When ``turns`` is absent (older core wheel, or a source that doesn't
        expose per-turn data), we fall back to re-deriving turns from the chunk
        message lists, approximating every turn's time with its chunk timestamp
        (the pre-Part-2 behaviour).

        Returns: list of sessions, each session is a list of CHUNK indices
        (into the ``chunks`` parameter). Sessions that contain turns from
        multiple chunks map each chunk to the session containing its first turn.

        Caches the result on the instance for consistency across batches.
        Falls back to "one chunk = one session" if embedding fails.
        """
        if self._session_assignments is not None:
            return self._session_assignments

        if not chunks:
            self._session_assignments = []
            self._session_turn_counts = []
            self._session_ids = []
            return self._session_assignments

        # ── Explicit conversation boundaries (ChatGPT / Claude) ─────────────
        # When every chunk carries a conversation_id from the source export,
        # the session structure is ground truth: one conversation = one
        # session. Semantic segmentation exists to INFER boundaries for
        # sources that lack them (Gemini Takeout); running it here would
        # lossily re-derive what the export already states — merging distinct
        # same-topic conversations and splitting long ones.
        conv_ids = [getattr(c, "conversation_id", None) for c in chunks]
        if all(conv_ids):
            by_conv: dict[str, list[int]] = {}
            for idx, cid in enumerate(conv_ids):
                by_conv.setdefault(cid, []).append(idx)
            self._session_assignments = list(by_conv.values())
            # Turn count = user messages in the conversation (one turn per
            # user->assistant exchange) — drives the singleton (no-Crystal) rule.
            self._session_turn_counts = []
            for chunk_indices in self._session_assignments:
                n_turns = 0
                for ci in chunk_indices:
                    msgs = getattr(chunks[ci], "messages", None) or []
                    n_user = sum(
                        1 for m in msgs
                        if isinstance(m, dict) and (m.get("role") or "user") == "user"
                    )
                    n_turns += n_user or (1 if msgs else 0)
                self._session_turn_counts.append(n_turns)
            self._session_ids = [_uuid7() for _ in self._session_assignments]
            logger.debug(
                "session grouping: %d chunks -> %d sessions via explicit "
                "conversation boundaries (no semantic segmentation)",
                len(chunks), len(self._session_assignments),
            )
            return self._session_assignments

        from totalreclaw.session_segmentation import segment_sessions

        # ── Flatten conversation -> turns ───────────────────────────────────
        # Each turn = (chunk_index, timestamp_float_or_None, text,
        # msg_range_or_None). Prefer the adapter's flat per-turn view (#368 Part
        # 2) — real per-turn timestamps, authoritative chunk_index, and (when
        # core exposes them) per-turn message ranges for straddle-splitting — and
        # only re-derive from chunks when it's unavailable.
        turns_seq: list[tuple[int, object, str, Optional[tuple[int, int]]]] = self._turns_from_parsed(turns)
        if turns_seq is None:
            turns_seq = self._turns_from_chunks(chunks)

        if not turns_seq:
            # All chunks are empty — one-chunk-per-session fallback.
            self._session_assignments = [[i] for i in range(len(chunks))]
            self._session_turn_counts = [1 for _ in range(len(chunks))]
            self._session_ids = [_uuid7() for _ in self._session_assignments]
            return self._session_assignments

        # ── Embed turns ─────────────────────────────────────────────────────
        # segment_sessions expects L2-normalised inputs (Harrier output already
        # is); normalise defensively so a non-unit vector's self-dot can't fall
        # below sim_threshold and spuriously split identical turns.
        def _l2norm(v: list) -> list:
            s = math.sqrt(sum(x * x for x in v))
            return [x / s for x in v] if s > 1e-9 else list(v)

        timestamps = [t[1] for t in turns_seq]
        embeddings = []
        for t in turns_seq:
            text = t[2]
            try:
                from totalreclaw.embedding import get_embedding
                emb = get_embedding(text) if text else [0.0] * 640
            except Exception as e:
                logger.debug("embed failed for a turn text: %s", type(e).__name__)
                # degrade: placeholder vector so session segmentation still runs
                emb = [1.0] + [0.0] * 639
            embeddings.append(_l2norm(emb))

        # ── Segment turns -> sessions of turns ──────────────────────────────
        try:
            turn_sessions = segment_sessions(
                timestamps, embeddings,
                gap_seconds=1800,
                sim_threshold=0.55,
            )
        except Exception as e:
            logger.warning("session_segmentation failed (%s); falling back to one-chunk-per-session", e)
            self._session_assignments = [[i] for i in range(len(chunks))]
            self._session_turn_counts = [1 for _ in range(len(chunks))]
            self._session_ids = [_uuid7() for _ in self._session_assignments]
            self._chunk_straddle_slices = {}
            return self._session_assignments

        # ── Map turn-level sessions to sessions (TRUE per-turn, #368 Part 2) ──
        # Each turn_session is one final session; the turn is the atomic unit.
        # A chunk maps to EVERY session it has turns in. A chunk whose turns span
        # >1 session (mid-chunk topic/time boundary) is recorded in
        # ``_chunk_straddle_slices`` — an ordered list of (session_idx, [message
        # indices]) — so _process_chunk_batch extracts each session-slice
        # separately and tags its facts with the right session_id. Straddle
        # slicing requires per-turn message ranges (turns_seq[t][3]); when those
        # are absent (older core wheel / no range data) we fall back to
        # whole-chunk assignment by the chunk's FIRST turn's session
        # (behaviour-preserving with #466).
        turn_index_to_session: dict[int, int] = {}
        for sess_idx, turn_indices in enumerate(turn_sessions):
            for tidx in turn_indices:
                turn_index_to_session[tidx] = sess_idx

        session_chunks: list[list[int]] = [[] for _ in turn_sessions]
        # chunk_idx -> ordered list of (session_idx, msg_range_or_None) per turn.
        chunk_turn_spans: dict[int, list[tuple[int, Optional[tuple[int, int]]]]] = {}
        have_ranges = all(
            (len(t) > 3 and t[3] is not None) for t in turns_seq
        )
        for tidx, t in enumerate(turns_seq):
            chunk_idx = t[0]
            msg_range = t[3] if len(t) > 3 else None
            sess_idx = turn_index_to_session[tidx]
            if chunk_idx not in session_chunks[sess_idx]:
                session_chunks[sess_idx].append(chunk_idx)
            chunk_turn_spans.setdefault(chunk_idx, []).append((sess_idx, msg_range))

        self._session_turn_counts = [len(ts) for ts in turn_sessions]

        # Build straddle slices (only when we have message ranges for every turn).
        straddle_slices: dict[int, list[tuple[int, list[int]]]] = {}
        if have_ranges:
            for chunk_idx, spans in chunk_turn_spans.items():
                distinct = {s for s, _ in spans}
                if len(distinct) <= 1:
                    continue  # not a straddle
                per_session_msgs: dict[int, list[int]] = {}
                for sess_idx, rng in spans:
                    if rng is None:
                        continue
                    per_session_msgs.setdefault(sess_idx, []).extend(range(rng[0], rng[1]))
                ordered: list[tuple[int, list[int]]] = []
                seen: set[int] = set()
                for sess_idx, _ in spans:
                    if sess_idx not in seen and sess_idx in per_session_msgs:
                        seen.add(sess_idx)
                        ordered.append((sess_idx, sorted(set(per_session_msgs[sess_idx]))))
                if len(ordered) > 1:
                    straddle_slices[chunk_idx] = ordered
        else:
            # No ranges: collapse each straddling chunk to its FIRST turn's
            # session so session_chunks matches the pre-straddle #466 mapping.
            for chunk_idx, spans in chunk_turn_spans.items():
                first_sess = spans[0][0]
                for sess_idx in {s for s, _ in spans}:
                    if sess_idx != first_sess and chunk_idx in session_chunks[sess_idx]:
                        session_chunks[sess_idx].remove(chunk_idx)

        self._chunk_straddle_slices = straddle_slices

        # Chunks that produced no turns at all (empty) become their own session.
        for chunk_idx in range(len(chunks)):
            if chunk_idx not in chunk_turn_spans:
                session_chunks.append([chunk_idx])
                self._session_turn_counts.append(0)

        # Drop empty sessions, keeping assignments and turn counts index-aligned.
        assignments: list[list[int]] = []
        turn_counts: list[int] = []
        for s, tc in zip(session_chunks, self._session_turn_counts):
            if s:
                assignments.append(s)
                turn_counts.append(tc)
        self._session_assignments = assignments
        self._session_turn_counts = turn_counts

        # Mint a STABLE session_id per session ONCE here. Reused across every
        # batch so cross-batch sessions keep one id (and one Crystal).
        self._session_ids = [_uuid7() for _ in self._session_assignments]

        logger.debug(
            "session_segmentation: %d chunks -> %d turn-sessions "
            "(%d straddling chunks split, %d singletons)",
            len(chunks),
            len(turn_sessions),
            len(straddle_slices),
            sum(1 for tc in self._session_turn_counts if tc < 2),
        )
        return self._session_assignments

    @staticmethod
    def _prepare_fact_payload(fact: dict) -> dict:
        """Build the per-fact payload shape shared by ``client.remember`` and
        ``client.remember_batch``.

        Clamps importance to an int on the 1-10 scale (an int is read as
        1-10 by the client, #704), and best-effort attaches an embedding.
        """
        text = fact["text"]
        importance = fact.get("importance", 5)
        importance_normalized = max(1, min(10, int(round(importance))))

        embedding = None
        try:
            from totalreclaw.embedding import get_embedding
            embedding = get_embedding(text)
        except Exception as e:
            logger.debug("embed failed for an imported fact: %s", type(e).__name__)
            # degrade: store without embedding (search falls back to blind indices)

        payload = {
            "text": text,
            "importance": importance_normalized,
            "embedding": embedding,
        }
        # #356 — carry v1 provenance + typed metadata (session_id, import_source,
        # Crystal fields) through to the canonical claim. Imports set
        # provenance="external"; the engine attaches per-conversation session_id +
        # import_source in extra_metadata. Only include keys that are present so
        # non-import callers are unaffected.
        if fact.get("provenance"):
            payload["provenance"] = fact["provenance"]
        if fact.get("fact_type"):
            payload["fact_type"] = fact["fact_type"]
        if fact.get("extra_metadata"):
            payload["extra_metadata"] = fact["extra_metadata"]
        # internal#473 — thread the per-fact conversation_id marker onto the
        # payload so the store phase can report which conversations durably
        # stored. The real store reads only known keys, so this private key is
        # carried through untouched.
        for key in (_IMPORT_CONV_KEY, _IMPORT_NO_KEY):
            if fact.get(key) is not None:
                payload[key] = fact[key]
        return payload

    @staticmethod
    def _tag_import_fact(fact: dict, session_id: str, source: str) -> None:
        """Stamp an imported atomic fact (in place) with v1 external provenance
        + session/provider metadata (#356)."""
        fact["provenance"] = _IMPORT_PROVENANCE
        meta = fact.get("extra_metadata")
        if not isinstance(meta, dict):
            meta = {}
        meta["session_id"] = session_id
        if source:
            meta["import_source"] = source
        fact["extra_metadata"] = meta

    @staticmethod
    def _crystal_prompt(chunk, facts: list[dict]) -> str:
        """Build the one-shot summary prompt for a conversation's Crystal.

        The LLM is instructed to return a JSON object with BOTH a ``title``
        (short human-readable headline, <=60 chars) and a ``summary`` (<=200-char
        gist). The title is generated from the GROUPED FACTS so the headline
        reflects the actual substance of the session, not just the raw transcript.

        Pedro's explicit request (2026-06-12): title must be derived from the
        session's grouped facts, not just the transcript. The prompt provides
        both the facts (primary signal) and the transcript (context) so the LLM
        can generate a focused headline like "Buying a Kia EV — range, pricing,
        financing" rather than a vague summary of the conversation flow.
        """
        msgs = getattr(chunk, "messages", None) or []
        # Cap the transcript we feed the summarizer (first + last few turns is
        # plenty to characterize a conversation; keeps tokens bounded).
        def _msg_text(m):
            if isinstance(m, dict):
                return f"{m.get('role', 'user')}: {(m.get('text') or m.get('content') or '')}"
            return str(m)
        head = [_msg_text(m) for m in msgs[:6]]
        tail = [_msg_text(m) for m in msgs[-4:]] if len(msgs) > 6 else []
        transcript = "\n".join(head + (["..."] + tail if tail else []))[:4000]
        # Facts listed first — they are the PRIMARY signal for the title.
        # Sort by importance descending so the highest-value facts anchor the title.
        sorted_facts = sorted(facts, key=lambda f: f.get("importance", 5), reverse=True)
        fact_lines = "\n".join(
            f"- [{f.get('type', 'fact')}] (importance={f.get('importance', 5)}) {f.get('text', '')}"
            for f in sorted_facts[:20]
        )[:2000]
        return (
            "You are given the EXTRACTED FACTS from a conversation plus the conversation "
            "transcript as context. Generate a compact JSON object summarizing the session.\n"
            "Return ONLY JSON, no prose. Schema:\n"
            '{"title": "<=60-char human headline, e.g. \'Buying a Kia EV — range, pricing, financing\' "' + ', '
            '"summary": "<=200-char one-line gist of what was actually discussed", '
            '"key_outcomes": ["decisions or results"], '
            '"open_threads": ["unresolved follow-ups"], '
            '"topics_discussed": ["short topic tags"]}\n\n'
            "Leave out memory work: requests to save, change or forget a memory, and the "
            "answers to them. What was decided or done stays in, also work on files and code, "
            "and also when the user asked you to remember it. "
            "Pinning a memory, allowing this memory in a chat, the rules for deleting from it "
            "and how it works are memory work too. Work on another product's memory, on pinning "
            "or on deletion rules stays in. "
            "A thing the user asked to forget "
            "or not to store is left out in every field, with everything said about it. Example: the user asks to forget their "
            "address and asks for team names. Write about the team names only: nothing about the "
            'address, not even "User asked to delete a memory". If nothing else is left, return: {}\n\n'
            f"Extracted facts (primary signal for the title):\n{fact_lines}\n\n"
            f"Conversation transcript (context):\n{transcript}\n"
        )

    async def _make_crystal(
        self, session_chunks, facts: list[dict], session_id: str, source: str
    ) -> Optional[dict]:
        """Build one Crystal (session-summary) claim for an imported session.

        Uses ``self._llm_completion`` for a SINGLE call that returns BOTH a
        ``title`` (short human-readable headline, <=60 chars) and a ``summary``
        (<=200-char gist).  The title is the Crystal's primary text — it's what
        the SPA renders as the session-card headline in VaultRow.

        Title selection:
          1. LLM returns ``{"title": "...", "summary": "..."}`` — use ``title``
             as Crystal text AND store it in ``metadata["session_title"]``.
          2. LLM answers without a title (the prompt asks for ``{}`` when only
             things to forget are left) — no Crystal.
          3. LLM fails (error or no JSON) — derive the title from the
             highest-importance extracted fact (truncated to ~60 chars).  Never
             fall back to the raw chunk title or the generic "Gemini session" /
             "Imported conversation" string.

        When no ``llm_completion`` is wired we skip the Crystal entirely rather
        than emit a low-value synthetic (the atomic facts still carry the shared
        session_id + provenance, so they remain grouped). "One summary call
        per conversation" per #356.
        """
        if self._llm_completion is None:
            return None

        # Build a representative "chunk" for the prompt from all chunks in the
        # session (combines messages from every chunk for transcript context).
        class _SessionProxy:
            def __init__(self, chunks_list):
                self.title = None
                self.messages = []
                for c in chunks_list:
                    self.messages.extend(getattr(c, "messages", None) or [])

        proxy_chunk = _SessionProxy(session_chunks)

        crystal_title: Optional[str] = None
        summary_text: Optional[str] = None
        key_outcomes: list = []
        open_threads: list = []
        topics: list = []

        try:
            raw = await self._llm_completion(self._crystal_prompt(proxy_chunk, facts))
            data = _extract_json_object(raw) if raw else None
            if isinstance(data, dict):
                t = (data.get("title") or "").strip()
                if not t:  # ``{}``: nothing is left to summarise
                    return None
                crystal_title = t[:60]
                s = (data.get("summary") or "").strip()
                summary_text = s or None
                key_outcomes = _as_str_list(data.get("key_outcomes"))
                open_threads = _as_str_list(data.get("open_threads"))
                topics = _as_str_list(data.get("topics_discussed"))
        except Exception as e:  # never let a Crystal failure break the import
            logger.debug("crystal summary LLM call failed: %s", e)

        # Fallback: derive title from the highest-importance extracted fact
        if not crystal_title:
            crystal_title = _derive_title_from_facts(facts)

        # The Crystal's text IS the title (what the SPA renders as the card
        # headline in VaultRow -> item.claim.text). summary is stored in metadata.
        meta: dict = {
            "subtype": _METADATA_SUBTYPE_SESSION_CRYSTAL,
            "session_id": session_id,
            "session_title": crystal_title,
        }
        if summary_text:
            meta["session_summary"] = summary_text
        if source:
            meta["import_source"] = source
        if key_outcomes:
            meta["key_outcomes"] = key_outcomes
        if open_threads:
            meta["open_threads"] = open_threads
        if topics:
            meta["topics_discussed"] = topics

        return {
            "text": crystal_title[:512],
            "importance": _CRYSTAL_IMPORTANCE,
            "fact_type": "summary",
            "provenance": _IMPORT_PROVENANCE,
            "extra_metadata": meta,
        }

    async def _store_fact(self, fact: dict) -> str:
        """Embed and store a single fact via the client.

        Returns the stored fact ID.
        """
        payload = self._prepare_fact_payload(fact)
        return await self._client.remember(
            payload["text"],
            embedding=payload["embedding"],
            importance=payload["importance"],
            source="import",
            # #356 — v1 provenance + typed metadata (session_id, import_source,
            # Crystal fields). Defaults preserve prior behavior for callers that
            # don't set them.
            provenance=payload.get("provenance", "user"),
            fact_type=payload.get("fact_type", "claim"),
            extra_metadata=payload.get("extra_metadata"),
            # A part is recorded from this answer: wait for the op itself.
            confirm="receipt",
        )

    def _give_up(self, key: str, chunk) -> None:
        self._given_up.add(key)
        self._given_up_names[key] = _date_title(chunk)

    async def _in_vault(self, facts: list[dict]) -> Optional[list[bool]]:
        """Which of ``facts`` the vault already holds (#422). None if unknown."""
        find_dups = getattr(self._client, "find_duplicate_texts", None)
        if not callable(find_dups):
            return None
        flags = await find_dups([f.get("text", "") for f in facts])
        if not flags or len(flags) != len(facts):
            return None
        # A summary's title can be the text of one of its facts (the model is
        # down): it is not a duplicate of that fact.
        return [
            dup and (f.get("extra_metadata") or {}).get("subtype")
            != _METADATA_SUBTYPE_SESSION_CRYSTAL
            for f, dup in zip(facts, flags)
        ]

    async def _not_stored_meanwhile(self, facts: list[dict]) -> list[dict]:
        """Before a write is sent again: a remember may have stored one of its
        texts during the pause."""
        try:
            flags = await self._in_vault(facts)
        except Exception as e:
            logger.warning("Dedup before a repeated send skipped (fail-open): %s", e)
            flags = None
        return [f for f, dup in zip(facts, flags) if not dup] if flags else facts

    async def _send_when_free(self, send):
        """One write, sent again after a pause when the relay answers 429."""
        def busy(seconds: float) -> None:
            self._relay_busy = clock_in(seconds)

        def pause(seconds: Optional[float]) -> None:
            if seconds is not None:
                logger.info("Import: the relay asks to wait %.0f s", seconds)
            if self.on_relay_pause is not None:
                self.on_relay_pause(seconds)

        return await send_when_free(
            send, wait=self.wait_for_relay, stopped=self._stopped, on_pause=pause, on_busy=busy,
        )

    def _stopped(self) -> bool:
        return self.should_stop is not None and self.should_stop()

    async def _resolve_chain_id_safely(self) -> Optional[int]:
        """Resolve ``client.chain_id`` defensively.

        Returns the resolved chain id, or ``None`` if resolution fails (test
        clients without a real ``_ensure_chain_id`` coroutine, offline runs,
        etc.). Callers must treat ``None`` as "not Gnosis" and use the
        per-fact fallback path.
        """
        try:
            return await self._client._ensure_chain_id()
        except Exception:
            return None

    async def _store_facts_chunked(
        self,
        facts: list[dict],
        on_write: Optional[Callable[[list[dict]], None]] = None,
    ) -> tuple[int, list[str], int, set[str]]:
        """``on_write`` is called after each write with the facts that are not
        in the vault (yet).

        Store ``facts`` via chunked batched UserOps when the client is on
        Gnosis (chain 100); otherwise via per-fact ``client.remember`` calls.

        Per spec ``docs/specs/imp/281-gnosis-batching-chain-gate.md`` §5 +
        decomposition imp-11: buffer facts into groups of ≤15 and submit one
        ``client.remember_batch`` per group on chain 100. PRD-IMP's Pro-only
        import gate guarantees ``chain_id == 100`` on this code path; the
        explicit check keeps the cost claim self-verifying.

        Returns ``(facts_stored, errors, dups_skipped, stored_conv_ids)`` so
        callers can aggregate into the existing ``BatchImportResult`` shape.
        ``stored_conv_ids`` (internal#473) is the set of conversation_ids whose
        facts were ACTUALLY durably stored this call — the per-conversation
        stored map the ledger recording now keys on (extraction success no
        longer implies a store). A fact skipped as an on-chain duplicate also
        contributes its conversation_id: those facts already exist on-chain,
        so the conversation is durably stored and must record (else a fully-
        duplicate conversation re-imports forever).

        Dedup (#422): the on-chain pivot removed the relay's 409/fingerprint
        rejection, so duplicates must be skipped CLIENT-SIDE before the
        UserOp is built — otherwise a re-import stores every fact twice and
        pays gas for it. Two passes: (1) subgraph lookup of each fact's
        content fingerprint against the live vault, (2) intra-call
        fingerprint dedup (the same fact extracted twice in one import).
        Both fail open — dedup must never block a store.
        """
        stored_conv_ids: set[str] = set()
        self._not_stored = []
        self._quota_refused = False
        self._sensitive = {}

        if not facts:
            return 0, [], 0, stored_conv_ids

        # #1064: number the facts. A number is "settled" when its fact is in the
        # vault or is left out on purpose; the others are reported as not stored.
        facts = [{**f, _IMPORT_NO_KEY: n} for n, f in enumerate(facts)]
        numbered = list(facts)
        settled: set[int] = set()
        twins: dict[int, int] = {}  # in-call duplicate -> the fact kept for it
        unconfirmed: set[int] = set()  # sent, and may be in the vault

        def _open_facts() -> list[dict]:
            settled.update(d for d, kept_no in twins.items() if kept_no in settled)
            return [f for f in numbered if f[_IMPORT_NO_KEY] not in settled]

        def _written() -> None:
            if on_write is not None:
                on_write(_open_facts())

        def _finish(stored: int, errs: list[str], skipped: int):
            self._not_stored = _open_facts()
            self._may_be_stored = {
                sid for f in numbered
                if f[_IMPORT_NO_KEY] in unconfirmed
                and (sid := (f.get("extra_metadata") or {}).get("session_id"))
            }
            return stored, errs, skipped, stored_conv_ids

        dups_skipped = 0

        # Sensitive-data gate (PRD-04 DEP-4). Imports are automatic-path
        # writes, and this is the single choke point for every import store
        # (pre-structured facts, extracted chunks, Crystals; Gnosis batch and
        # per-fact paths), so only ``allow`` text is stored. Dropped facts are
        # counted with the skipped ones, never as stored. Log counts and
        # categories only, never text.
        from totalreclaw import pii as _pii

        screened: list[dict] = []
        sensitive_categories: dict[str, int] = {}
        for f in facts:
            res, metadata = _pii.screen_summary(str(f.get("text") or ""), f.get("extra_metadata"))
            if res.is_allow:
                if f.get("extra_metadata"):
                    f = {**f, "extra_metadata": metadata}
                screened.append(f)
            else:
                settled.add(f[_IMPORT_NO_KEY])
                cat = str(res.category)
                sensitive_categories[cat] = sensitive_categories.get(cat, 0) + 1
        if sensitive_categories:
            n_dropped = len(facts) - len(screened)
            logger.info(
                "import: dropped %d sensitive fact(s) (categories=%s)",
                n_dropped,
                ",".join(sorted(sensitive_categories)),
            )
            self._sensitive = sensitive_categories
            facts = screened
            if not facts:
                return _finish(0, [], dups_skipped)

        # (1) cross-vault dedup via content fingerprints (#422)
        try:
            flags = await self._in_vault(facts)
            if flags:
                kept = [f for f, dup in zip(facts, flags) if not dup]
                for f, dup in zip(facts, flags):
                    # internal#473: a duplicate already exists on-chain →
                    # its conversation is durably stored; count it so a
                    # fully-duplicate conversation records.
                    if dup:
                        settled.add(f[_IMPORT_NO_KEY])
                        _record_stored_conv(stored_conv_ids, f)
                dups_skipped += len(facts) - len(kept)
                facts = kept
        except Exception as e:
            logger.warning("Pre-write dedup skipped (fail-open): %s", e)

        # (2) intra-call dedup on normalized text. The key includes the
        # session_id so structurally-distinct claims with coincidentally
        # identical text survive — e.g. two sessions' Crystals sharing a
        # fallback title are two real session headers, not duplicates.
        seen_keys: dict = {}
        unique_facts: list[dict] = []
        for f in facts:
            text_norm = " ".join((f.get("text") or "").split()).lower()
            meta = f.get("extra_metadata") or {}
            key = (text_norm, str(meta.get("session_id") or ""))
            if text_norm and key in seen_keys:
                # internal#473: dropped as an in-batch duplicate of one we're
                # keeping — the kept sibling stores, so the conversation is
                # durably stored either way; record it now.
                twins[f[_IMPORT_NO_KEY]] = seen_keys[key]
                _record_stored_conv(stored_conv_ids, f)
                dups_skipped += 1
                continue
            seen_keys[key] = f[_IMPORT_NO_KEY]
            unique_facts.append(f)
        facts = unique_facts

        if dups_skipped:
            logger.info("Import dedup: skipped %d duplicate fact(s)", dups_skipped)
        if not facts:
            return _finish(0, [], dups_skipped)

        chain_id = await self._resolve_chain_id_safely()
        errors: list[str] = []
        facts_stored = 0

        if chain_id == _GNOSIS_CHAIN_ID:
            # internal#448 SINGLE-PASS: byte-capped grouping + halve-on-simfail
            # happen EXACTLY ONCE here, over the REAL store (store_fact_batch).
            # We deliberately do NOT wrap ``client.remember_batch``. Since #448
            # hoisted the adaptive helper INTO remember_batch, wrapping it here
            # would nest TWO halving cascades: remember_batch raises a
            # RuntimeError wrapping the inner floor-1 ``-32500 … reverted during
            # simulation …``, whose message the OUTER ``_store_group_adaptive``
            # then mis-detects as a fresh sim-revert → re-halves → each half
            # re-runs the FULL inner cascade → facts already stored by the inner
            # pass get RE-STORED (on-chain duplicates) and ``facts_stored``
            # mis-counts (re-import risk). Calling ``store_fact_batch`` directly
            # — the SAME single layer remember_batch uses internally — means no
            # fact can be submitted twice for one logical store, and the
            # ``(ids, errors)`` tuple + 20-error safety valve preserve the rc4
            # partial-success accounting contract.
            client = self._client
            # Mirror client.remember_batch's store setup: ensure the wallet +
            # chain are resolved and the relay recognises the auth key, then
            # assemble the WalletContext the real store signs with.
            # ``_resolve_chain_id_safely`` already resolved the chain (and thus
            # the Smart Account address) above; both calls are idempotent.
            await client._ensure_address()
            await client._ensure_registered()
            # All of them registered before the first send (#934).
            all_payloads = register_writes(
                ledger_for(client), [self._prepare_fact_payload(f) for f in facts]
            )
            needs_lsh = any(
                isinstance(p, dict) and p.get("embedding") for p in all_payloads
            )
            lsh = client._get_lsh_hasher() if needs_lsh else None
            wallet = client._wallet_context(chain_id)

            # A halved group is screened again: count each fact once.
            forgotten: set[int] = set()

            async def _store_group(group: list) -> list[str]:
                # A part can be several writes: after a 429 that ends the import,
                # or a stop, none of the others is sent.
                if self._relay_busy or self._client_too_old or self._stopped():
                    for p in group:
                        ledger_for(client).record_blob(p["_write_id"], None)
                    return []
                sent_before = False

                async def once() -> tuple[list, list[str]]:
                    # Before every try: the user may remember or forget during a
                    # pause (#934).
                    nonlocal group, sent_before
                    if sent_before:
                        left = await self._not_stored_meanwhile(group)
                        for p in group:
                            if p not in left:
                                forgotten.add(id(p))  # counted as skipped
                                settled.add(p[_IMPORT_NO_KEY])
                                _record_stored_conv(stored_conv_ids, p)
                        group = left
                    sent_before = True
                    kept, dropped = forget_write.screen_writes(group, forget_write.ledger_entries(client))
                    forgotten.update(id(group[d["index"]]) for d in dropped)
                    settled.update(group[d["index"]][_IMPORT_NO_KEY] for d in dropped)
                    group = [p for _, p in kept]
                    if not group:
                        return [], []
                    return await store_unblocked(ledger_for(client), group, lambda g: store_fact_batch(
                        facts=g,
                        wallet=wallet,
                        relay=client._relay,
                        lsh_hasher=lsh,
                        source="import",
                        data_edge_address=client._data_edge_address,
                        on_blob=ledger_for(client).record_blob,
                    ))

                try:
                    stored, ids = await self._send_when_free(once)
                except RelayWriteQuotaExceeded:
                    self._quota_refused = True
                    raise
                except RelayClientTooOld:
                    self._client_too_old = True
                    raise
                except Exception as e:
                    if is_duplicate_rejection(str(e)):  # already in the vault
                        settled.update(p[_IMPORT_NO_KEY] for p in group)
                    elif isinstance(e, UserOpAmbiguousError):
                        unconfirmed.update(p[_IMPORT_NO_KEY] for p in group)
                    raise
                forgotten.update(id(p) for p in group if p not in stored)
                settled.update(p[_IMPORT_NO_KEY] for p in group)
                _written()
                # internal#473: store_fact_batch returns (one id per input
                # fact, in order) only on full success — a raise propagates
                # out of this closure before we reach here, so reaching this
                # point means EVERY fact in the group durably stored. On a
                # sim-revert halving cascade _store_group_adaptive calls this
                # closure once per (sub)group that ultimately succeeds, so
                # recording per-success-group is correct even under partial
                # failure (failed sub-groups raise and never record).
                for p in stored:
                    _record_stored_conv(stored_conv_ids, p)
                return ids

            # Keep the facts of one part in one write where they fit: a refused
            # write then leaves whole parts open, not half a part.
            tag_count = _blind_tags.tag_counter(getattr(client, "_keys", None))
            bins = _pack_by_part(facts, all_payloads, tag_count)
            ids: list[str] = []
            for i, group in enumerate(bins):
                if self._stopped():
                    for unsent in bins[i:]:
                        for p in unsent:
                            ledger_for(client).record_blob(p["_write_id"], None)
                    break
                got, errs = await group_and_store_adaptive(
                    _store_group, group, IMPORT_MAX_BATCH_SIZE, _MAX_BATCH_BYTES,
                    tag_count=tag_count,
                )
                ids.extend(got)
                if self._relay_busy:
                    errors.extend(errs)
                elif not (self._quota_refused or self._client_too_old):
                    errors.extend(errs)
                    if len(errors) < 20:
                        continue
                    errors.append(
                        "Error limit reached (20). Remaining facts in this batch skipped."
                    )
                # Nothing more is sent: the rest was never attempted.
                for unsent in bins[i + 1:]:
                    for p in unsent:
                        ledger_for(client).record_blob(p["_write_id"], None)
                break
            return _finish(len(ids), errors, dups_skipped + len(forgotten))

        # Per-fact fallback: free-tier / non-Gnosis / chain probe failed.
        for fact in facts:
            if self._stopped():
                break
            left_out = sent_before = False

            async def once() -> None:
                # Before every try: the user may remember or forget during a
                # pause (#934).
                nonlocal fact, left_out, sent_before
                if sent_before and not await self._not_stored_meanwhile([fact]):
                    left_out = True
                    _record_stored_conv(stored_conv_ids, fact)
                    return
                sent_before = True
                kept, _ = forget_write.screen_writes([fact], forget_write.ledger_entries(self._client))
                left_out = not kept
                if kept:
                    fact = kept[0][1]
                    await self._store_fact(fact)

            try:
                await self._send_when_free(once)
                if left_out:
                    settled.add(fact[_IMPORT_NO_KEY])
                    dups_skipped += 1
                    continue
                facts_stored += 1
                settled.add(fact[_IMPORT_NO_KEY])
                _written()
                # internal#473: this fact durably stored → its conversation too.
                _record_stored_conv(stored_conv_ids, fact)
            except RelayWriteQuotaExceeded:
                self._quota_refused = True
                break
            except RelayClientTooOld:
                self._client_too_old = True
                break
            except Exception as e:
                msg = str(e)
                if is_duplicate_rejection(msg):
                    logger.debug("Skipped a duplicate fact")
                    # Counted as on-chain duplicate → conversation durably stored.
                    _record_stored_conv(stored_conv_ids, fact)
                    settled.add(fact[_IMPORT_NO_KEY])
                else:
                    if isinstance(e, UserOpAmbiguousError):
                        unconfirmed.add(fact[_IMPORT_NO_KEY])
                    errors.append(f"Store failed: {msg}")
                    if self._relay_busy:
                        break  # the next write would be refused too
                    if len(errors) >= 20:
                        errors.append(
                            "Error limit reached (20). Remaining facts in this batch skipped."
                        )
                        break

        return _finish(facts_stored, errors, dups_skipped)


def _pack_by_part(
    facts: list[dict], payloads: list[dict], tag_count=None
) -> list[list[dict]]:
    """Bins of payloads for one write each; a part is not spread over two bins
    unless it does not fit in one. ``payloads[i]`` belongs to ``facts[i]``. A
    fact with no part is its own part."""
    parts: dict = {}
    for i, (fact, payload) in enumerate(zip(facts, payloads)):
        key = fact.get(_IMPORT_PART_KEY)
        parts.setdefault(("fact", i) if key is None else key, []).append(payload)
    bins: list[list[dict]] = []
    for part in parts.values():
        if bins and len(list(_group_payloads_by_size(
            bins[-1] + part, IMPORT_MAX_BATCH_SIZE, _MAX_BATCH_BYTES, tag_count,
        ))) == 1:
            bins[-1].extend(part)
        else:
            bins.append(list(part))
    return bins


# ── Per-chunk "0 facts" diagnostics (issue #389 follow-up) ──────────────
# When a chunk produces no storable facts, classify *why* so the aggregate
# message + BatchImportResult.chunk_diagnostics can name each failing chunk
# instead of the old vague "(possible LLM failures)" line. Engine-only: we
# cannot split empty-LLM-response from parse-failure without widening the
# llm_extract contract, so both collapse to REASON_EXTRACTOR_EMPTY
# (TOTALRECLAW_LOG=DEBUG still sub-splits them inside the extractor).
REASON_EXTRACTOR_EMPTY = "extractor_empty"
REASON_FILTERED_IMPORTANCE = "filtered_importance"
REASON_FILTERED_TEXT = "filtered_text"
REASON_FILTERED = "filtered"
REASON_MALFORMED = "malformed"


def _classify_zero_fact_reason(
    valid_count: int,
    raw_count: int,
    dropped_text: int,
    dropped_importance: int,
    dropped_nondict: int,
) -> Optional[str]:
    """Classify why a chunk produced 0 storable facts.

    Returns None when the chunk actually yielded facts (no diagnostic). Buckets:
    extractor returned nothing; all candidates filtered for importance < 6; all
    filtered for text < 5 chars; all items malformed (non-dict); or a mix.
    """
    if valid_count > 0:
        return None
    if raw_count == 0:
        return REASON_EXTRACTOR_EMPTY
    # Every item was a non-dict (malformed extractor output) — distinct from a
    # fact that failed a threshold. Only triggers when nothing else was dropped.
    if dropped_nondict and not dropped_text and not dropped_importance:
        return REASON_MALFORMED
    if dropped_importance and not dropped_text:
        return REASON_FILTERED_IMPORTANCE
    if dropped_text and not dropped_importance:
        return REASON_FILTERED_TEXT
    return REASON_FILTERED


def _summarize_zero_fact_reasons(reason_counts: dict) -> str:
    """Human-readable "N <reason>" summary, joined by '; '. 'unknown' if empty."""
    parts: list[str] = []
    for reason, label in (
        (REASON_EXTRACTOR_EMPTY, "extractor returned no facts"),
        (REASON_FILTERED_IMPORTANCE, "filtered below importance (<6)"),
        (REASON_FILTERED_TEXT, "filtered (text <5 chars)"),
        (REASON_MALFORMED, "extractor returned malformed (non-dict) output"),
        (REASON_FILTERED, "filtered (other)"),
    ):
        n = reason_counts.get(reason, 0)
        if n:
            parts.append(f"{n} {label}")
    return "; ".join(parts) if parts else "unknown"


def _now_ms() -> int:
    """Current time in milliseconds."""
    return int(time.time() * 1000)


def _record_stored_conv(store: set, fact_or_payload) -> None:
    """internal#473 — record the conversation_id a stored/duplicate fact was
    extracted from into the per-conversation stored map. Accepts either a raw
    extracted fact dict or a prepared payload (both carry ``_IMPORT_CONV_KEY``
    when set); facts with no marker (Crystals, pre-structured facts) are a no-op.
    """
    cid = (fact_or_payload or {}).get(_IMPORT_CONV_KEY) if isinstance(
        fact_or_payload, dict) else None
    if cid:
        store.add(cid)
