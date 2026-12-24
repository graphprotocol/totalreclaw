"""
LLM-guided fact extraction for TotalReclaw (Memory Taxonomy v1).

Mirrors the v1 G-pipeline from the OpenClaw plugin's ``extractor.ts``:

  1. Single merged-topic LLM call → ``{topics, facts}``
  2. ``apply_provenance_filter_lax`` (tag-don't-drop; assistant-sourced facts
     are capped at importance 7 rather than filtered out)
  3. ``comparative_rescore_v1`` (forces re-rank when ``facts >= 5``)
  4. ``default_volatility`` heuristic fallback
  5. Lexical importance bumps

As of ``totalreclaw`` 2.0.0 v1 is the DEFAULT AND ONLY extraction path — no
env-var gate. Legacy v0 tokens (fact, decision, episodic, goal, context,
rule) are coerced to v1 via ``V0_TO_V1_TYPE`` on the read side so pre-2.0
vault entries still deserialize, but extraction emits v1 unconditionally.

This module is framework-agnostic — any Python agent integration (Hermes,
LangChain, CrewAI, or custom agents) can import from here.
"""
from __future__ import annotations

import json
import logging
import math
import re
from dataclasses import dataclass, field
from typing import Any, List, Optional

import totalreclaw_core

from .llm_client import (
    LLMConfig,
    LLMTruncatedError,
    LLMUpstreamOutageError,
    chat_completion,
    complete_with_extraction_fallback,
    detect_llm_config,
    _shown_url,
)
# Re-exported under its historical private name so existing callers
# (hermes/extractor.py, hermes/tools.py, tests) keep importing it from here.
from ._text import conversation_date_note, truncate_messages as _truncate_messages

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Memory Taxonomy v1 — the 6 canonical memory types.
#
# Plugin 3.0.0 / python 2.0.0 adopt v1 as the ONLY taxonomy. Legacy v0 tokens
# are retained as ``LEGACY_V0_MEMORY_TYPES`` + ``V0_TO_V1_TYPE`` for the
# read path (pre-v1 vault entries still carry v0 strings). Extraction and
# write paths emit v1 exclusively.
#
# When adding a new v1 type, update ALL of:
#   * ``skill/plugin/extractor.ts`` VALID_MEMORY_TYPES
#   * ``mcp/src/v1-types.ts`` VALID_MEMORY_TYPES
#   * ``python/src/totalreclaw/agent/extraction.py`` (this constant)
#   * ``rust/totalreclaw-core/src/claims.rs`` MemoryTypeV1 enum
#   * ``skill/plugin/claims-helper.ts`` TYPE_TO_CATEGORY_V1
#   * ``python/src/totalreclaw/claims_helper.py`` TYPE_TO_CATEGORY_V1
#   * The EXTRACTION_SYSTEM_PROMPT "TYPE" section
# ---------------------------------------------------------------------------

# The v1 memory-taxonomy vocabulary lives in the dependency-free leaf module
# ``totalreclaw.memory_types`` so root modules can share it without an
# import cycle. Re-exported here so existing
# ``from totalreclaw.agent.extraction import VALID_MEMORY_TYPES`` (and the other
# taxonomy names) callers keep working unchanged.
from ..memory_types import (  # noqa: E402,F401
    VALID_MEMORY_TYPES,
    VALID_TYPES,
    VALID_MEMORY_SOURCES,
    VALID_MEMORY_SCOPES,
    VALID_MEMORY_VOLATILITIES,
    LEGACY_V0_MEMORY_TYPES,
    V0_TO_V1_TYPE,
    is_valid_memory_type,
    normalize_to_v1_type,
)

VALID_ACTIONS = {"ADD", "UPDATE", "DELETE", "NOOP"}

#: Allowed entity types — must match ``skill/plugin/extractor.ts``.
VALID_ENTITY_TYPES = {"person", "project", "tool", "company", "concept", "place"}

#: Default confidence score when the LLM response omits ``confidence``.
#: Must match the plugin's ``DEFAULT_EXTRACTION_CONFIDENCE``.
DEFAULT_EXTRACTION_CONFIDENCE: float = 0.85


@dataclass
class ExtractedEntity:
    """A named entity referenced by an extracted fact.

    Mirrors ``skill/plugin/extractor.ts`` ``ExtractedEntity``. The ``type``
    field is one of :data:`VALID_ENTITY_TYPES`. ``role`` is optional free
    text describing the entity's role in the claim ("chooser", "employer").
    """

    name: str
    type: str
    role: Optional[str] = None


@dataclass
class ExtractedFact:
    """Extracted fact carrying full v1 taxonomy fields.

    Mirrors the TS ``ExtractedFact`` (v1). ``source`` is optional on the
    dataclass but required on the write path — upstream pipelines
    (:func:`apply_provenance_filter_lax`) tag it during extraction;
    defensive callers supply ``"user-inferred"`` when upstream fails.

    ``_embedding`` is a transient field populated by
    :func:`deduplicate_facts_by_embedding` and consumed by the
    lifecycle-layer store path. It is NOT serialized to the vault —
    embeddings are computed from ``text`` on the write side. Kept on the
    dataclass so in-batch cross-fact dedup doesn't have to recompute the
    vector at store time.
    """

    text: str
    type: str  # v1: claim | preference | directive | commitment | episode | summary
    importance: int  # 1-10
    action: str  # ADD | UPDATE | DELETE | NOOP
    existing_fact_id: Optional[str] = None
    entities: Optional[List[ExtractedEntity]] = None
    confidence: float = DEFAULT_EXTRACTION_CONFIDENCE
    # v1 additions (all optional at the dataclass level; the write path
    # populates missing ``source`` with "user-inferred" defensively).
    source: Optional[str] = None
    scope: Optional[str] = None
    reasoning: Optional[str] = None
    volatility: Optional[str] = None
    # Transient — set by deduplicate_facts_by_embedding, read by the
    # lifecycle store path. Not part of the v1 wire format.
    _embedding: Optional[List[float]] = None


#: A 400 whose text says this is about the account, not about the conversation.
_ACCOUNT_ERROR = re.compile(r"credit|balance|billing|quota|api[ _-]?key", re.IGNORECASE)


def refused_the_text(exc: BaseException) -> bool:
    """Did the model refuse this text? A 400 is about the text (a content
    filter, too long) unless it names the account (#1098). Any other error says
    nothing about the text."""
    answer = getattr(exc, "response", None)
    return getattr(answer, "status_code", None) == 400 and not _ACCOUNT_ERROR.search(
        str(getattr(answer, "text", ""))
    )


def normalize_confidence(raw: Any) -> float:
    """Clamp a raw confidence value to ``[0, 1]`` with default fallback."""
    if isinstance(raw, bool):
        return DEFAULT_EXTRACTION_CONFIDENCE
    if not isinstance(raw, (int, float)):
        return DEFAULT_EXTRACTION_CONFIDENCE
    f = float(raw)
    if not math.isfinite(f):
        return DEFAULT_EXTRACTION_CONFIDENCE
    if f < 0:
        return 0.0
    if f > 1:
        return 1.0
    return f


def _parse_entity(raw: Any) -> Optional[ExtractedEntity]:
    """Parse a single entity dict from LLM output; return None if invalid.

    Invalid entities are silently dropped so one bad entry never kills the
    whole fact. Mirrors the plugin's ``parseEntity``.
    """
    if not isinstance(raw, dict):
        return None
    name = raw.get("name")
    if not isinstance(name, str):
        return None
    name = name.strip()
    if not name:
        return None
    etype = str(raw.get("type", "")).lower()
    if etype not in VALID_ENTITY_TYPES:
        return None
    entity = ExtractedEntity(name=name[:128], type=etype)
    role = raw.get("role")
    if isinstance(role, str) and role.strip():
        entity.role = role.strip()[:128]
    return entity


