"""
TotalReclaw — Knowledge Graph helpers for the write + read path.

Mirrors ``skill/plugin/claims-helper.ts`` function-for-function in Python so
that client-produced claim blobs are byte-equivalent across TypeScript and
Python. All canonicalization is delegated to ``totalreclaw_core``; this module
only handles category mapping, entity trapdoor hashing, and helpers for
reading already-decrypted blobs.

As of ``totalreclaw`` 2.0.0 / ``@totalreclaw/core`` 2.0.0:

* Memory Taxonomy v1 is the DEFAULT and ONLY write path — no env-var toggles.
  Extraction emits v1 JSON blobs (long-form fields + ``schema_version: "1.0"``).
* The legacy ``TOTALRECLAW_CLAIM_FORMAT=legacy`` fallback has been removed —
  ``build_canonical_claim`` always forwards to :func:`build_canonical_claim_v1`.
* The legacy v0 short-key ``{t, c, cf, i, sa, ea}`` claim format is read-only:
  :func:`read_claim_from_blob` still decodes it transparently for pre-v1
  vault entries, but no Python caller produces it.

The outer protobuf wrapper's ``version`` field MUST be set to
:data:`PROTOBUF_VERSION_V4` (``4``) when storing a v1 payload — see
``operations.py::store_fact``.
"""
from __future__ import annotations

import json
import math
import os
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence

import totalreclaw_core as _core

from .subgraph_time import parse_subgraph_timestamp

from .memory_types import (
    LEGACY_V0_MEMORY_TYPES,
    V0_TO_V1_TYPE,
    VALID_MEMORY_SCOPES,
    VALID_MEMORY_SOURCES,
    VALID_MEMORY_TYPES,
    VALID_MEMORY_VOLATILITIES,
    is_valid_memory_type,
    normalize_to_v1_type,
)
from .protobuf import DEFAULT_PROTOBUF_VERSION  # noqa: F401  re-exported below


# ---------------------------------------------------------------------------
# Version + schema markers
# ---------------------------------------------------------------------------

#: Memory Taxonomy v1 schema-version string (matches plugin's V1_SCHEMA_VERSION).
V1_SCHEMA_VERSION: str = "1.0"

#: Outer protobuf wrapper version tags.
#:
#: * ``DEFAULT_PROTOBUF_VERSION`` (3) — legacy callers; inner blob is the
#:   pre-v1 short-key binary envelope. Owned by :mod:`totalreclaw.protobuf`
#:   and re-exported here (imported above) so both modules agree on the value.
#: * ``PROTOBUF_VERSION_V4`` (4) — Memory Taxonomy v1; inner blob is a JSON
#:   payload with ``schema_version: "1.0"``.
PROTOBUF_VERSION_V4: int = 4


def _js_round(x: float) -> int:
    """JavaScript-compatible ``Math.round``: half-to-positive-infinity.

    Python's built-in ``round`` uses banker's rounding (half-to-even), which
    diverges from JavaScript for .5 cases — notably ``0.85 * 10 == 8.5`` which
    Python rounds to 8 but JS rounds to 9. Plugin parity requires matching JS.
    """
    return math.floor(x + 0.5)


# ---------------------------------------------------------------------------
# Category mapping (type → compact Claim category short key for display)
# ---------------------------------------------------------------------------

#: Legacy v0 type → compact category short key. Kept for decoding pre-v1
#: vault entries whose decrypted blob still carries a v0 token string.
TYPE_TO_CATEGORY_V0: Dict[str, str] = {
    "fact": "fact",
    "preference": "pref",
    "decision": "dec",
    "episodic": "epi",
    "goal": "goal",
    "context": "ctx",
    "summary": "sum",
    "rule": "rule",
}

#: v1 type → compact category short key for recall display. Matches the
#: plugin's ``TYPE_TO_CATEGORY_V1``. ``directive`` / ``commitment`` map onto
#: the ``rule`` / ``goal`` display tags so the recall UI is consistent with
#: the pre-v1 category labels the user is used to seeing.
TYPE_TO_CATEGORY_V1: Dict[str, str] = {
    "claim": "claim",
    "preference": "pref",
    "directive": "rule",
    "commitment": "goal",
    "episode": "epi",
    "summary": "sum",
}

#: Backward-compat alias — prefer the versioned maps in new code.
TYPE_TO_CATEGORY: Dict[str, str] = {
    **TYPE_TO_CATEGORY_V0,
    **TYPE_TO_CATEGORY_V1,
}


