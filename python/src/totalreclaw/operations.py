"""
TotalReclaw Store and Search Operations.

Combines crypto, protobuf, relay, LSH, reranker, and ERC-4337 UserOp
construction into high-level operations.
"""
from __future__ import annotations
import math
import asyncio
import base64
import json
import logging
import re
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Iterable, Iterator, Optional


logger = logging.getLogger(__name__)

# Retrieval v2 Tier 1 source-weighting default. OFF as of 2026-06-08: the
# agent-experienced benchmark (core 2.4.0) showed it tie-or-worse on the shipped
# retrieval path (recall is already saturated, so provenance reweighting only
# reorders). See totalreclaw-internal docs/benchmarks/2026-06-07-agent-experienced-baseline.md.
APPLY_SOURCE_WEIGHTS_DEFAULT = False

import json as _json
import os

import httpx
import totalreclaw_core as _core

from . import fact_ids as _fact_ids
from .fact_ids import FactNotFoundError

from .crypto import (
    DerivedKeys,
    encrypt,
    decrypt,
    encrypt_embedding,
    decrypt_embedding,
    vector_for_rewrite,
)
from . import blind_tags
from .embedding import get_embedding, get_embedding_dims
from .lsh import LSHHasher
from .protobuf import FactPayload, encode_fact_protobuf_keyed, encode_tombstone_protobuf_keyed
from .subgraph_time import parse_subgraph_timestamp
from .unreachable import follow_up, note_lost
from .relay_login import SignInClosed, SignInFailed
from .relay import RelayClient, RelayReadBlocked, RelayReadError, SubgraphQueryError, log_rate_limited, parse_subgraph_data
from .reranker import RerankerCandidate, RerankerResult, default_pin_boost, rerank
from .tuning_loop import maybe_write_feedback_for_pin
from .userop import (
    MAX_BATCH_SIZE,
    NothingSentError,
    UserOpAmbiguousError,
    UserOpDroppedError,
    UserOpRevertedError,
    build_and_send_userop,
    build_and_send_userop_batch,
)
from .claims_helper import (
    PROTOBUF_VERSION_V4,
    build_canonical_claim_v1,
    entity_refs_from_blob,
    is_digest_blob,
    is_stub_blob_hex,
    read_blob_unified,
    recall_type,
    original_created_at,
    is_v1_rewrite_blob,
    public_date,
    said_at,
    carried_identity,
    read_claim_from_blob,
)
from .entity_extract import extract_query_entities
# Taxonomy vocabulary comes from the dependency-free leaf module, NOT
# ``agent.extraction`` — importing the latter here would make the root package
# (``operations`` loads during ``totalreclaw`` bootstrap via ``client``) depend
# on the whole ``agent`` subpackage, the exact root<->agent cycle the leaf was
# extracted to break.
from .memory_types import V0_TO_V1_TYPE, VALID_MEMORY_SOURCES, VALID_MEMORY_TYPES

# PRD-04 F1 / DEP-5: recall pin boost (core ``reranker::DEFAULT_PIN_BOOST``,
# 1.5). ``None`` on a core wheel that predates the option -- ranking is then
# unchanged. Core ignores it for lexical-only recalls (no query embedding).
PIN_BOOST_DEFAULT: Optional[float] = default_pin_boost()

# GraphQL queries — matching TypeScript search.ts, except that the blind-index
# queries return fact ids only (#647): a trapdoor batch can match most of the
# vault, and carrying every fact's blob + embedding in each batch made one
# recall download ~10 MB. The payloads are fetched once per unique id with
# FACTS_BY_IDS_QUERY.
SEARCH_QUERY = """
  query SearchByBlindIndex($trapdoors: [String!]!, $owner: Bytes!, $first: Int!) {
    blindIndexes(
      where: { hash_in: $trapdoors, owner: $owner, fact_: { isActive: true } }
      first: $first
      orderBy: id
      orderDirection: desc
    ) {
      id
      fact {
        id
      }
    }
  }
"""

PAGINATE_QUERY = """
  query PaginateBlindIndex($trapdoors: [String!]!, $owner: Bytes!, $first: Int!, $lastId: String!) {
    blindIndexes(
      where: { hash_in: $trapdoors, owner: $owner, id_gt: $lastId, fact_: { isActive: true } }
      first: $first
      orderBy: id
      orderDirection: asc
    ) {
      id
      fact {
        id
      }
    }
  }
"""

FACTS_BY_IDS_QUERY = """
  query FactsByIds($ids: [ID!]!, $owner: Bytes!, $first: Int!) {
    facts(
      where: { id_in: $ids, owner: $owner, isActive: true }
      first: $first
    ) {
      id
      encryptedBlob
      encryptedEmbedding
      timestamp
      createdAt
      decayScore
      isActive
      contentFp
    }
  }
"""

BROADENED_SEARCH_QUERY = """
  query BroadenedSearch($owner: Bytes!, $first: Int!) {
    facts(
      where: { owner: $owner, isActive: true }
      first: $first
      orderBy: timestamp
      orderDirection: desc
    ) {
      id
      encryptedBlob
      encryptedEmbedding
      timestamp
      createdAt
      decayScore
      isActive
      contentFp
    }
  }
"""

# Variants without ``encryptedEmbedding`` (about 3 KB of each ~3.5 KB fact)
# for searches whose caller ranks without vectors (auto-recall, #647).
BROADENED_SEARCH_QUERY_NO_EMBEDDING = BROADENED_SEARCH_QUERY.replace(
    "      encryptedEmbedding\n", ""
)
FACTS_BY_IDS_QUERY_NO_EMBEDDING = FACTS_BY_IDS_QUERY.replace(
    "      encryptedEmbedding\n", ""
)

FACT_BY_ID_QUERY = """
  query FactById($ids: [ID!]!, $owner: Bytes!) {
    facts(where: { id_in: $ids, owner: $owner }, first: 2) {
      id
      owner
      encryptedBlob
      encryptedEmbedding
      decayScore
      timestamp
      createdAt
      isActive
      contentFp
    }
  }
"""

#: The lookup above with ``indexScheme`` selected, for the changes that rewrite
#: a fact (pin / unpin / retype / set_scope) and for the index-scheme guard
#: (internal#573). Same lookup (``id_in`` + ``owner``; payload id or V2 subgraph
#: id in, another account's id refused before the read), so the guard reads the
#: scheme off the row the change already fetched and sends no second query.
#: ``indexScheme`` is in this one query only: the other by-id readers keep
#: :data:`FACT_BY_ID_QUERY`, so a subgraph without the field (a rollback) still
#: answers pin state, forget and replace, and only the four changes fail.
FACT_BY_ID_QUERY_WITH_SCHEME = FACT_BY_ID_QUERY.replace(
    "      owner\n", "      owner\n      indexScheme\n"
)

# By id, not by ``skip``: the gateway refuses a large ``skip``, and rows that
# move between two pages would be missed.
EXPORT_QUERY = """
  query ExportFacts($owner: Bytes!, $lastId: ID!, $first: Int!) {
    facts(
      where: { owner: $owner, isActive: true, id_gt: $lastId }
      first: $first
      orderBy: id
      orderDirection: asc
    ) {
      id
      encryptedBlob
      timestamp
      createdAt
    }
  }
"""

#: Read once more after a walk of more than one page: a memory another client
#: rewrote during the walk has a new random id, which the walk may have passed.
EXPORT_NEWEST_QUERY = """
  query ExportNewest($owner: Bytes!, $first: Int!) {
    facts(
      where: { owner: $owner, isActive: true }
      first: $first
      orderBy: timestamp
      orderDirection: desc
    ) {
      id
      encryptedBlob
      timestamp
      createdAt
    }
  }
"""

DEFAULT_TRAPDOOR_BATCH_SIZE = 5
#: Page size for an index that cannot serve a large one.
EXPORT_SMALL_PAGE = 100
DEFAULT_PAGE_SIZE = 1000
#: Trapdoor chunks sent as aliased sub-queries of one request (#936). The relay
#: counts one read per request. Not all of them: a request waits for its
#: slowest sub-query and fails as a whole.
SEARCH_SUBQUERIES_PER_REQUEST = 6


def _grouped_search_query(count: int) -> str:
    """``count`` copies of :data:`SEARCH_QUERY`'s selection under the aliases
    ``c0``.., each with its own trapdoors, ``first``, order and filter."""
    start = SEARCH_QUERY.index("blindIndexes(")
    body = SEARCH_QUERY[start : SEARCH_QUERY.rindex("}")].rstrip()
    params = ", ".join(f"$t{i}: [String!]!" for i in range(count))
    parts = "\n".join(
        f"    c{i}: " + body.replace("$trapdoors", f"$t{i}") for i in range(count)
    )
    return f"\n  query SearchByBlindIndexGroup({params}, $owner: Bytes!, $first: Int!) {{\n{parts}\n  }}\n"
# Max subgraph queries in flight per search (#647). The relay caps reads per
# hour, not per moment, so this only bounds the burst.
SEARCH_QUERY_CONCURRENCY = 6
# Fact payloads fetched per FACTS_BY_IDS_QUERY (~3.5 KB each).
FACT_FETCH_BATCH_SIZE = 100
#: Rows one store cycle keeps at most: a few tens of MB of encrypted text.
MAX_SHARED_ROWS = 5000
_SHARED_ROWS: ContextVar[Optional[dict]] = ContextVar("totalreclaw_shared_rows", default=None)


@contextmanager
def sharing_payloads() -> Iterator[None]:
    """Run one store cycle: its searches load each row's payload once. The
    index reads are unchanged and still say which rows count. The map holds
    encrypted rows only, by account, and goes when the cycle ends: work it
    left running shares nothing."""
    if (_SHARED_ROWS.get() or {}).get("rows") is not None:
        yield
        return
    held: dict = {"rows": {}}
    token = _SHARED_ROWS.set(held)
    try:
        yield
    finally:
        _SHARED_ROWS.reset(token)
        held["rows"] = None


@dataclass(frozen=True)
class WalletContext:
    """The stable wallet-identity cluster shared by every on-chain write.

    Groups the credentials + routing that stay constant across all facts in
    a store call — they identify the *wallet and chain*, not the fact
    content: the derived crypto keys, the Smart Account ``owner``, the EOA
    signing pair, an optional distinct ``sender`` Smart Account, and the
    target ``chain_id``.

    Passed as a single argument to :func:`store_fact` / :func:`store_fact_batch`
    so those signatures carry the per-fact content/taxonomy fields
    explicitly and the wallet identity as one cohesive unit, rather than
    interleaving ~6 identity params among the content ones.
    """

    keys: DerivedKeys
    owner: str
    eoa_private_key: Optional[bytes] = field(default=None, repr=False)
    eoa_address: Optional[str] = None
    sender: Optional[str] = None
    chain_id: int = 84532
    #: ``False``: ``TOTALRECLAW_AGENT_NAME`` is not read.
    env_agent_name: bool = True

    @property
    def smart_account(self) -> str:
        """The Smart Account to submit the UserOp from.

        Falls back to ``owner`` when a distinct ``sender`` is not set —
        matches the ``sender or owner`` convention the store paths used
        before this cluster was extracted.
        """
        return self.sender or self.owner


class ForgetResult(dict):
    """The result of :meth:`~totalreclaw.client.TotalReclaw.forget`.

    Shares the ``{"success", "fact_id"}`` mapping shape of the sibling
    mutations (``pin_fact`` / ``unpin_fact`` / ``retype`` / ``set_scope``,
    which all return dicts) while staying truthiness-compatible with the
    historic ``bool`` return: ``bool(result)`` is the success flag. Callers
    doing ``if await client.forget(id): ...`` keep working, and new callers
    can read ``result["success"]`` / ``result["fact_id"]`` like the
    siblings.
    """

    def __bool__(self) -> bool:  # noqa: D401 - trivial
        return bool(self.get("success", False))


#: On-chain ``decayScore`` of every LIVE fact (#789). ``decayScore`` is a
#: liveness flag, not importance: 0 = tombstone, 1.0 = live. It carries no
#: importance; importance lives in the encrypted blob. Must stay >= the
#: subgraph's active threshold (``subgraph/src/mapping.ts`` INACTIVE_THRESHOLD,
#: ``isActive = decayScore >= 0.3``). NEVER use for tombstones (0 deletes).
LIVE_DECAY_SCORE = 1.0


def live_decay_score() -> float:
    """The single live-fact ``decayScore`` (always 1.0).

    Delegates to ``totalreclaw_core.live_decay_score`` when the installed core
    has it; otherwise the local constant (same pattern as ``confirm_indexed``).
    Tests/parity/test_decay_score_parity.py keeps the two in lockstep.
    """
    fn = getattr(_core, "live_decay_score", None)
    return float(fn()) if callable(fn) else LIVE_DECAY_SCORE