# ---------------------------------------------------------------------------
# Extraction system prompts (v1 merged-topic pipeline)
#
# As of totalreclaw 2.3.0 these prompts are sourced from the Rust core
# (``totalreclaw_core.get_extraction_system_prompt`` /
# ``get_compaction_system_prompt``, available since core 2.2.0). One
# source → byte-identical prompt bytes across Python and the TypeScript
# clients (skill/plugin + skill-nanoclaw via the WASM binding), so the
# cross-client extraction parity that the v1 taxonomy depends on is
# enforced at compile time rather than by convention. See
# ``docs/specs/totalreclaw/memory-taxonomy-v1.md`` §"Canonical prompts".
#
# The names ``EXTRACTION_SYSTEM_PROMPT`` + ``COMPACTION_SYSTEM_PROMPT``
# are preserved as module-level ``str`` constants so existing importers
# and tests (``python/tests/test_v1_taxonomy.py``) continue to work
# unchanged.
# ---------------------------------------------------------------------------

EXTRACTION_SYSTEM_PROMPT: str = totalreclaw_core.get_extraction_system_prompt()
"""Canonical v1 merged-topic extraction prompt. Sourced from core 2.2.0+.

This binding is a static reference — the underlying bytes are embedded
into ``totalreclaw-core`` via ``include_str!`` so the prompt is
byte-identical across Python and the TypeScript clients (skill/plugin,
skill-nanoclaw) that consume the same WASM binding.
"""

COMPACTION_SYSTEM_PROMPT: str = totalreclaw_core.get_compaction_system_prompt()
"""Canonical v1 compaction prompt. Sourced from core 2.2.0+.

Compaction variant drops the importance floor to 5 (from the default 6)
and adds a format-agnostic parsing section. Byte-identical across all
TotalReclaw clients by construction.
"""


# ---------------------------------------------------------------------------
# Helpers — message formatting + response parsing
# ---------------------------------------------------------------------------


def _build_fact(
    raw: dict, default_type: str = "claim", importance_floor: int = 6
) -> Optional[ExtractedFact]:
    """Construct an ``ExtractedFact`` from a single raw JSON dict.

    Returns None for items that fail type/text validation. Filters by
    importance threshold (preserves DELETE actions).
    """
    text = str(raw.get("text", "")).strip()
    if len(text) < 5:
        return None

    # Accept both v1 tokens and legacy v0 tokens — coerce v0 via V0_TO_V1_TYPE.
    raw_type = str(raw.get("type", default_type)).lower()
    fact_type = normalize_to_v1_type(raw_type)

    raw_source = str(raw.get("source", "user-inferred")).lower()
    source = raw_source if raw_source in VALID_MEMORY_SOURCES else "user-inferred"

    raw_scope = str(raw.get("scope", "unspecified")).lower()
    scope = raw_scope if raw_scope in VALID_MEMORY_SCOPES else "unspecified"

    reasoning_raw = raw.get("reasoning")
    reasoning = reasoning_raw[:256] if isinstance(reasoning_raw, str) and reasoning_raw else None

    try:
        importance = max(1, min(10, int(raw.get("importance", 5))))
    except (ValueError, TypeError):
        importance = 5

    action = str(raw.get("action", "ADD")).upper()
    if action not in VALID_ACTIONS:
        action = "ADD"

    # Reject illegal type:summary + source:user combination
    if fact_type == "summary" and source == "user":
        return None

    # Importance floor (DELETE always passes)
    if importance < importance_floor and action != "DELETE":
        return None

    existing_id = raw.get("existingFactId") or raw.get("existing_fact_id")

    # PRD-04 DEP-3: an UPDATE that does not name the fact it replaces cannot
    # tombstone anything, and UPDATE skips the store-time duplicate gate.
    # Treat it as an ADD so it still passes the gate instead of landing as an
    # unchecked duplicate. (DELETE without an id is already a no-op.)
    if action == "UPDATE" and not existing_id:
        action = "ADD"

    raw_entities = raw.get("entities")
    entities: Optional[List[ExtractedEntity]] = None
    if isinstance(raw_entities, list):
        parsed_entities = [e for e in (_parse_entity(r) for r in raw_entities) if e is not None]
        if parsed_entities:
            entities = parsed_entities

    confidence = normalize_confidence(raw.get("confidence"))

    volatility_raw = raw.get("volatility")
    volatility = (
        volatility_raw if isinstance(volatility_raw, str) and volatility_raw in VALID_MEMORY_VOLATILITIES
        else None
    )

    return ExtractedFact(
        text=text[:512],
        type=fact_type,
        importance=importance,
        action=action,
        existing_fact_id=str(existing_id) if existing_id else None,
        entities=entities,
        confidence=confidence,
        source=source,
        scope=scope,
        reasoning=reasoning,
        volatility=volatility,
    )


def parse_merged_response_v1(response: str) -> tuple[list[str], list[ExtractedFact]]:
    """Parse a v1 merged-topic LLM response into ``(topics, facts)``.

    Accepts:
      - The canonical ``{"topics": [...], "facts": [...]}`` merged shape.
      - A bare JSON array of fact objects (legacy / test-fixture shape;
        wrapped into ``{"topics": [], "facts": [...]}`` before validation).
      - A single fact object without a wrapper (wrapped the same way).

    Invalid entities, unknown sources/scopes, and legacy v0 type tokens are
    all coerced transparently; the downstream ``_build_fact`` applies type
    normalization and the importance >= 6 floor.
    """
    cleaned = response.strip()

    # Strip <think>...</think> (case-insensitive, multiline)
    cleaned = re.sub(
        r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", cleaned, flags=re.IGNORECASE
    ).strip()

    # Strip markdown code fences
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\n?", "", cleaned)
        cleaned = re.sub(r"\n?```$", "", cleaned).strip()

    parsed: Any = None
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        # First try outermost-array greedy match (bare-array legacy shape).
        m_arr = re.search(r"\[[\s\S]*\]", cleaned)
        if m_arr:
            try:
                parsed = json.loads(m_arr.group(0))
                logger.info("parse_merged_response_v1: recovered JSON via bracket-scan fallback")
            except json.JSONDecodeError:
                parsed = None
        if parsed is None:
            # Fall back to outermost-object greedy match (merged wrapper).
            m_obj = re.search(r"\{[\s\S]*\}", cleaned)
            if m_obj:
                try:
                    parsed = json.loads(m_obj.group(0))
                    logger.info("parse_merged_response_v1: recovered JSON via bracket-scan fallback")
                except json.JSONDecodeError:
                    parsed = None

    if parsed is None:
        logger.warning(
            "parse_merged_response_v1: could not parse LLM output as JSON (%d chars)",
            len(response),
        )
        return [], []

    # Dual-format acceptance.
    if isinstance(parsed, list):
        obj: dict = {"topics": [], "facts": parsed}
    elif isinstance(parsed, dict) and "facts" not in parsed and isinstance(parsed.get("text"), str):
        # Single fact object without a wrapper.
        obj = {"topics": [], "facts": [parsed]}
    elif isinstance(parsed, dict):
        obj = parsed
    else:
        logger.warning(
            "parse_merged_response_v1: parsed value is %s, not object/array",
            type(parsed).__name__,
        )
        return [], []

    raw_topics = obj.get("topics")
    topics: list[str] = []
    if isinstance(raw_topics, list):
        topics = [t for t in raw_topics if isinstance(t, str) and t][:3]

    raw_facts = obj.get("facts")
    if not isinstance(raw_facts, list):
        return topics, []

    facts: list[ExtractedFact] = []
    for raw in raw_facts:
        if not isinstance(raw, dict):
            continue
        fact = _build_fact(raw, default_type="claim", importance_floor=6)
        if fact is not None:
            facts.append(fact)

    return topics, facts


