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
        _text('{"facts":[{"text":"SECRET-MEMORY', "model_context_window_exceeded"),
    ],
)
def test_anthropic_cut_off_reply_raises_and_logs_model_and_limit(reply, caplog):
    with caplog.at_level(logging.DEBUG), pytest.raises(LLMTruncatedError) as err:
        _run(reply, ANTHROPIC)
    assert "claude-sonnet-5-6" in caplog.text
    # max_tokens is asked once more, doubled; a full context window is not.
    assert ("32000" if reply["stop_reason"] == "max_tokens" else "16000") in caplog.text
    (warning,) = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
    assert f"reason={reply['stop_reason']}" in warning
    assert "SECRET-MEMORY" not in caplog.text + str(err.value)


@pytest.mark.parametrize(
    ("reply", "answer"),
    [
        (_text("SECRET-MEMORY", "refusal"), "SECRET-MEMORY"),
        ({"content": [], "stop_reason": "refusal"}, None),
    ],
)
def test_anthropic_refusal_is_one_warning_and_handled_as_before(reply, answer, caplog):
    with caplog.at_level(logging.DEBUG):
        result, _ = _run(reply, ANTHROPIC)
    assert result == answer
    warnings = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
    assert warnings == ["LLM reply ended with stop_reason=refusal"]


def test_cut_off_extraction_has_its_own_outcome():
    """A cut-off reply is a failed call, so the messages do not count as looked
    at. It is not an outage: the LLM answered."""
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
    assert outcome["llm"] == "truncated"


@pytest.mark.parametrize(
    "model",
    ["anthropic/claude-sonnet-5.6", "openai/gpt-5-mini", "o4-mini", "gpt-5", "OpenAI/GPT-5-mini", "O4-mini"],
)
def test_openai_format_omits_temperature(model):
    _, sent = _run({"choices": [{"message": {"content": "ok"}}]}, _openai(model))
    assert "temperature" not in sent[0]


@pytest.mark.parametrize("model", ["gpt-4.1-mini", "x/gpt-5-fork", "deepseek/o3-clone"])
def test_openai_format_keeps_temperature_for_other_models(model):
    _, sent = _run({"choices": [{"message": {"content": "ok"}}]}, _openai(model))
    assert sent[0]["temperature"] == 0.0


def _choice(content, finish: str) -> dict:
    return {"choices": [{"message": {"content": content}, "finish_reason": finish}]}


def test_claude_via_openai_format_gets_the_minimum_limit():
    config = _openai("anthropic/claude-sonnet-5.6")
    _, sent = _run(_choice("ok", "stop"), config, max_tokens=2000)
    assert sent[0]["max_completion_tokens"] == 16_000
    _, sent = _run(_choice("ok", "stop"), config, max_tokens=20_000)
    assert sent[0]["max_completion_tokens"] == 20_000


def test_claude_via_openai_format_length_is_a_failed_call(caplog):
    reply = _choice('{"facts":[{"text":"SECRET-MEMORY', "length")
    with caplog.at_level(logging.DEBUG), pytest.raises(LLMTruncatedError) as err:
        _run(reply, _openai("anthropic/claude-sonnet-5.6"))
    assert "anthropic/claude-sonnet-5.6" in caplog.text
    assert "SECRET-MEMORY" not in caplog.text + str(err.value)


@pytest.mark.parametrize(
    "model",
    ["claude-sonnet-5-6", "vertex_ai/claude-haiku-4-5", "us.anthropic.Claude-Sonnet-5-6-v1:0"],
)
def test_any_claude_name_gets_the_claude_rules(model):
    """Not only the ``anthropic/`` prefix."""
    result, sent = _scripted([(200, _choice("partial", "length"))], _openai(model), max_tokens=2000)
    assert isinstance(result, LLMTruncatedError)
    assert sent[0]["max_completion_tokens"] == 16_000
    assert "temperature" not in sent[0]


def test_other_models_keep_their_limit_but_a_cut_off_reply_is_a_failed_call():
    result, sent = _scripted([(200, _choice("partial", "length"))], _openai("gpt-4.1-mini"), max_tokens=2000)
    assert isinstance(result, LLMTruncatedError)
    assert [b["max_completion_tokens"] for b in sent] == [2000, 4000]


