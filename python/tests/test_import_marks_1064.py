"""#1064: an import marks a conversation only when all of it is in the vault."""
from __future__ import annotations

import asyncio
import json
import re
from collections import Counter
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

import totalreclaw.embedding as emb
import totalreclaw.imports.engine as ie
import totalreclaw.imports.state as ist
from totalreclaw.hermes import import_tools as it
from totalreclaw.hermes import tools
from totalreclaw.imports.adapters.types import AdapterParseResult, ConversationChunk
from totalreclaw.relay import RelayWriteQuotaExceeded

from .conftest import _stub_wallet_privates

_REQ = httpx.Request("POST", "http://127.0.0.1")
_WORDS = (
    "river mountain piano garden bicycle violin harbour library camera orchard "
    "lantern compass anchor saddle kettle bridge meadow tunnel puzzle rocket "
    "blanket mirror candle window"
).split()


def _chunks(conversations: int, parts: int) -> list[ConversationChunk]:
    return [
        ConversationChunk(
            title=f"c{c}",
            messages=[
                {"role": "user", "text": f"Conversation {c} part {p}: I plan a sailing trip [c{c}p{p}]."},
                {"role": "assistant", "text": "Noted, a fine plan."},
            ],
            timestamp="2026-05-14T09:00:00Z",
            conversation_id=f"c{c}",
        )
        for c in range(conversations)
        for p in range(parts)
    ]


class Vault:
    """Stand-in store with a write allowance."""

    def __init__(self):
        self.limit = 10**9
        self.written: list[str] = []

    async def store_batch(self, facts, **_kw):
        if len(self.written) + len(facts) > self.limit:
            raise RelayWriteQuotaExceeded(
                httpx.Response(403, request=_REQ), error_code="quota_exceeded",
            )
        self.written.extend(f["text"] for f in facts)
        return [f"id{len(self.written)}-{i}" for i in range(len(facts))]

    def per_part(self) -> Counter:
        return Counter(
            m.group(0) for t in self.written if (m := re.search(r"c\d+p\d+", t))
        )


class Extractor:
    """Three facts per part; the wording differs on every call (a model
    paraphrases), so only the import itself can prevent a double write."""

    def __init__(self):
        self.calls = 0

    async def __call__(self, messages, timestamp, **_kw):
        self.calls += 1
        tag = re.search(r"\[(c\d+p\d+)\]", messages[0]["content"]).group(1)
        k = self.calls
        return [
            {
                "text": f"{tag} bought a {_WORDS[(k * 3 + j) % 24]} number {k * 10 + j} "
                        f"in {_WORDS[(k + j * 5) % 24]} town",
                "type": "fact",
                "importance": 8,
            }
            for j in range(3)
        ]


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(ist, "IMPORT_STATE_DIR", tmp_path / "state")
    monkeypatch.setattr(emb, "get_embedding", lambda _t: [0.1, 0.2, 0.3])
    monkeypatch.setattr(tools, "_extraction_provider_label", lambda: "test model")
    chunks: list[ConversationChunk] = []

    class Adapter:
        def parse(self, content=None, file_path=None):
            return AdapterParseResult(
                facts=[], chunks=list(chunks), total_messages=len(chunks) * 2,
                warnings=[], errors=[],
            )

    monkeypatch.setattr(ie, "get_adapter", lambda _s: Adapter())
    vault = Vault()
    monkeypatch.setattr(ie, "store_fact_batch", vault.store_batch)

    client = MagicMock()
    _stub_wallet_privates(client)
    client._ensure_chain_id = AsyncMock(return_value=100)
    client.find_duplicate_texts = None
    client.eoa_address = "0x" + "11" * 20
    return chunks, vault, client


def _engine(client, extract):
    return ie.ImportEngine(client=client, llm_extract=extract, llm_completion=None)


def _run(client, extract, source="chatgpt", **kw):
    return asyncio.run(
        _engine(client, extract).process_batch(source=source, file_path="x", batch_size=50, **kw)
    )


def _state(client):
    st = MagicMock()
    st.get_client.return_value = client
    return st


def _real_extractor(monkeypatch, answer):
    """The Hermes extractor, with the model replaced by ``answer``."""
    from totalreclaw.agent import llm_client

    config = None if answer == "no model" else MagicMock()
    monkeypatch.setattr(tools, "_read_hermes_llm_config", lambda: config)
    monkeypatch.setattr(llm_client, "detect_llm_config", lambda *a, **k: config)

    async def complete(*_a, **_k):
        if isinstance(answer, int):
            raise httpx.HTTPStatusError(
                "x", request=_REQ, response=httpx.Response(answer, request=_REQ),
            )
        return answer

    monkeypatch.setattr(llm_client, "chat_completion", complete)
    return it._make_extractor(MagicMock())