def parse_facts_response(response: str) -> list[ExtractedFact]:
    """Thin wrapper: discard topics, return the flat fact list."""
    _, facts = parse_merged_response_v1(response)
    return facts


def parse_facts_response_for_compaction(response: str) -> list[ExtractedFact]:
    """Parse facts for the compaction prompt (importance floor 5, not 6).

    Same JSON-cleaning + recovery logic as :func:`parse_merged_response_v1`
    but admits borderline facts (importance >= 5) that would normally be
    filtered — compaction is the last chance to capture them.
    """
    cleaned = response.strip()

    cleaned = re.sub(
        r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", cleaned, flags=re.IGNORECASE
    ).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\n?", "", cleaned)
        cleaned = re.sub(r"\n?```$", "", cleaned).strip()

    parsed: Any = None
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        m_arr = re.search(r"\[[\s\S]*\]", cleaned)
        if m_arr:
            try:
                parsed = json.loads(m_arr.group(0))
                logger.info(
                    "parse_facts_response_for_compaction: recovered JSON via bracket-scan fallback"
                )
            except json.JSONDecodeError:
                parsed = None
        if parsed is None:
            m_obj = re.search(r"\{[\s\S]*\}", cleaned)
            if m_obj:
                try:
                    parsed = json.loads(m_obj.group(0))
                    logger.info(
                        "parse_facts_response_for_compaction: recovered JSON via bracket-scan fallback"
                    )
                except json.JSONDecodeError:
                    parsed = None

    if parsed is None:
        logger.warning(
            "parse_facts_response_for_compaction: could not parse LLM output as JSON (%d chars)",
            len(response),
        )
        return []

    raw_facts: list
    if isinstance(parsed, list):
        raw_facts = parsed
    elif isinstance(parsed, dict):
        raw_facts = parsed.get("facts") if isinstance(parsed.get("facts"), list) else []
    else:
        logger.warning(
            "parse_facts_response_for_compaction: parsed value is %s", type(parsed).__name__
        )
        return []

    facts: list[ExtractedFact] = []
    for raw in raw_facts:
        if not isinstance(raw, dict):
            continue
        fact = _build_fact(raw, default_type="claim", importance_floor=5)
        if fact is not None:
            facts.append(fact)
    return facts


# ---------------------------------------------------------------------------
# v1 provenance filter (tag-don't-drop) + volatility defaults
# ---------------------------------------------------------------------------


def apply_provenance_filter_lax(
    facts: list[ExtractedFact], conversation_text: str
) -> list[ExtractedFact]:
    """Tag-don't-drop provenance filter (pipeline G / F).

    For each fact:
      - If source is already ``"assistant"``, cap importance at 7.
      - Otherwise, keyword-match the fact against user turns. If <30% of
        content words (length >= 4) appear in user turns AND source != "user",
        tag source as ``"assistant"`` and cap importance at 7 (keep the fact).
      - Drop facts below importance 5 unless DELETE action.
    """
    # Join all user turns for keyword matching.
    user_turns_lower = " ".join(
        line for line in conversation_text.split("\n\n") if line.startswith("[user]:")
    ).lower()

    out: list[ExtractedFact] = []
    for f in facts:
        if f.source == "assistant":
            f.importance = min(f.importance, 7)
            out.append(f)
            continue

        # Content words from the fact (length >= 4)
        fact_words = [
            w for w in re.sub(r"[^a-z0-9\s]", " ", f.text.lower()).split() if len(w) >= 4
        ]
        matched = sum(1 for w in fact_words if w in user_turns_lower)
        match_ratio = (matched / len(fact_words)) if fact_words else 0.0

        if match_ratio < 0.3 and f.source != "user":
            f.source = "assistant"
            f.importance = min(f.importance, 7)

        out.append(f)

    return [f for f in out if f.importance >= 5 or f.action == "DELETE"]


def default_volatility(fact: ExtractedFact) -> str:
    """Heuristic fallback volatility when the LLM doesn't assign one.

    Mirrors the TS ``defaultVolatility``.
    """
    if fact.type == "commitment":
        return "updatable"
    if fact.type == "episode":
        return "stable"
    if fact.type == "directive":
        return "stable"
    if fact.scope in ("health", "family"):
        return "stable"
    return "updatable"


COMPARATIVE_PROMPT_V1 = """You are a memory re-ranker for the v1 taxonomy. You receive facts already extracted from one conversation, each with initial importance. Your job is twofold:

1. RE-RANK importance to spread across the 1-10 range (avoid clustering at 7-8-9)
2. ASSIGN volatility to each fact

Re-ranking rules:
- Top 1/3 of facts (most significant for this user): importance 9-10
- Middle 1/3: importance 7-8
- Bottom 1/3: importance 5-6 (borderline, may be dropped)
- A fact may stay at 10 if it's clearly identity-defining (name, birthday) or marked as "never forget"
- Never raise without justification; never lower below 5 unless clearly noise
- You MUST produce a spread

Volatility rules:
- stable: unlikely to change for years (name, allergies, birthplace, fundamental traits)
- updatable: changes occasionally (current job, active project, partner's name, address)
- ephemeral: short-lived state (today's task, this week's plan, current trip itinerary)

Use the FULL conversation context to judge volatility — a single claim may be ambiguous, but in context you can usually tell.

Return JSON array, same order as input, ONLY with importance + volatility fields:
[{"importance": N, "volatility": "stable|updatable|ephemeral"}, ...]
No markdown."""


async def comparative_rescore_v1(
    facts: list[ExtractedFact],
    conversation_text: str,
    llm_config: Optional[LLMConfig] = None,
) -> list[ExtractedFact]:
    """Comparative re-scoring pass.

    Forces LLM re-rank when ``len(facts) >= 5`` to spread importance across
    the 1-10 range. When ``len(facts) < 5`` (or no LLM), fills any missing
    volatility via :func:`default_volatility` and returns.
    """
    # G-tuned behavior: force rescore when >= 5 facts
    if len(facts) < 2 or len(facts) < 5:
        for f in facts:
            if f.volatility is None:
                f.volatility = default_volatility(f)
        return facts

    config = llm_config or detect_llm_config()
    if not config:
        for f in facts:
            f.volatility = f.volatility or default_volatility(f)
        return facts

    facts_for_prompt = "\n".join(
        f"{i + 1}. [imp: {f.importance}] [type: {f.type}] [scope: {f.scope or 'unspecified'}] {f.text}"
        for i, f in enumerate(facts)
    )
    user_prompt = (
        f"Conversation context:\n{conversation_text}\n\n"
        f"Extracted facts:\n{facts_for_prompt}\n\n"
        f"Return {len(facts)} JSON objects, each with \"importance\" + \"volatility\". Match input order."
    )

    try:
        response = await chat_completion(config, COMPARATIVE_PROMPT_V1, user_prompt)
    except Exception as e:
        logger.warning("comparative_rescore_v1: chat_completion threw: %s", e)
        for f in facts:
            f.volatility = default_volatility(f)
        return facts

    if not response:
        for f in facts:
            f.volatility = default_volatility(f)
        return facts

    cleaned = response.strip()
    cleaned = re.sub(
        r"<think(?:ing)?>[\s\S]*?</think(?:ing)?>", "", cleaned, flags=re.IGNORECASE
    ).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\n?", "", cleaned)
        cleaned = re.sub(r"\n?```$", "", cleaned).strip()
    m = re.search(r"\[[\s\S]*\]", cleaned)
    if m:
        cleaned = m.group(0)

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        for f in facts:
            f.volatility = default_volatility(f)
        return facts
    if not isinstance(parsed, list):
        for f in facts:
            f.volatility = default_volatility(f)
        return facts

    for i, f in enumerate(facts):
        entry = parsed[i] if i < len(parsed) and isinstance(parsed[i], dict) else {}
        raw_imp = entry.get("importance")
        raw_vol = str(entry.get("volatility", "")).lower()

        if isinstance(raw_imp, (int, float)) and not isinstance(raw_imp, bool):
            new_imp = max(5, min(10, round(float(raw_imp))))
            f.importance = int(new_imp)

        if raw_vol in VALID_MEMORY_VOLATILITIES:
            f.volatility = raw_vol
        elif f.volatility is None:
            f.volatility = default_volatility(f)

    return facts


