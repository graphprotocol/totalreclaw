"""Complete forget, write guards on every Hermes write path (#934, spec section 5).

One test per path. The forgotten fact is the #934 scuba fact; the two texts
that come back are ones the older rules miss: the note about the request
(it drops and adds words, so no restatement rule matches), and a summary
sentence that only mentions the fact.
"""
from __future__ import annotations

import hashlib
import json
import math
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from totalreclaw.agent.debrief import Crystal
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.pii import note_turn_completed

from .test_forget_sticks_605 import env, _extract_returning  # noqa: F401

SCUBA = "User wants to get a scuba diving certification"
NOTE = (
    "User explicitly requested that memories about wanting a scuba diving "
    "certification be permanently deleted and never stored again."
)
MENTION = "The session covered scuba certification planning."
OTHER = "User likes jazz"
SUMMARY = f"We planned the trip budget. {MENTION}"
CLEANED = "We planned the trip budget."


def fake_embedding(text: str) -> list[float]:
    """One direction per text, so no two of these texts look like paraphrases."""
    v = [(b - 127.5) for b in hashlib.shake_256(text.lower().encode()).digest(640)]
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


@pytest.fixture(autouse=True)
def distinct_embeddings(env):  # noqa: F811
    with patch("totalreclaw.embedding.get_embedding", new=fake_embedding):
        yield


@pytest.fixture
def forgot(env):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
    return client, state, vault


def _stored(vault):
    return [f["text"] for fid, f in vault.facts.items() if fid.startswith("new-")]


def _ledger_ids(client):
    return [e["id"] for e in client.forget_ledger.entries()]


def _remember(state, text, **kwargs):
    from totalreclaw.hermes import tools

    return json.loads(run_sync(tools.remember({"text": text, **kwargs.pop("args", {})}, state, **kwargs)))


# 1. Extraction
def test_extraction_drops_the_note(forgot):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    state.add_message("user", "please forget the diving thing")
    state.add_message("assistant", "Done.")
    with _extract_returning([(NOTE, "claim"), (OTHER, "preference")]):
        lifecycle.auto_extract(state, mode="turn")
    assert _stored(vault) == [OTHER]


# 2. Retry queue
def test_queue_drops_the_note_and_cleans_a_crystal(forgot):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    entries = [
        {"fact": {"text": NOTE, "importance": 5}},
        {"fact": {"text": OTHER, "importance": 5}},
        {"fact": {"text": SUMMARY, "fact_type": "summary", "extra_metadata": {"subtype": "session_crystal"}}},
    ]
    queue = SimpleNamespace(put_back=lambda e: None)
    client.fetch_recent_facts = None
    lifecycle._drain_ready_entries(state, client, queue, entries)
    assert sorted(_stored(vault)) == sorted([OTHER, CLEANED])


# 3. Session Crystal (also the totalreclaw_debrief tool and the session hooks)
def test_session_crystal_loses_the_mention(forgot):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    for i in range(4):
        state.add_message("user", f"turn {i}")
        state.add_message("assistant", "ok")

    crystal = Crystal(narrative=SUMMARY, topics_discussed=["scuba certification", "budget"])
    with patch.object(lifecycle, "generate_crystal", return_value=crystal):
        lifecycle.session_debrief(state)
    assert _stored(vault) == [CLEANED]
    assert crystal.topics_discussed == ["budget"]


# 4. Imports: one funnel, batch path (Gnosis) and single path
@pytest.mark.parametrize("chain_id", [100, 84532], ids=["batch", "single"])
def test_import_store_drops_and_cleans(forgot, chain_id):
    from totalreclaw.imports.engine import ImportEngine

    client, state, vault = forgot
    client._chain_id = chain_id

    async def fake_batch(facts, **kwargs):
        return await vault.remember_batch(facts)

    facts = [
        {"text": NOTE, "importance": 5},
        {"text": OTHER, "importance": 5},
        {"text": SUMMARY, "importance": 8, "fact_type": "summary", "provenance": "external",
         "extra_metadata": {"subtype": "session_crystal", "topics_discussed": ["scuba certification"]}},
    ]
    engine = ImportEngine(client=client, llm_extract=None)
    client._ensure_address = AsyncMock()
    with patch("totalreclaw.imports.engine.store_fact_batch", new=fake_batch):
        run_sync(engine._store_facts_chunked(facts))
    assert sorted(_stored(vault)) == sorted([OTHER, CLEANED])


