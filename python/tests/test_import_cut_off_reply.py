"""#917: a cut-off LLM reply during an import.

The import's extractor does not catch ``LLMTruncatedError``. These tests pin
what happens then: the engine reports the chunk as failed (not as "0 facts")
and carries on with the other chunks.
"""
from __future__ import annotations

import asyncio
import json
from unittest.mock import MagicMock, patch

import httpx

from tests.test_import_concurrent_extraction import (  # noqa: F401 - fixtures
    _no_interchunk_delay,
    _parsed,
    _pro_client,
    _stub_embedding,
)
from totalreclaw.agent.llm_client import LLMConfig
from totalreclaw.hermes.import_tools import _make_extractor, _make_llm_completion
from totalreclaw.import_engine import ImportEngine

CLAUDE = LLMConfig(
    api_key="k",
    base_url="https://llm.invalid/v1",
    model="claude-sonnet-5-6",
    api_format="anthropic",
)
FACTS = {"facts": [{"text": "User lives in Porto", "type": "claim", "importance": 8}]}


def _reply_cutting_off(marker: str):
    facts_json = json.dumps(FACTS)

    async def post(self, url, headers=None, **kwargs):
        cut = marker in kwargs["json"]["messages"][0]["content"]
        body = {
            "content": [] if cut else [{"type": "text", "text": facts_json}],
            "stop_reason": "max_tokens" if cut else "end_turn",
        }
        return httpx.Response(200, json=body, request=httpx.Request("POST", url))

    return post


def _import(marker: str):
    with patch(
        "totalreclaw.hermes.import_tools._read_hermes_llm_config", return_value=CLAUDE
    ), patch.object(httpx.AsyncClient, "post", new=_reply_cutting_off(marker)):
        engine = ImportEngine(client=_pro_client(), llm_extract=_make_extractor(MagicMock()))
        return asyncio.run(engine._process_chunk_batch(_parsed(2), 0, 2, 0))


def test_cut_off_chunk_is_reported_as_failed_and_the_import_goes_on():
    result = _import("question 0")
    assert result.facts_extracted == 1
    assert result.facts_stored == 1
    assert result.errors[0] == "1 chunk(s) failed during LLM extraction"
    # The error line carries the error type only, never chunk text (#978).
    assert "Extraction failed for chunk 0: LLMTruncatedError" in result.errors
    assert not any("0 facts" in e for e in result.errors)
    assert result.chunk_diagnostics is None


def test_import_with_every_chunk_cut_off_is_not_a_success():
    result = _import("question")
    assert result.success is False
    assert result.errors[0] == "2 chunk(s) failed during LLM extraction"
    assert not any("0 facts" in e for e in result.errors)


def test_cut_off_smart_import_call_falls_back_to_blind_extraction():
    from totalreclaw.imports.smart import run_smart_import_pipeline

    with patch(
        "totalreclaw.hermes.import_tools._read_hermes_llm_config", return_value=CLAUDE
    ), patch.object(httpx.AsyncClient, "post", new=_reply_cutting_off("")):
        result = asyncio.run(
            run_smart_import_pipeline(
                chunks=_parsed(2).chunks,
                llm_completion=_make_llm_completion(MagicMock()),
                base_extraction_prompt="extract",
            )
        )
    assert result is None