# ---------------------------------------------------------------------------
# Phase 2.2.6: lexical importance bumps
# ---------------------------------------------------------------------------


def compute_lexical_importance_bump(fact_text: str, conversation_text: str) -> int:
    """Phase 2.2.6: post-process bump (0..2) for under-weighted facts.

    Mirrors ``computeLexicalImportanceBump`` in ``skill/plugin/extractor.ts``.
    See that function for the full signal rationale.
    """
    bump = 0
    lower_conv = conversation_text.lower()

    strong_intent = re.compile(
        r"\b(remember this|never forget|rule of thumb|don't (?:ever )?forget|critical|important|gotcha|note to self)\b",
        re.IGNORECASE,
    )
    if strong_intent.search(lower_conv):
        bump += 1

    double_excl = "!!"
    all_caps_phrase = re.compile(r"\b[A-Z]{3,}(?:\s+[A-Z]{3,}){2,}\b")
    if double_excl in conversation_text or all_caps_phrase.search(conversation_text):
        bump += 1

    lower_fact = fact_text.lower()
    stop_words = {
        "about", "after", "again", "against", "because", "before", "being",
        "between", "could", "doing", "during", "every", "further", "having",
        "their", "these", "those", "through", "under", "until", "where",
        "which", "while", "would", "should", "thing", "things", "something",
        "someone", "always", "never", "often", "still", "really", "maybe",
        "using", "works", "user", "users", "with", "from", "into", "like",
        "just", "than", "them", "they", "will", "when", "what", "were",
        "this", "that", "have",
    }
    fact_words = [
        w for w in re.split(r"[^a-z0-9_]+", lower_fact)
        if len(w) >= 5 and w not in stop_words
    ]
    triggered = False
    for word in fact_words:
        occurrences = len(re.findall(rf"\b{re.escape(word)}\b", lower_conv))
        if occurrences >= 2:
            triggered = True
            break
    if triggered:
        bump += 1

    return min(bump, 2)


# ---------------------------------------------------------------------------
# Bug #8 — in-batch cosine dedup (v2.0.2)
# ---------------------------------------------------------------------------


def _cosine_similarity(a: List[float], b: List[float]) -> float:
    """Pure-Python cosine similarity. Falls back from Rust core."""
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0
    for x, y in zip(a, b):
        dot += x * y
        norm_a += x * x
        norm_b += y * y
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (math.sqrt(norm_a) * math.sqrt(norm_b))


#: Cosine similarity threshold used by the store-time dedup. Mirrors
#: ``agent.lifecycle.STORE_DEDUP_THRESHOLD`` but kept local so this module
#: doesn't import from lifecycle (lifecycle imports extraction, not the
#: other way around). Keep in sync with lifecycle.
STORE_DEDUP_THRESHOLD = 0.85


def deduplicate_facts_by_embedding(
    facts: List[ExtractedFact],
    existing_memories: List[dict],
    threshold: float = STORE_DEDUP_THRESHOLD,
    *,
    judge_active: bool = False,
) -> List[ExtractedFact]:
    """Remove near-duplicate facts (cross-existing + in-batch).

    Bug #8 (v2.0.2): the prior store-time dedup in ``agent.lifecycle``
    only compared each new fact against the vault snapshot fetched ONCE
    before the store loop. Three near-identical facts produced in the
    same extraction batch would all persist because the loop's
    ``existing_memories`` list was never refreshed.

    This helper fixes that by running the dedup pass on the extracted
    fact list BEFORE it reaches the store loop. Each surviving fact also
    retains its embedding on ``fact._embedding`` so the lifecycle layer
    doesn't have to recompute.

    Rules:
      * ``UPDATE`` / ``DELETE`` actions bypass dedup (they operate on
        existing IDs and are intended to mutate the vault).
      * Facts without an embedding or a computable one are kept
        (we can't dedup without signal — be conservative).
      * A fact is dropped if its cosine similarity to any earlier
        surviving batch fact OR any ``existing_memories`` entry with an
        embedding exceeds ``threshold``.

    The first fact to appear wins — matches ``apply_mmr`` semantics
    and is deterministic for a given input order.

    ``judge_active=True`` (the same-fact judge decides close matches in the
    write gate) turns this pass into a no-op: no comparison, nothing dropped.
    """
    if not facts:
        return []

    # Same-fact judge on: no comparison in this pass. The write gate in
    # ``agent.lifecycle`` judges every close match, in-batch pairs included.
    # A first-wins cosine drop here would lose "my dog Rex is a beagle" to an
    # earlier "I have a dog" before any judge call. Judge off (or no LLM): the
    # gate runs the rules, and this pass stays as it was.
    if judge_active:
        return list(facts)

    # Filter existing_memories to those that carry usable embeddings. Pinned
    # memories are left out: the prompt asks the LLM to ADD new information
    # about a pinned fact (pins are read-only), and a cosine match cannot tell
    # a restatement from a changed value. Exact copies of a pin are still
    # caught by the store-time gate in ``agent.lifecycle``.
    ex_with_emb = [
        m for m in (existing_memories or [])
        if isinstance(m, dict) and m.get("embedding") and len(m["embedding"]) > 0
        and not m.get("pinned")
    ]

    survivors: List[ExtractedFact] = []
    for fact in facts:
        # Pass-through for action types that bypass dedup.
        if fact.action in ("UPDATE", "DELETE", "NOOP"):
            survivors.append(fact)
            continue

        # Compute embedding lazily if not attached yet.
        embedding = fact._embedding
        if embedding is None:
            try:
                from totalreclaw.embedding import get_embedding
                embedding = get_embedding(fact.text)
                fact._embedding = embedding
            except Exception as e:
                logger.debug(
                    "deduplicate_facts_by_embedding: embedding failed: %s",
                    type(e).__name__,
                )
                # No embedding → can't dedup → keep the fact.
                survivors.append(fact)
                continue

        if not embedding:
            survivors.append(fact)
            continue

        # Check against existing vault entries.
        is_dup = False
        for mem in ex_with_emb:
            sim = _cosine_similarity(embedding, mem["embedding"])
            if sim >= threshold:
                logger.info(
                    "deduplicate_facts_by_embedding: fact dropped (sim=%.3f to existing %s)",
                    sim, mem.get("id", "?"),
                )
                is_dup = True
                break
        if is_dup:
            continue

        # Check against earlier surviving batch facts.
        for earlier in survivors:
            if earlier._embedding is None:
                continue
            sim = _cosine_similarity(embedding, earlier._embedding)
            if sim >= threshold:
                logger.info(
                    "deduplicate_facts_by_embedding: fact dropped (sim=%.3f to an earlier one in the batch)",
                    sim,
                )
                is_dup = True
                break
        if is_dup:
            continue

        survivors.append(fact)

    return survivors


# ---------------------------------------------------------------------------
# Bug #9 — product-meta request filter (v2.0.2)
# ---------------------------------------------------------------------------