# A fact dropped in the middle of a group: the others are stored, and only
# their conversations are marked. A halved group counts it once.
@pytest.mark.parametrize("halve", [False, True])
def test_import_group_with_a_dropped_fact_in_the_middle(forgot, halve):
    from totalreclaw.imports.engine import _IMPORT_CONV_KEY, ImportEngine

    client, state, vault = forgot
    client._chain_id = 100
    client._ensure_address = AsyncMock()

    async def fake_batch(facts, **kwargs):
        if halve and len(facts) > 1:
            raise RuntimeError("-32500 reverted during simulation")
        return await vault.remember_batch(facts)

    facts = [
        {"text": OTHER, "importance": 5, _IMPORT_CONV_KEY: "c1"},
        {"text": SCUBA, "importance": 5, _IMPORT_CONV_KEY: "c2"},
        {"text": "User planned the trip budget", "importance": 5, _IMPORT_CONV_KEY: "c3"},
    ]
    engine = ImportEngine(client=client, llm_extract=None)
    with patch("totalreclaw.imports.engine.store_fact_batch", new=fake_batch):
        stored, errors, skipped, convs = run_sync(engine._store_facts_chunked(facts))
    assert (stored, errors, skipped, convs) == (2, [], 1, {"c1", "c3"})


# 5. Built-in memory mirror and reconcile
def test_mirror_batch_drops_the_note(forgot):
    from totalreclaw.hermes import tools

    client, state, vault = forgot
    run_sync(tools.remember_many([NOTE, OTHER], state, gate_mode="exact_only"))
    assert _stored(vault) == [OTHER]


# 6. Explicit remember
def test_explicit_note_asks_and_keeps_the_entry(forgot):
    client, state, vault = forgot
    out = _remember(state, NOTE)
    assert out["stored"] is False and out.get("confirm_token")
    assert _stored(vault) == []
    assert out["restates"] == [] and SCUBA.lower() not in str(out).lower()

    note_turn_completed()
    out = _remember(state, NOTE, args={"confirm_token": out["confirm_token"]})
    assert out["stored"] is True
    assert _ledger_ids(client) == ["s1"]


def test_explicit_forget_request_is_refused(forgot):
    client, state, vault = forgot
    out = _remember(state, "User asked to forget their address")
    assert out["stored"] is False and out["skipped"] == "forget_note"
    assert "totalreclaw_forget" in out["reason"]
    assert _stored(vault) == []


def test_an_ordinary_memory_that_reads_like_a_request_can_be_confirmed(env):  # noqa: F811
    state, client, vault = env
    text = "User told their manager to forget the Friday deadline"
    out = _remember(state, text)
    assert out["stored"] is False and out["skipped"] == "forget_note", out
    again = _remember(state, text, args={"confirm_token": out["confirm_token"]})
    assert again["stored"] is False, "the same turn is not the user's answer"

    note_turn_completed()
    out = _remember(state, text, args={"confirm_token": again["confirm_token"]})
    assert out["stored"] is True and _stored(vault) == [text]


# A forgotten fact on its own line in a longer text.
LINES = "Profile\nUser likes long walks by the river\n" + SCUBA + "\nUser plays chess on Sundays"


def test_explicit_save_of_a_text_with_a_forgotten_line_asks(forgot):
    client, state, vault = forgot
    out = _remember(state, LINES)
    assert out["stored"] is False and out["confirmation_required"] == "restates_forgotten", out
    assert _stored(vault) == []

    note_turn_completed()
    out = _remember(state, LINES, args={"confirm_token": out["confirm_token"]})
    assert out["stored"] is True and _ledger_ids(client) == []


@pytest.mark.parametrize("text", [LINES, NOTE, "User asked to forget their address"],
                         ids=["line", "note", "request"])
def test_the_judged_extraction_check_takes_every_core_hit(forgot, text):
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.same_fact_judge_runner import JudgeBudget

    client, state, vault = forgot
    never = AsyncMock(return_value=None)  # a judge that finds nothing
    with patch.object(lifecycle, "judge_forget_decision", new=never):
        why = lifecycle._judged_restates_forgotten(
            text, fake_embedding(text), client.forget_ledger, None, JudgeBudget(),
        )
    assert why and never.await_count == 0


def test_a_queued_fact_that_landed_is_checked_with_its_embedding(forgot):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    text = "User would like a scuba certification"
    vault.facts["q1"] = {"text": text, "active": True}
    client.resolve_maybe_op = AsyncMock(return_value="stored")
    entry = {"fact": {"text": text}, "maybe_op": {"hashes": ["0x1"], "fact_id": "q1"}}
    same = fake_embedding(SCUBA)  # the two sentences mean the same
    with patch("totalreclaw.embedding.get_embedding", new=lambda t: same):
        lifecycle._resolve_maybe_entries(client, SimpleNamespace(put_back=lambda e: None), [entry])
    assert vault.facts["q1"]["active"] is False


