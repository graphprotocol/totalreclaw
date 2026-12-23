"""#1099: an import that is stopped or refused and then goes on."""
from __future__ import annotations

import asyncio
import json

import pytest

import totalreclaw.imports.state as ist
from totalreclaw.hermes.import_tools import _is_whole_answer

from .test_import_marks_1064 import (  # noqa: F401 - fixtures
    Extractor, _chunks, _run, env,
)


def _summaries(asked):
    async def completion(prompt):
        asked.append(prompt)
        return json.dumps({"title": "A title", "summary": "s"})

    return completion


def test_a_stopped_import_keeps_the_record_of_parts_already_written(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 8)
    import totalreclaw.imports.engine as ie

    writes = []
    real = ie.store_fact_batch

    async def stop_at_second_write(**kw):
        writes.append(len(kw["facts"]))
        if len(writes) == 2:
            raise KeyboardInterrupt  # the process is stopped here
        return await real(**kw)

    monkeypatch.setattr(ie, "store_fact_batch", stop_at_second_write)
    with pytest.raises(BaseException):
        _run(client, Extractor())
    done = ist.load_imported_parts("chatgpt")

    monkeypatch.setattr(ie, "store_fact_batch", real)
    again = Extractor()
    result = _run(client, again)

    assert done, "nothing was recorded before the stop"
    assert result.chunks_already_imported == len(done)
    assert again.calls == 8 - len(done)
    assert result.chunks_open == 0


@pytest.mark.parametrize("answer", [
    '{"facts":[],"message":"I cannot help with that."}',
    '{"topics":[],"facts":[],"error":"refused"}',
    '{"error":"overloaded","facts":[]}',
    '[{"error":"I cannot help"}]',
    '[{"message":"no"}]',
    'Sorry. {"facts":[],"refusal":"policy"}',
])
def test_a_refusal_in_json_form_is_not_nothing_to_save(answer):
    assert _is_whole_answer(answer, False) is False


@pytest.mark.parametrize("answer", [
    '{"facts":[]}', '{"topics":["a"],"facts":[]}', "[]",
    '[{"text":"small talk","type":"claim","importance":2}]',
])
def test_nothing_to_save_still_counts(answer):
    assert _is_whole_answer(answer, False) is True


def _engine_with_summaries(client, asked):
    import totalreclaw.imports.engine as ie

    return ie.ImportEngine(
        client=client, llm_extract=Extractor(),
        llm_completion=_summaries(asked),
        enable_smart_import=False,
    )


def _batch(engine):
    return asyncio.run(
        engine.process_batch(source="chatgpt", file_path="x", batch_size=50)
    )


def test_no_summary_is_asked_after_a_used_up_allowance(env):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 4)
    vault.limit = 9  # some memories fit, the rest is refused
    asked: list[str] = []
    engine = _engine_with_summaries(client, asked)

    result = _batch(engine)

    assert result.quota_exceeded
    assert asked == []


def test_a_summary_that_is_not_stored_is_not_marked(env):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    vault.limit = 6  # the six memories fit, the summary does not
    asked: list[str] = []
    engine = _engine_with_summaries(client, asked)

    result = _batch(engine)

    assert result.facts_stored == 6 and len(asked) == 1
    assert engine._crystallized_session_ids == set()
    assert any("summary was not stored" in e for e in result.errors)

    vault.limit = 10**9
    assert _batch(engine).derived_facts == 1
    assert len(engine._crystallized_session_ids) == 1


def test_an_import_that_goes_on_uses_the_same_session_id(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 8)
    import totalreclaw.imports.engine as ie

    ids: list[str] = []
    store = vault.store_batch

    async def record(facts, **kw):
        ids.extend(f["extra_metadata"]["session_id"] for f in facts)
        return await store(facts, **kw)

    monkeypatch.setattr(ie, "store_fact_batch", record)
    vault.limit = 15
    _run(client, Extractor())
    first = set(ids)
    ids.clear()
    vault.limit = 10**9
    _run(client, Extractor())

    assert first and set(ids) == first