#: Hard-product markers: if the extracted fact text mentions setting up or
#: installing THE PRODUCT or one of its components, it's a meta-request and
#: should not persist as a "user preference". These are case-insensitive.
_PRODUCT_META_NAME_PATTERNS = (
    r"\btotalreclaw\b",
    r"\btotal reclaw\b",
    r"\btotal-reclaw\b",
    r"\bhermes\s+plugin\b",
    r"\bmemory\s+plugin\b",
    r"\bmcp\s+memory\b",
    r"\bopenclaw\b",
)

#: Setup-action phrases combined with meta/plugin/memory context.
_PRODUCT_META_ACTION_PATTERNS = (
    r"\bset(\s+)?up\b.*\b(memory|vault|plugin|totalreclaw|product)\b",
    r"\b(install|configure)\b.*\b(memory|vault|plugin|totalreclaw)\b",
    r"\b(the\s+)?(memory|vault)\s+plugin\b",
    r"\bi\s+want\s+(encrypted\s+)?memory\s+across\s+my\s+(ai|agents|tools)\b",
)


def is_product_meta_request(text: str) -> bool:
    """Return True if ``text`` is about setting up / asking for the product.

    Used to filter spurious extractions where a setup prompt (e.g.
    "I want encrypted memory across my AI tools") lands in the vault as
    a "user preference". Matches the QA-reported phrase exactly while
    letting genuine preferences ("I like encrypted tools",
    "I prefer Signal because it's encrypted") pass through.

    Heuristic:
      1. Any mention of the product by name → meta.
      2. Setup verbs ("set up", "install", "configure") combined with
         "memory" / "vault" / "plugin" / "agent" targets → meta.
      3. The specific QA-reported "I want (encrypted) memory across my
         AI tools" idiom → meta.
    """
    if not isinstance(text, str) or not text:
        return False
    lower = text.lower().strip()

    for pat in _PRODUCT_META_NAME_PATTERNS:
        if re.search(pat, lower):
            return True

    for pat in _PRODUCT_META_ACTION_PATTERNS:
        if re.search(pat, lower, flags=re.IGNORECASE):
            return True

    return False


def _filter_product_meta_facts(facts: List[ExtractedFact]) -> List[ExtractedFact]:
    """Drop facts whose text reads as a product-meta / setup request.

    Bug #9 (v2.0.2). Runs as a final pass before the extracted facts are
    returned. Meta-requests are logged at INFO so operators can verify
    the filter isn't being over-aggressive.
    """
    kept: List[ExtractedFact] = []
    for f in facts:
        if is_product_meta_request(f.text):
            logger.info(
                "_filter_product_meta_facts: dropping a meta-request fact (type=%s)",
                f.type,
            )
            continue
        kept.append(f)
    return kept


#: Instructions ABOUT the vault's own surfacing / pin behaviour. These are
#: meta-directives to the memory system ("surface it every time", "pin this",
#: "keep it at the top"), not durable user facts. Extraction occasionally
#: mis-classifies such an imperative as a `[preference]` and stores an
#: orphaned fragment ("it surfaced every time") — Finding #6, issue #471.
#:
#: DELIBERATELY narrow. The v1 taxonomy has a legitimate ``directive`` type
#: (e.g. "always call me by my first name"), so this must NOT catch general
#: imperatives — only self-referential recall/surfacing/pin behaviour. The
#: anchor verbs ``surface`` and ``pin`` are the memory-behaviour vocabulary;
#: generic verbs ("show", "remind") are excluded to keep false positives near
#: zero ("I show up on time every day" is a genuine self-description).
_MEMORY_SURFACING_META_PATTERNS = (
    # "(I want it) surfaced every time" / "surface it each time" / "always surface"
    r"\bsurfac(?:e|ed|es|ing)\b.*\b(?:every\s+time|each\s+time|always|whenever|again)\b",
    r"\b(?:every\s+time|each\s+time|always|whenever)\b.*\bsurfac(?:e|ed|es|ing)\b",
    # pin / keep-at-top surfacing directives about a memory item
    r"\bpin(?:ned|ning)?\s+(?:it|this|that|these|those)\b",
    r"\bkeep\b.*\b(?:surfac|pinned|at\s+the\s+top|top\s+of|always\s+visible)\b",
    # explicit "surface it every time" imperative to the memory system
    r"\bsurface\s+(?:it|this|that|them)\s+(?:every\s+time|each\s+time|always)\b",
)


def is_memory_surfacing_instruction(text: str) -> bool:
    """Return True if ``text`` is a meta-instruction about the vault's own
    surfacing / pin behaviour rather than a durable user fact.

    Finding #6 (issue #471): a pin request ("I want it surfaced every time")
    was mis-extracted and stored as an orphaned ``[preference]`` fragment
    ("it surfaced every time"). Such utterances instruct the *memory system*
    how to present items; they are not preferences/claims worth storing.

    High precision by design — anchored on the memory-behaviour verbs
    ``surface`` / ``pin`` so genuine directives and self-descriptions
    ("always call me by my first name", "I show up on time every day")
    flow through untouched. Companion to :func:`is_product_meta_request`.
    """
    if not isinstance(text, str) or not text:
        return False
    lower = text.lower().strip()
    for pat in _MEMORY_SURFACING_META_PATTERNS:
        if re.search(pat, lower, flags=re.IGNORECASE):
            return True
    return False


def _filter_instruction_fragment_facts(
    facts: List[ExtractedFact],
) -> List[ExtractedFact]:
    """Drop facts that read as vault-surfacing / pin meta-instructions.

    Finding #6 (issue #471). Runs as a final pass alongside the Bug #9
    product-meta filter. Dropped facts are logged at INFO so operators can
    confirm the filter is not over-aggressive.
    """
    kept: List[ExtractedFact] = []
    for f in facts:
        if is_memory_surfacing_instruction(f.text):
            logger.info(
                "_filter_instruction_fragment_facts: dropping a surfacing-instruction "
                "fact (type=%s)",
                f.type,
            )
            continue
        kept.append(f)
    return kept


#: A memory must read as a sentence about someone. The extractor occasionally
#: returns a bare clause lifted from a user turn instead: "these days?"
#: (#620), "to restore it, not create a new one" (#662), "it surfaced every
#: time" (#471). The rule below is deliberately narrow: a question, or text
#: that starts lower-case and has no capital letter and no "user" anywhere.
#: That keeps subject-less but real facts ("Enjoys speedcubing"), names and
#: brands ("iPhone 15 owner", "maria's dog is Rex"), lower-case tool names in
#: a sentence about the user ("zsh is the user's shell") and non-Latin
#: scripts. On the small-model testbed (about 38,000 stored facts across
#: synthetic, WildChat and real chat) it matches 9 facts, 1 judged
#: worth keeping, none matching a gold fact.
_FRAGMENT_LOWER_START = re.compile(r"^[a-z\u00df-\u00ff]")
_FRAGMENT_USER_WORD = re.compile(r"\buser\b", re.IGNORECASE)
_FRAGMENT_QUOTES = "\"'\u201c\u201d\u2018\u2019"


def is_sentence_fragment(text: str) -> bool:
    """Return True if ``text`` is a bare clause or question, not a fact.

    Issues #620 and #662: a question ("these days?") and a subject-less
    clause ("to restore it, not create a new one") were stored as user
    facts. See the comment above for why the rule is this narrow.
    """
    if not isinstance(text, str):
        return True
    t = text.strip().strip(_FRAGMENT_QUOTES).strip()
    if not t:
        return True
    if t.endswith("?"):
        return True
    return (
        bool(_FRAGMENT_LOWER_START.match(t))
        and not any(c.isupper() for c in t)
        and not _FRAGMENT_USER_WORD.search(t)
    )


