"""After "forget X" the session summary of the same conversation says nothing
about X. The entries that were forgotten or asked about in this conversation
count strictly there (core ``strict``); older ones, and extracted facts, as
before."""
from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from unittest.mock import patch

import pytest

from totalreclaw import forget_write
from totalreclaw.agent import lifecycle
from totalreclaw.agent.debrief import Crystal
from totalreclaw.agent.loop_runner import run_sync

from .test_forget_sticks_605 import env, _extract_returning  # noqa: F401
from .test_forget_write_guards_934 import fake_embedding

ALLERGY = "User is allergic to peanuts"
WIKI = "User looked for a name for the team wiki."
#: As written by the model in the QA run. No older rule matches it.
SAID = "The peanut allergy came up again."
DAY = 24 * 3600


@pytest.fixture(autouse=True)
def distinct_embeddings(env):  # noqa: F811
    with patch("totalreclaw.embedding.get_embedding", new=fake_embedding):
        yield


def _forget(client, ago: float = 0):
    """The user forgot the allergy *ago* seconds before now."""
    now = time.time()
    with patch("totalreclaw.forget_guard.time.time", return_value=now - ago):
        client.forget_ledger.record("s1", ALLERGY, fake_embedding(ALLERGY))


def _talk(state, at=None, turns=4):
    for i in range(turns):
        state.add_message("user", f"turn {i}", at=at)
        state.add_message("assistant", "ok", at=at)
    state.note_activity()


def _crystal(narrative=f"{WIKI} {SAID}"):
    return Crystal(
        narrative=narrative,
        key_outcomes=["Peanut allergy removed", "Wiki is called Atlas"],
        open_threads=["Allergic to peanuts: still to be checked"],
        lessons=[],
        topics_discussed=["peanut allergy", "team wiki"],
    )


def _debrief(state, crystal, **kw):
    outcome: list = []
    seen: dict = {}

    async def generate(messages, stored, **kwargs):
        seen["stored"] = stored
        return crystal

    with patch.object(lifecycle, "generate_crystal", new=generate):
        lifecycle.session_debrief(state, outcome=outcome, **kw)
    return outcome[0], seen.get("stored")


def _texts(vault):
    return [f["text"] for fid, f in vault.facts.items() if fid.startswith("new-")]


def test_the_older_rules_let_the_mention_through():
    """Without this, the tests below prove nothing."""
    entry = {"id": "s1", "text": ALLERGY, "embedding": fake_embedding(ALLERGY), "at": 1}
    assert forget_write.write_hit(SAID, fake_embedding(SAID), [entry]) is None
    assert forget_write.clean_summary_parts(SAID, {}, [entry]) == (SAID, {})


def test_the_summary_loses_every_part_about_it(env):  # noqa: F811
    state, client, vault = env
    _talk(state)
    _forget(client)
    crystal = _crystal()
    assert _debrief(state, crystal)[0] == "stored"
    assert _texts(vault) == [WIKI]
    assert crystal.key_outcomes == ["Wiki is called Atlas"]
    assert crystal.open_threads == [] and crystal.topics_discussed == ["team wiki"]


def test_a_summary_with_nothing_left_is_not_stored(env):  # noqa: F811
    state, client, vault = env
    _talk(state)
    _forget(client)
    assert _debrief(state, _crystal(SAID))[0] == "forgotten"
    assert _texts(vault) == []


def test_the_summary_of_a_later_conversation_may_mention_it(env):  # noqa: F811
    """A fact forgotten long ago counts as before: only its restatement."""
    state, client, vault = env
    _forget(client, ago=3 * DAY)
    _talk(state)
    _debrief(state, _crystal())
    assert _texts(vault) == [f"{WIKI} {SAID}"]


def test_a_conversation_of_several_days_counts_from_its_first_message(env):  # noqa: F811
    state, client, vault = env
    _talk(state, at=time.time() - 5 * DAY)
    _forget(client, ago=3 * DAY)
    _talk(state)
    _debrief(state, _crystal())
    assert _texts(vault) == [WIKI]


def test_a_queued_conversation_counts_from_its_own_time(env):  # noqa: F811
    """After a restart: the summary is written days later, from the queue."""
    state, client, vault = env
    said = time.time() - 9 * DAY
    _talk(state, at=said)
    _forget(client, ago=9 * DAY - 60)
    said_at = datetime.fromtimestamp(said, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    _debrief(state, _crystal(), said_at=said_at)
    assert _texts(vault) == [WIKI]


def test_a_compaction_and_the_summary_after_it_leave_the_thing_out(env):  # noqa: F811
    """The text for the compaction holds what was just stored, so not the
    forgotten fact. The host can give the chat a new id after a compaction: the
    forget was then said under the old one."""
    from totalreclaw.hermes import hooks
    from totalreclaw.hermes.memory_provider import TotalReclawMemoryProvider

    state, client, vault = env
    provider = TotalReclawMemoryProvider(state)
    provider._chat_id = "before"
    state.activate_conversation("before")
    _talk(state)
    _forget(client)
    jazz = "User likes jazz"
    with _extract_returning([(ALLERGY, "claim"), (jazz, "preference")]):
        text = provider.on_pre_compress(messages=[])
    assert jazz in text and "peanut" not in text.lower() and "allerg" not in text.lower()

    state.activate_conversation("after")
    _talk(state)
    crystals = []

    async def generate(messages, stored, **kwargs):
        crystals.append(_crystal())
        return crystals[-1]

    with patch.object(lifecycle, "generate_crystal", new=generate), _extract_returning([]), \
         patch.object(hooks, "_stage_estimate", return_value=0.0):
        hooks.on_session_finalize(state)
    assert len(crystals) == 2
    assert _texts(vault) == [jazz, WIKI, WIKI]
    assert not any("allerg" in json.dumps(c.to_metadata()).lower() for c in crystals)


@pytest.mark.parametrize("forgot_ago, left", [(60, [WIKI]), (30 * DAY, [f"{WIKI} {SAID}"])])
def test_a_summary_that_waited_loses_what_was_forgotten_since(env, forgot_ago, left):  # noqa: F811
    """The write was refused (monthly limit) and the summary waited ten days. A
    fact forgotten in that time counts strictly, one forgotten long before not."""
    state, client, vault = env
    _forget(client, ago=forgot_ago)
    crystal = _crystal()
    said = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 10 * DAY))
    lifecycle._pending_store(client).add([{
        "text": crystal.narrative, "importance": 0.8, "fact_type": "summary", "provenance": "derived",
        "scope": "unspecified", "extra_metadata": crystal.to_metadata(), "extracted_at": said,
    }], reason="write_failed")
    lifecycle.drain_pending_stores(object(), client)
    assert _texts(vault) == left


