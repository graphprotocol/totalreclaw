"""#1064: which model answers finish a part of an import.

Only a complete answer with a fact list does. A cut-off answer, prose, a
refusal or an error object leaves the part open.
"""
from __future__ import annotations

import asyncio
import json
from unittest.mock import patch

import httpx
import pytest

from totalreclaw.agent.llm_client import LLMConfig, LLMTruncatedError, chat_completion
from totalreclaw.hermes.import_tools import _is_whole_answer

FACT = '{"text":"User moved to Porto in May","type":"claim","importance":9,"action":"ADD"'
ENTITY = ',"entities":[{"name":"Porto","type":"place"}]}'
CUT = '{"topics":["moving"],"facts":[' + FACT + "}," + FACT + "}," + FACT


@pytest.mark.parametrize("answer", [
    "I cannot help with that.",
    "I cannot help. Reasons: [1] policy.",
    '{"topics":["moving","work"],"facts":[{"text":"User moved to Por',
    CUT,
    '{"topics":["moving"],"facts":[' + FACT + ENTITY + "," + FACT,
    '```json\n{"topics":["moving"],"facts":[{"text":"User mov',
    '{"topics":["moving"]}',
    '{"topics":["moving"],"facts":null}',
    '{"facts":"none of them"}',
    '{"facts":["User moved"]}',
    '{"error":"overloaded","text":"try later"}',
    '<think>plan [1]</think>{"topics":["a"],"facts":[{"te',
    '<think>First, topics are ["a","b"] and',
])
def test_not_a_whole_fact_list(answer):
    assert _is_whole_answer(answer, False) is False


@pytest.mark.parametrize("answer", [CUT, '{"facts":[' + FACT + ENTITY + "," + FACT])
def test_a_cut_off_answer_with_whole_facts_is_not_finished_either(answer):
    assert _is_whole_answer(answer, True) is False


@pytest.mark.parametrize("answer", [
    '{"topics":[],"facts":[]}',
    "[]",
    '```json\n{"topics":["a"],"facts":[]}\n```',
    '<think>nothing [1]</think>{"facts":[]}',
    'Here is the result: {"topics":[],"facts":[]}',
    "[" + FACT + "}]",
])
def test_a_whole_fact_list(answer):
    assert _is_whole_answer(answer, False) is True


def _ask(model: str, api_format: str, replies: list[dict]):
    calls: list[dict] = []

    async def post(self, url, headers=None, **kwargs):
        calls.append(dict(kwargs["json"]))
        body = replies[min(len(calls), len(replies)) - 1]
        return httpx.Response(200, json=body, request=httpx.Request("POST", url))

    config = LLMConfig(api_key="k", base_url="https://llm.invalid/v1", model=model, api_format=api_format)
    with patch.object(httpx.AsyncClient, "post", new=post):
        try:
            return asyncio.run(chat_completion(config, "system", "user")), calls
        except LLMTruncatedError as error:
            return error, calls


def _openai(content, finish):
    return {"choices": [{"message": {"content": content}, "finish_reason": finish}]}


def _anthropic(content, stop):
    return {"content": [{"type": "text", "text": content}], "stop_reason": stop}


@pytest.mark.parametrize("reply", [_openai(CUT, "length"), _openai(CUT, None)])
def test_cut_off_reply_is_an_error_for_every_model(reply):
    result, calls = _ask("glm-5.1", "openai", [reply])
    assert isinstance(result, LLMTruncatedError)
    assert len(calls) == 2
    assert calls[1]["max_completion_tokens"] == 2 * calls[0]["max_completion_tokens"]


def test_the_second_try_with_a_higher_limit_is_used():
    good = '{"facts":[]}'
    result, _ = _ask("glm-5.1", "openai", [_openai(CUT, "length"), _openai(good, "stop")])
    assert result == good


def test_empty_length_reply_of_another_model_stays_an_empty_answer():
    result, calls = _ask("glm-5.1", "openai", [_openai("", "length")])
    assert result == "" and len(calls) == 1


def test_anthropic_reply_without_a_stop_reason_that_ends_inside_json():
    result, _ = _ask("claude-sonnet-5-6", "anthropic", [_anthropic(CUT, None)])
    assert isinstance(result, LLMTruncatedError)


@pytest.mark.parametrize("content", ['{"facts":[]}', "plain words", 'a {"b": "[" }'])
def test_a_whole_reply_without_a_stop_reason_is_kept(content):
    result, calls = _ask("glm-5.1", "openai", [_openai(content, None)])
    assert result == content and len(calls) == 1
