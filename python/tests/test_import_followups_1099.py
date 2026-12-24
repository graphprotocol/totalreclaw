"""#1099: an import that is stopped or refused and then goes on."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from totalreclaw.agent.llm_client import LLMTruncatedError

import totalreclaw.imports.engine as ie
import totalreclaw.imports.state as ist
from totalreclaw.hermes import import_tools as it
from totalreclaw.hermes import tools
from totalreclaw.hermes.import_tools import _is_whole_answer

from .test_import_marks_1064 import (  # noqa: F401 - fixtures
    Extractor, _chunks, _engine, _real_extractor, _run, _state, env,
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
    '{"facts":[],"note":"no long-term facts"}',
    '{"topics":["greeting"],"facts":[],"reason":"small talk"}',
    '{"facts":[],"message":"No memories worth keeping."}',
    '{"facts":[],"error":null}',
    '{"facts":[],"count":0}',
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
    assert any("without a summary: 1" in e for e in result.errors)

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


def test_a_summary_not_stored_is_said_when_all_parts_are_finished(env):
    """A second run with a fresh engine does not write it, so the first says so."""
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    vault.limit = 6  # the six memories fit, the summary does not

    out = json.loads(asyncio.run(it._run_small_import(
        _engine_with_summaries(client, []), "chatgpt", "x", None, "imp1",
        {"total_chunks": 2},
    )))
    vault.limit = 10**9
    again = _batch(_engine_with_summaries(client, []))

    assert out["not_finished"] is None and "without a summary: 1" in out["summary_note"]
    state = ist.read_import_state("imp1")
    assert state.status == "completed"
    assert any("without a summary: 1" in e for e in state.errors)
    assert again.chunks_already_imported == 2 and len(vault.written) == 6


def test_a_background_import_keeps_the_summary_line(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    vault.limit = 6
    monkeypatch.setattr(tools, "_persist_import_memory", AsyncMock())

    async def go():
        it._spawn_background_import(
            _state(client), _engine_with_summaries(client, []), "chatgpt", "x",
            None, "imp2",
            {"total_chunks": 2, "num_batches": 1, "batch_size": 6, "estimated_minutes": 1},
        )
        while it._BG_TASKS:
            await asyncio.sleep(0.01)

    asyncio.run(go())

    state = ist.read_import_state("imp2")
    assert state.status == "completed"
    assert any("without a summary: 1" in e for e in state.errors)


def test_a_finished_session_beside_a_refused_write_is_counted(env):
    chunks, vault, client = env
    chunks[:] = _chunks(2, 2)
    vault.limit = 6  # the first conversation fits, the second does not
    asked: list[str] = []

    result = _batch(_engine_with_summaries(client, asked))

    assert result.quota_exceeded and asked == []
    assert "without a summary: 1" in result.summary_note


def test_a_summary_that_may_be_stored_is_not_written_again(env, monkeypatch):
    import totalreclaw.imports.engine as ie
    from totalreclaw.userop import UserOpAmbiguousError

    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    store = vault.store_batch
    writes: list[int] = []

    async def unconfirmed_summary(facts, **kw):
        writes.append(len(facts))
        if len(facts) == 1:
            raise UserOpAmbiguousError("not confirmed")
        return await store(facts, **kw)

    monkeypatch.setattr(ie, "store_fact_batch", unconfirmed_summary)
    asked: list[str] = []
    engine = _engine_with_summaries(client, asked)

    first = _batch(engine)
    _batch(engine)

    assert len(asked) == 1 and writes.count(1) == 1
    assert "may not be stored" in first.summary_note


def test_the_session_id_does_not_depend_on_the_zone_of_the_computer(monkeypatch):
    import time

    import totalreclaw.imports.engine as ie
    from .test_import_marks_1064 import ConversationChunk

    chunk = ConversationChunk(title="t", messages=[], timestamp="2026-05-14T09:00:00")
    ids = []
    try:
        for zone in ("UTC", "Asia/Tokyo"):
            monkeypatch.setenv("TZ", zone)
            time.tzset()
            ids.append(ie._session_id_for(0, [chunk], ["k"]))
    finally:
        monkeypatch.delenv("TZ")
        time.tzset()

    assert ids[0] == ids[1]


def test_a_stop_before_the_summary_is_told_in_the_next_run(env, monkeypatch):
    import totalreclaw.imports.engine as ie

    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    store = vault.store_batch

    async def stop_at_summary(facts, **kw):
        if len(facts) == 1:
            raise KeyboardInterrupt
        return await store(facts, **kw)

    monkeypatch.setattr(ie, "store_fact_batch", stop_at_summary)
    with pytest.raises(BaseException):
        _batch(_engine_with_summaries(client, []))
    monkeypatch.setattr(ie, "store_fact_batch", store)
    asked: list[str] = []

    result = _batch(_engine_with_summaries(client, asked))

    assert asked == [] and "without a summary: 1" in result.summary_note


def test_a_session_over_two_engines_is_told_and_not_half_summarized(env):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 4)
    asked: list[str] = []
    for offset in (0, 2):
        result = asyncio.run(_engine_with_summaries(client, asked).process_batch(
            source="chatgpt", file_path="x", offset=offset, batch_size=2,
        ))

    assert asked == [] and "without a summary: 1" in result.summary_note


def test_a_summary_is_written_with_a_model_that_is_down(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)

    async def known(texts):
        return [t in set(vault.written) for t in texts]

    async def down(_prompt):
        raise RuntimeError("model down")

    client.find_duplicate_texts = known
    engine = _engine_with_summaries(client, [])
    engine._llm_completion = down

    result = _batch(engine)

    assert result.derived_facts == 1 and result.summary_note == ""


def test_a_failing_summary_is_tried_once_per_run(env, monkeypatch):
    import totalreclaw.imports.engine as ie

    chunks, vault, client = env
    chunks[:] = _chunks(1, 4)
    store = vault.store_batch

    async def refuse_summary(facts, **kw):
        if len(facts) == 1:
            raise RuntimeError("fact too large")
        return await store(facts, **kw)

    monkeypatch.setattr(ie, "store_fact_batch", refuse_summary)
    asked: list[str] = []
    engine = _engine_with_summaries(client, asked)
    for offset in (0, 2, 4):
        asyncio.run(engine.process_batch(
            source="chatgpt", file_path="x", offset=offset, batch_size=2,
        ))

    assert len(asked) == 1


def test_a_second_import_is_refused_while_one_runs(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 8)
    monkeypatch.setattr(tools, "_persist_import_memory", AsyncMock())
    monkeypatch.setattr(tools, "_disclosure_consent_ok", lambda *_a: True)
    monkeypatch.setattr(tools, "_check_import_tier_gate", AsyncMock(return_value=None))
    release, _ = ist.lock_running_import("chatgpt", client.eoa_address, "first")

    refused = json.loads(asyncio.run(it.import_batch(
        {"source": "chatgpt", "file_path": "x", "batch_size": 8}, _state(client),
    )))
    release()

    assert "already running" in refused["error"] and vault.written == []
    again, running = ist.lock_running_import("chatgpt", client.eoa_address, "second")
    assert running is None
    again()


def test_the_lock_of_a_stopped_process_is_free(env):
    import os
    import subprocess
    import sys

    code = (
        "import sys, os, pathlib, totalreclaw.imports.state as s;"
        "s.IMPORT_STATE_DIR = pathlib.Path(sys.argv[1]);"
        "s.lock_running_import('chatgpt', 'a', 'x'); os._exit(0)"
    )
    subprocess.run([sys.executable, "-c", code, str(ist.IMPORT_STATE_DIR)], check=True)

    release, running = ist.lock_running_import("chatgpt", "a", "y")

    assert running is None
    release()


def test_two_imports_started_together_store_everything_once(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 4)
    extract = Extractor()

    async def slow(messages, timestamp, **kw):
        await asyncio.sleep(0.01)
        return await extract(messages, timestamp, **kw)

    monkeypatch.setattr(tools, "_disclosure_consent_ok", lambda *_a: True)
    monkeypatch.setattr(it, "_check_import_tier_gate", AsyncMock(return_value=None))
    monkeypatch.setattr(tools, "_make_extractor", lambda _s: slow)
    monkeypatch.setattr(tools, "_make_llm_completion", lambda _s: None)

    async def both():
        call = {"source": "chatgpt", "file_path": "x"}
        return await asyncio.gather(
            it.import_from(dict(call), _state(client)),
            it.import_from(dict(call), _state(client)),
        )

    first, second = (json.loads(r) for r in asyncio.run(both()))

    refused = [r for r in (first, second) if "already running" in r.get("error", "")]
    assert len(refused) == 1 and refused[0]["running_import"]["status"] == "running"
    assert sorted(vault.per_part().values()) == [3, 3, 3, 3]


def test_the_finished_notice_and_the_vault_note_say_the_missing_summary(env, monkeypatch):
    from totalreclaw.hermes import hooks
    from totalreclaw.hermes.state import PluginState

    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    vault.limit = 6
    notes = AsyncMock()
    monkeypatch.setattr(tools, "_persist_import_memory", notes)

    async def go():
        it._spawn_background_import(
            _state(client), _engine_with_summaries(client, []), "chatgpt", "x",
            None, "imp3",
            {"total_chunks": 2, "num_batches": 1, "batch_size": 6, "estimated_minutes": 1},
        )
        while it._BG_TASKS:
            await asyncio.sleep(0.01)

    asyncio.run(go())
    state = PluginState()
    monkeypatch.setattr(state, "is_configured", lambda: True)
    said = hooks.pre_llm_call(state, user_message="hi", is_first_turn=False)["context"]

    assert "without a summary: 1" in said
    assert "without a summary: 1" in notes.await_args_list[-1].kwargs["text"]


def _ambiguous_summary(monkeypatch, vault, error):
    import totalreclaw.imports.engine as ie

    store = vault.store_batch

    async def summary_fails(facts, **kw):
        if len(facts) == 1:
            raise error
        return await store(facts, **kw)

    monkeypatch.setattr(ie, "store_fact_batch", summary_fails)


def test_a_summary_of_unknown_fate_is_said(env, monkeypatch):
    from totalreclaw.userop import UserOpAmbiguousError

    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    _ambiguous_summary(monkeypatch, vault, UserOpAmbiguousError("not confirmed"))

    out = json.loads(asyncio.run(it._run_small_import(
        _engine_with_summaries(client, []), "chatgpt", "x", None, "imp4",
        {"total_chunks": 2},
    )))

    assert "may not be stored (write not confirmed): 1" in out["summary_note"]
    assert any("may not be stored" in e for e in ist.read_import_state("imp4").errors)


def test_a_cancelled_summary_send_is_not_sent_again(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    _ambiguous_summary(monkeypatch, vault, asyncio.CancelledError())
    asked: list[str] = []
    engine = _engine_with_summaries(client, asked)
    with pytest.raises(asyncio.CancelledError):
        _batch(engine)

    _batch(engine)

    assert len(asked) == 1


def test_an_aborted_import_writes_no_more(env):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    engine = _engine_with_summaries(client, [])
    engine.should_stop = lambda: True

    result = _batch(engine)

    assert vault.written == [] and result.facts_not_stored == 6


def test_the_lock_is_freed_once(env):
    release, _ = ist.lock_running_import("chatgpt", "a", "one")
    release()
    other, running = ist.lock_running_import("chatgpt", "a", "two")
    release()  # must not free the other one's lock

    assert running is None
    assert ist.lock_running_import("chatgpt", "a", "three") == (None, "two")
    other()


def test_a_part_stays_open_when_the_due_summary_cannot_be_recorded(env, monkeypatch):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 2)
    monkeypatch.setattr(ist, "record_summary_sessions", lambda *a: False)

    result = _batch(_engine_with_summaries(client, []))

    assert result.chunks_open == 2 and ist.load_imported_parts("chatgpt") == set()


@pytest.mark.parametrize("answer", ['{"facts":[],"error":"none"}', '{"facts":[],"error":""}'])
def test_an_error_text_that_says_none_is_no_error(answer):
    assert _is_whole_answer(answer, False) is True


def _bad_for(*parts):
    """A model whose answer about ``parts`` cannot be used, and fine otherwise."""
    good = Extractor()
    asked: list[str] = []

    async def extract(messages, timestamp, **kw):
        for part in parts:
            if f"[{part}]" in messages[0]["content"]:
                asked.append(part)
                raise ie.UnreadableExtractionAnswer()
        return await good(messages, timestamp, **kw)

    return extract, asked


def _all_bad(error):
    async def extract(messages, timestamp, **kw):
        raise error

    return extract


@pytest.mark.parametrize("error", [ie.UnreadableExtractionAnswer(), LLMTruncatedError("m", 100, "length")])
@pytest.mark.parametrize("parts", [1, 2])
def test_bad_runs_without_one_usable_answer_give_nothing_up(env, error, parts):
    chunks, vault, client = env
    chunks[:] = _chunks(4, parts)
    for _ in range(6):
        _run(client, _all_bad(error))
    good = Extractor()
    result = _run(client, good)
    assert good.calls == 4 * parts and result.chunks_open == 0 and result.success


def test_an_import_of_one_part_never_gives_up(env):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 1)
    extract, asked = _bad_for("c0p0")
    for _ in range(7):
        result = _run(client, extract)
    assert len(asked) == 7 and result.chunks_open == 1 and result.summary_note == ""


@pytest.mark.parametrize("answer", ['{"error":"overloaded","facts":[]}', '{"error":{"code":429}}'])
def test_an_error_answer_is_never_counted(env, monkeypatch, answer):
    chunks, vault, client = env
    chunks[:] = _chunks(1, 1)
    extract = _real_extractor(monkeypatch, answer)
    with pytest.raises(ie.ExtractionFailed) as raised:
        asyncio.run(extract(chunks[0].messages, chunks[0].timestamp))
    assert not isinstance(raised.value, ie.UnreadableExtractionAnswer)


def _five_counted_runs(client, chunks):
    """Five runs that each read new material beside one bad part."""
    extract, asked = _bad_for("c0p0")
    every = _chunks(8, 1)
    every[0].timestamp = "2026-03-04T09:00:00Z"
    results = []
    for n in range(7):
        chunks[:] = every[: min(n + 2, 8)]
        results.append(_run(client, extract))
    return results, asked


def test_a_part_is_given_up_and_named_by_its_date(env):
    chunks, vault, client = env
    results, asked = _five_counted_runs(client, chunks)
    assert len(asked) == 5
    assert results[3].summary_note == ""
    for result in (results[4], results[6]):
        note = result.summary_note
        assert "Given up" in note and "2026-03-04" in note and "no summary" in note
        assert "c0" not in note  # the note is stored: no title in it
        assert result.given_up_conversations == ["2026-03-04: c0"]
        assert ie.is_import_note(note) and result.chunks_open == 0


def test_the_user_can_ask_for_the_given_up_parts_again(env):
    chunks, vault, client = env
    _five_counted_runs(client, chunks)
    good = Extractor()
    assert _run(client, good).chunks_already_imported == 7 and good.calls == 0
    engine = _engine(client, good)
    engine.retry_given_up = True
    result = asyncio.run(engine.process_batch(source="chatgpt", file_path="x", batch_size=50))
    assert good.calls == 1 and result.success and result.summary_note == ""
    assert _run(client, good).chunks_already_imported == 8


@pytest.mark.parametrize("first,later,still_told", [
    ("conversations-000.json", "conversations-001.json", True),
    ("conversations-000.json", "conversations-000.json", False),
    ("/tmp/totalreclaw-import-a.zip", "/tmp/totalreclaw-import-b.zip", False),
])
def test_only_a_later_import_of_the_same_file_ends_the_reminder(env, first, later, still_told):
    for import_id, status, started, path, extra in (
        ("a", "failed", "2026-12-01T00:00:00+00:00", first, {"chunks_open": 2}),
        ("b", "completed", "2026-12-01T01:00:00+00:00", later, {}),
    ):
        ist.write_import_state(ist.ImportState(
            import_id=import_id, source="chatgpt", status=status, started_at=started,
            last_updated=started, total_chunks=4, batch_total=1, batch_done=1,
            file_path=path, **extra,
        ))

    told = [s.import_id for s in ist.read_completed_unannounced_imports()]

    assert ("a" in told) is still_told


def test_the_status_names_what_is_still_open_and_how_to_end_it(env):
    chunks, vault, client = env
    chunks[:] = _chunks(2, 1)
    chunks[0].timestamp = "2026-03-04T09:00:00Z"
    extract, _ = _bad_for("c0p0")
    import_id = "11111111-1111-4111-8111-111111111111"

    async def run():
        engine = _engine(client, extract)
        await it._run_small_import(engine, "chatgpt", "x", None, import_id, {"total_chunks": 2})
        status = json.loads(await it.import_status({"import_id": import_id}, _state(client)))
        await it.import_abort({"import_id": import_id}, _state(client))
        return status

    status = asyncio.run(run())

    assert status["open_conversations"] == ["2026-03-04: c0"]
    note = status["open_note"]
    assert "1 part(s)" in note and "2026-03-04: c0" in note
    assert "Everything else is stored" in note and "totalreclaw_import_abort" in note
    assert "2026-03-04" not in json.dumps(status["errors"])  # no title or date in the stored lines
    assert ist.read_import_state(import_id).status == "aborted"
    assert ist.read_completed_unannounced_imports() == []