@pytest.mark.parametrize(
    "answer", ["no model", None, "", "I cannot help with that.", 401, 500],
    ids=["no-model", "none", "empty", "prose", "401", "500"],
)
def test_failed_extraction_leaves_conversations_open(env, monkeypatch, answer):
    chunks, vault, client = env
    chunks[:] = _chunks(4, 1)
    r = _run(client, _real_extractor(monkeypatch, answer))
    assert ist.load_imported_conversations("chatgpt", ACCOUNT_A) == set()
    assert r.chunks_open == 4
    assert not r.success
    assert r.not_finished

    good = Extractor()
    r2 = _run(client, good)
    assert r2.conversations_skipped == 0
    assert good.calls == 4
    assert r2.facts_stored == 12
    assert r2.chunks_open == 0


def test_an_answer_with_no_facts_finishes_the_conversation(env, monkeypatch):
    chunks, _vault, client = env
    chunks[:] = _chunks(2, 1)
    r = _run(client, _real_extractor(monkeypatch, '{"topics": [], "facts": []}'))
    assert r.chunks_open == 0
    assert r.not_finished is None
    assert ist.load_imported_conversations("chatgpt", ACCOUNT_A) == {"c0", "c1"}


@pytest.mark.parametrize("source", ["chatgpt", "gemini"])
def test_allowance_ends_in_the_middle_then_resumes(env, source):
    chunks, vault, client = env
    chunks[:] = _chunks(2, 12)
    if source == "gemini":
        for c in chunks:
            c.conversation_id = None
    vault.limit = 15
    extract = Extractor()
    r = _run(client, extract, source=source)
    assert r.facts_extracted == 72
    assert r.facts_stored == 15
    assert r.facts_not_stored == 57
    assert r.quota_exceeded
    assert r.chunks_open == 19
    assert "allowance" in r.not_finished
    assert ist.load_imported_conversations(source, ACCOUNT_A) == set()

    vault.limit = 10**9
    calls = extract.calls
    r2 = _run(client, extract, source=source)
    assert extract.calls - calls == 19
    assert r2.chunks_already_imported == 5
    assert r2.chunks_open == 0 and r2.facts_not_stored == 0
    assert set(vault.per_part().values()) == {3}
    assert len(vault.per_part()) == 24
    if source == "chatgpt":
        assert ist.load_imported_conversations(source, ACCOUNT_A) == {"c0", "c1"}


def test_a_complete_conversation_is_marked_beside_an_open_one(env):
    chunks, vault, client = env
    chunks[:] = _chunks(2, 5)
    vault.limit = 15
    _run(client, Extractor())
    assert ist.load_imported_conversations("chatgpt", ACCOUNT_A) == {"c0"}


def test_parts_done_for_one_account_are_not_skipped_for_another(env):
    chunks, _vault, client = env
    chunks[:] = _chunks(2, 1)
    for c in chunks:
        c.conversation_id = None
    _run(client, Extractor(), source="gemini")
    client.eoa_address = "0x" + "22" * 20
    assert _run(client, Extractor(), source="gemini").chunks_already_imported == 0


def test_background_import_reports_what_is_not_stored(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(2, 12)
    vault.limit = 15
    notes = AsyncMock()
    monkeypatch.setattr(tools, "_persist_import_memory", notes)
    extract = Extractor()

    async def go():
        it._spawn_background_import(
            _state(client), _engine(client, extract), "chatgpt", "x", None, "imp1",
            {"total_chunks": 24, "num_batches": 4, "batch_size": 6, "estimated_minutes": 1},
        )
        while it._BG_TASKS:
            await asyncio.sleep(0.01)
        return await it.import_status({"import_id": "imp1"}, _state(client))

    status = json.loads(asyncio.run(go()))
    assert status["status"] == "failed"
    assert status["facts_stored"] == 15
    assert status["facts_not_stored"] == 3
    assert status["chunks_open"] == 19
    assert any("allowance" in e for e in status["errors"])
    assert extract.calls == 6  # no more model calls once writes are refused
    note = notes.await_args_list[-1].kwargs["text"]
    assert "not complete" in note and "completed:" not in note


def test_small_import_answer_and_state_say_it_is_open(env):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 4)
    vault.limit = 0
    out = json.loads(asyncio.run(it._run_small_import(
        _engine(client, Extractor()), "chatgpt", "x", None, "imp2",
        {"total_chunks": 4},
    )))
    assert out["facts_not_stored"] == 12
    assert "allowance" in out["not_finished"]
    state = ist.read_import_state("imp2")
    assert (state.status, state.facts_not_stored, state.chunks_open) == ("failed", 12, 4)


def test_a_state_file_of_an_older_version_loads(env):
    ist.IMPORT_STATE_DIR.mkdir(parents=True)
    (ist.IMPORT_STATE_DIR / "old.json").write_text(json.dumps({
        "import_id": "old", "source": "gemini", "status": "completed",
        "started_at": "2026-12-01T00:00:00+00:00",
        "last_updated": "2026-12-01T00:00:00+00:00",
    }))
    state = ist.read_import_state("old")
    assert (state.status, state.facts_not_stored, state.chunks_open) == ("completed", 0, 0)


# ── The list of imported conversations belongs to one account ───────────────

