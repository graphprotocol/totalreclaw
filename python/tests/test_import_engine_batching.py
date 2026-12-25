"""Tests for the imp-11 import-engine chunked-batch helper.

Acceptance criteria (imp-11 decomposition): the helper must:

* On Gnosis (chain 100), buffer facts into groups bounded by BOTH the count
  ceiling ``IMPORT_MAX_BATCH_SIZE`` (15 — restored from 30 in rc4/internal#435)
  AND the estimated calldata-byte cap ``_MAX_BATCH_BYTES`` (32KB), submitting
  each group via ``client.remember_batch`` (one UserOp per group). With
  realistic embedded payloads the byte cap governs, so these tests assert the
  dual-cap INVARIANT (every group ≤ both caps, all facts stored) rather than a
  hardcoded group size. The exact byte-driven split is covered in
  ``test_batch_sizing_rc4.py``.
* On free-tier / non-Gnosis chains, fall back to per-fact
  ``client.remember`` calls (current behaviour).

Spec: ``docs/specs/imp/281-gnosis-batching-chain-gate.md`` §5;
rc4 byte cap: internal#435.
"""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from totalreclaw.import_engine import (
    ImportEngine,
    IMPORT_MAX_BATCH_SIZE,
    _MAX_BATCH_BYTES,
    _estimate_payload_bytes,
)


def _assert_groups_within_caps(store_mock) -> list[int]:
    """Every submitted group must respect BOTH the count and byte caps.
    Returns the list of group sizes for callers that want to inspect them.

    ``store_mock`` is the patched ``store_fact_batch`` (the single store layer
    the engine's Gnosis path now calls directly — one adaptive pass, not
    wrapped in client.remember_batch)."""
    sizes = []
    for call in store_mock.await_args_list:
        group = call.kwargs.get("facts") or call.args[0]
        assert len(group) <= IMPORT_MAX_BATCH_SIZE, (
            f"group of {len(group)} exceeds count cap {IMPORT_MAX_BATCH_SIZE}"
        )
        est = sum(_estimate_payload_bytes(p) for p in group)
        assert est <= _MAX_BATCH_BYTES, (
            f"group of {len(group)} facts is ~{est}B > {_MAX_BATCH_BYTES}B cap"
        )
        sizes.append(len(group))
    return sizes


@pytest.fixture(autouse=True)
def _stub_embedding(monkeypatch):
    """Stub the embedding model for this module.

    These tests assert *batching* behaviour (one ``remember_batch`` per
    ≤15-fact group), not embedding correctness. ``_store_facts_chunked`` calls
    ``_prepare_fact_payload`` → real ``get_embedding`` (the 344 MB Harrier ONNX
    model) for every fact, which costs ~23 s/fact on CI — so the 14- and
    15-fact cases ran ~5-6 min EACH and blew the python-tests ``timeout-minutes``
    (the operation-cancelled failure on doc-only PR #302). The payload attaches
    the embedding best-effort and the assertions never inspect the vector, so a
    constant stub is sound and keeps the batching logic running in milliseconds.
    """
    import totalreclaw.embedding as _emb

    monkeypatch.setattr(_emb, "get_embedding", lambda _text: [0.0] * 640)


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _make_facts(n: int) -> list[dict]:
    """Build ``n`` distinct fact dicts in the engine's internal shape."""
    return [
        {
            "text": f"Fact number {i}: some unique user detail to avoid dedup",
            "type": "fact",
            "importance": 7,
        }
        for i in range(n)
    ]


@pytest.fixture(autouse=True)
def store_mock(monkeypatch):
    """Patch the engine's ``store_fact_batch`` — the single store layer the
    Gnosis path now calls directly through one ``group_and_store_adaptive``
    pass (it no longer wraps ``client.remember_batch``, which would nest two
    halving cascades). Default side effect returns one id per fact so the
    engine's ``len(ids)`` accounting reflects ``len(input)``; tests override
    ``.side_effect`` for failure / short-return scenarios. Returns the mock so
    tests can assert call counts / args."""
    async def _default(facts, *a, **kw):
        return [f"fact-id-{i}" for i in range(len(facts))]

    mock = AsyncMock(side_effect=_default)
    monkeypatch.setattr("totalreclaw.import_engine.store_fact_batch", mock)
    return mock


