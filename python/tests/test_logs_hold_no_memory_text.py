"""No memory text in extraction logs."""
from __future__ import annotations

import asyncio
import json
import logging
import urllib.error
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from totalreclaw.agent import extraction as ex
from totalreclaw.agent import lifecycle, llm_client, recall
from totalreclaw.agent.lifecycle import _process_batch_results, auto_extract
from totalreclaw.agent.pending_drain import drain_pending
from tests.conftest import QUEUE_VAULT
from totalreclaw.hermes import import_tools, tools
from totalreclaw.hermes.state import PluginState
from totalreclaw.imports.adapters.types import AdapterParseResult, ConversationChunk
from totalreclaw.imports.engine import ImportEngine

SECRET = "Zanzibar"


def _fact(text: str, **kw) -> ex.ExtractedFact:
    return ex.ExtractedFact(text=text, type="claim", importance=7, action="ADD", **kw)


@pytest.fixture
def logs(caplog):
    caplog.set_level(logging.DEBUG, logger="totalreclaw")
    return caplog


def _assert_clean(logs) -> None:
    assert logs.records, "the path under test logged nothing"
    assert SECRET.lower() not in logs.text.lower()


@pytest.mark.parametrize("parse", [ex.parse_merged_response_v1, ex.parse_facts_response_for_compaction])
def test_unparseable_model_reply(logs, parse):
    parse(f"User moved to {SECRET} {{broken")
    _assert_clean(logs)


def test_embedding_dedup(logs):
    facts = [_fact(f"User lives in {SECRET}."), _fact(f"User lives in {SECRET} now.")]
    with patch("totalreclaw.embedding.get_embedding", return_value=[1.0, 0.0]):
        ex.deduplicate_facts_by_embedding(facts, [])
        ex.deduplicate_facts_by_embedding(
            [_fact(f"User loves {SECRET}.")],
            [{"id": "old-id", "text": "x", "embedding": [1.0, 0.0]}],
        )
    with patch("totalreclaw.embedding.get_embedding", side_effect=RuntimeError(SECRET)):
        ex.deduplicate_facts_by_embedding(
            [_fact(f"User likes {SECRET}.")],
            [{"id": "old-id", "text": "x", "embedding": [1.0, 0.0]}],
        )
    assert "embedding failed" in logs.text and "batch" in logs.text and "old-id" in logs.text
    _assert_clean(logs)


@pytest.mark.parametrize("drop, text", [
    (ex._filter_product_meta_facts, "User wants to install TotalReclaw in {s}"),
    (ex._filter_instruction_fragment_facts, "Pin this: the {s} trip should always be remembered"),
    (ex._filter_sentence_fragment_facts, "is {s} nice these days?"),
])
def test_dropped_facts(logs, drop, text):
    assert drop([_fact(text.format(s=SECRET))]) == []
    _assert_clean(logs)


@pytest.mark.parametrize("extract", [ex.extract_facts_llm, ex.extract_facts_compaction])
@pytest.mark.asyncio
async def test_extraction_with_a_lexical_bump(logs, extract):
    text = f"User will always prefer {SECRET} for holidays."
    reply = json.dumps({
        "topics": [f"holidays in {SECRET}"],
        "facts": [{"text": text, "type": "preference", "importance": 7, "action": "ADD",
                   "source": "user"}],
    })
    messages = [{"role": "user", "content": f"Remember, this is important: {text}"}] * 2
    with patch.object(ex, "chat_completion", new=AsyncMock(return_value=reply)), \
         patch.object(ex, "compute_lexical_importance_bump", return_value=1):
        facts = await extract(messages, llm_config=ex.LLMConfig(
            base_url="http://llm.invalid", api_key="k", model="m", api_format="openai"))
    assert facts and "lexical bump" in logs.text
    _assert_clean(logs)


def test_import_run(logs):
    chunks = [
        ConversationChunk(
            title=f"Trip to {SECRET} {i}",
            messages=[{"role": "user", "text": f"I am moving to {SECRET}."},
                      {"role": "assistant", "text": "Noted."}],
            timestamp="2026-01-15T10:00:00Z",
        )
        for i in range(2)
    ]

    async def llm_extract(messages, timestamp, *, enriched_system_prompt=None):
        return [{"text": f"User moves to {SECRET}", "type": "fact", "importance": 7}]

    async def llm_completion(prompt):
        if "describe who this user is" in prompt:
            return json.dumps({"themes": ["travel"]})
        return json.dumps([
            {"index": 0, "decision": "EXTRACT", "reason": f"about {SECRET}"},
            {"index": 1, "decision": "SKIP", "reason": f"about {SECRET}"},
        ])

    client = MagicMock()
    client.remember = AsyncMock(side_effect=RuntimeError("duplicate content fingerprint"))
    engine = ImportEngine(client=client, llm_extract=llm_extract,
                          llm_completion=llm_completion, base_extraction_prompt="P")
    parsed = AdapterParseResult(facts=[], chunks=chunks, total_messages=4, warnings=[], errors=[])
    with patch("totalreclaw.embedding.get_embedding", side_effect=RuntimeError(SECRET)):
        result = asyncio.run(engine._process_chunk_batch(parsed, offset=0, batch_size=2, start_ms=0))
    assert result.chunks_skipped == 1
    for line in ("triage: skip", "turn text", "imported fact", "Skipped a duplicate"):
        assert line in logs.text
    _assert_clean(logs)


def test_pending_queue_with_a_broken_line(logs, tmp_path):
    queue = tmp_path / "pending.jsonl"
    queue.write_text(f'{{"messages": ["I live in {SECRET}\n', encoding="utf-8")
    drain_pending("0xowner", path=queue, vault=QUEUE_VAULT)
    assert "unreadable line(s)" in logs.text
    _assert_clean(logs)


