"""No memory text in extraction logs."""
from __future__ import annotations

import json
import logging
from unittest.mock import AsyncMock, patch

import pytest

from totalreclaw.agent import extraction as ex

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