def normalize_importance(value) -> int:
    """Normalise an importance value to the canonical 1-10 integer.

    Scale is decided by TYPE, never by guessing on the value of an int:

    * ``int`` (not bool): already on the 1-10 scale. ``1`` stays 1.
    * ``float`` in ``(0, 1]``: the legacy 0-1 scale, scaled x10
      (0.7 -> 7, 1.0 -> 10). Floats <= 1 are always legacy.
    * any other ``float``: 1-10 scale, rounded (1.5 -> 2, 8.0 -> 8).

    The result is clamped to 1-10. Non-numeric input falls back to 5.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 5
    if isinstance(value, float) and not math.isfinite(value):
        return 5
    if isinstance(value, float) and 0 < value <= 1:
        scaled = int(round(value * 10))
    else:
        scaled = int(round(value))
    return max(1, min(10, scaled))


async def store_fact(
    text: str,
    wallet: WalletContext,
    relay: RelayClient,
    lsh_hasher: Optional[LSHHasher] = None,
    embedding: Optional[list[float]] = None,
    importance: float = 0.5,
    source: str = "python-client",
    agent_id: str = "python-client",
    fact_type: str = "claim",
    entities: Optional[list] = None,
    confidence: float = 0.85,
    extracted_at: Optional[str] = None,
    # v1 taxonomy fields (default path as of totalreclaw 2.0.0)
    provenance: str = "user",
    scope: str = "unspecified",
    reasoning: Optional[str] = None,
    volatility: Optional[str] = None,
    extra_metadata: Optional[dict] = None,
    agent_name: Optional[str] = None,
    data_edge_address: Optional[str] = None,
    confirm: str = "accept",
    profile: str = "background",
    deadline_s: Optional[float] = None,
    on_lost: Optional[Callable[[list[str]], Any]] = None,
    on_blob: Optional[Callable[[str, Optional[str], str], None]] = None,
    write_id: Optional[str] = None,
    pinned: bool = False,
) -> str:
    """Encrypt and store a fact on-chain via relay.

    As of ``totalreclaw`` 2.0.0 this unconditionally emits a Memory Taxonomy
    v1 JSON blob and tags the outer protobuf wrapper with
    :data:`PROTOBUF_VERSION_V4`. Legacy v0 tokens in ``fact_type`` (e.g.
    ``"fact"``, ``"decision"``, ``"episodic"``) are coerced to v1 via the
    v0→v1 map inside :func:`build_canonical_claim_v1`.

    Parameters
    ----------
    provenance : str, default "user"
        v1 source field — one of user | user-inferred | assistant | external |
        derived. The explicit ``client.remember()`` path defaults to
        ``"user"`` because the caller explicitly typed the text. Auto-
        extraction should pass the source tagged by ``apply_provenance_filter_lax``.
    scope : str, default "unspecified"
        v1 life-domain scope.
    reasoning : str, optional
        "because Y" clause for decision-style claims (v1 claim type).
    volatility : str, optional
        Post-extraction rescored volatility; omitted on explicit tool writes.
    agent_name : str, optional
        Issue #317 — user-given name of *this agent instance* (e.g. "John").
        Persisted in the encrypted blob as additive provenance so a memory
        can render "John (Hermes)". When ``None`` (the default) the store
        path resolves it from ``TOTALRECLAW_AGENT_NAME``; if that is also
        unset the ``agent_name`` key is omitted entirely and the write is
        byte-identical to pre-#317 behaviour.
    pinned : bool, default False
        Write the fact pinned from the start.

    Returns
    -------
    str
        The UUID assigned to the stored fact.
    """
    keys = wallet.keys
    owner = wallet.owner
    if wallet.eoa_private_key is None or wallet.eoa_address is None:
        raise ValueError(
            "eoa_private_key and eoa_address are required for UserOp signing"
        )

    smart_account = wallet.smart_account
    fact_id = write_id or str(uuid.uuid4())
    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")

    # int -> 1-10 scale; float in (0, 1) -> legacy 0-1 scale (see
    # normalize_importance). Clamped to 1-10.
    importance_int = normalize_importance(importance)

    # v1 canonical claim (unconditional). source_agent is carried as
    # ``provenance`` — the v1 `source` field on the claim itself.
    fact_stub = {
        "text": text,
        "type": fact_type,
        "source": provenance,
        "scope": scope,
        "reasoning": reasoning,
        "confidence": confidence,
        "entities": entities,
        "volatility": volatility,
    }
    blob_plaintext = build_canonical_claim_v1(
        fact_stub,
        importance=importance_int,
        created_at=extracted_at or timestamp,
        claim_id=fact_id,
        extra_metadata=extra_metadata,
        # Issue #317 — resolved (explicit arg > TOTALRECLAW_AGENT_NAME > None)
        # inside build_canonical_claim_v1; None omits the key entirely.
        agent_name=agent_name,
        pin_status="pinned" if pinned else None,
        env_agent_name=wallet.env_agent_name,
    )

    encrypted_blob = encrypt(blob_plaintext, keys.encryption_key)
    encrypted_hex = base64.b64decode(encrypted_blob).hex()

    # Keyed tags (internal#573): stems + keyed LSH + keyed entity tags, one
    # sorted deduplicated list, all hashing inside core.
    all_indices = blind_tags.fact_tags(
        keys,
        text,
        embedding=embedding if embedding else None,
        lsh_hasher=lsh_hasher,
        entity_names=blind_tags.entity_names(entities),
    )

    # Content fingerprint (v2, keyed)
    content_fp = blind_tags.content_fp(keys, text)

    # Encrypt embedding if available
    encrypted_emb: Optional[str] = None
    if embedding:
        encrypted_emb = encrypt_embedding(embedding, keys.encryption_key)

    # Build protobuf payload — v1 writes ALWAYS tag the outer wrapper v4.
    payload = FactPayload(
        id=fact_id,
        timestamp=timestamp,
        owner=owner,
        encrypted_blob=encrypted_hex,
        blind_indices=all_indices,
        decay_score=live_decay_score(),  # constant 1.0, no importance (#789)
        source=source,
        content_fp=content_fp,
        agent_id=agent_id,
        encrypted_embedding=encrypted_emb,
        version=PROTOBUF_VERSION_V4,
    )

    protobuf_bytes = encode_fact_protobuf_keyed(payload)

    if on_blob:  # before the send, so that a forget running now sees it (#934)
        on_blob(fact_id, blob_plaintext, timestamp, pending=True)
    # Build and submit a proper ERC-4337 UserOperation
    try:
        await build_and_send_userop(
            sender=smart_account,
            eoa_address=wallet.eoa_address,
            eoa_private_key=wallet.eoa_private_key,
            protobuf_payload=protobuf_bytes,
            relay_url=relay.relay_url,
            auth=relay.auth,
            wallet_address=smart_account,
            chain_id=wallet.chain_id,
            client_id=relay.client_id,
            session_id=relay.session_id,
            data_edge_address=data_edge_address,
            confirm=confirm,
            profile=profile,
            deadline_s=deadline_s,
            fact_ids=[fact_id],
            on_lost=on_lost,
        )
    except (UserOpAmbiguousError, asyncio.CancelledError):
        raise  # may be stored
    except BaseException:
        if on_blob:
            on_blob(fact_id, None, "")
        raise
    if on_blob:
        on_blob(fact_id, blob_plaintext, timestamp)

    return fact_id


# ---------------------------------------------------------------------------
# Hermes parity Gap 3 — batched writes (v2.2.0)
# ---------------------------------------------------------------------------


# ── internal#448: shared byte-capped batching + halve-on-simfail ────────────
# Hoisted VERBATIM from imports/engine.py (rc4 / internal#435) so EVERY
# on-chain write caller — client.remember_batch (auto-extraction,
# recrystallize, import) — inherits the same Pimlico executeBatch
# calldata-size protection. The import engine re-exports the legacy
# underscored names (_estimate_payload_bytes / _group_payloads_by_size /
# _MAX_BATCH_BYTES / IMPORT_MAX_BATCH_SIZE) for back-compat with its tests.

#: Per-blind-index wire cost: a 64-hex-char SHA-256 string field (key + len +
#: 64 bytes ≈ 66; 68 for margin). Blind indices DOMINATE a fact's calldata and
#: scale with the UNIQUE (stemmed) token count, not the char count — the review
#: of PR #461 measured real fact protobuf output at ~2× a char-linear
#: estimate for representative prose (~88 indices for a 300-char fact once stems
#: are counted), so we bound the real term by COMPUTING the index count.
_BYTES_PER_BLIND_INDEX = 68
#: Encrypted 640-dim f16 embedding (the only form this client writes): 1280B
#: packed, base64, XChaCha20, base64 again is about 2340B on the wire (field 13).
#: Plus 20 LSH bucket indices (one per table).
_BYTES_PER_EMBEDDING = 2400 + 20 * _BYTES_PER_BLIND_INDEX
#: Scalar-field + cipher overhead floor (id, timestamp, owner, content_fp,
#: version, decay/is_active, XChaCha20 nonce+tag on the claim blob, ABI slop).
_BYTES_FIXED_OVERHEAD = 620

#: rc4 (internal#435): estimated on-chain calldata-byte ceiling per batched
#: UserOp. Kept comfortably under the observed ~85KB sim-revert cliff (a
#: sim-passing ~67KB op at 15 facts still didn't reliably get INCLUDED on the
#: staging bundler either, so 32KB buys inclusion headroom too). Groups flush
#: when adding the next fact would exceed EITHER this or the count ceiling.
MAX_BATCH_BYTES: int = 32_000

#: Belt-and-braces count ceiling alongside :data:`MAX_BATCH_BYTES`. The byte
#: cap is the real governor; 15 is the conservative upper bound
#: (``userop.MAX_BATCH_SIZE`` stays 30 — 15 ≤ 30, so the core still accepts
#: every group). Hoisted from the import-only ``IMPORT_MAX_BATCH_SIZE`` so all
#: callers share it.
MAX_BATCH_GROUP_COUNT: int = 15


def _json_bytes(value: Any) -> int:
    """Bytes of *value* as the claim blob writes it (UTF-8 JSON)."""
    return len(_json.dumps(
        value, ensure_ascii=False, default=lambda o: getattr(o, "__dict__", None) or str(o),
    ).encode("utf-8", "replace"))


def estimate_payload_bytes(
    payload: dict, tag_count: Optional[Callable[[dict], int]] = None,
    env_agent_name: bool = True,
) -> int:
    """Estimate a single fact's on-chain executeBatch calldata contribution.

    Bounds the REAL ``encode_fact_protobuf_keyed`` output (verified measured-safe,
    ``est ≥ real``, in ``test_batch_sizing_rc4.py``). Terms:

      * fixed overhead (scalar fields + cipher nonce/tag) — ``_BYTES_FIXED_OVERHEAD``;
      * the encrypted claim blob ≈ ciphertext of every stored text field:
        ``text``, ``reasoning``, ``entities``, ``agent_name``, ``extra_metadata``;
      * the blind indices — the dominant, entropy-dependent term — bounded by
        the ACTUAL tag count × per-index wire cost (a char-linear estimate
        cannot bound this, hence the PR #461 review NO-GO). The count comes
        from the optional ``tag_count(payload) -> int`` callable, which a
        caller holding the vault keys builds with
        :func:`totalreclaw.blind_tags.tag_counter` (stems + entity names);
      * the encrypted embedding + its LSH indices when an embedding is present.

    Keyed tags need the vault key, so without ``tag_count`` (or if it
    raises) this falls back to a conservative char-based index count.
    """
    text = payload.get("text") or ""
    # The encrypted claim blob stores the canonical-claim JSON as UTF-8 BYTES
    # (build_canonical_claim_v1 uses ensure_ascii=False), so the blob term must
    # count UTF-8 bytes, not code points — CJK ≈3B/char, emoji ≈4B/cp (PR #461
    # re-review Finding A). ASCII is unaffected (len == utf-8 length).
    est = _BYTES_FIXED_OVERHEAD + _json_bytes(text)

    # Stored in the same blob. Core cuts the reason and the entity list, so
    # counting all of them can only give a smaller batch.
    extra = {k: payload[k] for k in ("reasoning", "entities", "agent_name") if payload.get(k)}
    if env_agent_name and "agent_name" not in extra and os.environ.get("TOTALRECLAW_AGENT_NAME"):
        extra["agent_name"] = os.environ["TOTALRECLAW_AGENT_NAME"]
    if extra:
        est += int(_json_bytes(extra) * 1.5)

    meta = payload.get("extra_metadata")
    if isinstance(meta, dict) and meta:
        # Crystal facts carry key_outcomes / open_threads / topics in the
        # encrypted blob — count them (1.5× for JSON + cipher slack).
        est += int(_json_bytes(meta) * 1.5)

    n_indices = None
    if tag_count is not None:
        try:
            n_indices = int(tag_count(payload))
        except Exception:
            n_indices = None
    if n_indices is None:
        # Conservative fallback: ~2 stemmed indices per ~6-char word.
        n_indices = int(len(text) / 3) + len(payload.get("entities") or [])
    est += n_indices * _BYTES_PER_BLIND_INDEX

    if payload.get("embedding"):
        est += _BYTES_PER_EMBEDDING
    return est


def group_payloads_by_size(
    payloads: list,
    max_count: int,
    max_bytes: int,
    tag_count: Optional[Callable[[dict], int]] = None,
    env_agent_name: bool = True,
):
    """Yield successive batch groups respecting BOTH a count and a byte cap.

    A group is flushed before appending a fact whose addition would exceed
    either cap. A single fact larger than ``max_bytes`` still forms its own
    group (never dropped) — the adaptive halving in the store loop is the
    backstop if such a lone op still sim-reverts.
    """
    group: list = []
    group_bytes = 0
    for p in payloads:
        est = estimate_payload_bytes(p, tag_count, env_agent_name)
        if group and (len(group) >= max_count or group_bytes + est > max_bytes):
            yield group
            group = []
            group_bytes = 0
        group.append(p)
        group_bytes += est
    if group:
        yield group


_HTTP_409 = re.compile(r"\b409\b")


def is_duplicate_rejection(msg: str) -> bool:
    """Whether a store error message is a duplicate rejection (HTTP 409 or a
    duplicate content fingerprint).

    ``409`` must be a whole word (#751): matching it anywhere also matched
    the digits inside a hex hash or address in an unrelated bundler error,
    and that error was then silently dropped as a duplicate. The managed
    relay's ``/v1/bundler`` never returns 409.
    """
    return bool(_HTTP_409.search(msg)) or "duplicate" in msg or "fingerprint" in msg


# #646/#650: errors that must never trigger the halve-and-retry split.
_NO_SPLIT_ERRORS = (
    NothingSentError,
    UserOpAmbiguousError,
    UserOpDroppedError,
    UserOpRevertedError,
)
_NO_SPLIT_TEXT = ("AA20", "AA25", "AA10", "Already known")


async def _store_group_adaptive(store_fn, group: list) -> tuple[list[str], list[str]]:
    """Store one payload group via ``store_fn``; halve-and-retry on a
    simulation-size revert.

    rc4 (internal#435): Pimlico surfaces an oversized-``executeBatch``
    simulation failure as the catch-all ``-32500 "... reverted during
    simulation ..."``. When a group of >1 fact hits it, split in half and
    retry each half recursively (floor 1). This makes the writer adaptive to
    wherever a given bundler's calldata-size cliff actually sits, on top of
    the static byte cap. A duplicate rejection is swallowed (no ids, no
    error); any other error — or a size revert at the single-fact floor — is
    surfaced into the returned error list so the batch is counted FAILED, not
    stored.

    ``store_fn`` is an ``async (group: list[dict]) -> list[str]`` (the caller's
    single-group store — e.g. a closure over :func:`store_fact_batch`, or the
    client's ``remember_batch``). Returns ``(stored_ids, errors)``.

    A ``-32500`` that is an AA20 / AA25 / AA10 (account-state errors that
    exhausted the userop-layer retry), an "Already known" bundler reply, or any
    typed fate / nothing-sent error from the userop layer is NOT a size
    revert — halving it would be pointless (PR #461 review Finding 2, extended
    for #646/#650). Both clauses of the size test exclude them.
    """
    try:
        ids = await store_fn(group)
        return list(ids), []
    except Exception as e:
        msg = str(e)
        if is_duplicate_rejection(msg):
            logger.debug("Batch of %d facts rejected as duplicate", len(group))
            return [], []
        msg_l = msg.lower()
        # #646/#650: account-state and fate errors are not "batch too big".
        # A sponsor-stage AA20 / AA25 / AA10 also says "reverted during
        # simulation", and halving the batch only multiplies the sends (and,
        # for a fate error, risks writing the same facts twice).
        is_fate_or_state_error = (
            isinstance(e, _NO_SPLIT_ERRORS)
            or any(tag in msg for tag in _NO_SPLIT_TEXT)
        )
        is_sim_revert = not is_fate_or_state_error and (
            "reverted during simulation" in msg_l or "-32500" in msg
        )
        if is_sim_revert and len(group) > 1:
            mid = len(group) // 2
            logger.warning(
                "Batch sim revert on %d facts (%s) — splitting %d/%d and "
                "retrying each half",
                len(group), msg[:120], mid, len(group) - mid,
            )
            ids1, errs1 = await _store_group_adaptive(store_fn, group[:mid])
            ids2, errs2 = await _store_group_adaptive(store_fn, group[mid:])
            return ids1 + ids2, errs1 + errs2
        # Single-fact floor (can't split further) or a non-size error —
        # surface it so the fact is counted failed rather than silently dropped.
        if isinstance(e, NothingSentError):
            return [], [f"Batch not sent ({len(group)} facts): {msg}"]
        if isinstance(e, UserOpAmbiguousError):
            # #646/#650: the op was sent and its fate is open. Not "failed":
            # callers must not retry it blindly.
            return [], [f"Batch unconfirmed ({len(group)} facts, may be stored): {msg}"]
        return [], [f"Batch store failed ({len(group)} facts): {msg}"]


async def group_and_store_adaptive(
    store_fn,
    payloads: list,
    max_count: int,
    max_bytes: int,
    *,
    max_errors: Optional[int] = None,
    error_limit_msg: Optional[str] = None,
    tag_count: Optional[Callable[[dict], int]] = None,
    env_agent_name: bool = True,
) -> tuple[list[str], list[str]]:
    """Single source of truth for byte-capped batching + halve-on-simfail.

    Groups ``payloads`` by BOTH ``max_count`` and ``max_bytes`` (via
    :func:`group_payloads_by_size`), then stores each group through
    ``store_fn`` with adaptive halve-on-sim-revert (via
    :func:`_store_group_adaptive`). Returns ``(stored_ids, errors)`` — the ids
    of every successfully stored fact (in input order) and a list of
    per-group error strings (empty on full success).

    Used by :meth:`totalreclaw.TotalReclaw.remember_batch` (so auto-extraction,
    recrystallize, and ad-hoc callers all inherit the protection) and by the
    import engine (which passes ``client.remember_batch`` as ``store_fn`` so
    its existing per-group mock contract — and the rc4 invariant tests — are
    preserved unchanged).

    ``max_errors`` / ``error_limit_msg`` optional cap the collected error
    list (the import engine's 20-error safety valve); when reached, the
    remaining groups are skipped after appending ``error_limit_msg``.
    """
    all_ids: list[str] = []
    all_errors: list[str] = []
    for group in group_payloads_by_size(
        payloads, max_count, max_bytes, tag_count, env_agent_name
    ):
        ids, errs = await _store_group_adaptive(store_fn, group)
        all_ids.extend(ids)
        if errs:
            all_errors.extend(errs)
            if max_errors is not None and len(all_errors) >= max_errors:
                if error_limit_msg:
                    all_errors.append(error_limit_msg)
                break
    return all_ids, all_errors


async def store_fact_batch(
    facts: list[dict],
    wallet: WalletContext,
    relay: RelayClient,
    lsh_hasher: Optional[LSHHasher] = None,
    source: str = "python-client",
    agent_id: str = "python-client",
    data_edge_address: Optional[str] = None,
    profile: str = "background",
    deadline_s: Optional[float] = None,
    on_lost: Optional[Callable[[list[str]], Any]] = None,
    on_blob: Optional[Callable[[str, Optional[str], str], None]] = None,
) -> list[str]:
    """Encrypt and store N facts in a single batched on-chain UserOp.

    The Python analogue of the TS ``storeFactsBatch`` path. Mirrors
    :func:`store_fact` per-fact (same encryption, same trapdoor
    generation, same canonical v1 JSON claim + protobuf v4 wrapper),
    then wraps all N encoded protobuf payloads into a single
    ``executeBatch`` UserOperation via
    :func:`totalreclaw.userop.build_and_send_userop_batch`.

    Each element of ``facts`` is a dict in the shape produced by
    :class:`totalreclaw.TotalReclaw.remember_batch`::

        {
            "text": str,                      # required
            "importance": float,              # optional, default 0.5
            "embedding": list[float],         # optional
            "fact_type": str,                 # default "claim"
            "entities": list,                 # optional
            "confidence": float,              # default 0.85
            "provenance": str,                # default "user"
            "scope": str,                     # default "unspecified"
            "reasoning": str,                 # optional
            "volatility": str,                # optional
            "extracted_at": str,              # optional ISO timestamp
            "agent_name": str,                # optional (#317); None→env
        }

    Parameters
    ----------
    facts : list[dict]
        1..``MAX_BATCH_SIZE`` (15) fact dicts. Empty or oversized lists
        raise ``ValueError``.
    wallet, relay, lsh_hasher, source, agent_id
        Same semantics as :func:`store_fact`. All facts share the one
        :class:`WalletContext` (signing credentials, owner, and chain),
        relay config — batches do not support mixed owners.

    Returns
    -------
    list[str]
        Pre-assigned UUID fact IDs, one per input fact, in the same
        order as ``facts``. The IDs are stamped into each protobuf
        payload before submission so the subgraph indexes them under
        the same IDs this function returns. Subsequent
        ``client.forget(id)`` / ``client.pin_fact(id)`` calls therefore
        work against these IDs immediately — you don't need to wait
        for any per-fact userOpHash round-trip.

    Raises
    ------
    ValueError
        If ``facts`` is empty, larger than ``MAX_BATCH_SIZE``, missing
        EOA signing credentials, or contains an entry with no/empty
        ``text``.
    RuntimeError
        Propagated from :func:`build_and_send_userop_batch` on
        paymaster or bundler rejection.
    """
    if not facts:
        raise ValueError("store_fact_batch: at least one fact is required")
    if len(facts) > MAX_BATCH_SIZE:
        raise ValueError(
            f"store_fact_batch: batch size {len(facts)} exceeds maximum "
            f"of {MAX_BATCH_SIZE}"
        )
    if wallet.eoa_private_key is None or wallet.eoa_address is None:
        raise ValueError(
            "eoa_private_key and eoa_address are required for UserOp signing"
        )

    keys = wallet.keys
    owner = wallet.owner
    smart_account = wallet.smart_account
    shared_timestamp = datetime.now(timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%S.000Z"
    )

    fact_ids: list[str] = []
    protobuf_payloads: list[bytes] = []
    written: list[tuple[str, str]] = []  # (id, blob) handed to on_blob

    try:
        for idx, raw in enumerate(facts):
            if not isinstance(raw, dict):
                raise ValueError(
                    f"store_fact_batch: fact at index {idx} is not a dict"
                )
            text = raw.get("text")
            if not isinstance(text, str) or not text.strip():
                raise ValueError(
                    f"store_fact_batch: fact at index {idx} has empty/missing text"
                )

            importance_raw = raw.get("importance", 0.5)
            # Accept either a 1-10 int or a 0-1 float — identical to
            # ``store_fact``'s coercion logic.
            importance_int = normalize_importance(importance_raw)

            fact_id = raw.get("_write_id") or str(uuid.uuid4())
            fact_ids.append(fact_id)

            embedding = raw.get("embedding")
            fact_type = raw.get("fact_type") or "claim"
            entities = raw.get("entities")
            confidence = raw.get("confidence", 0.85)
            provenance = raw.get("provenance", "user")
            scope = raw.get("scope", "unspecified")
            reasoning = raw.get("reasoning")
            volatility = raw.get("volatility")
            extracted_at = raw.get("extracted_at")
            # Per-fact typed metadata (#356): session_id + import_source for
            # imports, Crystal fields for session-summary claims. Threaded into the
            # canonical claim's ``metadata`` exactly like the single-fact
            # ``store_fact`` path; absent for normal writes.
            extra_metadata = raw.get("extra_metadata")
            # Issue #317 — per-fact agent-instance name; None falls back to
            # TOTALRECLAW_AGENT_NAME inside build_canonical_claim_v1.
            agent_name = raw.get("agent_name")

            # v1 canonical claim — identical shape to ``store_fact``.
            fact_stub = {
                "text": text,
                "type": fact_type,
                "source": provenance,
                "scope": scope,
                "reasoning": reasoning,
                "confidence": confidence,
                "entities": entities,
                "volatility": volatility,
            }
            blob_plaintext = build_canonical_claim_v1(
                fact_stub,
                importance=importance_int,
                created_at=extracted_at or shared_timestamp,
                claim_id=fact_id,
                extra_metadata=extra_metadata,
                agent_name=agent_name,
                # An imported memory keeps its pin and end date, and takes no
                # name from this process.
                pin_status=raw.get("pin_status"),
                expires_at=raw.get("expires_at"),
                env_agent_name=wallet.env_agent_name and raw.get("env_agent_name", True),
                # An imported reason is the user's, not a model's: never cut.
                whole_reason=raw.get("whole_reason", False),
            )

            encrypted_blob = encrypt(blob_plaintext, keys.encryption_key)
            encrypted_hex = base64.b64decode(encrypted_blob).hex()

            all_indices = blind_tags.fact_tags(
                keys,
                text,
                embedding=embedding if embedding else None,
                lsh_hasher=lsh_hasher,
                entity_names=blind_tags.entity_names(entities),
            )

            content_fp = blind_tags.content_fp(keys, text)

            encrypted_emb: Optional[str] = None
            if embedding:
                encrypted_emb = encrypt_embedding(embedding, keys.encryption_key)

            payload = FactPayload(
                id=fact_id,
                timestamp=shared_timestamp,
                owner=owner,
                encrypted_blob=encrypted_hex,
                blind_indices=all_indices,
                decay_score=live_decay_score(),  # constant 1.0, no importance (#789)
                source=source,
                content_fp=content_fp,
                agent_id=agent_id,
                encrypted_embedding=encrypted_emb,
                version=PROTOBUF_VERSION_V4,
            )

            protobuf_payloads.append(encode_fact_protobuf_keyed(payload))
            if on_blob:  # before the send, so that a forget running now sees it (#934)
                on_blob(fact_id, blob_plaintext, shared_timestamp, pending=True)
                written.append((fact_id, blob_plaintext))
    except BaseException:
        for built_id, _ in written:  # nothing was sent: take the notes back
            on_blob(built_id, None, "")
        raise

    # One UserOp for all N facts — ~8s regardless of N, vs 15 × ~4s
    # sequential = 60s for the single-fact path.
    try:
        await build_and_send_userop_batch(
            sender=smart_account,
            eoa_address=wallet.eoa_address,
            eoa_private_key=wallet.eoa_private_key,
            protobuf_payloads=protobuf_payloads,
            relay_url=relay.relay_url,
            auth=relay.auth,
            wallet_address=smart_account,
            chain_id=wallet.chain_id,
            client_id=relay.client_id,
            session_id=relay.session_id,
            data_edge_address=data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
            fact_ids=list(fact_ids),
            on_lost=on_lost,
        )
    except (UserOpAmbiguousError, asyncio.CancelledError):
        raise  # may be stored
    except BaseException:
        if on_blob:
            for fact_id in fact_ids:
                on_blob(fact_id, None, "")
        raise
    for fact_id, blob_plaintext in written:
        on_blob(fact_id, blob_plaintext, shared_timestamp)

    return fact_ids


def _recall_rows(body: Any, key: str) -> tuple[list, Optional[SubgraphQueryError]]:
    """Recall-path read of ``data[key]``: an error body yields ``([], err)``.

    Recall keeps its lenient behaviour (zero candidates is also a legitimate
    result) but returns the swallowed error so callers can fold it into
    ``last_error`` and keep the total-outage guard armed (internal#559). The
    WARNING is rate-limited to once per 60 s.
    """
    try:
        return parse_subgraph_data(body).get(key) or [], None
    except SubgraphQueryError as e:
        log_rate_limited(
            "recall-error-body",
            "Subgraph returned an error body on the recall path (%s): %s",
            type(e).__name__,
            e,
        )
        return [], e


async def search_facts(
    query: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    query_embedding: Optional[list[float]] = None,
    lsh_hasher: Optional[LSHHasher] = None,
    max_candidates: int = 250,
    top_k: int = 8,
    include_embeddings: bool = True,
    remake_vectors: bool = True,
) -> list[RerankerResult]:
    """Search for facts using blind indices + reranking.

    ``include_embeddings=False`` skips downloading candidate embeddings. Only
    for callers that pass no ``query_embedding`` and don't read
    ``RerankerResult.embedding``: without a query vector the reranker scores
    every cosine as 0, so the ranking is identical (#647).
    """
    # Normalize owner address to lowercase for subgraph Bytes! type
    owner = owner.lower() if owner else owner

    # Keyed trapdoors (internal#573): stems + entity tags (+ keyed LSH when an
    # embedding is present), final sorted list straight from core. Entity
    # names are the heuristic extraction (entity_extract.extract_query_entities);
    # we err toward recall -- rerank filters false positives.
    all_trapdoors = blind_tags.query_trapdoors(
        keys,
        query,
        query_embedding=query_embedding if query_embedding else None,
        lsh_hasher=lsh_hasher,
        entity_names=extract_query_entities(query),
    )

    if not all_trapdoors and not query.strip():
        return []

    # Split trapdoors into small batches
    chunks: list[list[str]] = []
    for i in range(0, len(all_trapdoors), DEFAULT_TRAPDOOR_BATCH_SIZE):
        chunks.append(all_trapdoors[i : i + DEFAULT_TRAPDOOR_BATCH_SIZE])

    # Query subgraph via relay
    # Read-denial surfacing (#662) — a generic outage (5xx/transport/401)
    # still degrades per-chunk (partial results beat none), but if *every*
    # query fails we must not silently report "vault empty". Track whether
    # any query succeeded so we can raise instead of returning [] below.
    ok_queries = 0
    last_error: Optional[Exception] = None

    # #647: a typical chat message makes ~11 trapdoor batches. Awaiting them
    # one by one, each carrying full fact payloads, took 6-18 s on
    # production — past Hermes' 8 s prefetch budget. Now the batches (ids
    # only) and the broadened query go out concurrently, then each missing
    # payload is fetched once. The first batch goes alone so a read denial
    # still stops the fan-out after one request (#662). Ids are merged in
    # batch order, so the candidate set matches the sequential version.
    sem = asyncio.Semaphore(SEARCH_QUERY_CONCURRENCY)

    # After a refusal nothing more is sent; after no answer in time, no more
    # index reads (the rows already found are still loaded).
    refused: list[Exception] = []
    silent: list[Exception] = []

    def _is_refusal(e: Exception) -> bool:
        # SignInFailed: the sign-in stands in the way, the request never left.
        return isinstance(e, (RelayReadBlocked, SignInFailed, SignInClosed)) or (
            isinstance(e, RelayReadError) and e.status_code in (401, 403, 426, 429)
        )

    def _is_final(e: Exception) -> bool:
        return _is_refusal(e) or isinstance(e, httpx.TimeoutException)

    async def _send(query_text: str, variables: dict, index: bool) -> dict:
        stopped = refused or (silent if index else [])
        if stopped:
            raise stopped[0].with_traceback(None)
        try:
            return await relay.query_subgraph(query_text, variables)
        except Exception as e:
            if _is_final(e):
                (refused if _is_refusal(e) else silent).append(e)
            raise

    async def _bounded(query_text: str, variables: dict, index: bool = True) -> dict:
        async with sem:
            return await _send(query_text, variables, index)

    def _raise_if_fatal(results: list) -> None:
        # Reads are paused (quota / rate limit): surface the denial rather
        # than degrading to partial results. Anything that isn't an
        # ``Exception`` (cancellation) propagates unchanged.
        for result in results:
            if isinstance(result, RelayReadBlocked) or (
                isinstance(result, BaseException) and not isinstance(result, Exception)
            ):
                raise result

    def _batch_page(chunk: list[str]):
        return _bounded(
            SEARCH_QUERY,
            {"trapdoors": chunk, "owner": owner, "first": DEFAULT_PAGE_SIZE},
        )

    async def _single_pages(group: list[list[str]]) -> list:
        results = list(
            await asyncio.gather(*map(_batch_page, group), return_exceptions=True)
        )
        _raise_if_fatal(results)
        return results

    broadened_query = (
        BROADENED_SEARCH_QUERY
        if include_embeddings
        else BROADENED_SEARCH_QUERY_NO_EMBEDDING
    )
    broadened_vars = {"owner": owner, "first": min(max_candidates, 1000)}
    broadened_task: Optional[asyncio.Future] = None

    def _page_error(page) -> Optional[Exception]:
        return page if isinstance(page, Exception) else _recall_rows(page, "blindIndexes")[1]

    async def _group_pages(group: list[list[str]]) -> list:
        """One body or exception per chunk of ``group``, asked in one request.
        A failed or partial answer is thrown away whole and the chunks are
        asked one by one, once. A read refusal is raised: no second try."""
        nonlocal group_failed, fell_back, broadened_task
        if not group:
            return []
        if len(group) == 1 or group_failed:
            return await _single_pages(group)
        variables: dict = {"owner": owner, "first": DEFAULT_PAGE_SIZE}
        variables.update({f"t{i}": chunk for i, chunk in enumerate(group)})
        try:
            async with sem:
                # Another group may have failed while this one waited.
                skip = group_failed
                if not skip:
                    answer = await _send(
                        _grouped_search_query(len(group)), variables, True
                    )
            if not skip:
                data = parse_subgraph_data(answer)
                rows = [data.get(f"c{i}") for i in range(len(group))]
                if not all(isinstance(r, list) for r in rows):
                    raise SubgraphQueryError("grouped search answer is incomplete")
                return [{"data": {"blindIndexes": r}} for r in rows]
        except RelayReadBlocked:
            raise
        except Exception as e:  # noqa: BLE001 - anything but a read refusal
            if _is_final(e):
                return [e] * len(group)  # smaller requests could not do better
            group_failed = True
            logger.info(
                "Grouped search failed (%s); asking its %d chunks one by one",
                type(e).__name__, len(group),
            )
            fell_back = True
            if group is groups[0]:
                # The broadened query goes out with the first fallback: it may
                # answer when the index queries don't. Outside ``sem``, so it
                # does not wait behind the chunks.
                broadened_task = asyncio.ensure_future(
                    _send(broadened_query, broadened_vars, False)
                )
            return await _single_pages(group)
        return await _single_pages(group)

    groups = [
        chunks[i : i + SEARCH_SUBQUERIES_PER_REQUEST]
        for i in range(0, len(chunks), SEARCH_SUBQUERIES_PER_REQUEST)
    ] or [[]]  # stop words only, no embedding: no tags, so only the broadened query
    # One failed group and no other group is tried: in an outage each would
    # wait out the relay's timeout twice.
    group_failed = fell_back = False
    try:
        # The first request goes alone, so a read denial stops the fan-out (#662).
        first_pages: list = await _group_pages(groups[0])
        _raise_if_fatal(first_pages)
        errors = [_page_error(p) for p in first_pages]
        # Neither the group nor any of its chunks answered: ask no other chunk.
        # The broadened query alone may still give recent memories.
        dead = bool(fell_back or refused or silent) and all(errors)
        other_groups = [] if dead else groups[1:]
        *group_results, broadened = await asyncio.gather(
            *map(_group_pages, other_groups),
            broadened_task
            if broadened_task is not None
            else _bounded(broadened_query, broadened_vars, False),
            return_exceptions=True,
        )
    finally:
        # Left by a refusal or a cancel: end the task and take its result.
        if broadened_task is not None:
            broadened_task.cancel()
            await asyncio.gather(broadened_task, return_exceptions=True)
    _raise_if_fatal([*group_results, broadened])
    if dead and (isinstance(broadened, Exception) or _recall_rows(broadened, "facts")[1]):
        logger.warning("Search stopped, no query answered: %s", type(errors[-1]).__name__)
        raise errors[-1]
    for group, result in zip(other_groups, group_results):
        first_pages += [result] * len(group) if isinstance(result, Exception) else result
    _raise_if_fatal(first_pages)

    hit_ids: dict[str, None] = {}  # ordered set: batch order, first hit wins
    payloads: dict[str, dict] = {}

    def _note_hit(fact: Optional[dict]) -> None:
        if fact and fact.get("id"):
            hit_ids.setdefault(fact["id"], None)
            # A response that already carries the payload needs no re-fetch.
            if fact.get("encryptedBlob") and fact.get("isActive", True):
                payloads.setdefault(fact["id"], fact)

    cut_short: list[list[str]] = []
    for chunk, data in zip(chunks, first_pages):
        try:
            if isinstance(data, Exception):
                raise data
            entries, row_err = _recall_rows(data, "blindIndexes")
            if row_err is not None:
                last_error = row_err
                continue
            for entry in entries:
                _note_hit(entry.get("fact"))

            # Pagination for saturated batches
            if len(entries) >= DEFAULT_PAGE_SIZE:
                last_id = ""
                finished = False
                while len(hit_ids) < max_candidates:
                    page_data = await _bounded(
                        PAGINATE_QUERY,
                        {
                            "trapdoors": chunk,
                            "owner": owner,
                            "first": DEFAULT_PAGE_SIZE,
                            "lastId": last_id,
                        },
                    )
                    page_entries, row_err = _recall_rows(page_data, "blindIndexes")
                    if row_err is not None:
                        last_error = row_err
                        finished = True  # ask nothing more about this chunk
                        break
                    for entry in page_entries:
                        _note_hit(entry.get("fact"))
                    if len(page_entries) < DEFAULT_PAGE_SIZE:
                        finished = True
                        break
                    last_id = page_entries[-1]["id"]
                if not finished and len(chunk) > 1:
                    cut_short.append(chunk)
            ok_queries += 1
        except RelayReadBlocked:
            raise
        except Exception as e:
            logger.warning("Trapdoor batch query failed (owner=%s): %s", owner, e)
            last_error = e
            continue

    # A chunk that the pool stopped may hide the rows of its rarer tags behind a
    # common one. Ask each tag alone (grouped, like the chunks). A tag whose own
    # page is full adds nothing to what the chunk gave.
    parts = [[tag] for chunk in cut_short for tag in chunk]
    part_pages = await asyncio.gather(
        *(
            _group_pages(parts[i : i + SEARCH_SUBQUERIES_PER_REQUEST])
            for i in range(0, len(parts), SEARCH_SUBQUERIES_PER_REQUEST)
        ),
        return_exceptions=True,
    )
    _raise_if_fatal(list(part_pages))
    for pages in part_pages:
        for page in [pages] if isinstance(pages, Exception) else pages:
            _raise_if_fatal([page])
            entries, row_err = (
                ([], page) if isinstance(page, Exception) else _recall_rows(page, "blindIndexes")
            )
            if row_err is not None:
                last_error = row_err
            elif len(entries) < DEFAULT_PAGE_SIZE:
                for entry in entries:
                    _note_hit(entry.get("fact"))

    # Always run broadened search and merge — ensures vocabulary mismatches
    # (e.g., "preferences" vs "prefer") don't cause recall failures.
    # The reranker handles scoring; extra cost is ~1 GraphQL query per recall.
    # Its payloads also spare re-fetching those facts below.
    broadened_ids: list[str] = []
    try:
        if isinstance(broadened, Exception):
            raise broadened
        broadened_rows, row_err = _recall_rows(broadened, "facts")
        if row_err is not None:
            raise row_err
        for fact in broadened_rows:
            if fact and fact.get("isActive", True):
                payloads.setdefault(fact["id"], fact)
                broadened_ids.append(fact["id"])
        ok_queries += 1
    except RelayReadBlocked:
        raise
    except Exception as e:
        logger.warning("Broadened search failed (owner=%s): %s", owner, e)
        last_error = e

    # Rows with vectors, loaded earlier in this store cycle.
    shared = (_SHARED_ROWS.get() or {}).get("rows") if include_embeddings else None
    if shared is not None:
        for fid in hit_ids:
            if (owner, fid) in shared:
                payloads.setdefault(fid, shared[owner, fid])
    missing = [fid for fid in hit_ids if fid not in payloads]
    id_batches = [
        missing[i : i + FACT_FETCH_BATCH_SIZE]
        for i in range(0, len(missing), FACT_FETCH_BATCH_SIZE)
    ]
    with follow_up():
        fetched = await asyncio.gather(
            *(
                _bounded(
                    FACTS_BY_IDS_QUERY if include_embeddings else FACTS_BY_IDS_QUERY_NO_EMBEDDING,
                    {"ids": ids, "owner": owner, "first": len(ids)},
                    False,
                )
                for ids in id_batches
            ),
            return_exceptions=True,
        )
    _raise_if_fatal(list(fetched))
    if refused:
        # A refused search is an error, also when rows were found before or are shared.
        raise refused[0].with_traceback(None)
    for data in fetched:
        if isinstance(data, Exception):
            # Those candidates drop out; the rest still rank.
            logger.warning("Fact payload fetch failed (owner=%s): %s", owner, data)
            last_error = data
            continue
        rows, row_err = _recall_rows(data, "facts")
        if row_err is not None:
            last_error = row_err
            continue
        for fact in rows:
            if fact and fact.get("isActive", True):
                payloads.setdefault(fact["id"], fact)
                if shared is not None and len(shared) < MAX_SHARED_ROWS:
                    shared[owner, fact["id"]] = fact

    if last_error is not None:
        note_lost()

    # Raw subgraph ids end here: candidates carry the payload id (V1 + V2).
    all_facts = _fact_ids.by_payload_id(
        owner, (payloads[fid] for fid in [*hit_ids, *broadened_ids] if fid in payloads)
    )

    if not all_facts:
        # A total outage (every query failed generically — 5xx, transport,
        # 401) must not read as "vault empty". Only return [] when at least
        # one query actually succeeded and simply found nothing. Hits whose
        # payloads all failed to load are an outage too, not an empty vault.
        if (ok_queries == 0 or hit_ids) and last_error is not None:
            raise last_error
        return []

    # Decrypt candidates and build reranker input
    candidates: list[RerankerCandidate] = []
    skipped_stub_ids: list[str] = []
    for fact_id, fact in all_facts.items():
        try:
            encrypted_blob_hex = fact.get("encryptedBlob", "")
            # Stub / tombstone blobs (encryptedBlob == "0x00" or all-zero
            # hex) are supersede markers the relay writes when a fact is
            # auto-resolved.  Decrypting them always fails with
            # "Encrypted data too short" and pollutes recall logs with a
            # WARN per stale ID per recall — observed on legacy QA vault
            # with ~9 stubs from rc-era pin/supersede flows.  Filter
            # pre-decrypt; emit a single aggregate INFO at the end.
            #
            # Mirrors ``isStubBlob`` in ``skill/plugin/digest-sync.ts``.
            if is_stub_blob_hex(encrypted_blob_hex):
                skipped_stub_ids.append(fact_id)
                continue
            # Subgraph returns 0x-prefixed hex
            if encrypted_blob_hex.startswith("0x"):
                encrypted_blob_hex = encrypted_blob_hex[2:]
            encrypted_b64 = base64.b64encode(bytes.fromhex(encrypted_blob_hex)).decode(
                "ascii"
            )
            decrypted_blob = decrypt(encrypted_b64, keys.encryption_key)
            if is_digest_blob(decrypted_blob):
                continue
            doc = read_claim_from_blob(decrypted_blob)
            text = doc["text"]
            # PRD-04 F1 / DEP-5: pin state feeds the reranker's pin boost and
            # the contradiction resolver; entity refs let the resolver find
            # the shared entity it requires.
            candidate_pinned = bool(_core.is_pinned_claim(decrypted_blob))
            candidate_entities = entity_refs_from_blob(decrypted_blob) or None

            emb: Optional[list[float]] = None
            encrypted_emb = fact.get("encryptedEmbedding")
            if encrypted_emb:
                try:
                    emb = decrypt_embedding(encrypted_emb, keys.encryption_key)
                except Exception:
                    pass

            if emb and len(emb) != get_embedding_dims() and not remake_vectors:
                emb = None  # words still find it
            elif emb and len(emb) != get_embedding_dims():
                try:
                    emb = await asyncio.to_thread(get_embedding, text)
                except Exception as e:
                    logger.debug("re-embed failed for a recall candidate: %s", type(e).__name__)
                    emb = None  # degrade: candidate ranks on BM25 only

            # Importance comes from the decrypted blob (int 1-10), never from
            # the on-chain decayScore, which is a liveness flag only (#789).
            blob_importance = doc.get("importance", 5)

            # Prefer createdAt (per-fact client time, backdated for imports)
            # over timestamp (block time); a missing, "0" or unparseable
            # createdAt falls back to timestamp.
            created_at = parse_subgraph_timestamp(
                fact.get("createdAt")
            ) or parse_subgraph_timestamp(fact.get("timestamp"))

            # Surface the v1 source from decrypted blob metadata so Tier 1
            # source-weighted reranking can multiply the fused score.
            # Legacy v0 blobs have no v1 source — set None so the reranker
            # applies LEGACY_CLAIM_FALLBACK_WEIGHT (0.85).
            meta = doc.get("metadata", {}) if isinstance(doc.get("metadata"), dict) else {}
            candidate_source: Optional[str] = meta.get("source") if isinstance(meta.get("source"), str) else None

            # #425 — carry a filtered provenance subset through the reranker
            # so recall output can expose where a memory came from (imports
            # tag import_source + session_id since #356/#363).
            # #317 — ``agent_name`` rides the same passthrough so recall can
            # render "John (Hermes)".
            extra_meta = {
                k: meta[k]
                for k in ("import_source", "session_id", "subtype", "agent_name")
                if isinstance(meta.get(k), str) and meta.get(k)
            }
            if meta.get("scope") not in (None, "", "unspecified"):
                extra_meta["scope"] = meta["scope"]

            candidates.append(
                RerankerCandidate(
                    id=fact_id,
                    text=text,
                    embedding=emb,
                    importance=blob_importance,
                    created_at=created_at,
                    category=recall_type(doc.get("category", "fact")),
                    source=candidate_source,
                    metadata=extra_meta or None,
                    pinned=candidate_pinned,
                    entities=candidate_entities,
                    said_at=said_at(decrypted_blob),
                )
            )
        except Exception as e:
            logger.warning("Failed to decrypt candidate %s: %s", fact_id, type(e).__name__)
            continue

    if skipped_stub_ids:
        # Aggregate INFO instead of per-fact WARN spam.  Truncate to keep
        # log lines reasonable when a vault has many tombstones.
        sample = ", ".join(skipped_stub_ids[:5])
        suffix = f" (+{len(skipped_stub_ids) - 5} more)" if len(skipped_stub_ids) > 5 else ""
        logger.info(
            "Skipped %d stub/tombstone blob(s) during recall: %s%s",
            len(skipped_stub_ids),
            sample,
            suffix,
        )

    if not candidates:
        return []

    # Retrieval v2 Tier 1 source-weighting: OFF by default as of 2026-06-08
    # (benchmark showed tie-or-worse; see APPLY_SOURCE_WEIGHTS_DEFAULT).
    return rerank(
        query,
        query_embedding,
        candidates,
        top_k=top_k,
        apply_source_weights=APPLY_SOURCE_WEIGHTS_DEFAULT,
        pin_boost=PIN_BOOST_DEFAULT,
    )


async def forget_fact(
    fact_id: str,
    owner: str,
    relay: RelayClient,
    eoa_private_key: Optional[bytes] = None,
    eoa_address: Optional[str] = None,
    sender: Optional[str] = None,
    chain_id: int = 84532,
    data_edge_address: Optional[str] = None,
    profile: str = "background",
    deadline_s: Optional[float] = None,
) -> ForgetResult:
    """Write a tombstone on-chain to soft-delete a fact.

    ``fact_id`` may be the payload id or the V2 subgraph id; another account's
    id raises ``ValueError`` before anything is sent. The result (truthy on a
    landed write) carries ``partial: True`` when the subgraph did not show the
    fact as inactive within the timeout. A missing row is not a confirmation.

    Parameters
    ----------
    eoa_private_key : bytes
        32-byte EOA private key for UserOp signing.
    eoa_address : str
        EOA address that owns the Smart Account.
    sender : str
        Smart Account (CREATE2) address.  Falls back to ``owner`` if not set.
    chain_id : int
        Target chain (84532 = Base Sepolia, 100 = Gnosis).
    """
    if eoa_private_key is None or eoa_address is None:
        raise ValueError(
            "eoa_private_key and eoa_address are required for UserOp signing"
        )

    smart_account = sender or owner
    fact_id = _fact_ids.own_payload_id(smart_account, fact_id)
    tombstone_bytes = encode_tombstone_protobuf_keyed(fact_id, owner)

    result = ForgetResult(success=True, fact_id=fact_id)
    try:
        await build_and_send_userop(
            sender=smart_account,
            eoa_address=eoa_address,
            eoa_private_key=eoa_private_key,
            protobuf_payload=tombstone_bytes,
            relay_url=relay.relay_url,
            auth=relay.auth,
            wallet_address=smart_account,
            chain_id=chain_id,
            client_id=relay.client_id,
            session_id=relay.session_id,
            data_edge_address=data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
        )
        # Read-after-write: wait until the subgraph has flipped the fact's
        # isActive bit. A timeout is not a failure (the chain write
        # succeeded): it is reported as ``partial``.
        from .confirm_indexed import confirm_indexed as _confirm_indexed
        indexed = False
        try:
            indexed = await _confirm_indexed(
                fact_id, relay, owner=smart_account, expect="inactive", unmined=True
            )
            if not indexed:
                logger.info(
                    "forget_fact: chain write succeeded for %s but subgraph "
                    "indexer did not confirm tombstone within timeout; "
                    "follow-up recall/export may briefly show stale state",
                    fact_id,
                )
        except Exception:
            # Confirm helper failures must NEVER mask a successful chain write.
            pass
        if not indexed:
            result["partial"] = True
        return result
    except Exception as e:
        # Not raised: callers read ``success``. The class only, no message.
        logger.warning(
            "forget_fact: tombstone for %s not confirmed (%s); the fact may still be active",
            fact_id, type(e).__name__,
        )
        return ForgetResult(success=False, fact_id=fact_id)


# ---------------------------------------------------------------------------
# Phase 2 Slice 2e — pin_fact / unpin_fact
# ---------------------------------------------------------------------------


# Short-key ⇄ long-name mapping for ClaimStatus (see claims.rs)
_STATUS_SHORT_TO_LONG = {
    "a": "active",
    "s": "superseded",
    "r": "retracted",
    "c": "contradicted",
    "p": "pinned",
}


def _status_long_name(short: str | None) -> str:
    """Translate a ClaimStatus short key to its human-readable name.

    Default (missing / unrecognized) is ``"active"`` — matches the Rust
    ``ClaimStatus::default()``.
    """
    if not short:
        return "active"
    return _STATUS_SHORT_TO_LONG.get(short, "active")


# ---------------------------------------------------------------------------
# Pin / retype guard (internal#573, index scheme 1)
# ---------------------------------------------------------------------------

#: Do not suggest saving
#: the memory again: re-storing old text would create a twin.
INDEX_SCHEME_UNCONFIRMED_MSG = "This cannot be done right now. Nothing was changed."

#: The memory is there and has no index scheme 1: it can never be changed here.
INDEX_SCHEME_OLDER_MSG = (
    "An older version of TotalReclaw saved this memory, so it cannot be "
    "changed here. Nothing was changed."
)

INDEX_SCHEME_UNCONFIRMED_CODE = "index_scheme_unconfirmed"


FACT_REMOVED_MSG = "This memory was already removed. Nothing was changed."


class IndexSchemeUnconfirmedError(ValueError):
    """Raised by pin/unpin when the target fact is not confirmed keyed."""

    def __init__(self, message: str = INDEX_SCHEME_UNCONFIRMED_MSG):
        super().__init__(message)


class FactRemovedError(ValueError):
    """The row is there and no longer active: somebody removed it meanwhile."""

    def __init__(self, message: str = FACT_REMOVED_MSG):
        super().__init__(message)


def refuse_removed(fact: Any) -> None:
    if isinstance(fact, dict) and fact.get("isActive") is False:
        logger.warning("index-scheme guard refused: removed")
        raise FactRemovedError()


def _unconfirmed_reason(fact: Any, owner: str) -> Optional[str]:
    """Why a row of :data:`FACT_BY_ID_QUERY_WITH_SCHEME` is not confirmed index
    scheme 1 (``None`` when it is). No row, another account's row, a scheme
    other than 1 and no scheme at all all refuse: fail closed."""
    if not isinstance(fact, dict):
        return "not_found"
    if str(fact.get("owner") or "").lower() != str(owner or "").lower():
        return "owner_mismatch"
    scheme = fact.get("indexScheme")
    if isinstance(scheme, bool) or scheme != 1:
        return "not_keyed"
    return None


async def require_keyed_fact(
    fact_id: str,
    owner: str,
    relay: RelayClient,
    *,
    wrote_here: Optional[Callable[[str], bool]] = None,
    fact: Optional[dict] = None,
) -> None:
    """Refuse unless the fact is confirmed to be index-scheme 1 (fail closed).

    ``indexScheme`` is read from the fact lookup of #874 with the field
    selected (:data:`FACT_BY_ID_QUERY_WITH_SCHEME`): ``fact_id`` may be the
    payload id or the V2 subgraph id, and another account's id is refused
    before any read. A caller that already fetched the row hands it in as
    ``fact``; the guard then sends no query at all.

    Facts this process wrote (``wrote_here(fact_id)`` true) skip the lookup:
    this process only encodes keyed payloads. Anything else is refused:
    a missing fact, owner mismatch, ``indexScheme`` other than 1, a GraphQL
    error (a subgraph without the field), a malformed body or any relay
    error raises :class:`IndexSchemeUnconfirmedError`. A read block
    (:class:`RelayReadBlocked`) propagates unchanged. Logs a reason code
    only, never fact content or query bodies.
    """
    refuse_removed(fact)
    if wrote_here is not None and wrote_here(fact_id):
        logger.debug("index-scheme guard: written_here")
        return
    reason: Optional[str] = None
    if fact is None:
        try:
            payload_id = _fact_ids.own_payload_id(owner, fact_id)
        except ValueError:
            reason = "foreign_id"
        else:
            try:
                fact = await _fetch_fact_by_id(payload_id, owner, relay, with_scheme=True)
            except RelayReadBlocked:
                raise
            except Exception:
                reason = "query_error"
    if reason is None:
        if str((fact or {}).get("owner") or "").lower() == str(owner or "").lower():
            refuse_removed(fact)
        reason = _unconfirmed_reason(fact, owner)
    if reason is not None:
        logger.warning("index-scheme guard refused: %s", reason)
        if reason == "not_keyed":
            raise IndexSchemeUnconfirmedError(INDEX_SCHEME_OLDER_MSG)
        raise IndexSchemeUnconfirmedError()


async def _fetch_fact_by_id(
    fact_id: str,
    owner: str,
    relay: RelayClient,
    *,
    with_scheme: bool = False,
) -> Optional[dict]:
    """Fetch a single fact's on-chain record via the subgraph, on V1 and V2.

    ``fact_id`` may be the payload id or the V2 subgraph id. Returns the row
    (its ``id`` is the raw subgraph id: do not let it leave the caller) or
    ``None`` when the subgraph answered without one. Raises ``ValueError``
    before any read for an empty id or another account's id, and
    ``SubgraphQueryError`` for any body that is not a readable answer: "pin
    state unreadable" must never look like "fact absent" (PRD-04 DEP-5).

    ``with_scheme=True`` selects ``indexScheme`` too (the row the pin / retype
    guard reads, internal#573); it fails on a subgraph without the field.
    """
    ids = _fact_ids.lookup_ids(owner, fact_id)
    query = FACT_BY_ID_QUERY_WITH_SCHEME if with_scheme else FACT_BY_ID_QUERY
    data = await relay.query_subgraph(
        query, {"ids": ids, "owner": owner.lower()}
    )
    # An index without the field: the four changes cannot be made. Not "the
    # memory service cannot be reached".
    if with_scheme and isinstance(data, dict) and "indexScheme" in str(data.get("errors") or ""):
        raise IndexSchemeUnconfirmedError()
    # Categorical message only; never echo the body, which may carry indexer
    # diagnostics (pin-guard log hygiene, PRD-04 DEP-5; internal#559).
    parse_subgraph_data(data)
    try:
        return _fact_ids.select_fact_row(owner, fact_id, data)
    except ValueError as e:
        raise SubgraphQueryError(str(e)) from None


def _has_raw_pin_sentinel(decrypted: str) -> bool:
    """Pin sentinel check on raw JSON, for blobs core cannot parse as a claim.

    Fail-closed fallback for the pin guard only (PRD-04 DEP-5): a pinned blob
    written by a newer client (e.g. an enum value this core does not know)
    must still count as pinned. Recall ranking uses core alone.
    """
    try:
        obj = _json.loads(decrypted)
    except (ValueError, TypeError):
        return False
    if not isinstance(obj, dict):
        return False
    return obj.get("pin_status") == "pinned" or obj.get("st") == "p"


async def get_fact_pin_status(
    fact_id: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
) -> bool:
    """Is on-chain fact ``fact_id`` pinned right now? (PRD-04 F1 / DEP-5)

    ``True`` iff the fact is active and its decrypted blob is pinned
    per ``totalreclaw_core.is_pinned_claim`` (v1.1 ``pin_status == "pinned"``
    or v0 ``st == "p"``) or, for a blob core cannot parse, carries one of
    those sentinels. An inactive fact and a tombstone stub are ``False`` --
    tombstoning them again cannot hurt a pin.

    Raises :class:`FactNotFoundError` when the subgraph has no row: the fact may
    be pinned on a deployment that did not answer, or not indexed yet. Raises
    also for another account's id, on any relay error (including
    :class:`RelayReadBlocked`), on an unreadable subgraph body and on decrypt
    failure. Callers MUST treat a raise as "pin state unknown" and fail closed
    (see ``agent/pin_guard.py``).
    """
    if not isinstance(fact_id, str) or not fact_id.strip():
        raise ValueError("fact_id must be a non-empty string")
    fact = await _fetch_fact_by_id(fact_id.strip(), owner, relay)
    if not fact:
        raise FactNotFoundError()
    if fact.get("isActive") is False:
        return False
    blob_hex = fact.get("encryptedBlob", "") or ""
    if is_stub_blob_hex(blob_hex):
        return False
    if blob_hex.startswith(("0x", "0X")):
        blob_hex = blob_hex[2:]
    try:
        blob_b64 = base64.b64encode(bytes.fromhex(blob_hex)).decode("ascii")
        decrypted = decrypt(blob_b64, keys.encryption_key)
    except Exception as e:
        raise _fact_ids.FactUnreadableError() from e
    if _core.is_pinned_claim(decrypted):
        return True
    return _has_raw_pin_sentinel(decrypted)


def blob_source(decrypted: str) -> str:
    """The v1 ``source`` of a decrypted claim, or ``"user-inferred"`` when the
    blob has none or an unknown one (internal#928).

    A blob from before v1 carries its source *agent* in that field, not a
    provenance, so it reads as ``user-inferred``: the value :func:`read_blob_unified`
    and core's ``MemorySource::from_str_lossy`` give it.
    """
    try:
        obj = _json.loads(decrypted)
    except (ValueError, TypeError):
        return "user-inferred"
    if not is_v1_rewrite_blob(obj):
        return "user-inferred"
    source = obj.get("source")
    source = source.strip().lower() if isinstance(source, str) else ""
    return source if source in VALID_MEMORY_SOURCES else "user-inferred"


async def get_fact_source(
    fact_id: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
) -> str:
    """Where the stored fact ``fact_id`` comes from (internal#928).

    Returns its v1 ``source``: ``user`` for a fact the user said, or
    ``user-inferred`` / ``assistant`` / ``external`` / ``derived`` for an
    inference, the assistant's words, an import or a summary (see
    :func:`blob_source`).

    Raises :class:`FactNotFoundError` when the subgraph has no row: the fact
    may be stored on a deployment that did not answer, or not indexed yet.
    Raises also for a tombstone, for another account's id, on any relay error
    (including :class:`RelayReadBlocked`), on an unreadable subgraph body and
    on decrypt failure. Callers MUST treat a raise as "source unknown" and
    fail closed (see ``_protected_target_reason`` in ``agent/lifecycle.py``).
    """
    if not isinstance(fact_id, str) or not fact_id.strip():
        raise ValueError("fact_id must be a non-empty string")
    fact = await _fetch_fact_by_id(fact_id.strip(), owner, relay)
    if not fact:
        raise FactNotFoundError()
    blob_hex = fact.get("encryptedBlob", "") or ""
    if is_stub_blob_hex(blob_hex):
        raise _fact_ids.FactUnreadableError()
    if blob_hex.startswith(("0x", "0X")):
        blob_hex = blob_hex[2:]
    try:
        blob_b64 = base64.b64encode(bytes.fromhex(blob_hex)).decode("ascii")
        decrypted = decrypt(blob_b64, keys.encryption_key)
    except Exception as e:
        raise _fact_ids.FactUnreadableError() from e
    return blob_source(decrypted)


async def fact_removed(fact_id: str, owner: str, relay: RelayClient) -> bool:
    """True only when the subgraph has this account's row and it is removed
    (inactive or a tombstone). A missing row is False: it may not be indexed
    yet. Raises on a relay error."""
    fact = await _fetch_fact_by_id(fact_id, owner, relay)
    return bool(fact) and (
        fact.get("isActive") is False
        or is_stub_blob_hex(fact.get("encryptedBlob", "") or "")
    )


async def get_fact_state(
    fact_id: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
) -> dict:
    """State of on-chain fact ``fact_id`` for a caller that names it as a target.

    Returns ``{"active": bool, "pinned": bool}``. ``active`` is False for a
    missing fact, a fact of another owner, an inactive fact and a tombstone
    stub, so the caller cannot tell those apart (it must not reveal whether
    another account's id exists). ``pinned`` is read like
    :func:`get_fact_pin_status`. Raises for an id with another account's
    prefix, on a relay error or a malformed subgraph body; callers treat a
    raise as "unknown" and change nothing.
    """
    if not isinstance(fact_id, str) or not fact_id.strip():
        raise ValueError("fact_id must be a non-empty string")
    fact = await _fetch_fact_by_id(fact_id.strip(), owner, relay)
    if not fact:
        return {"active": False, "pinned": False}
    if fact.get("isActive") is False:
        return {"active": False, "pinned": False}
    blob_hex = fact.get("encryptedBlob", "") or ""
    if is_stub_blob_hex(blob_hex):
        return {"active": False, "pinned": False}
    if blob_hex.startswith(("0x", "0X")):
        blob_hex = blob_hex[2:]
    blob_b64 = base64.b64encode(bytes.fromhex(blob_hex)).decode("ascii")
    decrypted = decrypt(blob_b64, keys.encryption_key)
    pinned = bool(_core.is_pinned_claim(decrypted)) or _has_raw_pin_sentinel(decrypted)
    return {"active": True, "pinned": pinned}


async def fetch_fact_plaintext(
    fact_id: str,
    owner: str,
    relay: RelayClient,
    keys: DerivedKeys,
) -> Optional[dict]:
    """Fetch one fact by id and decrypt it in memory.

    Returns ``{"id", "text", "embedding", "pinned"}`` (``embedding`` may be
    ``None``; ``pinned`` is read from the blob already decrypted here),
    or ``None`` when the fact is missing, belongs to another owner, is a
    digest blob, or cannot be decrypted. Used by ``forget`` to snapshot the
    fact for the client-side forget ledger (internal#605) before it is
    tombstoned. Never raises.
    """
    try:
        fact = await _fetch_fact_by_id(fact_id, owner, relay)
        if not fact:
            return None
        blob_hex = fact.get("encryptedBlob", "") or ""
        if blob_hex.startswith("0x"):
            blob_hex = blob_hex[2:]
        if not blob_hex:
            return None
        decrypted = decrypt(
            base64.b64encode(bytes.fromhex(blob_hex)).decode("ascii"),
            keys.encryption_key,
        )
        if is_digest_blob(decrypted):
            return None
        text = read_claim_from_blob(decrypted).get("text") or ""
        if not text:
            return None
        embedding: Optional[list[float]] = None
        enc_emb = fact.get("encryptedEmbedding")
        if enc_emb:
            try:
                embedding = decrypt_embedding(enc_emb, keys.encryption_key)
            except Exception:
                embedding = None
        if embedding and len(embedding) != get_embedding_dims():
            embedding = None
        try:
            pinned = bool(_core.is_pinned_claim(decrypted)) or _has_raw_pin_sentinel(
                decrypted
            )
        except Exception:
            pinned = False
        return {
            "id": _fact_ids.own_payload_id(owner, fact_id),
            "text": text, "embedding": embedding, "pinned": pinned,
        }
    except Exception as e:
        logger.debug("fetch_fact_plaintext(%s) failed: %s", fact_id, type(e).__name__)
        return None


def _decrypt_and_parse_claim(
    fact: dict,
    keys: DerivedKeys,
) -> dict:
    """Decrypt a fact's encrypted blob and parse it as a Claim dict.

    Handles both canonical Claim JSON (preferred) and legacy blob shapes
    by delegating to ``totalreclaw_core.parse_claim_or_legacy`` and then
    JSON-loading the normalized output. Raises ``ValueError`` on decrypt
    failure or malformed ciphertext.
    """
    encrypted_hex = fact.get("encryptedBlob", "") or ""
    if encrypted_hex.startswith("0x"):
        encrypted_hex = encrypted_hex[2:]
    if not encrypted_hex:
        raise ValueError("fact has empty encryptedBlob")
    try:
        encrypted_b64 = base64.b64encode(bytes.fromhex(encrypted_hex)).decode("ascii")
        decrypted = decrypt(encrypted_b64, keys.encryption_key)
    except Exception as e:  # pragma: no cover — exercised by bad-cipher paths
        raise ValueError(f"failed to decrypt fact blob: {e}") from e

    # parse_claim_or_legacy always returns a canonical Claim JSON string,
    # normalizing legacy blobs into the canonical short-key shape.
    normalized_json = _core.parse_claim_or_legacy(decrypted)
    claim = _json.loads(normalized_json)
    if not isinstance(claim, dict):
        raise ValueError("parsed claim is not a JSON object")
    return claim


# v0 short-key category → v0 memory-type token. Inverse of
# ``TYPE_TO_CATEGORY_V0`` in ``claims_helper.py``. Used by the pin/unpin
# path to upgrade a legacy short-key source blob into a v1 ``type`` field
# on the fly — mirrors ``skill/plugin/pin.ts::projectToV1``.
_V0_CATEGORY_TO_V0_TYPE: dict[str, str] = {
    "fact": "fact",
    "pref": "preference",
    "dec": "decision",
    "epi": "episodic",
    "goal": "goal",
    "ctx": "context",
    "sum": "summary",
    "rule": "rule",
    "ent": "fact",   # entity records fall back to "fact" on round-trip
    "dig": "summary",
    "claim": "claim",
}


def _project_source_to_v1(
    source_claim: dict, default_source_agent: str,
) -> dict:
    """Project a decrypted claim (v0 short-key OR v1 long-form) into the
    v1-shape dict needed to drive :func:`build_canonical_claim_v1`.

    Mirrors ``skill/plugin/pin.ts::projectToV1`` function-for-function so
    a Python-produced pinned blob is byte-equivalent to a plugin-produced
    pinned blob for the same input fact. The pin path in 2.2.2 always
    emits a v1.1 blob regardless of what the existing fact's blob shape
    was; v0 sources are upgraded on the fly per the legacy-mapping table.

    Unknown or missing fields fall back to defensible defaults:
      * ``source`` → ``"user-inferred"`` (Tier 1 reranker doesn't grant
        these the "user" trust boost; correct for legacy blobs with no
        explicit provenance signal)
      * ``type`` → ``"claim"``
      * ``importance`` → 5
      * ``confidence`` → 0.85

    Returns a dict with keys matching the :func:`build_canonical_claim_v1`
    attribute names.
    """
    # v1 source: schema_version "1.x" + long-form fields.
    if is_v1_rewrite_blob(source_claim):
        v1_type = source_claim["type"]
        if v1_type not in VALID_MEMORY_TYPES:
            v1_type = "claim"
        imp_raw = source_claim.get("importance")
        try:
            importance = int(imp_raw) if isinstance(imp_raw, (int, float)) else 5
        except (ValueError, TypeError):
            importance = 5
        importance = max(1, min(10, importance))
        conf_raw = source_claim.get("confidence")
        try:
            confidence = float(conf_raw) if isinstance(conf_raw, (int, float)) else 0.85
        except (ValueError, TypeError):
            confidence = 0.85
        raw_source = source_claim.get("source")
        v1_source = raw_source if isinstance(raw_source, str) and raw_source else "user-inferred"
        raw_scope = source_claim.get("scope")
        v1_scope = raw_scope if isinstance(raw_scope, str) and raw_scope else None
        raw_volatility = source_claim.get("volatility")
        v1_volatility = raw_volatility if isinstance(raw_volatility, str) and raw_volatility else None
        raw_reasoning = source_claim.get("reasoning")
        v1_reasoning = raw_reasoning if isinstance(raw_reasoning, str) and raw_reasoning else None
        v1_entities = source_claim.get("entities") if isinstance(source_claim.get("entities"), list) else None
        return {
            "text": source_claim["text"],
            "type": v1_type,
            "source": v1_source,
            "scope": v1_scope,
            "volatility": v1_volatility,
            "reasoning": v1_reasoning,
            "entities": v1_entities,
            "importance": importance,
            "confidence": confidence,
        }

    # v0 short-key source: {t, c, cf, i, sa, ea, ...} → upgrade to v1.
    text = source_claim.get("t") if isinstance(source_claim.get("t"), str) else ""
    v0_category = source_claim.get("c") if isinstance(source_claim.get("c"), str) else "fact"
    v0_type_token = _V0_CATEGORY_TO_V0_TYPE.get(v0_category, "fact")
    v1_type = V0_TO_V1_TYPE.get(v0_type_token, "claim")
    imp_raw = source_claim.get("i")
    try:
        importance = int(imp_raw) if isinstance(imp_raw, (int, float)) else 5
    except (ValueError, TypeError):
        importance = 5
    importance = max(1, min(10, importance))
    cf_raw = source_claim.get("cf")
    try:
        confidence = float(cf_raw) if isinstance(cf_raw, (int, float)) else 0.85
    except (ValueError, TypeError):
        confidence = 0.85

    # v0 `sa` was "source agent" (e.g. "openclaw-plugin"), not v1 provenance.
    # Heuristic upgrade — matches ``projectToV1`` in the TS plugin.
    sa = source_claim.get("sa") if isinstance(source_claim.get("sa"), str) else default_source_agent
    sa_lower = sa.lower() if isinstance(sa, str) else ""
    if "derived" in sa_lower or "digest" in sa_lower or "consolidat" in sa_lower:
        v1_source = "derived"
    elif "assistant" in sa_lower:
        v1_source = "assistant"
    elif "extern" in sa_lower or "mem0" in sa_lower or "import" in sa_lower:
        v1_source = "external"
    else:
        v1_source = "user-inferred"

    # v0 entities → v1 entity shape (short keys n/tp/r → long name/type/role).
    raw_entities = source_claim.get("e") if isinstance(source_claim.get("e"), list) else []
    v1_entities: list[dict] = []
    for e in raw_entities:
        if not isinstance(e, dict):
            continue
        name = e.get("n") if isinstance(e.get("n"), str) else ""
        ent_type = e.get("tp") if isinstance(e.get("tp"), str) else "concept"
        if not name:
            continue
        entity: dict = {"name": name, "type": ent_type}
        role = e.get("r") if isinstance(e.get("r"), str) else None
        if role:
            entity["role"] = role
        v1_entities.append(entity)

    return {
        "text": text,
        "type": v1_type,
        "source": v1_source,
        "scope": None,
        "volatility": None,
        "reasoning": None,
        "entities": v1_entities or None,
        "importance": importance,
        "confidence": confidence,
    }


class _ProjectedFact:
    """Lightweight attribute-carrier used to feed ``build_canonical_claim_v1``.

    That builder accepts either dicts or attribute-based objects (see
    ``claims_helper._attr``). Keeping this as a tiny local class avoids
    having to hand-craft a dict with every taxonomy field the builder
    reads — the builder silently falls back on missing attributes.
    """

    __slots__ = (
        "text", "type", "importance", "confidence", "source",
        "scope", "reasoning", "entities", "volatility",
    )

    def __init__(self, **kwargs):
        for k in self.__slots__:
            setattr(self, k, kwargs.get(k))


_FORGOTTEN_REFUSAL = "This memory was forgotten or replaced. Nothing was changed."


def _on_forgotten_list(ledger: Any, old_id: str, blob: str) -> bool:
    """``old_id``, or what its copy would hold, is on the forget list."""
    from .forget_guard import ForgetLedger

    if not isinstance(ledger, ForgetLedger):
        return False
    entries = ledger.entries()
    if not entries:
        return False
    if any(e.get("id") == old_id for e in entries):
        return True
    try:
        from totalreclaw_core import rows_hits

        return bool(json.loads(rows_hits(
            json.dumps([{"id": old_id, "blob": blob}]), json.dumps(entries)
        )))
    except Exception as e:  # not copied
        logger.warning("forget check of a rewrite failed (%s)", type(e).__name__)
        return True


def refuse_if_forgotten(
    recent: Any, old_id: str, new_id: str, blob: str, timestamp: str
) -> Optional[dict]:
    """A rewrite (pin / unpin / retype / set_scope) copies ``old_id`` to
    ``new_id``. Register the copy first, then refuse when a forget is removing
    the old row, so that one of the two always sees the other (#934). A row
    that holds what is on the forget list is not copied either.
    ``recent`` is the client's ``RecentWriteLedger``."""
    if recent is None:
        return None
    recent.record_blob(new_id, blob, timestamp, pending=True)
    if not recent.is_forgetting(old_id) and not _on_forgotten_list(
        getattr(recent, "forget_list", None), old_id, blob
    ):
        return None
    recent.record_blob(new_id, None)
    return {"success": False, "fact_id": old_id, "error": _FORGOTTEN_REFUSAL}


async def _change_claim_status(
    fact_id: str,
    target_status: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    eoa_private_key: Optional[bytes],
    eoa_address: Optional[str],
    sender: Optional[str],
    chain_id: int,
    lsh_hasher: Optional[LSHHasher],
    data_edge_address: Optional[str] = None,
    profile: str = "background",
    deadline_s: Optional[float] = None,
    recent: Any = None,
    wrote_here: Optional[Callable[[str], bool]] = None,
    state_dir: Optional[Path] = None,
) -> dict:
    """Shared implementation for ``pin_fact`` / ``unpin_fact``.

    Semantics (Wave 2a, 2026-04-20 — see also Bug #8 in
    ``docs/notes/QA-hermes-RC-2.2.1-20260420.md``):

    1. Fetch the existing fact by id via the subgraph.
    2. Decrypt + parse. Detect whether the source blob is v1 (long-form
       fields + ``schema_version``) or v0 (short-key).
    3. Idempotency guard — if the parsed status already matches
       ``target_status``, return a no-op result with no on-chain write.
       For v1 sources the status comes from ``pin_status``; for v0
       sources it comes from the short-key ``st`` sentinel.
    4. **New in 2.2.2** — project the source blob into v1 shape via
       :func:`_project_source_to_v1` (upgrading v0 → v1 on the fly when
       necessary), then build a fresh v1.1 ``MemoryClaimV1`` JSON blob
       with ``pin_status`` set ("pinned" for pin; "unpinned" for
       explicit unpin), ``superseded_by`` pointing at the old fact id,
       and a fresh claim id. Matches ``skill/plugin/pin.ts`` byte-for-byte.
    5. Encrypt the new blob and build a ``FactPayload`` carrying it,
       with ``version=PROTOBUF_VERSION_V4`` so the outer protobuf wrapper
       tags the write as v1 taxonomy.
    6. **New in 2.2.3** — submit tombstone (at default v=3; matches
       plugin behavior) + new fact (at v=4) as a SINGLE batched UserOp
       via :func:`totalreclaw.userop.build_and_send_userop_batch` (which
       wraps both calls in ``SimpleAccount.executeBatch(...)``). Prior to
       2.2.3 the helper issued two sequential ``build_and_send_userop``
       calls (nonces N and N+1), which raced against a Pimlico mempool
       quirk: the bundler occasionally accepted the nonce-N+1 op,
       returned a hash, and then never propagated it — leaving the user
       with a tombstoned old fact but no pinned replacement. Batching
       collapses the race (one nonce, one submission) and makes the pin
       atomic on-chain.

    Prior to 2.2.2 this helper emitted a short-key blob at the default
    protobuf v=3 for the new fact, which violated the v1 on-chain
    contract: the subgraph showed a v=3 tombstone with no companion v=4
    pinned claim. That was the QA Finding #8 ship-stopper.

    Returns ``{success, fact_id, new_fact_id, previous_status, new_status}``
    plus ``idempotent: True`` on no-op.

    Parameters
    ----------
    target_status : {"p", "a"}
        Compact short-key for the target ``ClaimStatus``. ``"p"`` means
        pin (emit ``pin_status: "pinned"``); ``"a"`` means unpin (emit
        ``pin_status: "unpinned"`` on the new v1 blob).
    """
    if not isinstance(fact_id, str) or not fact_id.strip():
        raise ValueError("fact_id must be a non-empty string")
    if eoa_private_key is None or eoa_address is None:
        raise ValueError(
            "eoa_private_key and eoa_address are required for UserOp signing"
        )
    if target_status not in ("a", "p"):
        raise ValueError(f"unsupported target_status {target_status!r}")

    smart_account = sender or owner
    fact_id = _fact_ids.own_payload_id(smart_account, fact_id)
    target_long = _status_long_name(target_status)

    # 1. Fetch (with ``indexScheme``: step 3b reads it off this row)
    fact = await _fetch_fact_by_id(fact_id, smart_account, relay, with_scheme=True)
    if not fact:
        raise ValueError(f"fact {fact_id} not found")
    refuse_removed(fact)  # before the no-op answer too

    # 2. Decrypt + parse. We need the raw decrypted blob (not the
    # normalized-to-short-key output of ``_decrypt_and_parse_claim``) so
    # v1 sources can round-trip their long-form fields into the new v1
    # blob. Parse twice on the v0 path: once to get the short-key dict
    # for idempotency + projection, once through the raw plaintext so
    # v1 blobs preserve their long-form metadata.
    encrypted_hex_src = fact.get("encryptedBlob", "") or ""
    if encrypted_hex_src.startswith("0x"):
        encrypted_hex_src = encrypted_hex_src[2:]
    if not encrypted_hex_src:
        raise ValueError("fact has empty encryptedBlob")
    encrypted_b64_src = base64.b64encode(bytes.fromhex(encrypted_hex_src)).decode("ascii")
    try:
        decrypted_plaintext = decrypt(encrypted_b64_src, keys.encryption_key)
    except Exception as e:
        raise ValueError(f"failed to decrypt fact blob: {e}") from e

    # Try to parse the raw plaintext. v1 blobs come out as long-form
    # dicts with schema_version; v0 blobs come out as short-key dicts.
    try:
        raw_claim_obj = _json.loads(decrypted_plaintext)
    except (ValueError, TypeError):
        raw_claim_obj = None

    is_v1_source = is_v1_rewrite_blob(raw_claim_obj)

    # Derive ``current_status`` + short-key projection for idempotency.
    if is_v1_source:
        source_claim_for_projection = raw_claim_obj
        current_pin_status = raw_claim_obj.get("pin_status")
        if current_pin_status == "pinned":
            current_short = "p"
            current_long = "pinned"
        else:
            current_short = None
            current_long = "active"
    else:
        # v0 short-key path — delegate to the existing normalizer so
        # legacy {text, metadata} blobs coerce into {t, c, ...}.
        source_claim_for_projection = _decrypt_and_parse_claim(fact, keys)
        current_short = source_claim_for_projection.get("st")
        current_long = _status_long_name(current_short)

    # 3. Idempotency guard
    current_is_target = (
        (target_status == "a" and (current_short is None or current_short == "a"))
        or (target_status == "p" and current_short == "p")
    )
    if current_is_target:
        return {
            "success": True,
            "fact_id": fact_id,
            "previous_status": current_long,
            "new_status": target_long,
            "idempotent": True,
        }

    # 3b. Index-scheme guard (internal#573): before any claim build, feedback
    # write or UserOp. Raises IndexSchemeUnconfirmedError unless the fact is
    # confirmed keyed (or this process wrote it). ``indexScheme`` comes off
    # the row step 1 fetched: no second query.
    await require_keyed_fact(
        fact_id, smart_account, relay, wrote_here=wrote_here, fact=fact
    )

    # 4. Build the new v1.1 canonical claim. ALWAYS v1 on the pin path —
    # matches ``skill/plugin/pin.ts::executePinOperation`` step 4.
    v1_view = _project_source_to_v1(
        source_claim_for_projection,
        default_source_agent="python-client",
    )

    # Preserve the source blob's ``metadata`` dict across the pin/unpin
    # rewrite (internal#470 / Finding #7). ``_project_source_to_v1`` returns
    # only the v1 provenance fields, so without re-attaching ``metadata``
    # the session_id / import_source stamp (core #463) is dropped and the
    # superseding active fact comes back with ``session_id: null``. Only v1
    # sources carry the field; v0 short-key blobs predate it.
    carried_metadata = (
        raw_claim_obj.get("metadata")
        if is_v1_source and isinstance(raw_claim_obj.get("metadata"), dict)
        else None
    )

    new_fact_id = str(uuid.uuid4())
    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    pin_status_wire = "pinned" if target_status == "p" else "unpinned"

    projected_fact = _ProjectedFact(
        text=v1_view["text"],
        type=v1_view["type"],
        importance=v1_view["importance"],
        confidence=v1_view["confidence"],
        source=v1_view["source"],
        scope=v1_view["scope"],
        reasoning=v1_view["reasoning"],
        entities=v1_view["entities"],
        volatility=v1_view["volatility"],
    )

    original_timestamp = public_date(fact.get("createdAt"), timestamp)
    new_blob_plaintext = build_canonical_claim_v1(
        projected_fact,
        whole_reason=True,  # a stored reason is never cut by a rewrite
        **carried_identity(decrypted_plaintext),
            env_agent_name=False,
        importance=v1_view["importance"],
        created_at=original_created_at(decrypted_plaintext) or original_timestamp,
        superseded_by=fact_id,
        claim_id=new_fact_id,
        pin_status=pin_status_wire,
        extra_metadata=carried_metadata,
    )

    # 5. Encrypt + build FactPayload at protobuf v=4.
    encrypted_blob = encrypt(new_blob_plaintext, keys.encryption_key)
    encrypted_hex = base64.b64decode(encrypted_blob).hex()

    source_tag = "python_pin" if target_status == "p" else "python_unpin"

    # Regenerate trapdoors for the new pinned fact so trapdoor-based
    # recall still surfaces it after the old fact is tombstoned.
    new_claim_text = v1_view["text"]
    new_entity_objs = v1_view["entities"] or []

    new_embedding: Optional[list[float]] = None
    new_encrypted_emb: Optional[str] = None
    if new_claim_text:
        try:
            new_embedding, new_encrypted_emb = await asyncio.to_thread(  # it may run the model
                vector_for_rewrite,
                fact.get("encryptedEmbedding"),
                keys.encryption_key,
                lambda: get_embedding(new_claim_text),
            )
        except ValueError as exc:
            return {
                "success": False,
                "fact_id": fact_id,
                "error": f"Nothing was changed: {exc}.",
            }
    new_blind_indices = blind_tags.fact_tags(
        keys,
        new_claim_text or "",
        embedding=new_embedding if new_embedding else None,
        lsh_hasher=lsh_hasher,
        entity_names=blind_tags.entity_names(new_entity_objs),
    )

    payload = FactPayload(
        id=new_fact_id,
        # The old row's public createdAt: the subgraph's "originally created" (#954).
        timestamp=original_timestamp,
        owner=owner,
        encrypted_blob=encrypted_hex,
        blind_indices=new_blind_indices,
        # Pins are top priority (decay=1.0). Unpins revert to 1.0 too —
        # Active claims are always full-decay at write time.
        decay_score=live_decay_score(),  # live fact = 1.0 (#789)
        source=source_tag,
        content_fp=blind_tags.content_fp(keys, new_claim_text or ""),
        agent_id="python-client",
        encrypted_embedding=new_encrypted_emb,
        # Bug #8 (Wave 2a): the new v1.1 blob MUST ride a v=4 outer
        # protobuf. Pre-2.2.2 this fell through to DEFAULT_PROTOBUF_VERSION
        # (v=3), leaving the on-chain fact with an inner v0 short-key
        # blob and a v=3 wrapper — unreadable by decoders that gate on
        # the v=4 flag.
        version=PROTOBUF_VERSION_V4,
    )

    # 5b. Slice 2f: if this pin/unpin overrides a prior auto-resolution,
    # append a counterexample to ``~/.totalreclaw/feedback.jsonl``. The next
    # digest-compile's tuning loop will consume it and nudge the weights.
    # Voluntary pins (no matching decision row) produce no feedback row.
    try:
        maybe_write_feedback_for_pin(
            fact_id,
            "pinned" if target_status == "p" else "active",
            int(datetime.now(timezone.utc).timestamp()),
            owner=smart_account,
            state_dir=state_dir,
        )
    except Exception:
        # Feedback wiring is best-effort — never block the pin operation.
        pass

    # 6. Submit tombstone + new fact as ONE batched UserOp via
    # ``SimpleAccount.executeBatch(...)``. Collapses the pre-2.2.3 flow's
    # two sequential ``build_and_send_userop`` calls (two nonces, two
    # Pimlico round-trips, two paymaster sponsorships, back-to-back
    # mempool submissions) into a single atomic UserOp.
    #
    # Why batch the pin path specifically:
    #   1. Atomicity — either both the tombstone AND the new v1 pinned
    #      blob land in the same block, or neither does. Pre-2.2.3 could
    #      land the tombstone first and then have the new fact stick in
    #      Pimlico's mempool forever, leaving the user with an
    #      effectively-forgotten fact that still surfaces as pinned in
    #      the UX. This was observed on staging during the Hermes 2.2.2
    #      QA pass (internal repo, issue #17).
    #   2. Pimlico mempool race — same-SA back-to-back UserOps at
    #      nonce N and N+1 occasionally trip a Pimlico quirk where the
    #      second op is accepted (hash returned) but never leaves the
    #      mempool. One UserOp = no race.
    #   3. Gas — paymaster counts the pin as 1 UserOp instead of 2. Base
    #      tx cost amortized over both calls.
    #   4. Nonce safety — the AA25 retry collapse noted in
    #      :func:`build_and_send_userop_batch` applies here too: O(1)
    #      retry vs O(n) for the prior sequential flow.
    #
    # Ordering within the batch is preserved: DataEdge emits one
    # ``Log(bytes)`` event per call, and the subgraph indexes each by
    # ``txHash + logIndex`` (ascending). Tombstone at index 0, new fact
    # at index 1 — identical on-chain shape to the pre-2.2.3 two-UserOp
    # flow from the subgraph's point of view.
    #
    # Both payloads use the keyed encoders (internal#573): the tombstone is
    # v=4 with an empty blob, decay 0, is_active 0 and field 14 = 1; the new
    # fact is v=4 (v1 taxonomy) with field 14 = 1.
    tombstone_bytes = encode_tombstone_protobuf_keyed(fact_id, owner)
    new_protobuf = encode_fact_protobuf_keyed(payload)

    refused = refuse_if_forgotten(recent, fact_id, new_fact_id, new_blob_plaintext, timestamp)
    if refused:
        return refused

    try:
        await build_and_send_userop_batch(
            sender=smart_account,
            eoa_address=eoa_address,
            eoa_private_key=eoa_private_key,
            protobuf_payloads=[tombstone_bytes, new_protobuf],
            relay_url=relay.relay_url,
            auth=relay.auth,
            wallet_address=smart_account,
            chain_id=chain_id,
            client_id=relay.client_id,
            session_id=relay.session_id,
            data_edge_address=data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
            fact_ids=[new_fact_id],
        )
    except (UserOpAmbiguousError, asyncio.CancelledError):
        raise  # may be stored
    except BaseException:
        if recent is not None:
            recent.record_blob(new_fact_id, None)
        raise
    if recent is not None:
        recent.record_blob(new_fact_id, new_blob_plaintext, timestamp)

    # Read-after-write: poll the subgraph until the new (pinned/unpinned)
    # fact id is indexed and active. On timeout we still report success
    # — the chain write IS acknowledged — but flag ``partial=True`` so a
    # follow-up ``client.export()`` / ``client.recall()`` doesn't surprise
    # the caller with stale state.
    from .confirm_indexed import confirm_indexed as _confirm_indexed

    indexed = await _confirm_indexed(
        new_fact_id, relay, owner=smart_account, expect="active"
    )

    result = {
        "success": True,
        "fact_id": fact_id,
        "new_fact_id": new_fact_id,
        "previous_status": current_long,
        "new_status": target_long,
    }
    if not indexed:
        result["partial"] = True
    return result


async def pin_fact(
    fact_id: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    eoa_private_key: Optional[bytes] = None,
    eoa_address: Optional[str] = None,
    sender: Optional[str] = None,
    chain_id: int = 84532,
    lsh_hasher: Optional[LSHHasher] = None,
    data_edge_address: Optional[str] = None,
    profile: str = "background",
    deadline_s: Optional[float] = None,
    recent: Any = None,
    wrote_here: Optional[Callable[[str], bool]] = None,
    state_dir: Optional[Path] = None,
) -> dict:
    """Pin a claim so auto-resolution cannot supersede it.

    Fetches the claim by id, rewrites its canonical blob with
    ``status = pinned`` (short key ``st = "p"``), tombstones the old fact,
    and writes a new fact that references the old one via the ``sup``
    field. Idempotent: pinning an already-pinned claim returns
    ``{idempotent: True}`` with no on-chain write.

    Parameters
    ----------
    fact_id : str
        UUID of the claim to pin.
    keys : DerivedKeys
        Wallet-derived keys for encryption + content fingerprinting.
    owner : str
        Smart Account address (used for the fact's ``owner`` field).
    relay : RelayClient
        Configured relay client for GraphQL + UserOp submission.
    eoa_private_key : bytes
        32-byte EOA private key for UserOp signing.
    eoa_address : str
        EOA address that owns the Smart Account.
    sender : str, optional
        Smart Account (CREATE2) address. Falls back to ``owner`` if unset.
    chain_id : int
        Target chain (84532 = Base Sepolia, 100 = Gnosis).
    lsh_hasher : LSHHasher, optional
        Adds the similarity tags of the new row, as on a fresh store.

    Returns
    -------
    dict
        ``{success, fact_id, new_fact_id, previous_status, new_status}``
        where ``fact_id`` is the original (now tombstoned) id and
        ``new_fact_id`` is the replacement carrying the pinned status.
        On no-op: ``{success, fact_id, previous_status, new_status, idempotent: True}``
        with no ``new_fact_id`` field.
    """
    return await _change_claim_status(
        fact_id=fact_id,
        target_status="p",
        keys=keys,
        owner=owner,
        relay=relay,
        eoa_private_key=eoa_private_key,
        eoa_address=eoa_address,
        sender=sender,
        chain_id=chain_id,
        lsh_hasher=lsh_hasher,
        data_edge_address=data_edge_address,
        profile=profile,
        deadline_s=deadline_s,
        recent=recent,
        wrote_here=wrote_here,
        state_dir=state_dir,
    )


async def unpin_fact(
    fact_id: str,
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    eoa_private_key: Optional[bytes] = None,
    eoa_address: Optional[str] = None,
    sender: Optional[str] = None,
    chain_id: int = 84532,
    lsh_hasher: Optional[LSHHasher] = None,
    data_edge_address: Optional[str] = None,
    profile: str = "background",
    deadline_s: Optional[float] = None,
    recent: Any = None,
    wrote_here: Optional[Callable[[str], bool]] = None,
    state_dir: Optional[Path] = None,
) -> dict:
    """Inverse of :func:`pin_fact` — move a pinned claim back to ``active``.

    Same supersession flow: tombstone the old fact, write a new fact with
    the ``st`` field omitted (since Active is the canonical default) and
    ``sup`` set to the previous fact id. Idempotent on already-active claims.
    """
    return await _change_claim_status(
        fact_id=fact_id,
        target_status="a",
        keys=keys,
        owner=owner,
        relay=relay,
        eoa_private_key=eoa_private_key,
        eoa_address=eoa_address,
        sender=sender,
        chain_id=chain_id,
        lsh_hasher=lsh_hasher,
        data_edge_address=data_edge_address,
        profile=profile,
        deadline_s=deadline_s,
        recent=recent,
        wrote_here=wrote_here,
        state_dir=state_dir,
    )


async def export_facts(
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    page_size: int = 1000,
    *,
    unreadable: Optional[list[str]] = None,
    skip_ids: Iterable[str] = (),
    changed: Optional[list[bool]] = None,
) -> list[dict]:
    """Every active memory of the account, decrypted, oldest first.

    A page that cannot be read raises: the result is never a shorter vault. The
    id of each row that cannot be decrypted is added to ``unreadable``.
    ``skip_ids`` are memories the user forgot. ``changed`` gets an entry when
    more rows changed during the read than could be read again.
    """
    # Normalize owner address to lowercase for subgraph Bytes! type
    owner = owner.lower() if owner else owner

    size = page_size

    async def read(query: str, variables: dict) -> list[dict]:
        # #662 — a failed read, or an error body, fails the export
        # (internal#559). An index that cannot serve a large page is asked for
        # small ones; a paused account is not asked again.
        nonlocal size

        async def once() -> list[dict]:
            data = await relay.query_subgraph(query, {**variables, "first": size})
            facts = parse_subgraph_data(data).get("facts")
            if not isinstance(facts, list):  # not the end of the vault
                raise SubgraphQueryError("vault read gave no list of memories")
            return facts

        try:
            return await once()
        except RelayReadBlocked:
            raise
        except Exception:
            if size <= EXPORT_SMALL_PAGE:
                raise
            size = EXPORT_SMALL_PAGE
            return await once()

    rows: list[dict] = []
    last_id = ""
    pages = 0
    first_newest = 0
    while True:
        page = await read(EXPORT_QUERY, {"owner": owner, "lastId": last_id})
        if not page:  # a short page need not be the last one
            break
        if page[-1]["id"] <= last_id:  # would read the same rows for ever
            raise RuntimeError("vault read does not advance")
        last_id = page[-1]["id"]
        if not pages:
            first_newest = max(map(_block_time, page))
        pages += 1
        rows.extend(page)

    # A memory replaced between two pages has a new id the walk may have passed.
    if pages > 1 or len(rows) >= size:
        newest = await read(EXPORT_NEWEST_QUERY, {"owner": owner})
        seen = {r.get("id") for r in rows}
        rows.extend(r for r in newest if r.get("id") not in seen)
        if (
            changed is not None
            and len(newest) >= size
            and min(map(_block_time, newest)) > first_newest
        ):
            changed.append(True)

    results: list[dict] = []
    skip = set(skip_ids)
    for fact_id, fact in _fact_ids.by_payload_id(owner, rows).items():
        blob_hex = fact.get("encryptedBlob", "") or ""
        if (
            fact_id in skip
            or is_stub_blob_hex(blob_hex)
            or blob_hex.lower().removeprefix("0x") == _REMOVAL_TEXT_HEX
        ):
            continue  # removed: not a memory, and not unreadable
        try:
            entry = _export_entry(fact_id, fact, keys.encryption_key)
        except Exception:
            if unreadable is not None:
                unreadable.append(fact_id)
            continue
        if entry is None:
            continue
        if str(entry.get("text") or "").strip():
            results.append(entry)
        elif unreadable is not None:  # an empty text is not a memory
            unreadable.append(fact_id)

    results.sort(key=lambda e: (e.get("created_at", ""), e["id"]))
    return results


#: What some removals left as the row's content.
_REMOVAL_TEXT_HEX = b"tombstone".hex()


def _export_entry(fact_id: str, fact: dict, key: bytes) -> Optional[dict]:
    """One memory with the MCP server's export key names, or ``None`` for a row
    that is not a memory. Raises when the row cannot be decrypted."""
    encrypted_hex = fact.get("encryptedBlob", "")
    if encrypted_hex.startswith("0x"):
        encrypted_hex = encrypted_hex[2:]
    encrypted_b64 = base64.b64encode(bytes.fromhex(encrypted_hex)).decode("ascii")
    decrypted_blob = decrypt(encrypted_b64, key)
    if is_digest_blob(decrypted_blob):
        return None
    doc = read_claim_from_blob(decrypted_blob)
    try:
        raw = json.loads(decrypted_blob)
    except (ValueError, TypeError):
        raw = {}
    raw = raw if isinstance(raw, dict) else {}

    # Prefer createdAt (per-fact client timestamp) over timestamp (block
    # time). Both are BigInt strings of Unix seconds.
    ts_secs = parse_subgraph_timestamp(fact.get("createdAt")) or parse_subgraph_timestamp(
        fact.get("timestamp")
    )
    stored = datetime.fromtimestamp(ts_secs, tz=timezone.utc) if ts_secs else None

    entry = {
        "id": fact_id,
        "text": doc["text"],
        "timestamp": stored.strftime("%Y-%m-%d %H:%M:%S UTC") if stored else "",
        "importance": doc.get("importance", 5),  # blob int 1-10, not decayScore (#789)
        "type": recall_type(doc.get("category", "fact")),
    }
    created_at = original_created_at(decrypted_blob) or (
        stored.strftime("%Y-%m-%dT%H:%M:%SZ") if stored else ""
    )
    if created_at:
        entry["created_at"] = created_at
    # #425 / #317 — provenance.
    doc_meta = doc.get("metadata") if isinstance(doc.get("metadata"), dict) else {}
    # ``source`` only as the row stores it: a read fills in a default, and old
    # rows name the writer, which is not a source.
    if "schema_version" in raw or is_v1_rewrite_blob(raw):
        source = raw.get("source")
    else:
        nested = raw.get("metadata")
        source = nested.get("source") if isinstance(nested, dict) else None
    if isinstance(source, str) and source:
        entry["source"] = source
    for name in ("import_source", "session_id", "agent_name"):
        val = doc_meta.get(name)
        if isinstance(val, str) and val:
            entry[name] = val
    # What the memory itself holds, without the defaults a read fills in.
    for name in ("scope", "volatility", "reasoning"):
        val = raw.get(name)
        if isinstance(val, str) and val:
            entry[name] = val
    entities = raw.get("entities")
    if not isinstance(entities, list) and isinstance(raw.get("e"), list):
        entities = [
            {"name": e.get("n"), "type": e.get("tp"), "role": e.get("r")}
            for e in raw["e"]
            if isinstance(e, dict)
        ]
    if isinstance(entities, list):
        kept = [
            {k: v for k, v in e.items() if v not in (None, "")}
            for e in entities
            if isinstance(e, dict) and isinstance(e.get("name"), str) and e["name"]
        ]
        if kept:
            entry["entities"] = kept
    # ``superseded_by`` holds the id of the OLDER copy that this memory
    # replaced. The name reads as the opposite, so the export says ``replaces``.
    for stored_name, name in (
        ("confidence", "confidence"),
        ("expires_at", "expires_at"),
        ("superseded_by", "replaces"),
    ):
        val = raw.get(stored_name)
        if val is not None and val != "":
            entry[name] = val
    # As stored: a session summary keeps content here, and its text can be only
    # a title.
    if isinstance(raw.get("metadata"), dict) and raw["metadata"]:
        entry["metadata"] = raw["metadata"]
    if raw and not (is_v1_rewrite_blob(raw) and raw["type"] in VALID_MEMORY_TYPES):
        entry["stored"] = raw  # not the current format: nothing in it is lost
    if isinstance(raw.get("t"), str) and isinstance(raw.get("cf"), (int, float)):
        entry.setdefault("confidence", raw["cf"])
    # H14 — mark pinned facts (same test as get_fact_pin_status).
    try:
        if _core.is_pinned_claim(decrypted_blob) or _has_raw_pin_sentinel(decrypted_blob):
            entry["pinned"] = True
    except Exception:
        pass
    return entry


def _block_time(row: dict) -> int:
    try:
        return int(row.get("timestamp") or row.get("createdAt") or 0)
    except (TypeError, ValueError):
        return 0


async def find_existing_content_fps(
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    fps: list[str],
) -> set[str]:
    """Return the subset of *fps* that already exist as ACTIVE facts on-chain.

    #422 — the on-chain pivot silently dropped write-path dedup: the client
    computes ``content_fp`` and the subgraph stores it, but nothing ever
    CHECKED it (the old relay-store 409 never happens on the bundler path).
    This is the read half of client-side pre-write dedup: callers skip facts
    whose fingerprint is already live, saving the duplicate AND its gas.

    Fails open (empty set) on any query error — dedup is best-effort and
    must never block a store.
    """
    if not fps:
        return set()
    owner = owner.lower() if owner else owner
    query = """
    query($owner: Bytes!, $fps: [String!]!) {
      facts(where: {owner: $owner, contentFp_in: $fps, isActive: true}, first: 1000) {
        contentFp
      }
    }
    """
    try:
        data = await relay.query_subgraph(query, {"owner": owner, "fps": fps})
        return {
            f["contentFp"]
            for f in parse_subgraph_data(data).get("facts", [])
            if f.get("contentFp")
        }
    except RelayReadBlocked as e:
        # Reads are paused (quota / rate limit) — this is expected and
        # frequent while blocked (every store attempts pre-write dedup), so
        # log at DEBUG rather than WARNING to avoid errors.log spam.
        logger.debug("Pre-write dedup query skipped (reads paused): %s", e)
        return set()
    except Exception as e:
        log_rate_limited("prewrite-dedup", "Pre-write dedup query failed (fail-open): %s", e)
        return set()


# ---------------------------------------------------------------------------
# PRD-04 DEP-3 — newest facts for the extraction dedup context
# ---------------------------------------------------------------------------

#: Extra rows ``fetch_recent_facts`` asks for, so digest / stub rows skipped
#: client-side do not leave the recent section short.
RECENT_FETCH_HEADROOM = 10


def _decode_fact_row(fact_id: str, fact: dict, keys: DerivedKeys) -> Optional[dict]:
    """Decrypt one subgraph row (payload id ``fact_id``) for the dedup context.

    Returns ``{"id", "text", "embedding", "pinned"}``, or ``None`` for stub /
    tombstone blobs, digest blobs, empty texts and rows that fail to decrypt.
    ``embedding`` is ``None`` when absent, undecryptable, or not
    ``get_embedding_dims()`` long (no re-embed here: that needs the model).
    """
    blob_hex = fact.get("encryptedBlob", "") or ""
    if is_stub_blob_hex(blob_hex):
        return None
    try:
        if blob_hex.startswith("0x"):
            blob_hex = blob_hex[2:]
        encrypted_b64 = base64.b64encode(bytes.fromhex(blob_hex)).decode("ascii")
        plaintext = decrypt(encrypted_b64, keys.encryption_key)
    except Exception as e:
        logger.debug(
            "recent-facts fetch: skipping undecryptable fact %s: %s",
            fact_id, type(e).__name__,
        )
        return None
    if is_digest_blob(plaintext):
        return None
    text = read_claim_from_blob(plaintext).get("text") or ""
    if not text:
        return None
    embedding: Optional[list[float]] = None
    encrypted_emb = fact.get("encryptedEmbedding")
    if encrypted_emb:
        try:
            embedding = decrypt_embedding(encrypted_emb, keys.encryption_key)
        except Exception:
            embedding = None
    if embedding is not None and len(embedding) != get_embedding_dims():
        embedding = None
    row = {
        "id": str(fact_id),
        "text": text,
        "embedding": embedding,
        "pinned": bool(_core.is_pinned_claim(plaintext)),
    }
    # When the fact was said (epoch seconds), for the staleness guard of a
    # drained batch (#834). Same preference as recall: createdAt, else timestamp.
    created_at = parse_subgraph_timestamp(fact.get("createdAt")) or parse_subgraph_timestamp(
        fact.get("timestamp")
    )
    if created_at:
        row["created_at"] = created_at
    return row


async def fetch_recent_facts(
    keys: DerivedKeys,
    owner: str,
    relay: RelayClient,
    limit: int = 10,
) -> list[dict]:
    """The ``limit`` newest active facts by block time, decrypted (PRD-04 DEP-3).

    One ``BROADENED_SEARCH_QUERY`` read of ``limit + RECENT_FETCH_HEADROOM``
    rows; digest, stub and undecryptable rows are skipped. Returns
    ``[{"id", "text", "embedding", "pinned"}]`` newest first. Relay errors
    propagate (the caller treats the section as best-effort).
    """
    if limit <= 0:
        return []
    owner = owner.lower() if owner else owner
    data = await relay.query_subgraph(
        BROADENED_SEARCH_QUERY,
        {"owner": owner, "first": limit + RECENT_FETCH_HEADROOM},
    )
    rows = parse_subgraph_data(data).get("facts") or []
    results: list[dict] = []
    for fact_id, fact in _fact_ids.by_payload_id(owner, rows).items():
        if not fact.get("isActive", True):
            continue
        decoded = _decode_fact_row(fact_id, fact, keys)
        if decoded is None:
            continue
        results.append(decoded)
        if len(results) >= limit:
            break
    return results