def test_a_dropped_queued_update_does_not_move_the_next_one(forgot):
    """The list of facts to replace stays in step with the facts (#979 L1)."""
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    vault.facts["o1"] = {"text": "User lives in Porto", "active": True}
    vault.facts["o2"] = {"text": "User likes rock", "active": True}
    client.get_fact_pin_status = AsyncMock(return_value=False)
    client.fetch_recent_facts = None
    entries = [
        {"fact": {"text": SCUBA, "importance": 5, "existingFactId": "o1"}},
        {"fact": {"text": OTHER, "importance": 5, "existingFactId": "o2"}},
    ]
    lifecycle._drain_ready_entries(state, client, SimpleNamespace(put_back=lambda e: None), entries)
    assert _stored(vault) == [OTHER]
    assert vault.facts["o1"]["active"] is True and vault.facts["o2"]["active"] is False


# A. Recrystallize: rewritten facts and the new Crystal
def test_recrystallize_writes_nothing_forgotten(forgot):
    from totalreclaw.crystals import recrystallize

    client, state, vault = forgot

    def _fact(fid, text):
        return SimpleNamespace(
            fact_id=fid, text=text, importance=5, embedding=None, fact_type="claim",
            entities=None, provenance="user-inferred", metadata={},
        )

    session = SimpleNamespace(fresh_session_id="s", facts=[_fact("o1", NOTE), _fact("o2", OTHER)])
    with pytest.raises(recrystallize._ForgottenInSession) as stopped:
        run_sync(recrystallize._rewrite_session_facts(client, session))
    assert stopped.value.facts == [("o1", "note")] and _stored(vault) == []

    with patch.object(recrystallize, "_build_crystal_text", new=AsyncMock(return_value=(SUMMARY, {"subtype": "session_crystal"}))):
        run_sync(recrystallize._write_crystal(client, session, None))
    assert _stored(vault) == [CLEANED]


# B. The import tools' own bookkeeping memory
def test_import_bookkeeping_note_releases_nothing(forgot):
    from totalreclaw.hermes import import_tools

    client, state, vault = forgot
    run_sync(import_tools._persist_import_memory(state, SCUBA))
    assert _ledger_ids(client) == ["s1"]
    assert _stored(vault) == []


# Retry queue, an item that already reached the chain: tombstoned only when it
# restates (the standard that would have dropped it before the write). A
# request or a note stays, and the next forget lists it.
@pytest.mark.parametrize("text,tombstoned", [
    (SCUBA, True),
    (NOTE, False),
    ("User asked to forget their address", False),
])
def test_queued_item_already_on_chain(forgot, text, tombstoned):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    vault.facts["q1"] = {"text": text, "active": True}
    client.resolve_maybe_op = AsyncMock(return_value="stored")
    entry = {"fact": {"text": text}, "maybe_op": {"hashes": ["0x1"], "fact_id": "q1"}}
    lifecycle._resolve_maybe_entries(client, SimpleNamespace(put_back=lambda e: None), [entry])
    assert vault.facts["q1"]["active"] is not tombstoned


@pytest.mark.parametrize("refusal", ["returns_failure", "raises"])
def test_a_refused_tombstone_keeps_the_entry_and_the_replaced_fact(forgot, refusal):
    """The relay refuses the tombstone of a forgotten fact that reached the
    chain: the entry waits for the next drain, and the fact it was meant to
    replace is left alone."""
    from totalreclaw.agent import lifecycle
    from totalreclaw.operations import ForgetResult

    client, state, vault = forgot
    vault.facts["q1"] = {"text": SCUBA, "active": True}
    vault.facts["o1"] = {"text": "User likes rock", "active": True}
    client.resolve_maybe_op = AsyncMock(return_value="stored")
    client.get_fact_pin_status = AsyncMock(return_value=False)
    client.forget = (
        AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
        if refusal == "returns_failure" else AsyncMock(side_effect=RuntimeError("refused"))
    )
    entry = {
        "fact": {"text": SCUBA, "existingFactId": "o1"},
        "maybe_op": {"hashes": ["0x1"], "fact_id": "q1"},
    }
    kept = []
    out, stored = lifecycle._resolve_maybe_entries(
        client, SimpleNamespace(put_back=kept.extend), [entry],
    )
    assert (out, stored) == ([], 0)
    assert kept == [entry] and kept[0]["maybe_op"]["fact_id"] == "q1"
    assert [c.args[0] for c in client.forget.await_args_list] == ["q1"]


@pytest.mark.parametrize("other", ["User's sister wants to get a scuba diving certification"])
def test_a_save_that_asked_nothing_releases_nothing(forgot, other):
    """Every word of the forgotten fact is in the new one, but it is about
    somebody else: no question is asked, so the entry stays."""
    client, state, vault = forgot
    close = fake_embedding(SCUBA)  # the cosine a one-word change scores
    with patch("totalreclaw.embedding.get_embedding", new=lambda t: close):
        out = _remember(state, other, args={"force": True})
    assert out["stored"] is True, out
    assert _ledger_ids(client) == ["s1"]