def map_type_to_category(fact_type: str) -> str:
    """Map any memory type (v1 or legacy v0) to the compact category short key.

    v1 types take priority; unknown tokens fall through to the v0 table for
    pre-v1 vault entries; anything else returns ``"fact"``.
    """
    if fact_type in TYPE_TO_CATEGORY_V1:
        return TYPE_TO_CATEGORY_V1[fact_type]
    return TYPE_TO_CATEGORY_V0.get(fact_type, "fact")


# A stored category, short key or type name, to the v1 type a recall shows.
_RECALL_TYPES: Dict[str, str] = {
    "claim": "claim", "fact": "claim", "dec": "claim", "decision": "claim",
    "ctx": "claim", "context": "claim",
    "pref": "preference", "preference": "preference",
    "rule": "directive", "directive": "directive",
    "goal": "commitment", "commitment": "commitment",
    "epi": "episode", "episodic": "episode", "episode": "episode",
    "sum": "summary", "summary": "summary",
}


def recall_type(category: str) -> str:
    """The v1 type a recall shows, also for a memory stored before v1."""
    return _RECALL_TYPES.get(category, "claim")


# ---------------------------------------------------------------------------
# Canonical Claim builder (v1 — plugin v3.0.0 / python 2.0.0 default)
# ---------------------------------------------------------------------------


def _now_iso() -> str:
    """Current time as ``YYYY-MM-DDTHH:MM:SS.sssZ`` (same shape as the TS plugin)."""
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


#: Valid values for the v1.1 ``pin_status`` additive field. Kept here rather
#: than in ``agent/extraction`` because it is a write-path concern, not a
#: taxonomy concern — ``pin_status`` is user-controlled state, not provenance.
VALID_PIN_STATUSES: tuple[str, ...] = ("pinned", "unpinned")


#: Env var carrying the user-given name of *this agent instance* (issue #317).
#: When set, the name is persisted in the encrypted memory blob so a memory's
#: provenance can read e.g. "John (Hermes)" instead of the bare client type.
#: Resolved at store time; unset → behaves exactly as before (no ``agent_name``
#: key on the blob). This mirrors how ``X-TotalReclaw-Client`` / session_id are
#: resolved (env-first). See ``docs/guides/env-vars-reference.md``.
AGENT_NAME_ENV_VAR: str = "TOTALRECLAW_AGENT_NAME"

#: Hard cap on the persisted agent-instance name — bounds blob growth and
#: avoids a pathological name blowing past the 512-char text budget. Names
#: longer than this are truncated at store time.
AGENT_NAME_MAX_LEN: int = 64


def resolve_agent_name(explicit: Optional[str] = None) -> Optional[str]:
    """Resolve the agent-instance name for a memory write (issue #317).

    Precedence (mirrors ``X-TotalReclaw-Client`` / session_id resolution):

      1. Explicit ``explicit`` argument (an API/tool caller passed a name).
      2. ``TOTALRECLAW_AGENT_NAME`` env var.
      3. ``None`` — unset → the write behaves exactly as before (client type
         only; no ``agent_name`` key is written to the blob).

    NOTE (capture source, #317 STOP-fork): the Hermes runtime does **not**
    hand its own instance/agent name to the plugin — the ``ctx`` object passed
    to ``register()`` exposes only ``register_tool`` / ``register_hook`` and no
    agent-name attribute. Reading the host's instance name would require new
    host coupling, which is deliberately out of scope. The env var is the sole
    capture surface until a product decision is made.

    A blank / whitespace-only value resolves to ``None`` (treated as unset).
    The resolved name is stripped and truncated to :data:`AGENT_NAME_MAX_LEN`.
    """
    raw = explicit if explicit is not None else os.environ.get(AGENT_NAME_ENV_VAR)
    if raw is None:
        return None
    name = raw.strip()
    if not name:
        return None
    return name[:AGENT_NAME_MAX_LEN]


def compose_provenance_label(client: str, agent_name: Optional[str]) -> str:
    """Render a human-facing provenance label from a client type + agent name.

    ``compose_provenance_label("Hermes", "John") == "John (Hermes)"``;
    ``compose_provenance_label("Hermes", None) == "Hermes"`` (backward-compat —
    a memory with no ``agent_name`` reads exactly as today, client type only).

    Shared helper so every surface (recall output, export, SPA) renders
    provenance identically. Issue #317.
    """
    if agent_name:
        return f"{agent_name} ({client})"
    return client