def _make_pro_client() -> MagicMock:
    """Build a fake TotalReclaw client resolved on Gnosis (chain 100).

    The engine's Gnosis store path assembles its WalletContext from the
    client's store-setup privates and calls ``store_fact_batch`` directly — so
    the fake stubs those privates (no crypto / relay). ``remember`` is wired
    but must never be invoked on the batched path.
    """
    client = MagicMock()
    client._ensure_chain_id = AsyncMock(return_value=100)
    client._ensure_address = AsyncMock()
    client._ensure_registered = AsyncMock()
    client._wallet_context = MagicMock(return_value=MagicMock(name="wallet"))
    client._relay = MagicMock(name="relay")
    client._data_edge_address = None
    client._get_lsh_hasher = MagicMock(return_value=None)
    # Pre-write dedup fails open (nothing is a duplicate) so all facts reach
    # the store.
    client.find_duplicate_texts = AsyncMock(return_value=None)
    client.remember = AsyncMock(side_effect=lambda text, **k: f"single-{text[:20]}")
    return client


def _make_free_client() -> MagicMock:
    """Build a fake client resolved on free-tier (Base Sepolia, 84532)."""
    client = MagicMock()

    async def _ensure_chain_id():
        return 84532

    async def _remember(text, **kwargs):
        return f"single-{text[:20]}"

    async def _remember_batch(facts, source="python-client"):
        raise AssertionError("remember_batch must not be called on free-tier chain")

    client._ensure_chain_id = AsyncMock(side_effect=_ensure_chain_id)
    client.remember = AsyncMock(side_effect=_remember)
    client.remember_batch = AsyncMock(side_effect=_remember_batch)
    return client


def _run(coro):
    return asyncio.run(coro)


# ---------------------------------------------------------------------------
# Chain-gate predicate
# ---------------------------------------------------------------------------


def test_gnosis_14_facts_all_stored_within_caps(store_mock) -> None:
    """14 facts on Gnosis → all stored, every group within both caps, 0
    per-fact remember calls."""
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(14)))

    assert errors == []
    assert facts_stored == 14
    sizes = _assert_groups_within_caps(store_mock)
    assert sum(sizes) == 14  # no fact dropped or duplicated
    assert client.remember.await_count == 0


def test_gnosis_15_facts_all_stored_within_caps(store_mock) -> None:
    """15 facts (= count cap) → all stored, groups within both caps."""
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(15)))

    assert errors == []
    assert facts_stored == 15
    sizes = _assert_groups_within_caps(store_mock)
    assert sum(sizes) == 15
    assert client.remember.await_count == 0


def test_gnosis_30_facts_all_stored_within_caps(store_mock) -> None:
    """30 facts → all stored, no single group exceeds the count or byte cap."""
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(30)))

    assert errors == []
    assert facts_stored == 30
    sizes = _assert_groups_within_caps(store_mock)
    assert sum(sizes) == 30
    # More than one group: 30 realistic embedded facts cannot fit one ≤32KB op.
    assert store_mock.await_count >= 2
    assert client.remember.await_count == 0


def test_gnosis_45_facts_split_within_caps(store_mock) -> None:
    """45 facts → split into multiple groups, each within both caps, all
    stored."""
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(45)))

    assert errors == []
    assert facts_stored == 45
    sizes = _assert_groups_within_caps(store_mock)
    assert sum(sizes) == 45
    assert store_mock.await_count >= 2
    assert client.remember.await_count == 0


def test_gnosis_count_cap_binds_without_embedding(monkeypatch, store_mock) -> None:
    """With NO embedding (small payloads) the byte cap is loose, so the count
    ceiling of 15 governs: 20 tiny facts → groups of 15 + 5."""
    import totalreclaw.embedding as _emb
    monkeypatch.setattr(_emb, "get_embedding", lambda _t: None)
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(20)))

    assert errors == []
    assert facts_stored == 20
    sizes = _assert_groups_within_caps(store_mock)
    assert sizes == [15, 5]


# ---------------------------------------------------------------------------
# Source tag + payload shape
# ---------------------------------------------------------------------------


def test_gnosis_batch_uses_import_source_tag(store_mock) -> None:
    """store_fact_batch must be called with source="import" to match the
    pre-batching per-fact behaviour."""
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    _run(engine._store_facts_chunked(_make_facts(3)))

    call = store_mock.await_args_list[0]
    assert call.kwargs.get("source") == "import"