# A text that is both sensitive and forgotten: both questions, one token field.
CARD = "4111 1111 1111 1111"
SECRET_FACT = f"User's test card is {CARD}"


@pytest.mark.parametrize("extra", [{}, {"force": True}])
def test_a_sensitive_and_forgotten_text_is_stored_after_both_confirmations(env, extra):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("c1", SECRET_FACT, fake_embedding(SECRET_FACT))
    args = {"allow_sensitive": True, **extra}
    first = _remember(state, SECRET_FACT, args=args)
    assert first["blocked"] == "sensitive", first

    note_turn_completed()
    second = _remember(state, SECRET_FACT, args={**args, "confirm_token": first["confirm_token"]})
    assert second["confirmation_required"] == "restates_forgotten", second
    assert "allow_sensitive" in second["next_step"]
    assert _stored(vault) == []
    # Not the user's answer yet: the same turn stores nothing.
    same_turn = _remember(state, SECRET_FACT, args={**args, "confirm_token": second["confirm_token"]})
    assert same_turn["stored"] is False and _stored(vault) == []

    note_turn_completed()
    out = _remember(state, SECRET_FACT, args={**args, "confirm_token": same_turn["confirm_token"]})
    assert out["stored"] is True and _stored(vault) == [SECRET_FACT], out


def test_the_forgotten_question_token_carries_no_yes_to_another_text(env):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("c1", SECRET_FACT, fake_embedding(SECRET_FACT))
    first = _remember(state, SECRET_FACT, args={"allow_sensitive": True})
    note_turn_completed()
    second = _remember(
        state, SECRET_FACT, args={"allow_sensitive": True, "confirm_token": first["confirm_token"]},
    )
    note_turn_completed()
    other = f"User's other card is 5500 0000 0000 0004"
    out = _remember(state, other, args={"allow_sensitive": True, "confirm_token": second["confirm_token"]})
    assert out["blocked"] == "sensitive" and _stored(vault) == [], out


# Entity names and roles are stored with a fact too.
def test_an_automatic_write_drops_an_entity_that_holds_forgotten_text(forgot):
    from totalreclaw import forget_write
    from totalreclaw.agent.extraction import ExtractedEntity

    client, state, vault = forgot
    dog = ExtractedEntity(name="dog", type="concept")
    facts = [
        {"text": OTHER, "entities": [ExtractedEntity(name="scuba certification", type="concept"), dog]},
        {"text": DOG, "entities": [{"name": "dog", "type": "concept", "role": SCUBA}]},
    ]
    kept, dropped = forget_write.screen_writes(facts, forget_write.ledger_entries(client))
    assert [f["entities"] for _, f in kept] == [[dog], None] and dropped == []


def test_recrystallize_sends_the_screened_entities(forgot):
    from totalreclaw.crystals import recrystallize

    client, state, vault = forgot
    seen = _capture(client)
    fact = SimpleNamespace(
        fact_id="o1", text=OTHER, importance=5, embedding=None, fact_type="claim",
        entities=[{"name": "scuba certification", "type": "concept"}],
        provenance="user-inferred", metadata={},
    )
    run_sync(recrystallize._rewrite_session_facts(
        client, SimpleNamespace(fresh_session_id="s", facts=[fact])))
    assert [f["entities"] for f in seen] == [None]


def test_a_session_stopped_at_a_later_batch_reports_what_was_written(forgot, monkeypatch):
    from totalreclaw.crystals import recrystallize

    stopped = recrystallize.StoppedSession([("o9", "restates")], 2)
    report = "\n".join(recrystallize.stopped_lines([stopped]))
    assert "2 other fact(s) of it were already written" in report
    assert "nothing written" not in report and "nothing tombstoned" in report


@pytest.mark.parametrize("why", ["forgotten", "sensitive"])
def test_the_debrief_tool_says_why_nothing_was_stored(forgot, why):
    from totalreclaw.agent import lifecycle
    from totalreclaw.hermes import tools

    client, state, vault = forgot
    for i in range(4):
        state.add_message("user", f"turn {i}")
        state.add_message("assistant", "ok")
    narrative = MENTION if why == "forgotten" else SECRET_FACT
    with patch.object(lifecycle, "generate_crystal", return_value=Crystal(narrative=narrative)):
        out = json.loads(run_sync(tools.debrief({}, state)))
    assert out["stored"] == 0 and "not have enough signal" not in out["message"], out
    assert ("forget" if why == "forgotten" else "sensitive") in out["message"], out


