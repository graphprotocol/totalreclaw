"""#917: current Claude models on the extraction path.

The request body is pinned at ``httpx.AsyncClient.post``, so what is asserted
is what would go on the wire.
"""
from __future__ import annotations

import asyncio
import logging
from unittest.mock import patch

import httpx
import pytest

from totalreclaw.agent.extraction import extract_facts_llm
from totalreclaw.agent.llm_client import (
    ANTHROPIC_MIN_MAX_TOKENS,
    LLMConfig,
    LLMTruncatedError,
    chat_completion,
)

ANTHROPIC = LLMConfig(
    api_key="k",
    base_url="https://llm.invalid/v1",
    model="claude-sonnet-5-6",
    api_format="anthropic",
)


def _openai(model: str) -> LLMConfig:
    return LLMConfig(
        api_key="k",
        base_url="https://openrouter.ai/api/v1",
        model=model,
        api_format="openai",
    )


def _run(json_reply: dict, config: LLMConfig, **kwargs):
    sent: list[dict] = []

    async def post(self, url, headers=None, json=None):
        sent.append(json)
        return httpx.Response(200, json=json_reply, request=httpx.Request("POST", url))

    with patch.object(httpx.AsyncClient, "post", new=post):
        result = asyncio.run(chat_completion(config, "sys", "usr", **kwargs))
    return result, sent


def _text(text: str, stop: str = "end_turn") -> dict:
    return {"content": [{"type": "text", "text": text}], "stop_reason": stop}


@pytest.mark.parametrize("kwargs", [{}, {"max_tokens": 2000, "temperature": 0.0}])
def test_anthropic_body_has_no_temperature_or_thinking_and_the_minimum_limit(kwargs):
    _, sent = _run(_text("ok"), ANTHROPIC, **kwargs)
    assert ANTHROPIC_MIN_MAX_TOKENS == 16_000
    assert sorted(sent[0]) == ["max_tokens", "messages", "model", "system"]
    assert sent[0]["max_tokens"] == 16_000


def test_anthropic_keeps_a_limit_above_the_minimum():
    _, sent = _run(_text("ok"), ANTHROPIC, max_tokens=20_000)
    assert sent[0]["max_tokens"] == 20_000


def test_anthropic_returns_the_text_block_after_a_thinking_block():
    reply = {
        "content": [
            {"type": "thinking", "thinking": "", "signature": "x"},
            {"type": "text", "text": '{"facts":[]}'},
        ],
        "stop_reason": "end_turn",
    }
    result, _ = _run(reply, ANTHROPIC)
    assert result == '{"facts":[]}'


@pytest.mark.parametrize(
    "reply",
    [
        {"content": [{"type": "thinking", "thinking": ""}], "stop_reason": "max_tokens"},
        _text('{"facts":[{"text":"SECRET-MEMORY', "max_tokens"),
    ],
)
def test_anthropic_cut_off_reply_raises_and_logs_model_and_limit(reply, caplog):
    with caplog.at_level(logging.DEBUG), pytest.raises(LLMTruncatedError) as err:
        _run(reply, ANTHROPIC)
    assert "claude-sonnet-5-6" in caplog.text
    assert "16000" in caplog.text
    assert "SECRET-MEMORY" not in caplog.text + str(err.value)


def test_cut_off_extraction_keeps_the_window():
    """A cut-off reply is reported as a failed call, like an outage, so the
    caller does not count the messages as looked at."""
    outcome: dict = {}

    async def cut_off(*args, **kwargs):
        raise LLMTruncatedError("claude-sonnet-5-6", 16_000)

    messages = [
        {"role": "user", "content": "I live in Porto and I work at Tidewater."},
        {"role": "assistant", "content": "Noted."},
    ]
    with patch("totalreclaw.agent.extraction.chat_completion", new=cut_off):
        facts = asyncio.run(
            extract_facts_llm(messages, "turn", llm_config=ANTHROPIC, outcome=outcome)
        )
    assert facts == []
    assert outcome["llm"] == "outage"


@pytest.mark.parametrize(
    "model", ["anthropic/claude-sonnet-5.6", "openai/gpt-5-mini", "o4-mini", "gpt-5"]
)
def test_openai_format_omits_temperature(model):
    _, sent = _run({"choices": [{"message": {"content": "ok"}}]}, _openai(model))
    assert "temperature" not in sent[0]


@pytest.mark.parametrize("model", ["gpt-4.1-mini", "x/gpt-5-fork", "deepseek/o3-clone"])
def test_openai_format_keeps_temperature_for_other_models(model):
    _, sent = _run({"choices": [{"message": {"content": "ok"}}]}, _openai(model))
    assert sent[0]["temperature"] == 0.0