def test_gnosis_batch_submits_importance_as_int_1_to_10(store_mock) -> None:
    """Importance is submitted as an int on the 1-10 scale (an int is read as
    1-10 downstream, so an import score of 10 is never mistaken for 1.0, #704)."""
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    _run(engine._store_facts_chunked([
        {"text": "max importance fact", "type": "fact", "importance": 10},
        {"text": "mid importance fact", "type": "fact", "importance": 5},
    ]))

    submitted = store_mock.await_args_list[0].kwargs.get("facts")
    assert submitted[0]["importance"] == 10 and isinstance(submitted[0]["importance"], int)
    assert submitted[1]["importance"] == 5 and isinstance(submitted[1]["importance"], int)


# ---------------------------------------------------------------------------
# Free-tier fallback
# ---------------------------------------------------------------------------


def test_free_tier_falls_back_to_per_fact_remember() -> None:
    """On Base Sepolia (84532) the helper must use per-fact remember() and
    never call remember_batch — current behaviour is preserved."""
    client = _make_free_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(15)))

    assert errors == []
    assert facts_stored == 15
    assert client.remember.await_count == 15
    assert client.remember_batch.await_count == 0


def test_unresolvable_chain_falls_back_to_per_fact() -> None:
    """If ``_ensure_chain_id`` raises (e.g. test client without an awaitable
    stub), the helper must fall back to per-fact remember() rather than
    crash. This preserves backwards compat with existing tests."""
    client = MagicMock()
    # MagicMock auto-creates _ensure_chain_id as a non-awaitable Mock so
    # ``await self._client._ensure_chain_id()`` raises TypeError.
    async def _remember(text, **kwargs):
        return f"single-{text[:20]}"
    client.remember = AsyncMock(side_effect=_remember)
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(3)))

    assert errors == []
    assert facts_stored == 3
    assert client.remember.await_count == 3


# ---------------------------------------------------------------------------
# Error / dedup handling
# ---------------------------------------------------------------------------


def test_gnosis_batch_409_dedup_is_silent(store_mock) -> None:
    """A 409/duplicate failure from the store must not surface as an error —
    matches the per-fact loop's contract."""
    client = _make_pro_client()
    store_mock.side_effect = RuntimeError("409 fingerprint duplicate")
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(15)))

    assert errors == []
    assert facts_stored == 0


def test_gnosis_batch_partial_id_list_counts_only_returned_ids(monkeypatch, store_mock) -> None:
    """If the store returns fewer ids than facts submitted (likely fingerprint
    dedup of a subset), only the returned count is credited.

    Uses 5 no-embedding facts so they form a single group (well under both
    caps) and the ``len(ids) - 2`` short return maps to a deterministic stored
    count. (With embeddings, 5 realistic facts exceed the 32KB byte cap and
    would split.)"""
    import totalreclaw.embedding as _emb
    monkeypatch.setattr(_emb, "get_embedding", lambda _t: None)
    client = _make_pro_client()

    async def _short_batch(facts, *a, **kw):
        return [f"id-{i}" for i in range(len(facts) - 2)]

    store_mock.side_effect = _short_batch
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(5)))

    assert errors == []
    assert store_mock.await_count == 1
    assert facts_stored == 3


def test_gnosis_batch_non_dedup_error_surfaced(store_mock) -> None:
    """A non-409, non-sim-revert error (e.g. AA25) propagates one error per
    group with no halving. One error per store call."""
    client = _make_pro_client()
    store_mock.side_effect = RuntimeError("AA25 nonce zombie")
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(45)))

    assert facts_stored == 0
    # AA25 is not a sim-size revert → no halving → exactly one error per group.
    assert len(errors) == store_mock.await_count
    assert all("AA25 nonce zombie" in e for e in errors)


def test_empty_input_returns_zero_no_calls(store_mock) -> None:
    client = _make_pro_client()
    engine = ImportEngine(client=client, llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked([]))

    assert facts_stored == 0
    assert errors == []
    assert store_mock.await_count == 0
    assert client.remember.await_count == 0


# ---------------------------------------------------------------------------
# A relay that answers 429 (QA rc10, M1)
# ---------------------------------------------------------------------------