def test_a_forget_made_while_an_explicit_save_runs_stops_it(env):  # noqa: F811
    from totalreclaw import write_gate

    state, client, vault = env
    real = write_gate.check_store

    async def forget_meanwhile(*a, **kw):
        client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
        return await real(*a, **kw)

    with patch.object(write_gate, "check_store", new=forget_meanwhile):
        out = _remember(state, SCUBA)
    assert out["stored"] is False and out["skipped"] == "forgotten", out
    assert _stored(vault) == [] and _ledger_ids(client) == ["s1"]


def test_lines_and_units_are_embedded_once_however_many_entries_there_are(forgot):
    from totalreclaw.forgotten_confirm import forgotten_notice

    client, state, vault = forgot
    for i in range(5):
        client.forget_ledger.record(f"m{i}", f"User rows on day {i}", fake_embedding(f"row {i}"))
    seen: list = []

    def embed(piece):
        seen.append(piece)
        return fake_embedding(piece)

    text = f"Profile notes. {SCUBA}. Walks by the river. Plays chess."
    run_sync(forgotten_notice(client, text, fake_embedding(text), embed_fn=embed, restates_id="s1"))
    assert len(seen) > 1 and len(seen) == len(set(seen)), seen


def test_a_queued_restatement_does_not_take_a_legitimate_fact_with_it(forgot):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    sister = "User's sister wants to get a scuba diving certification"
    client.fetch_recent_facts = None
    same = fake_embedding(SCUBA)  # Harrier scores a one-word change high
    entries = [{"fact": {"text": SCUBA, "importance": 5}}, {"fact": {"text": sister, "importance": 5}}]
    with patch("totalreclaw.embedding.get_embedding", new=lambda t: same):
        lifecycle._drain_ready_entries(state, client, SimpleNamespace(put_back=lambda e: None), entries)
    assert _stored(vault) == [sister]


def test_extraction_drops_a_reason_that_is_a_note(forgot):
    from totalreclaw import forget_write

    client, state, vault = forgot
    kept, _ = forget_write.screen_writes(
        [{"text": OTHER, "reasoning": NOTE}], forget_write.ledger_entries(client))
    assert kept[0][1]["reasoning"] is None


# The `request` token is bound to its text, its conversation and one use.
def test_a_request_token_is_bound_and_single_use(env):  # noqa: F811
    state, client, vault = env
    text = "User told their manager to forget the Friday deadline"
    other = "User told their landlord to forget the late fee"
    token = _remember(state, text, session_id="a")["confirm_token"]
    note_turn_completed("a")
    for wrong_text, wrong_conv in ((other, "a"), (text, "b")):
        out = _remember(state, wrong_text, args={"confirm_token": token}, session_id=wrong_conv)
        assert out["stored"] is False, out
    out = _remember(state, text, args={"confirm_token": token}, session_id="a")
    assert out["stored"] is True, out
    out = _remember(state, text, args={"confirm_token": token, "force": True}, session_id="a")
    assert out["stored"] is False and _stored(vault) == [text], out


@pytest.mark.parametrize("flag", ["_skip_confirm", "_from_mirror"])
def test_an_internal_caller_holding_a_token_stores_nothing(forgot, flag):
    client, state, vault = forgot
    token = _remember(state, SCUBA)["confirm_token"]
    note_turn_completed()
    out = _remember(state, SCUBA, args={"confirm_token": token}, **{flag: True})
    assert out["stored"] is False and _stored(vault) == [] and _ledger_ids(client) == ["s1"], out


# A forget that lands after a path's first check is caught by the one before the send.
def _forget_scuba(client):
    client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))


def _queue_path(client, state, meanwhile):
    from totalreclaw.agent import lifecycle

    real = lifecycle.decide_write

    def gate(*a, **kw):
        meanwhile()
        return real(*a, **kw)

    client.fetch_recent_facts = None
    with patch.object(lifecycle, "decide_write", new=gate):
        lifecycle._drain_ready_entries(
            state, client, SimpleNamespace(put_back=lambda e: None),
            [{"fact": {"text": SCUBA, "importance": 5}}],
        )


def _mirror_path(client, state, meanwhile):
    from totalreclaw import write_gate
    from totalreclaw.hermes import tools

    real = write_gate.check_store

    async def gate(*a, **kw):
        meanwhile()
        return await real(*a, **kw)

    with patch.object(write_gate, "check_store", new=gate):
        run_sync(tools.remember_many([SCUBA], state, gate_mode="exact_only"))


def _import_path(client, state, meanwhile):
    from totalreclaw.imports.engine import ImportEngine

    async def fake_batch(facts, **kwargs):
        return await client.remember_batch(facts)

    async def ensure_address():
        meanwhile()

    client._chain_id = 100
    client._ensure_address = ensure_address
    engine = ImportEngine(client=client, llm_extract=None)
    with patch("totalreclaw.imports.engine.store_fact_batch", new=fake_batch):
        run_sync(engine._store_facts_chunked([{"text": SCUBA, "importance": 5}]))