_BROKE = (402, {"error": {"code": 402, "message": "insufficient credits"}})


def _scripted(answers, config: LLMConfig, **kwargs):
    """One scripted HTTP answer per request. Returns the request bodies."""
    sent: list[dict] = []

    async def post(self, url, headers=None, json=None):
        sent.append(dict(json))
        status, reply = answers[min(len(sent), len(answers)) - 1]
        return httpx.Response(status, json=reply, request=httpx.Request("POST", url))

    with patch.object(httpx.AsyncClient, "post", new=post):
        try:
            return asyncio.run(chat_completion(config, "sys", "usr", **kwargs)), sent
        except Exception as exc:  # noqa: BLE001 - the test inspects it
            return exc, sent


def test_402_asks_once_more_with_the_callers_own_limit():
    result, sent = _scripted(
        [_BROKE, (200, _choice("ok", "stop"))],
        _openai("anthropic/claude-haiku-4.5"),
        max_tokens=2000,
    )
    assert result == "ok"
    assert [b["max_completion_tokens"] for b in sent] == [16_000, 2000]


def test_402_twice_is_the_error_as_before():
    result, sent = _scripted([_BROKE], _openai("anthropic/claude-haiku-4.5"), max_tokens=2000)
    assert isinstance(result, httpx.HTTPStatusError)
    assert result.response.status_code == 402
    assert len(sent) == 2


def test_cut_off_reply_after_a_402_is_a_failed_call():
    result, _ = _scripted(
        [_BROKE, (200, _choice('{"fa', "length"))],
        _openai("anthropic/claude-haiku-4.5"),
        max_tokens=2000,
    )
    assert isinstance(result, LLMTruncatedError)


@pytest.mark.parametrize(
    ("model", "status", "max_tokens"),
    [
        ("gpt-4.1-mini", 402, 2000),
        ("anthropic/claude-haiku-4.5", 400, 2000),
        ("anthropic/claude-haiku-4.5", 402, 20_000),
    ],
)
def test_no_second_request_otherwise(model, status, max_tokens):
    result, sent = _scripted([(status, {})], _openai(model), max_tokens=max_tokens)
    assert result.response.status_code == status
    assert len(sent) == 1


def test_400_naming_max_tokens_asks_once_more_with_the_callers_own_limit():
    too_big = (400, {"error": {"message": "max_tokens: 16000 > 8192"}})
    ok = (200, {"content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn"})
    result, sent = _scripted([too_big, ok], ANTHROPIC, max_tokens=2000)
    assert result == "ok"
    assert [b["max_tokens"] for b in sent] == [16_000, 2000]


_CUT = (200, {"content": [], "stop_reason": "max_tokens"})


def test_cut_off_reply_is_asked_once_more_with_twice_the_limit():
    ok = (200, {"content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn"})
    result, sent = _scripted([_CUT, ok], ANTHROPIC)
    assert result == "ok"
    assert [b["max_tokens"] for b in sent] == [16_000, 32_000]


@pytest.mark.parametrize("second", [_CUT, (400, {}), (500, {})])
def test_cut_off_reply_is_retried_once_and_no_more(second):
    result, sent = _scripted([_CUT, second], ANTHROPIC)
    assert isinstance(result, LLMTruncatedError)
    assert [b["max_tokens"] for b in sent] == [16_000, 32_000]


@pytest.mark.parametrize("second", ["good", "empty"])
def test_openai_format_cut_off_reply_second_answer(second):
    cut = (200, {"choices": [{"message": {"content": "par"}, "finish_reason": "length"}]})
    good = (200, {"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]})
    result, sent = _scripted(
        [cut, good if second == "good" else (200, {"error": {}})], _openai("anthropic/claude-sonnet-5.6")
    )
    assert result == "ok" if second == "good" else isinstance(result, LLMTruncatedError)
    assert [b["max_completion_tokens"] for b in sent] == [16_000, 32_000]


def test_second_answer_without_a_stop_reason_is_still_cut_off():
    result, _ = _scripted([_CUT, (200, {"error": {}})], ANTHROPIC)
    assert isinstance(result, LLMTruncatedError)
