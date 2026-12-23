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