def _crystal_path(client, state, meanwhile):
    from totalreclaw.agent import lifecycle

    for i in range(4):
        state.add_message("user", f"turn {i}")
        state.add_message("assistant", "ok")
    real = lifecycle._scrub_crystal

    def scrub(*a):
        out = real(*a)
        meanwhile()
        return out

    with patch.object(lifecycle, "generate_crystal", return_value=Crystal(narrative=SCUBA)), \
            patch.object(lifecycle, "_scrub_crystal", new=scrub):
        lifecycle.session_debrief(state)


PATHS = [_queue_path, _mirror_path, _import_path, _crystal_path]


@pytest.mark.parametrize("path", PATHS, ids=["queue", "mirror", "import", "crystal"])
def test_a_forget_between_check_and_send_is_not_undone(env, path, caplog):  # noqa: F811
    state, client, vault = env
    with caplog.at_level("DEBUG"):
        path(client, state, lambda: _forget_scuba(client))
    assert _ledger_ids(client) == ["s1"] and _stored(vault) == []
    assert "scuba" not in caplog.text.lower(), "a log line holds memory text"


def test_extraction_drops_a_forgotten_entity(forgot):
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.extraction import ExtractedEntity, ExtractedFact

    client, state, vault = forgot
    seen = _capture(client)
    state.add_message("user", "I adopted a dog")
    state.add_message("assistant", "Nice.")
    dog = ExtractedEntity(name="dog", type="concept")

    async def extract(*a, **kw):
        return [ExtractedFact(
            text=DOG, type="claim", importance=7, action="ADD", confidence=0.9,
            source="user", scope="unspecified",
            entities=[ExtractedEntity(name="scuba certification", type="concept"), dog],
        )]

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=extract):
        lifecycle.auto_extract(state, mode="turn")
    assert [(f["text"], f["entities"]) for f in seen] == [(DOG, [dog])]


def test_a_late_forget_does_not_lose_the_fact_gated_behind_it(env):  # noqa: F811
    from totalreclaw.agent import lifecycle

    state, client, vault = env
    sister = "User's sister wants to get a scuba diving certification"
    state.add_message("user", "I and my sister want to learn diving")
    state.add_message("assistant", "Nice.")
    same = fake_embedding(SCUBA)  # the gate reads the second as a duplicate
    real = lifecycle.decide_write

    def forget_meanwhile(text, *a, **kw):
        if text == SCUBA:
            client.forget_ledger.record("s1", SCUBA, same)
        return real(text, *a, **kw)

    with _extract_returning([(SCUBA, "claim"), (sister, "claim")]), \
            patch("totalreclaw.embedding.get_embedding", new=lambda t: same), \
            patch.object(lifecycle, "decide_write", new=forget_meanwhile):
        lifecycle.auto_extract(state, mode="turn")
        assert _stored(vault) == [] and state.has_unprocessed_messages()
        lifecycle.auto_extract(state, mode="turn")
    assert _stored(vault) == [sister] and not state.has_unprocessed_messages()


def _queued_on_chain(client, vault, tmp_path):
    from totalreclaw.agent.pending_store import PendingStoreQueue

    vault.facts["q1"] = {"text": SCUBA, "active": True}
    client.resolve_maybe_op = AsyncMock(return_value="stored")
    queue = PendingStoreQueue(tmp_path / "queue.sealed", bytes(range(32)))
    queue.add([{"text": SCUBA}], reason="ambiguous", maybe_ops=[{"hashes": ["0x1"], "fact_id": "q1"}])
    return queue


def _drain(client, state, queue):
    from totalreclaw.agent import lifecycle

    entries = queue.take(10)
    lifecycle._drain_entries(state, client, queue, entries)
    queue.finish(entries)
    return len(entries)


def test_the_real_queue_keeps_a_refused_tombstone_for_five_drains(forgot, tmp_path, caplog):
    from totalreclaw.operations import ForgetResult

    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    with caplog.at_level("DEBUG"):
        assert [_drain(client, state, queue) for _ in range(7)] == [1, 1, 1, 1, 1, 0, 0]
    assert client.forget.await_count == 5
    assert len([r for r in caplog.records if "giving up" in r.getMessage()]) == 1
    assert "scuba" not in caplog.text.lower()


def test_a_queued_fact_removed_already_is_dropped_without_a_tombstone(forgot, tmp_path):
    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=True)
    client.forget = AsyncMock()
    assert [_drain(client, state, queue) for _ in range(2)] == [1, 0]
    client.forget.assert_not_awaited()