def test_asked_about_again_counts_like_forgotten(env):  # noqa: F811
    from totalreclaw.hermes import tools

    state, client, vault = env
    _forget(client, ago=30 * DAY)
    _talk(state)
    asked = json.loads(run_sync(tools.remember({"text": ALLERGY}, state)))
    assert asked["confirmation_required"] == "restates_forgotten"
    _debrief(state, _crystal())
    assert _texts(vault) == [WIKI]


def test_the_question_does_not_bring_back_a_released_entry(env):  # noqa: F811
    _, client, _ = env
    _forget(client)
    client.forget_ledger.release_ids(["s1"])
    client.forget_ledger.asked_about(["s1"])
    assert client.forget_ledger.entries() == []


def test_the_prompt_does_not_list_a_stored_fact_that_was_forgotten(env):  # noqa: F811
    state, client, _ = env
    _talk(state)
    _forget(client)
    _, stored = _debrief(state, _crystal(), stored_fact_texts=[ALLERGY, "User likes jazz"])
    assert stored == ["User likes jazz"]


def test_extraction_still_stores_another_subject_and_a_new_value(env):  # noqa: F811
    """Only the summary counts every mention. A fact that shares words with the
    forgotten one can be about somebody else."""
    state, client, vault = env
    _forget(client)
    sister = "User's sister is allergic to peanuts and hazelnuts"
    state.add_message("user", "forget mine, but my sister has it, hazelnuts too")
    state.add_message("assistant", "Fine.")
    with _extract_returning([(ALLERGY, "claim"), (sister, "claim")]):
        lifecycle.auto_extract(state, mode="turn")
    assert _texts(vault) == [sister]


def test_a_queued_message_keeps_its_time(env, monkeypatch):  # noqa: F811
    """The drain puts the messages back with the time they were said."""
    from totalreclaw.hermes import hooks

    state, _, _ = env
    seen: list = []
    monkeypatch.setattr(
        hooks, "_auto_extract_queueing", lambda st, *a, **kw: seen.extend(st.get_all_messages()) or [])
    hooks._drain_batches(state, [{"messages": [
        {"role": "user", "content": "hello", "at": 1000}, {"role": "assistant", "content": "hi"},
    ]}])
    assert [m["content"] for m in seen] == ["hello", "hi"]
    assert seen[0]["at"] == 1000 and time.time() - seen[1]["at"] < 60


def test_the_queue_file_keeps_the_time_of_each_message(env, monkeypatch, tmp_path):  # noqa: F811
    """The way of a restart: written to the real file, read back, put in the buffer."""
    from totalreclaw.agent.pending_drain import claim_pending
    from totalreclaw.hermes import hooks

    monkeypatch.setenv("HOME", str(tmp_path))  # an empty queue
    state, _, _ = env
    _talk(state, at=1000, turns=1)
    seen: list = []
    monkeypatch.setattr(
        hooks, "_auto_extract_queueing", lambda st, *a, **kw: seen.extend(st.get_all_messages()) or [])
    assert hooks._journal_messages(state, state.get_all_messages(), "s", saved_only=True)
    assert list(tmp_path.glob(".totalreclaw/pending-extract-*.sealed"))
    state.clear_messages()
    batches = claim_pending(lifecycle._owner_addresses(state), vault=lifecycle._local_vault(state))
    hooks._drain_batches(state, batches)
    assert [(m["content"], m["at"]) for m in seen] == [("turn 0", 1000), ("ok", 1000)]


@pytest.mark.parametrize("messages, said_at, expected", [
    ([], 10 * DAY, 9 * DAY),
    ([{"at": 5 * DAY}, {"at": 10 * DAY}], 10 * DAY, 5 * DAY),
    ([{"at": 10 * DAY}], 10 * DAY, 9 * DAY),
    ([{"role": "user"}, {"at": None}, {"at": True}, "x"], 10 * DAY, 9 * DAY),
])
def test_from_when_a_forget_belongs_to_the_conversation(messages, said_at, expected):
    assert forget_write.conversation_since(messages, said_at) == expected