ACCOUNT_A = "0x" + "11" * 20
ACCOUNT_B = "0x" + "22" * 20


def test_conversation_list_of_one_account_does_not_skip_for_another(env):
    chunks, _vault, client = env
    chunks[:] = _chunks(2, 2)
    _run(client, Extractor())
    client.eoa_address = ACCOUNT_B
    r = _run(client, Extractor())
    assert r.conversations_skipped == 0
    assert r.facts_stored == 12
    names = [p.name for p in ist.IMPORT_STATE_DIR.iterdir()]
    assert not any(ACCOUNT_A[2:] in n or ACCOUNT_B[2:] in n for n in names)


@pytest.mark.parametrize("wrote_it", [True, False], ids=["its-account", "another-account"])
def test_old_list_counts_only_for_the_account_whose_vault_shows_it(env, wrote_it):
    chunks, _vault, client = env
    chunks[:] = _chunks(2, 1)
    ist.record_imported_conversations("chatgpt", ["c0", "c1"])  # old: no account
    held = [{"id": "f", "text": "t", "import_source": "chatgpt"}] if wrote_it else [
        {"id": "f", "text": "t"}
    ]
    client.export_all = AsyncMock(return_value=held)
    r = _run(client, Extractor())
    assert r.conversations_skipped == (2 if wrote_it else 0)
    assert r.facts_stored == (0 if wrote_it else 6)

    # Decided once: what this account imports now does not adopt the old list later.
    client.export_all = AsyncMock(side_effect=AssertionError("asked again"))
    assert _run(client, Extractor()).conversations_skipped == 2


def test_old_list_and_unreadable_vault_imports_nothing(env):
    chunks, vault, client = env
    chunks[:] = _chunks(2, 1)
    ist.record_imported_conversations("chatgpt", ["c0"])
    client.export_all = AsyncMock(side_effect=httpx.ConnectError("down"))
    extract = Extractor()
    r = _run(client, extract)
    assert (extract.calls, vault.written, r.chunks_open) == (0, [], 2)
    assert not r.success and "older import list" in r.not_finished


# ── Facts left out as sensitive have their own count ────────────────────────

CARD = "4111 1111 1111 1111"


def test_sensitive_facts_are_counted_apart_and_told_without_the_value(env, monkeypatch):
    chunks, _vault, client = env
    chunks[:] = _chunks(1, 1)

    async def extract(messages, timestamp):
        return [
            {"text": f"User pays with card {CARD}", "type": "fact", "importance": 8},
            {"text": "User likes sailing boats", "type": "fact", "importance": 8},
        ]

    out = json.loads(asyncio.run(it._run_small_import(
        _engine(client, extract), "chatgpt", "x", None, "imp3", {"total_chunks": 1},
    )))
    assert (out["facts_stored"], out["dups_skipped"], out["sensitive_left_out"]) == (1, 0, 1)
    assert "payment_card" in out["left_out_note"] and "4111" not in json.dumps(out)
    assert ist.load_imported_conversations("chatgpt", ACCOUNT_A) == {"c0"}

    status = json.loads(asyncio.run(it.import_status({"import_id": "imp3"}, _state(client))))
    assert status["status"] == "completed"
    assert status["sensitive_left_out"] == 1
    assert "payment_card" in status["left_out_note"]


def test_status_says_how_many_parts_were_already_imported(env):
    chunks, _vault, client = env
    chunks[:] = _chunks(2, 2)
    for imp in ("first", "second"):
        asyncio.run(it._run_small_import(
            _engine(client, Extractor()), "chatgpt", "x", None, imp, {"total_chunks": 4},
        ))
    assert ist.read_import_state("second").already_imported == 4


def test_the_answer_says_that_the_reply_could_not_be_read(env, monkeypatch):
    chunks, _vault, client = env
    chunks[:] = _chunks(1, 1)
    r = _run(client, _real_extractor(monkeypatch, "Sure, here are some thoughts."))
    assert "reply could not be read (another model may help)" in r.not_finished


def test_the_background_summary_keeps_the_reason(env, monkeypatch):
    chunks, _vault, client = env
    chunks[:] = _chunks(2, 12)
    client.export_all = AsyncMock(side_effect=RuntimeError("down"))
    Path(ist.IMPORT_STATE_DIR).mkdir(parents=True, exist_ok=True)
    (Path(ist.IMPORT_STATE_DIR) / "imported-conversations-chatgpt.json").write_text('["c0"]')
    notes = AsyncMock()
    monkeypatch.setattr(tools, "_persist_import_memory", notes)

    async def go():
        it._spawn_background_import(
            _state(client), _engine(client, Extractor()), "chatgpt", "x", None, "imp1",
            {"total_chunks": 24, "num_batches": 4, "batch_size": 6, "estimated_minutes": 1},
        )
        while it._BG_TASKS:
            await asyncio.sleep(0.01)

    asyncio.run(go())
    assert "older import list" in notes.await_args_list[-1].kwargs["text"]