@pytest.mark.parametrize("path", ["extraction", "explicit"])
def test_extraction_and_explicit_save_log_no_memory_text(forgot, path, caplog):
    from totalreclaw.agent import lifecycle

    client, state, vault = forgot
    with caplog.at_level("DEBUG"):
        if path == "extraction":
            state.add_message("user", "about diving")
            state.add_message("assistant", "Done.")
            with _extract_returning([(SCUBA, "claim"), (NOTE, "claim")]):
                lifecycle.auto_extract(state, mode="turn")
        else:
            out = _remember(state, SCUBA)
            note_turn_completed()
            _remember(state, SCUBA, args={"confirm_token": out["confirm_token"]})
    ours = "\n".join(r.getMessage() for r in caplog.records if r.name.startswith("totalreclaw"))
    assert "scuba" not in ours.lower(), "a log line holds memory text"


def test_when_core_raises_a_fact_gets_the_older_rules_and_a_summary_is_not_stored(forgot, monkeypatch):
    from totalreclaw import forget_write

    client, state, vault = forgot
    entries = forget_write.ledger_entries(client)

    def boom(*a):
        raise ValueError("bad input")

    for name in ("check_forgotten_write", "clean_summary", "row_hits"):
        monkeypatch.setattr(forget_write, name, boom)
    crystal = {"text": OTHER, "extra_metadata": {"subtype": "session_crystal"}}
    kept, dropped = forget_write.screen_writes(
        [{"text": OTHER}, {"text": SCUBA}, {"text": "User asked to forget their address"}, crystal],
        entries,
    )
    assert [i for i, _ in kept] == [0]
    assert [d["decision"] for d in dropped] == ["restates", "request", "nothing_left"]


# Extraction: a forget that lands between the first check and the submit
def test_forget_during_extraction_is_not_undone(env):  # noqa: F811
    from totalreclaw.agent import lifecycle

    state, client, vault = env
    state.add_message("user", "I want to learn diving")
    state.add_message("assistant", "Nice.")
    real = lifecycle.decide_write

    def forget_meanwhile(text, *a, **kw):
        if text == SCUBA:
            client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
        return real(text, *a, **kw)

    with _extract_returning([(SCUBA, "claim"), (OTHER, "preference")]), \
            patch.object(lifecycle, "decide_write", new=forget_meanwhile):
        lifecycle.auto_extract(state, mode="turn")
    assert _stored(vault) == [OTHER]


def test_recrystallize_dry_run_lists_stopped_sessions(forgot):
    from totalreclaw.crystals import recrystallize

    client, state, vault = forgot

    def _decrypted(fid, text):
        return recrystallize.DecryptedFact(
            fact_id=fid, text=text, created_at=1.0, embedding=fake_embedding(text),
            importance=5, fact_type="claim", provenance="user-inferred",
        )

    client._ensure_address = AsyncMock()
    client._ensure_registered = AsyncMock()
    rows = [_decrypted("o1", SCUBA), _decrypted("o2", OTHER)]
    with patch.object(recrystallize, "fetch_and_decrypt_vault", new=AsyncMock(return_value=rows)):
        plan = run_sync(recrystallize.plan_recrystallize(client))
    assert [s.facts for s in plan.stopped] == [[("o1", "restates")]]
    assert [[f.fact_id for f in s.facts] for s in plan.corrected_sessions] == [["o2"]]
    assert plan.estimate.atomic_facts == 1
    report = "\n".join(plan.summary_lines())
    assert "Stopped sessions: 1" in report and "o1 (restates)" in report
    assert SCUBA not in report


# B. Internal callers never release a ledger entry, confirmed or not
@pytest.mark.parametrize("flag", ["_skip_confirm", "_from_mirror"])
def test_internal_remember_never_releases(forgot, flag):
    client, state, vault = forgot
    out = _remember(state, SCUBA, **{flag: True})
    assert out == {"stored": False, "skipped": "forgotten"}
    assert _ledger_ids(client) == ["s1"] and _stored(vault) == []
    _remember(state, OTHER, **{flag: True})
    assert _ledger_ids(client) == ["s1"]


# C. replaces: refused or asked, the old memory stays and nothing is written
@pytest.mark.parametrize("text", [NOTE, "User asked to forget their address", SCUBA])
def test_replaces_keeps_the_old_memory_when_the_check_stops_it(forgot, text):
    client, state, vault = forgot
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    out = _remember(state, text, args={"replaces": "f1"})
    assert out["stored"] is False
    assert vault.facts["f1"]["active"] is True and _stored(vault) == []


def test_the_shared_check_returns_no_text_and_stops_a_summary_that_still_hits(forgot):
    from totalreclaw import forget_write

    client, state, vault = forgot
    entries = forget_write.ledger_entries(client)
    crystal = {"text": SUMMARY, "extra_metadata": {"subtype": "session_crystal"}}
    kept, dropped = forget_write.screen_writes(
        [{"text": SCUBA}, {"text": OTHER}, crystal], entries, clean=False
    )
    assert [i for i, _ in kept] == [1]
    assert [(d["index"], sorted(d)) for d in dropped] == [
        (0, ["decision", "id", "index"]), (2, ["decision", "id", "index"]),
    ]
    assert dropped[1]["decision"] == "summary_hit"