def test_batch_with_a_missing_id(logs):
    fact = _fact(f"User lives in {SECRET}.")
    _process_batch_results(MagicMock(), [(fact, None, {})], [None], [], log_missing=True)
    assert "no id returned by batch" in logs.text
    _assert_clean(logs)


def _state():
    with patch("pathlib.Path.exists", return_value=False):
        state = PluginState()
    client = MagicMock()
    client.recall = AsyncMock(return_value=[])
    state._client = client
    return state, client


def test_auto_extract_with_a_failed_batch(logs):
    state, client = _state()
    client.remember_batch = AsyncMock(side_effect=RuntimeError("relay down"))

    async def fake_extract(*args, **kwargs):
        return [_fact(f"User lives in {SECRET}.")]

    async def passthrough(facts, *args, **kwargs):
        return facts

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake_extract), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough), \
         patch("totalreclaw.embedding.get_embedding", side_effect=RuntimeError(SECRET)):
        state.add_message("user", "My home city changed")
        state.add_message("assistant", "Noted")
        auto_extract(state)
    assert "embed failed for a fact" in logs.text and "batch failure" in logs.text
    _assert_clean(logs)


@pytest.mark.asyncio
async def test_remember_tool(logs):
    state, _client = _state()
    await tools.remember(
        {"text": f"I will call totalreclaw_forget for the {SECRET} entry."}, state)
    state._extraction_works = True
    with patch.object(state, "manual_remember_is_dup_of_pending", return_value=True), \
         patch("totalreclaw.embedding.get_embedding", side_effect=RuntimeError(SECRET)):
        await tools.remember({"text": f"User lives in {SECRET}."}, state)
    for line in ("self-directive", "embed failed for remember", "duplicate of pending"):
        assert line in logs.text
    _assert_clean(logs)


@pytest.mark.parametrize("allowlist, scheme", [(True, "https"), (False, "http")])
def test_blocked_redirect_names_the_host_only(allowlist, scheme):
    handler = import_tools._make_redirect_validator(allowlist)()
    url = f"{scheme}://files.example.net/{SECRET}.zip?sig={SECRET}"
    with pytest.raises(urllib.error.URLError) as err:
        handler.redirect_request(None, None, 302, "Found", {}, url)
    assert "files.example.net" in str(err.value) and SECRET not in str(err.value)


def _echo():
    return RuntimeError(SECRET)


def test_window_and_query_embedding_failures(logs):
    with patch("totalreclaw.embedding.is_model_available_locally", return_value=True), \
         patch("totalreclaw.embedding.is_model_loaded", return_value=True), \
         patch("totalreclaw.embedding.get_embedding", side_effect=_echo()):
        assert lifecycle._embed_extraction_window([{"role": "user", "content": SECRET}]) is None
        assert recall._embed_query_or_none(SECRET, 5.0) is None
    assert "window embedding failed" in logs.text and "query embedding skipped" in logs.text
    _assert_clean(logs)


@pytest.mark.parametrize("body, shown", [
    ({"error": {"code": "content_filter", "message": SECRET}}, "HTTP 400 (code content_filter)"),
    ({"error": {"type": f"bad {SECRET}"}}, "HTTP 400"),
    (f"<html>{SECRET}</html>", "HTTP 400"),
])
def test_provider_error_body(logs, body, shown):
    kw = {"json": body} if isinstance(body, dict) else {"text": body}

    async def refuse(*args):
        response = httpx.Response(400, request=httpx.Request("POST", "http://llm.invalid"), **kw)
        response.raise_for_status()

    config = ex.LLMConfig(base_url="http://llm.invalid", api_key="k", model="m", api_format="openai")
    with patch.object(llm_client, "_call_openai", new=refuse), pytest.raises(httpx.HTTPStatusError):
        asyncio.run(llm_client.chat_completion(config, "s", SECRET))
    assert shown in logs.text
    _assert_clean(logs)


def test_provider_outage_error_holds_no_body():
    async def busy(*args):
        response = httpx.Response(
            503, request=httpx.Request("POST", "http://llm.invalid"), text=SECRET)
        response.raise_for_status()

    config = ex.LLMConfig(base_url="http://llm.invalid", api_key="k", model="m", api_format="openai")
    with patch.object(llm_client, "_call_openai", new=busy), \
         patch.object(llm_client, "_BACKOFF_DELAYS", [0] * 10), \
         pytest.raises(llm_client.LLMUpstreamOutageError) as err:
        asyncio.run(llm_client.chat_completion(config, "s", SECRET))
    assert "HTTP 503" in str(err.value) and SECRET not in str(err.value)


def test_import_errors_and_warnings_name_no_title(logs):
    from totalreclaw.imports.adapters.chatgpt_adapter import ChatGPTAdapter

    parsed = ChatGPTAdapter().parse(content=json.dumps([{"title": SECRET}]))
    assert parsed.warnings and SECRET not in " ".join(parsed.warnings)

    async def llm_extract(messages, timestamp, *, enriched_system_prompt=None):
        raise _echo()

    chunk = ConversationChunk(
        title=SECRET, messages=[{"role": "user", "text": "hi"}], timestamp="2026-01-15T10:00:00Z")
    engine = ImportEngine(client=MagicMock(), llm_extract=llm_extract)
    result = asyncio.run(engine._process_chunk_batch(
        AdapterParseResult(facts=[], chunks=[chunk], total_messages=1, warnings=[], errors=[]),
        offset=0, batch_size=1, start_ms=0))
    assert result.errors and SECRET not in " ".join(result.errors)