def _filter_sentence_fragment_facts(facts: List[ExtractedFact]) -> List[ExtractedFact]:
    """Drop facts that are bare clauses or questions (#620, #662).

    DELETE actions pass through: their text identifies an existing memory,
    it is not stored. Dropped facts are logged at INFO.
    """
    kept: List[ExtractedFact] = []
    for f in facts:
        if f.action != "DELETE" and is_sentence_fragment(f.text):
            logger.info(
                "_filter_sentence_fragment_facts: dropping a fragment fact (%d chars)",
                len(f.text or ""),
            )
            continue
        kept.append(f)
    return kept


# ---------------------------------------------------------------------------
# Dedup context (PRD-04 DEP-3) — the "Existing memories" prompt block
# ---------------------------------------------------------------------------

#: Messages the turn-mode extraction window keeps (matches the TS extractor).
#: ``agent.lifecycle`` slices the same window for the topical dedup fetch.
TURN_MODE_WINDOW_MESSAGES = 6

#: Cap for callers that pass ``existing_memories`` without a prebuilt
#: ``dedup_context`` (the pre-DEP-3 behaviour: first 50, in the given order).
LEGACY_EXISTING_MEMORIES_CAP = 50

#: Mirrors core ``dedup_context`` constants; used only by the fallback below.
DEDUP_CONTEXT_HEADER = (
    "Existing memories (use these for dedup — classify as "
    "UPDATE/DELETE/NOOP if they conflict or overlap):"
)
DEDUP_CONTEXT_PINNED_TAG = "[pinned, read-only]"
DEDUP_CONTEXT_PINNED_NOTE = (
    "Memories marked [pinned, read-only] were pinned by the user. Never UPDATE "
    "or DELETE them: if a new fact only restates one, use NOOP; if it adds or "
    "changes information, ADD it as a new fact."
)
_LINE_BREAKS_RE = re.compile("[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]")
_RUST_WHITESPACE = (
    "\t\n\x0b\x0c\r \x85\xa0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000"
)


def _dedup_items(memories: Optional[list]) -> list[dict]:
    items = []
    for m in memories or []:
        if isinstance(m, dict):
            items.append({"id": str(m.get("id") or ""), "text": str(m.get("text") or "")})
    return items


def _single_line(value: str) -> str:
    pieces = [p.strip(_RUST_WHITESPACE) for p in _LINE_BREAKS_RE.split(value)]
    return " ".join(p for p in pieces if p)


def _py_build_dedup_context(topical, pinned, recent, cap: int) -> str:
    """Pure-Python port of core ``build_dedup_context`` for installed cores
    that predate it. Checked against the same parity fixture."""
    if cap <= 0:
        return ""
    seen: set = set()
    lines: list[str] = []
    pinned_lines = 0
    tagged = [(i, True) for i in pinned] + [(i, False) for i in topical] + [(i, False) for i in recent]
    for item, is_pinned in tagged:
        item_id = _single_line(item.get("id", ""))
        text = _single_line(item.get("text", ""))
        if not item_id or not text or item_id in seen:
            continue
        seen.add(item_id)
        if is_pinned:
            pinned_lines += 1
            lines.append(f"[ID: {item_id}] {DEDUP_CONTEXT_PINNED_TAG} {text}")
        else:
            lines.append(f"[ID: {item_id}] {text}")
        if len(lines) >= cap:
            break
    if not lines:
        return ""
    out = DEDUP_CONTEXT_HEADER + "\n" + "\n".join(lines)
    if pinned_lines:
        out += "\n" + DEDUP_CONTEXT_PINNED_NOTE
    return out


def build_dedup_context_block(
    topical: Optional[list],
    pinned: Optional[list],
    recent: Optional[list],
    cap: int,
) -> str:
    """Render the extraction prompt's "Existing memories" block.

    Core ``build_dedup_context`` (PRD-04 DEP-3) when the installed wheel has
    it, else the identical Python port: pinned first (tagged read-only, with
    a closing note), then topical, then recent; dedupe by fact id; at most
    ``cap`` lines; ``""`` when nothing survives.
    """
    t, p, r = _dedup_items(topical), _dedup_items(pinned), _dedup_items(recent)
    core_fn = getattr(totalreclaw_core, "build_dedup_context", None)
    if core_fn is not None:
        return core_fn(json.dumps(t), json.dumps(p), json.dumps(r), cap)
    return _py_build_dedup_context(t, p, r, cap)


def _memories_prompt_suffix(
    existing_memories: Optional[list[dict]],
    dedup_context: Optional[str],
) -> str:
    """Text appended to the extraction user prompt after the conversation.

    A caller-built ``dedup_context`` wins (``""`` included: "the vault
    returned nothing"). ``None`` keeps the pre-DEP-3 behaviour: the first
    ``LEGACY_EXISTING_MEMORIES_CAP`` ``existing_memories`` in the given order.
    """
    if dedup_context is None:
        dedup_context = build_dedup_context_block(
            existing_memories or [], [], [], LEGACY_EXISTING_MEMORIES_CAP
        )
    return f"\n\n{dedup_context}" if dedup_context else ""


# ---------------------------------------------------------------------------
# Main extraction entry points
# ---------------------------------------------------------------------------