def original_created_at(decrypted: str) -> Optional[str]:
    """The creation date stored in a decrypted blob, or ``None``.

    A rewrite of an existing fact (pin, unpin, retype, set_scope) keeps this
    date (#954). Covers v1 (``created_at``), v0 short-key (``ea``) and legacy
    ``{text, metadata}`` blobs.
    """
    try:
        obj = json.loads(decrypted)
    except (ValueError, TypeError):
        return None
    if not isinstance(obj, dict):
        return None
    metadata = obj.get("metadata")
    legacy = metadata.get("created_at") if isinstance(metadata, dict) else None
    for value in (obj.get("created_at"), obj.get("ea"), legacy):
        if isinstance(value, str) and value:
            return value
    return None


#: A date inside a memory before this is not believed.
_EARLIEST_SAID = datetime(2000, 1, 1, tzinfo=timezone.utc).timestamp()


def said_at(decrypted: str) -> Optional[float]:
    """The date to show for a memory, in Unix seconds: the one stored inside it,
    or ``None`` when that is missing, unreadable, before 2000 or in the future.
    The caller then shows the record's public date.

    For showing only. Query order, index-lag checks and the recent-write ledger
    stay on the record's date.
    """
    value = original_created_at(decrypted)
    if not value:
        return None
    try:
        at = datetime.fromisoformat(value.replace("Z", "+00:00"))
        seconds = (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return seconds if _EARLIEST_SAID <= seconds <= time.time() else None


def public_date(created_at: Any, now: str) -> str:
    """The public outer timestamp of a rewrite (#954).

    The old row's ``createdAt`` from the subgraph (Unix seconds), which is
    already public. Never a date from the encrypted blob, which may be older
    (a queued or imported fact). Without one: ``now``.
    """
    seconds = parse_subgraph_timestamp(created_at)
    if seconds <= 0:
        return now
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


#: Type codes of v0 short-key blobs (the ``c`` field). Same table as the MCP
#: server's ``cMap``.
V0_CATEGORY_TO_V1_TYPE: Dict[str, str] = {
    "fact": "claim",
    "claim": "claim",
    "ctx": "claim",
    "dec": "claim",
    "pref": "preference",
    "rule": "directive",
    "goal": "commitment",
    "epi": "episode",
    "sum": "summary",
}


def is_v1_rewrite_blob(obj: Any) -> bool:
    """Is this a v1 blob, for a rewrite (pin, unpin, retype, set_scope)?

    ``text`` plus a ``schema_version`` of "1.x", or none at all with a v1
    ``type``: the Rust core leaves the version out when it is "1.0".
    """
    if not isinstance(obj, dict):
        return False
    if not (isinstance(obj.get("text"), str) and isinstance(obj.get("type"), str)):
        return False
    version = obj.get("schema_version")
    if version is None:
        return obj["type"] in VALID_MEMORY_TYPES
    return isinstance(version, str) and version.startswith("1.")


def carried_identity(decrypted: str) -> Dict[str, Optional[str]]:
    """``expires_at``, ``agent_name`` and ``embedding_model_id`` of a v1 blob,
    for a rewrite (#954)."""
    try:
        obj = json.loads(decrypted)
    except (ValueError, TypeError):
        return {}
    if not is_v1_rewrite_blob(obj):
        return {}
    return {
        key: obj[key]
        for key in ("expires_at", "agent_name", "embedding_model_id")
        if isinstance(obj.get(key), str) and obj[key]
    }


def build_canonical_claim_v1(
    fact: Any,
    importance: int,
    created_at: Optional[str] = None,
    superseded_by: Optional[str] = None,
    expires_at: Optional[str] = None,
    claim_id: Optional[str] = None,
    pin_status: Optional[str] = None,
    extra_metadata: Optional[Dict[str, Any]] = None,
    agent_name: Optional[str] = None,
    env_agent_name: bool = True,
    whole_reason: bool = False,
    embedding_model_id: Optional[str] = None,
) -> str:
    """Build a v1 ``MemoryClaimV1`` JSON blob.

    Mirrors the TS plugin's ``buildCanonicalClaimV1`` function-for-function.

    The pipeline:

      1. Build the full v1 payload object (including plugin-only extras
         like ``volatility`` and ``schema_version``).
      2. Validate the core-required subset through
         :func:`totalreclaw_core.validate_memory_claim_v1` (throws on
         invalid type, source, or missing id).
      3. Re-attach plugin-only extras (``schema_version``, ``volatility``)
         to the validated canonical payload and return as a JSON string.

    The outer protobuf wrapper's ``version`` field must be set to
    :data:`PROTOBUF_VERSION_V4` (4) when storing the returned payload.

    Parameters
    ----------
    pin_status : {"pinned", "unpinned"}, optional
        The v1.1 additive ``pin_status`` field. Used exclusively on the
        pin/unpin write path — ``"pinned"`` marks the claim as
        user-pinned so auto-resolution won't supersede it; ``"unpinned"``
        marks an explicit user un-pin. ``None`` omits the field entirely
        (wire-equivalent to "unpinned" per spec §pin-semantics). Bug #8
        (Wave 2a, QA 2026-04-20).

    Raises
    ------
    ValueError
        If the fact does not have a valid v1 ``source`` set — v1 requires
        every claim to carry provenance. Also raised when ``pin_status``
        is a string outside :data:`VALID_PIN_STATUSES`.
    """
    text = _attr(fact, "text")
    fact_type = normalize_to_v1_type(_attr(fact, "type", "claim"))
    source = _attr(fact, "source")
    scope = _attr(fact, "scope", "unspecified")
    reasoning = _attr(fact, "reasoning", None)
    entities = _attr(fact, "entities", None)
    confidence_raw = _attr(fact, "confidence", 0.85)
    volatility = _attr(fact, "volatility", None)

    if not source:
        raise ValueError(
            "build_canonical_claim_v1: fact.source is required (v1 taxonomy mandates provenance)"
        )
    if source not in VALID_MEMORY_SOURCES:
        raise ValueError(f"build_canonical_claim_v1: invalid source {source!r}")

    if pin_status is not None and pin_status not in VALID_PIN_STATUSES:
        raise ValueError(
            f"build_canonical_claim_v1: invalid pin_status {pin_status!r}; "
            f"must be one of {VALID_PIN_STATUSES} or None"
        )

    resolved_id = claim_id or str(uuid.uuid4())
    resolved_created_at = created_at or _now_iso()
    resolved_importance = max(1, min(10, _js_round(float(importance))))
    resolved_confidence = 0.85 if confidence_raw is None else float(confidence_raw)
    resolved_confidence = max(0.0, min(1.0, resolved_confidence))

    # Core-canonical subset sent through validate_memory_claim_v1.
    core_payload: Dict[str, Any] = {
        "id": resolved_id,
        "text": text,
        "type": fact_type,
        "source": source,
        "created_at": resolved_created_at,
        "importance": resolved_importance,
        "confidence": resolved_confidence,
    }

    if scope and scope in VALID_MEMORY_SCOPES:
        core_payload["scope"] = scope
    if isinstance(reasoning, str) and reasoning:
        core_payload["reasoning"] = reasoning if whole_reason else reasoning[:256]
    if entities:
        ent_list: List[Dict[str, Any]] = []
        for e in list(entities)[:8]:
            name = _attr(e, "name")
            etype = _attr(e, "type")
            role = _attr(e, "role", None)
            if not (isinstance(name, str) and isinstance(etype, str)):
                continue
            entry: Dict[str, Any] = {"name": name, "type": etype}
            if role:
                entry["role"] = role
            ent_list.append(entry)
        if ent_list:
            core_payload["entities"] = ent_list
    if expires_at:
        core_payload["expires_at"] = expires_at
    if superseded_by:
        core_payload["superseded_by"] = superseded_by
    if pin_status is not None:
        # Additive v1.1 field — absence == "unpinned" on the wire,
        # so we only emit the field when the caller explicitly sets it.
        core_payload["pin_status"] = pin_status

    # Attach schema_version BEFORE validation — core's v1 struct requires it.
    core_payload["schema_version"] = V1_SCHEMA_VERSION

    validated = _core.validate_memory_claim_v1(
        json.dumps(core_payload, ensure_ascii=False, separators=(",", ":"))
    )
    canonical = json.loads(validated)
    if not isinstance(canonical, dict):
        raise RuntimeError("validate_memory_claim_v1 did not return an object")

    # Bug #8 (Wave 2a): the installed ``totalreclaw_core==2.1.0`` PyPI
    # wheel doesn't round-trip the v1.1 ``pin_status`` field through
    # ``validate_memory_claim_v1`` even though the Rust struct has it.
    # Re-attach it IMMEDIATELY after validation (before schema_version +
    # volatility). Order matters for byte-identical cross-impl parity
    # with the plugin — core 2.1.1 on npm preserves the field in this
    # position naturally, so inserting it here produces the same JSON
    # key order as the plugin's output.
    # Once core 2.1.1 (with the serde round-trip fix) lands on PyPI,
    # this reattach becomes a no-op but remains safe.
    if pin_status is not None and "pin_status" not in canonical:
        canonical["pin_status"] = pin_status

    # Re-attach plugin-only extras not round-tripped by core's validator.
    canonical["schema_version"] = V1_SCHEMA_VERSION
    if volatility and volatility in VALID_MEMORY_VOLATILITIES:
        canonical["volatility"] = volatility
    if embedding_model_id:
        canonical["embedding_model_id"] = embedding_model_id
    # Issue #317 — agent-instance provenance. ``agent_name`` is ADDITIVE
    # metadata (a different axis from the v1 ``source`` field, which stays
    # user/assistant/external/…). Carried as a top-level blob key, re-attached
    # here for the same reason as ``volatility``/``schema_version``: the core
    # validator uses a strict typed struct and strips keys it doesn't model.
    # It rides the *encrypted inner blob* (not the outer protobuf), so it
    # persists per-memory and survives decrypt on any client + the SPA, with
    # zero on-chain/subgraph schema change. The architecturally-correct long-
    # term home is a typed field on the core claim struct; this Python-only
    # re-attach is forward-compatible (a future core that models the field
    # would simply preserve it through validation). Absent → key omitted →
    # byte-identical to the pre-#317 blob (backward-compat).
    # A rewrite passes ``env_agent_name=False``: a memory without a name stays
    # without one (#954).
    resolved_agent_name = resolve_agent_name(agent_name) if env_agent_name else agent_name
    if resolved_agent_name:
        canonical["agent_name"] = resolved_agent_name
    # am-1: Crystal-shaped debrief — re-attach structured metadata dict.
    # Same pattern as schema_version/volatility: passed through unchanged
    # since the core validator doesn't know about it.
    if extra_metadata and isinstance(extra_metadata, dict):
        canonical["metadata"] = extra_metadata

    return json.dumps(canonical, ensure_ascii=False, separators=(",", ":"))


def build_canonical_claim(
    fact: Any,
    importance: int,
    source_agent: str = "",
    extracted_at: Optional[str] = None,
) -> str:
    """Construct a canonical claim JSON string from an ExtractedFact-like object.

    As of ``totalreclaw`` 2.0.0 this unconditionally emits a Memory Taxonomy
    v1 JSON blob (``schema_version == "1.0"``) — forwarded to
    :func:`build_canonical_claim_v1`. The legacy v0 short-key
    ``{t, c, cf, i, sa, ea}`` format is no longer produced on the write path.

    The outer protobuf wrapper's ``version`` field MUST be set to
    :data:`PROTOBUF_VERSION_V4` when storing the returned payload.

    ``source_agent`` is retained on the signature for legacy back-compat but
    is ignored — v1 provenance lives in ``fact.source``. When the input fact
    has no ``source`` set we supply ``"user-inferred"`` as a defensive
    default so a misconfigured extraction path does not drop the write.
    """
    # Defensive: ensure fact.source is populated before v1 validation.
    fact_source = _attr(fact, "source")
    if not fact_source:
        if isinstance(fact, dict):
            fact = dict(fact)
            fact["source"] = "user-inferred"
        else:
            # dataclass: set the attribute in place
            try:
                setattr(fact, "source", "user-inferred")
            except Exception:
                fact = {**_fact_to_dict(fact), "source": "user-inferred"}

    return build_canonical_claim_v1(
        fact,
        importance=importance,
        created_at=extracted_at,
    )


def _fact_to_dict(fact: Any) -> Dict[str, Any]:
    """Last-resort dataclass→dict conversion for the defensive source default."""
    if isinstance(fact, dict):
        return dict(fact)
    out: Dict[str, Any] = {}
    for key in (
        "text", "type", "importance", "action", "confidence", "entities",
        "source", "scope", "reasoning", "volatility",
    ):
        if hasattr(fact, key):
            out[key] = getattr(fact, key)
    return out


# ---------------------------------------------------------------------------
# Digest helpers (Stage 3b read path)
# ---------------------------------------------------------------------------

DIGEST_CATEGORY: str = "dig"
DIGEST_SOURCE_AGENT: str = "hermes-agent-digest"
DIGEST_CLAIM_CAP: int = 200


# ---------------------------------------------------------------------------
# Decrypted blob reader — handles v1 JSON, v0 short-key Claims, and legacy docs
# ---------------------------------------------------------------------------


def is_v1_blob(decrypted: str) -> bool:
    """Heuristic: does a decrypted blob look like a v1 JSON payload?

    Checks for the ``schema_version`` marker plus the long-form ``text`` and
    ``type`` fields. Returns ``False`` on any parse error.
    """
    try:
        obj = json.loads(decrypted)
    except (ValueError, TypeError):
        return False
    return (
        isinstance(obj, dict)
        and isinstance(obj.get("text"), str)
        and isinstance(obj.get("type"), str)
        and isinstance(obj.get("schema_version"), str)
        and obj["schema_version"].startswith("1.")
    )


def read_blob_unified(decrypted: str) -> Dict[str, Any]:
    """Unified decrypted blob reader with v1-first precedence.

    Tries in order:
      1. **v1 JSON** — long-form fields + ``schema_version`` "1.x".
      2. **v0 short-key Claim** — ``{t, c, cf, i, sa, ea, ...}``.
      3. **Legacy plugin doc** — ``{text, metadata: {...}}``.
      4. **Raw text fallback** — unrecognized shape returned as-is.

    Returns the same ``{text, importance, category, metadata}`` shape as the
    plugin's :func:`readClaimFromBlob`. ``metadata`` carries the v1 source
    /scope /volatility /reasoning /schema_version when available, so callers
    applying Tier 1 source-weighted reranking can read the source directly.
    """
    try:
        obj = json.loads(decrypted)
    except (ValueError, TypeError):
        return {
            "text": decrypted,
            "importance": 5,
            "category": "fact",
            "metadata": {},
        }

    if not isinstance(obj, dict):
        return {
            "text": decrypted,
            "importance": 5,
            "category": "fact",
            "metadata": {},
        }

    # 1. v1 JSON payload: long-form fields + schema_version "1.x", or none at
    # all with a v1 type (the Rust core leaves "1.0" out).
    if is_v1_rewrite_blob(obj):
        schema_version = obj.get("schema_version") or "1.0"
        imp_raw = obj.get("importance")
        if isinstance(imp_raw, (int, float)) and not isinstance(imp_raw, bool):
            importance = max(1, min(10, _js_round(float(imp_raw))))
        else:
            importance = 5
        # F5 (internal#437 follow-up): the write side stores import provenance
        # (``import_source``, ``session_id``, Crystal fields) in the blob's own
        # ``metadata`` dict via ``build_canonical_claim_v1(extra_metadata=…)``.
        # Merge it in FIRST, then let the typed/rebuilt fields win on any key
        # collision — otherwise recall/export drop import_source + session_id.
        merged_meta: Dict[str, Any] = {}
        blob_meta = obj.get("metadata")
        if isinstance(blob_meta, dict):
            merged_meta.update(blob_meta)
        merged_meta.update({
            "type": obj["type"],
            "source": obj.get("source", "user-inferred") if isinstance(obj.get("source"), str) else "user-inferred",
            "scope": obj.get("scope", "unspecified") if isinstance(obj.get("scope"), str) else "unspecified",
            "volatility": obj.get("volatility", "updatable") if isinstance(obj.get("volatility"), str) else "updatable",
            "reasoning": obj.get("reasoning") if isinstance(obj.get("reasoning"), str) else None,
            "importance": importance / 10,
            "created_at": obj.get("created_at", "") if isinstance(obj.get("created_at"), str) else "",
            "schema_version": schema_version,
        })
        # Issue #317 — surface agent-instance provenance so recall / export /
        # SPA can render "John (Hermes)". Whitelisted here because this
        # rebuilds a fresh metadata dict from named keys; an unlisted top-level
        # blob key would be silently dropped on read even though it survives on
        # the encrypted blob. The canonical location is the TOP-LEVEL blob key;
        # only set from it when present so we don't clobber a value that a
        # blob-level ``metadata`` dict (extra_metadata) may already carry.
        # Absent everywhere → key defaults to None → renders exactly as today
        # (client type only).
        top_agent_name = obj.get("agent_name")
        if isinstance(top_agent_name, str) and top_agent_name:
            merged_meta["agent_name"] = top_agent_name
        else:
            merged_meta.setdefault("agent_name", None)
        return {
            "text": obj["text"],
            "importance": importance,
            "category": map_type_to_category(obj["type"]),
            "metadata": merged_meta,
        }

    # 2. v0 canonical Claim format: compact short keys {t, c, ...}
    t_val = obj.get("t")
    c_val = obj.get("c")
    if isinstance(t_val, str) and isinstance(c_val, str):
        raw_i = obj.get("i")
        if isinstance(raw_i, (int, float)) and not isinstance(raw_i, bool):
            importance = max(1, min(10, _js_round(float(raw_i))))
        else:
            importance = 5
        return {
            "text": t_val,
            "importance": importance,
            "category": c_val,
            "metadata": {
                "type": c_val,
                "importance": importance / 10,
                "source": obj.get("sa") if isinstance(obj.get("sa"), str) else "auto-extraction",
                "created_at": obj.get("ea") if isinstance(obj.get("ea"), str) else "",
            },
        }

    # 3. Legacy plugin {text, metadata: {importance: 0-1}} format
    legacy_text = obj.get("text")
    if isinstance(legacy_text, str):
        meta = obj.get("metadata") if isinstance(obj.get("metadata"), dict) else {}
        raw_imp = meta.get("importance")
        imp_float = float(raw_imp) if isinstance(raw_imp, (int, float)) and not isinstance(raw_imp, bool) else 0.5
        importance = max(1, min(10, _js_round(imp_float * 10)))
        category = meta.get("type") if isinstance(meta.get("type"), str) else "fact"
        return {
            "text": legacy_text,
            "importance": importance,
            "category": category,
            "metadata": meta,
        }

    # 4. Unrecognized JSON object shape — fall back.
    return {
        "text": decrypted,
        "importance": 5,
        "category": "fact",
        "metadata": {},
    }


#: Back-compat alias — prefer :func:`read_blob_unified` in new code.
def read_claim_from_blob(decrypted_json: str) -> Dict[str, Any]:
    """Back-compat alias for :func:`read_blob_unified`."""
    return read_blob_unified(decrypted_json)


# Core ``EntityType`` tokens (rust/totalreclaw-core/src/claims.rs). Any other
# token makes core reject the whole claim, so refs outside this set are dropped
# before they reach ``totalreclaw_core.resolve_with_candidates`` (PRD-04 DEP-5).
CORE_ENTITY_TYPES = frozenset({"person", "project", "tool", "company", "concept", "place"})


def to_entity_refs(raw: Any) -> List[Dict[str, str]]:
    """Normalise entities to core short-key ``EntityRef`` dicts ``{"n","tp","r"?}``.

    Accepts a list of objects with ``name``/``type``/``role`` attributes
    (``ExtractedEntity``), v1 dicts (``{"name","type","role"}``) or v0 dicts
    (``{"n","tp","r"}``). Entries with an empty name or a type outside
    :data:`CORE_ENTITY_TYPES` are dropped. Non-list input returns ``[]``.
    """
    if not isinstance(raw, (list, tuple)):
        return []
    out: List[Dict[str, str]] = []
    for item in raw:
        if isinstance(item, dict):
            name = item.get("name", item.get("n"))
            etype = item.get("type", item.get("tp"))
            role = item.get("role", item.get("r"))
        else:
            name = getattr(item, "name", None)
            etype = getattr(item, "type", None)
            role = getattr(item, "role", None)
        if not isinstance(name, str) or not name.strip():
            continue
        if not isinstance(etype, str) or etype.strip().lower() not in CORE_ENTITY_TYPES:
            continue
        ref: Dict[str, str] = {"n": name.strip(), "tp": etype.strip().lower()}
        if isinstance(role, str) and role.strip():
            ref["r"] = role.strip()
        out.append(ref)
    return out


def entity_refs_from_blob(decrypted: str) -> List[Dict[str, str]]:
    """Short-key entity refs carried by a decrypted claim blob.

    v1 blobs keep them under ``entities``; v0 short-key blobs under ``e``.
    Returns ``[]`` for unparseable blobs or blobs without entities.
    """
    try:
        obj = json.loads(decrypted)
    except (ValueError, TypeError):
        return []
    if not isinstance(obj, dict):
        return []
    raw = obj.get("entities")
    if not isinstance(raw, list):
        raw = obj.get("e")
    return to_entity_refs(raw)


def is_digest_blob(decrypted: str) -> bool:
    """Does this decrypted blob look like a digest claim?"""
    try:
        obj = json.loads(decrypted)
    except (ValueError, TypeError):
        return False
    return isinstance(obj, dict) and obj.get("c") == DIGEST_CATEGORY


def is_stub_blob_hex(blob_hex: str) -> bool:
    """Is this subgraph-stored ``encryptedBlob`` hex a supersede tombstone?

    Mirror of ``isStubBlob`` in ``skill/plugin/digest-sync.ts``. A real
    XChaCha20-Poly1305 ciphertext requires at least 40 bytes (24 nonce +
    16 tag), so any hex that decodes to a tombstone-shaped payload — empty,
    or a run of all-zero bytes — cannot plausibly be a real claim and
    SHOULD be filtered pre-decrypt to avoid noisy "Encrypted data too
    short" warnings on every recall.

    Conservative on purpose: short-but-non-stub blobs (e.g. a stray 30-byte
    payload) still fall through to decrypt so a genuine wire-format break
    still surfaces as a WARN rather than being silently swallowed.

    Stubs detected:

    * Empty string
    * Bare ``0x`` / ``0X`` prefix
    * All-zero hex of any length (e.g. ``0x00``, ``0000``) — explicit
      tombstone shape the relay emits when superseding a fact.
    """
    if not isinstance(blob_hex, str):
        return True
    stripped = blob_hex[2:] if blob_hex.startswith(("0x", "0X")) else blob_hex
    if not stripped:
        return True
    return all(c == "0" for c in stripped)


def build_digest_claim(
    digest_json: str,
    compiled_at: str,
) -> str:
    """Wrap a Digest JSON as a canonical Claim with category ``dig``.

    Digest claims use the v0 short-key format — they are an internal
    read-path artifact, not a user-facing memory, so they do not need to
    be in the v1 taxonomy.
    """
    claim: Dict[str, Any] = {
        "t": digest_json,
        "c": DIGEST_CATEGORY,
        "cf": 1.0,
        "i": 10,
        "sa": DIGEST_SOURCE_AGENT,
        "ea": compiled_at,
    }
    return _core.canonicalize_claim(
        json.dumps(claim, ensure_ascii=False, separators=(",", ":"))
    )


def extract_digest_from_claim(canonical_claim_json: str) -> Optional[Dict[str, Any]]:
    """Inverse of :func:`build_digest_claim`.

    Given a canonical Claim JSON, return the wrapped Digest object,
    or ``None`` if the claim is not a digest / inner JSON fails to parse.
    """
    try:
        claim = json.loads(canonical_claim_json)
    except (ValueError, TypeError):
        return None
    if not isinstance(claim, dict):
        return None
    if claim.get("c") != DIGEST_CATEGORY:
        return None
    t = claim.get("t")
    if not isinstance(t, str):
        return None
    try:
        digest = json.loads(t)
    except (ValueError, TypeError):
        return None
    if not isinstance(digest, dict):
        return None
    if not isinstance(digest.get("prompt_text"), str):
        return None
    return digest


# ---------------------------------------------------------------------------
# Staleness + recompile guard
# ---------------------------------------------------------------------------


def hours_since(compiled_at_iso: str, now_ms: int) -> float:
    """Hours between ``compiled_at_iso`` and ``now_ms``."""
    try:
        normalized = compiled_at_iso
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        then_dt = datetime.fromisoformat(normalized)
        if then_dt.tzinfo is None:
            then_dt = then_dt.replace(tzinfo=timezone.utc)
        then_ms = int(then_dt.timestamp() * 1000)
    except (ValueError, TypeError):
        return math.inf
    delta_ms = now_ms - then_ms
    if delta_ms <= 0:
        return 0.0
    return delta_ms / (1000 * 60 * 60)


def is_digest_stale(digest_version: int, current_max_created_at_unix: int) -> bool:
    return current_max_created_at_unix > digest_version


def should_recompile(count_new_claims: int, hours_since_compilation: float) -> bool:
    """Recompile guard: 10+ new claims OR 24h+ elapsed."""
    return count_new_claims >= 10 or hours_since_compilation >= 24


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _attr(obj: Any, name: str, default: Any = None) -> Any:
    """Read a field from either a dataclass-like object or a dict."""
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)