# The `reasoning` of a memory is stored with it, so it is checked like the text.
DOG = "User adopted a dog"


def _capture(client):
    """Record the fact dicts that reach the writer."""
    seen: list = []
    real = client.remember_batch

    async def remember_batch(facts, source="python-client"):
        seen.extend(dict(f) for f in facts)
        return await real(facts, source=source)

    client.remember_batch = remember_batch
    return seen


def test_an_automatic_write_drops_a_forgotten_reason_and_keeps_the_fact(forgot):
    from totalreclaw import forget_write

    client, state, vault = forgot
    kept, dropped = forget_write.screen_writes(
        [{"text": OTHER, "reasoning": SCUBA}, {"text": DOG, "reasoning": OTHER}],
        forget_write.ledger_entries(client),
    )
    assert [f["reasoning"] for _, f in kept] == [None, OTHER] and dropped == []


def test_extraction_drops_a_forgotten_reason(forgot):
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.extraction import ExtractedFact

    client, state, vault = forgot
    seen = _capture(client)
    state.add_message("user", "I adopted a dog")
    state.add_message("assistant", "Nice.")

    async def extract(*a, **kw):
        return [ExtractedFact(text=DOG, type="claim", importance=7, action="ADD", confidence=0.9,
                              source="user", scope="unspecified", reasoning=SCUBA)]

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=extract):
        lifecycle.auto_extract(state, mode="turn")
    assert [(f["text"], f["reasoning"]) for f in seen] == [(DOG, None)]


def test_an_explicit_save_with_a_forgotten_reason_asks(forgot):
    client, state, vault = forgot
    out = _remember(state, OTHER, args={"reasoning": SCUBA})
    assert out["stored"] is False and out["confirmation_required"] == "restates_forgotten", out
    assert _stored(vault) == [] and _ledger_ids(client) == ["s1"]

    note_turn_completed()
    out = _remember(state, OTHER, args={"reasoning": SCUBA, "confirm_token": out["confirm_token"]})
    assert out["stored"] is True and _ledger_ids(client) == [], out


def test_one_yes_releases_every_forgotten_fact_in_the_text(forgot):
    client, state, vault = forgot
    second = "User has a severe peanut allergy"
    client.forget_ledger.record("p1", second, fake_embedding(second))
    text = f"Profile\n{SCUBA}\n{second}\nUser plays chess on Sundays"
    out = _remember(state, text)
    note_turn_completed()
    out = _remember(state, text, args={"confirm_token": out["confirm_token"]})
    assert out["stored"] is True and _ledger_ids(client) == [], out


def test_one_yes_releases_only_what_the_text_restates(env):  # noqa: F811
    state, client, vault = env
    home, hospital = "User lives in Porto with Maria", "Maria was in hospital in Porto"
    client.forget_ledger.record("h1", home, fake_embedding(home))
    client.forget_ledger.record("h2", hospital, fake_embedding(hospital))
    out = _remember(state, home)
    assert out["restates"] == [{"fact_id": "h1", "text": home}], out
    note_turn_completed()
    out = _remember(state, home, args={"confirm_token": out["confirm_token"]})
    assert out["stored"] is True and _ledger_ids(client) == ["h2"], out


def test_more_than_three_forgotten_facts_are_not_released_at_once(env):  # noqa: F811
    state, client, vault = env
    texts = [SCUBA, "User has a severe peanut allergy", "User collects old maps", "User rows on Fridays"]
    for i, t in enumerate(texts):
        client.forget_ledger.record(f"m{i}", t, fake_embedding(t))
    text = "\n".join(["Profile", *texts])
    out = _remember(state, text)
    assert [r["fact_id"] for r in out["restates"]] == [out["fact_id"]], out
    assert out["restates_total"] == 4 and "4 things" in out["message"], out
    note_turn_completed()
    out = _remember(state, text, args={"confirm_token": out["confirm_token"]})
    assert out["stored"] is True and len(_ledger_ids(client)) == 3, out


def test_a_copy_forgotten_between_question_and_yes_needs_a_new_yes(env):  # noqa: F811
    state, client, vault = env
    home = "User lives in Porto with Maria"
    client.forget_ledger.record("h1", home, fake_embedding(home))
    asked = _remember(state, home)
    note_turn_completed()
    client.forget_ledger.record("h9", home, fake_embedding(home))
    out = _remember(state, home, args={"confirm_token": asked["confirm_token"]})
    assert out["stored"] is False, out
    assert sorted(r["fact_id"] for r in out["restates"]) == ["h1", "h9"], out