async def extract_facts_llm(
    messages: list[dict],
    mode: str = "turn",  # "turn" or "full"
    existing_memories: Optional[list[dict]] = None,
    llm_config: Optional[LLMConfig] = None,
    *,
    dedup_context: Optional[str] = None,
    outcome: Optional[dict] = None,
    judge_active: bool = False,
    said_at: Optional[str] = None,
) -> list[ExtractedFact]:
    """Extract facts using the v1 G-pipeline. Returns [] if no LLM available.

    ``[]`` is ambiguous (no LLM vs. the LLM correctly found nothing new), so
    callers that must tell them apart pass ``outcome``: a dict that gets
    ``outcome["llm"]`` set to ``"unavailable"`` (no LLM config), ``"outage"``
    (the LLM stayed rate-limited or down through its whole retry budget, e.g.
    z.ai 1302, 429, 5xx, timeouts; the caller should keep the window),
    ``"truncated"`` (the reply was cut off at a token limit; keep this window,
    other windows can still be tried), ``"error"`` (the call raised anything else, e.g. a deterministic HTTP
    400), ``"empty"`` (every candidate answered empty), ``"ok"``
    (a response arrived, whatever it parsed to) or ``"skipped"`` (nothing to
    process).

    Pipeline: single merged-topic LLM call → ``apply_provenance_filter_lax``
    → ``comparative_rescore_v1`` (forces re-rank when >= 5 facts) →
    ``default_volatility`` fallback → lexical importance bumps →
    product-meta filter (Bug #9) → in-batch embedding dedup (Bug #8).

    Parameters
    ----------
    messages : list[dict]
        Conversation turns (role + content).
    mode : {"turn", "full"}
        Only affects the user-prompt framing (turn vs full-session).
    existing_memories : list[dict], optional
        Used for LLM-side dedup context AND by the new cosine dedup pass
        (Bug #8). Entries need ``id``, ``text``, and ``embedding``.
    dedup_context : str, optional
        Prebuilt "Existing memories" block (``build_dedup_context_block``,
        PRD-04 DEP-3). When given (``""`` included) it replaces the block
        built from ``existing_memories``, which still feeds the cosine pass.
    llm_config : LLMConfig, optional
        Pre-resolved LLM config (e.g. from Hermes). Falls back to env-var
        detection via :func:`detect_llm_config` when not provided.
    outcome : dict, optional
        Out-parameter, see above.
    judge_active : bool
        True when the caller's write gate judges close matches with the
        same-fact judge. The cosine dedup pass then compares nothing.
    said_at : str, optional
        ISO 8601 time the messages were said (now when not given). The LLM
        works out calendar dates from it (``conversation_date_note``).
    """
    def _set(state: str) -> None:
        if isinstance(outcome, dict):
            outcome["llm"] = state

    def _refused() -> None:
        if isinstance(outcome, dict):
            outcome["refused"] = True

    chat_config = llm_config or detect_llm_config()
    if not chat_config:
        # Bug #5: loud, actionable warning — no more silent extraction disable.
        logger.warning(
            "TotalReclaw extraction disabled: no LLM config resolved. "
            "Hermes users should configure ~/.hermes/config.yaml + ~/.hermes/.env; "
            "other agents can set OPENAI_MODEL + OPENAI_API_KEY (or an equivalent "
            "provider pair). See docs/guides/env-vars-reference.md."
        )
        _set("unavailable")
        return []

    if not messages:
        logger.info("extract_facts_llm: no messages to process")
        _set("skipped")
        return []

    # 'turn' mode trims to the last TURN_MODE_WINDOW_MESSAGES (6) messages
    # (matches TS extractFacts; agent.lifecycle uses the same window for the
    # topical dedup fetch).
    relevant = messages[-TURN_MODE_WINDOW_MESSAGES:] if mode == "turn" else messages
    conversation_text = _truncate_messages(relevant)
    if len(conversation_text) < 20:
        logger.info(
            "extract_facts_llm: conversation too short (%d chars < 20, messages=%d, mode=%s)",
            len(conversation_text),
            len(messages),
            mode,
        )
        _set("skipped")
        return []

    memories_ctx = _memories_prompt_suffix(existing_memories, dedup_context)
    dated_text = conversation_date_note(said_at) + conversation_text

    user_prompt = (
        f"Extract important facts from these recent conversation turns:\n\n{dated_text}{memories_ctx}"
        if mode == "turn"
        else f"Extract ALL valuable long-term memories from this conversation before it is lost:\n\n{dated_text}{memories_ctx}"
    )

    # Same-provider cheap-model selection (rc.24 F2, Pedro 2026-04-26) with
    # runtime fallback (2.5.3rc4): try the extraction candidates in order
    # (e.g. glm-5.3-flash -> glm-4.5-flash on the z.ai Coding plan), ending
    # with the user's chat model. Same key, same endpoint; only the model
    # changes. An empty answer moves to the next candidate for this turn,
    # which also covers the #376 "cheap model returned empty" recovery.
    # ``chat_completion`` is passed from this module so tests can patch it.
    try:
        response, config = await complete_with_extraction_fallback(
            chat_config, EXTRACTION_SYSTEM_PROMPT, user_prompt,
            completion=chat_completion,
        )
    except LLMTruncatedError as e:
        # A failed call too, so the window is kept, but the LLM is up: the
        # caller goes on with its other windows (#917).
        logger.warning("extract_facts_llm: chat_completion threw: %s", e)
        _set("truncated")
        return []
    except LLMUpstreamOutageError as e:
        logger.warning("extract_facts_llm: chat_completion threw: %s", e)
        _set("outage")
        return []
    except Exception as e:
        logger.warning("extract_facts_llm: chat_completion threw: %s", e)
        _set("error")
        if refused_the_text(e):
            _refused()
        return []

    if not response:
        # F2 (rc.24) — WARNING, not INFO. An empty extraction response is
        # a CORRECTNESS bug, not a routine event: the LLM accepted the call
        # without raising, but content was empty. ``chat_completion``
        # already logs the underlying request shape (finish_reason, usage,
        # response_format) at WARN; this line tells the operator WHERE the
        # empty bubbled up so they can correlate the two. Reaching here
        # means every extraction candidate, including the chat model, came
        # back empty.
        logger.warning(
            "extract_facts_llm: chat_completion returned None/empty for every "
            "extraction model, ending with the chat model (%r) on %s — auto-extraction is a NO-OP for "
            "this turn. ACTION: ask the agent to pick a model that answers on "
            "this endpoint (totalreclaw_set_extraction_model; for z.ai a "
            "known-good value is 'glm-4.5-flash'), or have the operator set "
            "TOTALRECLAW_EXTRACTION_MODEL. See the preceding 'LLM returned "
            "empty content' log for the response shape (finish_reason / usage).",
            chat_config.model,
            _shown_url(config.base_url),
        )
        _set("empty")
        _refused()
        return []

    _set("ok")
    logger.info(
        "extract_facts_llm: LLM returned %d chars; parsing merged response",
        len(response),
    )
    topics, raw_facts = parse_merged_response_v1(response)
    if topics:
        logger.info("extract_facts_llm: %d topics", len(topics))

    # Provenance filter (tag-don't-drop).
    facts = apply_provenance_filter_lax(raw_facts, conversation_text)

    # Comparative rescore — forces re-rank when >= 5 facts.
    facts = await comparative_rescore_v1(facts, conversation_text, llm_config=config)

    # Defensive: ensure every fact has a volatility.
    for f in facts:
        if f.volatility is None:
            f.volatility = default_volatility(f)

    # Lexical importance bumps.
    for f in facts:
        bump = compute_lexical_importance_bump(f.text, conversation_text)
        if bump > 0:
            old = f.importance
            effective = min(bump, 1) if f.importance >= 8 else bump
            f.importance = min(10, f.importance + effective)
            logger.info(
                "extract_facts_llm: lexical bump +%d (%d -> %d)",
                bump, old, f.importance,
            )

    # Bug #9: drop product-meta / setup requests before they hit the vault.
    facts = _filter_product_meta_facts(facts)

    # Finding #6 (#471): drop vault-surfacing / pin meta-instructions that get
    # mis-extracted as orphaned preference fragments.
    facts = _filter_instruction_fragment_facts(facts)

    # #620 / #662: drop bare clauses and questions stored as facts.
    facts = _filter_sentence_fragment_facts(facts)

    # Bug #8: collapse near-identical facts within the batch, and against
    # existing vault entries with embeddings. Runs last so importance
    # bumps are already applied (the surviving fact wins with its final
    # importance). Falls through gracefully when ``existing_memories`` is
    # empty or facts have no computable embeddings.
    facts = deduplicate_facts_by_embedding(
        facts, existing_memories or [], threshold=STORE_DEDUP_THRESHOLD,
        judge_active=judge_active,
    )

    return facts