def _relay_429() -> Exception:
    request = httpx.Request("POST", "https://relay.invalid/v1/bundler")
    resp = httpx.Response(429, json={"retry_after": 1}, request=request)
    err = RuntimeError("Batch UserOp submission failed: HTTP 429")
    err.__cause__ = httpx.HTTPStatusError("429", request=request, response=resp)
    err.nothing_sent = True
    return err


def test_a_background_import_waits_and_sends_the_same_write_again(store_mock) -> None:
    sent: list[list[str]] = []

    async def _store(facts, *a, **kw):
        sent.append([f["text"] for f in facts])
        if len(sent) == 1:
            raise _relay_429()
        return [f"id-{i}" for i in range(len(facts))]

    store_mock.side_effect = _store
    engine = ImportEngine(client=_make_pro_client(), llm_extract=None)
    engine.wait_for_relay = True
    pauses: list = []
    engine.on_relay_pause = pauses.append

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(45)))

    assert (facts_stored, errors, engine._not_stored) == (45, [], [])
    assert sent[0] == sent[1]
    assert len(pauses) == 2 and pauses[0] >= 1 and pauses[1] is None


def test_an_import_in_a_tool_call_stops_at_the_first_429(store_mock) -> None:
    store_mock.side_effect = _relay_429()
    engine = ImportEngine(client=_make_pro_client(), llm_extract=None)

    facts_stored, errors, _dups, _conv = _run(engine._store_facts_chunked(_make_facts(45)))

    assert facts_stored == 0
    assert store_mock.await_count == 1, "the other writes are not tried"
    assert len(engine._not_stored) == 45
    assert engine._relay_busy and engine._relay_busy.endswith("UTC")


def _one_part(n: int) -> list[dict]:
    """``n`` facts of one part: one bin, but more than one write."""
    return [{**f, "__import_part__": "p"} for f in _make_facts(n)]


@pytest.mark.parametrize("case", ["background", "tool call", "abort"])
def test_no_other_write_of_a_part_is_sent_after_the_stop(store_mock, monkeypatch, case) -> None:
    now = [0.0]

    async def _sleep(seconds):
        now[0] += seconds

    monkeypatch.setattr("totalreclaw.imports.relay_wait.time.monotonic", lambda: now[0])
    monkeypatch.setattr("totalreclaw.imports.relay_wait.asyncio.sleep", _sleep)
    store_mock.side_effect = _relay_429()
    engine = ImportEngine(client=_make_pro_client(), llm_extract=None)
    engine.wait_for_relay = case != "tool call"
    if case == "abort":
        stop = []
        monkeypatch.setattr(engine, "_stopped", lambda: bool(stop))
        engine.on_relay_pause = lambda seconds: stop.append(1)

    facts_stored, _errors, _dups, _conv = _run(engine._store_facts_chunked(_one_part(20)))

    sent = [c.kwargs["facts"][0]["text"] for c in store_mock.await_args_list]
    assert len(set(sent)) == 1 and len(store_mock.await_args_list[0].kwargs["facts"]) < 20
    assert (len(sent) == 1) == (case != "background")
    assert now[0] <= 65 * 60 + 1
    assert facts_stored == 0 and len(engine._not_stored) == 20


@pytest.mark.parametrize("batched", [True, False])
def test_a_text_remembered_during_the_pause_is_not_stored_twice(store_mock, batched) -> None:
    client = _make_pro_client()
    originals = _make_facts(2)
    vault: set = set()

    async def _find(texts):
        return [t in vault for t in texts]

    client.find_duplicate_texts = _find
    client.remember = AsyncMock()
    engine = ImportEngine(client=client, llm_extract=None)
    engine.wait_for_relay = True
    engine.on_relay_pause = lambda seconds: seconds and vault.add(originals[0]["text"])
    sent: list = []

    async def _store(facts, *a, **kw):
        sent.append([f["text"] for f in facts])
        if len(sent) == 1:
            raise _relay_429()
        return [f"id-{i}" for i in range(len(facts))]

    if batched:
        store_mock.side_effect = _store
    else:
        engine._resolve_chain_id_safely = AsyncMock(return_value=None)

        async def _one(fact):
            await _store([fact])

        engine._store_fact = _one

    stored, errors, dups, _conv = _run(engine._store_facts_chunked(originals))

    assert (stored, errors, dups, engine._not_stored) == (1, [], 1, [])
    assert sent[1] == [originals[1]["text"]]