async def extract_facts_compaction(
    messages: list[dict],
    existing_memories: Optional[list[dict]] = None,
    llm_config: Optional[LLMConfig] = None,
    *,
    dedup_context: Optional[str] = None,
    said_at: Optional[str] = None,
) -> list[ExtractedFact]:
    """Compaction-aware extraction (importance floor 5, not 6).

    Uses :data:`COMPACTION_SYSTEM_PROMPT` and always processes the full
    conversation. Mirrors ``extractFactsForCompaction`` in the TS plugin.
    ``said_at`` as in :func:`extract_facts_llm`.
    """
    chat_config = llm_config or detect_llm_config()
    if not chat_config:
        # Bug #5: loud, actionable warning — no more silent extraction disable.
        logger.warning(
            "TotalReclaw compaction extraction disabled: no LLM config resolved. "
            "Hermes users should configure ~/.hermes/config.yaml + ~/.hermes/.env; "
            "other agents can set OPENAI_MODEL + OPENAI_API_KEY (or equivalent). "
            "See docs/guides/env-vars-reference.md."
        )
        return []

    conversation_text = _truncate_messages(messages)
    if len(conversation_text) < 20:
        logger.info(
            "extract_facts_compaction: conversation too short (%d chars < 20, messages=%d)",
            len(conversation_text),
            len(messages),
        )
        return []

    memories_ctx = _memories_prompt_suffix(existing_memories, dedup_context)

    user_prompt = (
        f"Extract ALL valuable long-term memories from this conversation before it is compacted and lost:\n\n"
        f"{conversation_date_note(said_at)}{conversation_text}{memories_ctx}"
    )

    # Same candidate walk as ``extract_facts_llm`` (compaction is the same
    # kind of structured-output call).
    try:
        response, config = await complete_with_extraction_fallback(
            chat_config, COMPACTION_SYSTEM_PROMPT, user_prompt,
            completion=chat_completion,
        )
    except Exception as e:
        logger.warning("extract_facts_compaction: chat_completion threw: %s", e)
        return []

    if not response:
        # F2 (rc.24) — WARNING for the same reason as ``extract_facts_llm``
        # above. Compaction is the LAST chance to capture facts before the
        # conversation is collapsed; a silent empty response here is a hard
        # data-loss event.
        logger.warning(
            "extract_facts_compaction: chat_completion returned None/empty for "
            "every extraction model, ending with the chat model (%r) on %s — compaction extraction is "
            "a NO-OP for this conversation (hard data-loss: this is the last "
            "chance to capture facts before the context is collapsed). "
            "ACTION: ask the agent to pick a model that answers on this "
            "endpoint (totalreclaw_set_extraction_model; for z.ai a known-good "
            "value is 'glm-4.5-flash'), or have the operator set "
            "TOTALRECLAW_EXTRACTION_MODEL. See the preceding 'LLM returned "
            "empty content' log for the response shape.",
            chat_config.model,
            _shown_url(config.base_url),
        )
        return []

    logger.info(
        "extract_facts_compaction: LLM returned %d chars; parsing merged response",
        len(response),
    )
    facts = parse_facts_response_for_compaction(response)

    # Provenance filter — same tag-don't-drop, importance floor 5 baked in.
    facts = apply_provenance_filter_lax(facts, conversation_text)

    # Comparative rescore (same trigger as regular extraction).
    facts = await comparative_rescore_v1(facts, conversation_text, llm_config=config)

    # Defensive: ensure every fact has a volatility.
    for f in facts:
        if f.volatility is None:
            f.volatility = default_volatility(f)

    # Lexical importance bumps.
    for f in facts:
        bump = compute_lexical_importance_bump(f.text, conversation_text)
        if bump > 0:
            old = f.importance
            effective = min(bump, 1) if f.importance >= 8 else bump
            f.importance = min(10, f.importance + effective)
            logger.info(
                "extract_facts_compaction: lexical bump +%d (%d -> %d)",
                bump, old, f.importance,
            )

    # Bug #9: filter product-meta requests.
    facts = _filter_product_meta_facts(facts)

    # Finding #6 (#471): filter vault-surfacing / pin meta-instructions.
    facts = _filter_instruction_fragment_facts(facts)

    # #620 / #662: drop bare clauses and questions stored as facts.
    facts = _filter_sentence_fragment_facts(facts)

    # Bug #8: in-batch + cross-existing cosine dedup.
    facts = deduplicate_facts_by_embedding(
        facts, existing_memories or [], threshold=STORE_DEDUP_THRESHOLD,
    )

    return facts


# ---------------------------------------------------------------------------
# Heuristic fallback (no LLM required)
# ---------------------------------------------------------------------------


def extract_facts_heuristic(messages: list[dict], max_facts: int) -> list[ExtractedFact]:
    """Simple heuristic extraction (no LLM needed).

    Used only when no LLM is configured (see :func:`heuristic_fallback_facts`,
    which adds the post-filters and dedup). Emits v1-shaped facts with
    ``source="user"`` (patterns all match on the user's own turns) and a
    best-guess v1 type.
    """
    facts: list[ExtractedFact] = []
    # (pattern, v1 type, importance, template), tried in this order. The
    # pattern's LAST group is the capture: it stops at the first sentence end
    # and before a following " and I " clause. Patterns are ASCII-only so
    # Unicode case variants (e.g. a dotted capital I) never match, and no
    # template is looked up by matched text. When two patterns match
    # overlapping spans of a message, only the first (pattern order) is kept.
    # First-person lead-ins ("I ...") must start a clause: start of text, after
    # . ! ? or a newline, after , ; : plus whitespace, or after "and ". This
    # keeps relative clauses ("The tool I use daily ...") from matching.
    lead = r"(?:^|(?<=[.!?\n])[ \t]*|(?<=[,;:])\s+|\band\s+)"
    cap = r"((?:(?!\s+and\s+I\b)[^.!?\n])+)"

    def _verb(m: "re.Match[str]") -> str:
        return f"User {m.group(1).lower()}s {m.group(2).strip()}"

    def _fixed(prefix: str) -> Any:
        return lambda m: f"{prefix} {m.group(1).strip()}"

    patterns: list[tuple[str, str, int, Any]] = [
        (lead + r"I\s+(prefer|like|want|need|use|enjoy|love|hate)\s+" + cap,
         "preference", 7, _verb),
        (r"\bmy name is\s+" + cap, "claim", 8, _fixed("User's name is")),
        (lead + r"I'm called\s+" + cap, "claim", 8, _fixed("User's name is")),
        (r"\b(?:remember|don't forget|keep in mind)\s+(?:that\s+)?" + cap, "claim", 7,
         _fixed("User wants to remember:")),
        (lead + r"I chose\s+" + cap, "claim", 7, _fixed("User chose")),
        (lead + r"I decided\s+" + cap, "claim", 7, _fixed("User decided")),
        (lead + r"I work\s+" + cap, "claim", 7, _fixed("User works")),
        (lead + r"I'm a\s+" + cap, "claim", 7, _fixed("User is a")),
        (r"\bmy job\s+" + cap, "claim", 7, _fixed("User's job")),
        (r"\bmy role\s+" + cap, "claim", 7, _fixed("User's role")),
    ]
    flags = re.IGNORECASE | re.ASCII
    for msg in messages:
        if msg.get("role") != "user":
            continue
        content = msg.get("content", "")
        claimed: list[tuple[int, int]] = []
        for pattern, fact_type, importance, template in patterns:
            for match in re.finditer(pattern, content, flags):
                span = match.span()
                if any(span[0] < e and s_ < span[1] for s_, e in claimed):
                    continue
                capture = match.group(match.lastindex).strip()
                if len(capture) > 10 and len(facts) < max_facts:
                    claimed.append(span)
                    facts.append(
                        ExtractedFact(
                            text=template(match)[:512],
                            type=fact_type,
                            importance=importance,
                            action="ADD",
                            source="user",
                            scope="unspecified",
                            volatility="updatable",
                        )
                    )
    return facts


def heuristic_fallback_facts(
    messages: list[dict],
    max_facts: int,
    existing_memories: Optional[list[dict]] = None,
) -> list[ExtractedFact]:
    """Pattern extractor plus the same guards the LLM path applies.

    Runs only when no LLM is configured. Its output goes through the
    product-meta, instruction-fragment and sentence-fragment filters and the
    embedding dedup (in-batch and against ``existing_memories``).
    """
    facts = extract_facts_heuristic(messages, max_facts)
    facts = _filter_product_meta_facts(facts)
    facts = _filter_instruction_fragment_facts(facts)
    facts = _filter_sentence_fragment_facts(facts)
    return deduplicate_facts_by_embedding(
        facts, existing_memories or [], threshold=STORE_DEDUP_THRESHOLD,
    )


# ---------------------------------------------------------------------------
# Back-compat shims — renamed parsers. Prefer the new names in new code.
# ---------------------------------------------------------------------------


def _parse_response(response: str) -> list[ExtractedFact]:
    """Deprecated: use :func:`parse_facts_response` instead."""
    return parse_facts_response(response)


def _parse_response_compaction(response: str) -> list[ExtractedFact]:
    """Deprecated: use :func:`parse_facts_response_for_compaction`."""
    return parse_facts_response_for_compaction(response)
