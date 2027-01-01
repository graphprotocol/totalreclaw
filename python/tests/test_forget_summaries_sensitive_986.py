"""Where the complete forget (#986) and the sensitive-data check (#1042) meet."""
import copy
from unittest.mock import patch
import pytest
from totalreclaw.agent import lifecycle
from totalreclaw.agent.debrief import Crystal
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.pii import note_turn_completed
from .test_forget_sticks_605 import env  # noqa: F401
from .test_forget_write_guards_934 import (  # noqa: F401
    CLEANED, OTHER, SCUBA, SUMMARY, _drain, _ledger_ids, _remember, _stored,
    distinct_embeddings, fake_embedding, forgot,
)
CARD = "Paid with card 4111 1111 1111 1111"
LISTS = ("key_outcomes", "open_threads", "lessons", "topics_discussed", "files_affected")


def _capture(client):
    """Every fact that reaches a writer, single or batch."""
    seen, one, many = [], client.remember, client.remember_batch

    async def remember(text, **k):
        seen.append({"text": text, **k}); return await one(text, **k)

    async def remember_batch(facts, source="python-client"):
        seen.extend(dict(f) for f in facts); return await many(facts, source=source)

    client.remember, client.remember_batch = remember, remember_batch
    return seen


def talk(state):
    for i in range(4):
        state.add_message("user", f"turn {i}"); state.add_message("assistant", "ok")


def flat(rows):
    return str(rows).lower()


def carded(rows):
    """The number, with or without spaces, or half of it. Four digits also turn up in times."""
    return any(part in flat(rows) for part in ("1111 1111", "11111111"))


@pytest.mark.parametrize("name", LISTS)
@pytest.mark.parametrize("order", ["card first", "scuba first"])
def test_summary_loses_both_kinds(forgot, name, order):
    client, state, vault = forgot
    seen = _capture(client); talk(state)
    items = [CARD, "scuba certification", "budget"]
    if order == "scuba first":
        items[:2] = items[1::-1]
    with patch.object(lifecycle, "generate_crystal", return_value=Crystal(narrative=SUMMARY, **{name: items})):
        lifecycle.session_debrief(state)
    assert len(seen) == 1 and seen[0]["text"] == CLEANED, seen
    assert seen[0]["extra_metadata"][name] == ["budget"], seen
    assert not carded(seen) and "scuba" not in flat(seen)


@pytest.mark.parametrize("name", LISTS)
def test_every_item_goes(forgot, name):
    client, state, vault = forgot
    seen = _capture(client); talk(state)
    with patch.object(lifecycle, "generate_crystal",
                      return_value=Crystal(narrative=SUMMARY, **{name: [CARD, "scuba certification"]})):
        lifecycle.session_debrief(state)
    assert len(seen) == 1 and not carded(seen) and "scuba" not in flat(seen), seen


def quota():
    from totalreclaw.relay import RelayWriteQuotaExceeded
    import inspect
    e = RelayWriteQuotaExceeded.__new__(RelayWriteQuotaExceeded)
    Exception.__init__(e, "quota")
    for n in ("used", "limit", "resets_at", "tier", "batch_results", "reset_at", "error_code", "body", "status_code"):
        try: setattr(e, n, None)
        except Exception: pass
    return e


@pytest.mark.parametrize("when", ["forgotten before", "forgotten while queued"])
def test_queued_summary(env, tmp_path, when, caplog):
    state, client, vault = env
    if when == "forgotten before":
        client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
    q = client._pending_store = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    talk(state)

    async def refuse(*a, **k):
        raise quota()

    ok = client.remember; client.remember = refuse
    crystal = Crystal(narrative=SUMMARY, topics_discussed=[CARD, "scuba certification", "budget"], lessons=[CARD])
    with caplog.at_level("DEBUG"), patch.object(type(client), "pending_store", new=q, create=True), \
            patch.object(lifecycle, "_announce_write_quota", new=lambda *a, **k: None):
        with patch.object(lifecycle, "generate_crystal", return_value=crystal):
            lifecycle.session_debrief(state)
        assert q.count() == 1
        held = copy.deepcopy(q.take(10)); q.put_back(held)
        assert not carded(held), "a card number waits in the queue"
        client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
        client.remember = ok; client.fetch_recent_facts = None
        seen = _capture(client)
        _drain(client, state, q)
    assert len(seen) == 1 and seen[0]["text"] == CLEANED, seen
    assert seen[0]["extra_metadata"]["topics_discussed"] == ["budget"]
    assert not carded(seen) and "scuba" not in flat(seen)
    assert not carded(caplog.text) and "scuba" not in caplog.text.lower()


ASK = {"allow_sensitive": True}


def test_sensitive_reason_of_a_forgotten_text(forgot):
    client, state, vault = forgot
    seen = _capture(client)
    a = {**ASK, "reasoning": CARD}
    one = _remember(state, SCUBA, args=a); assert one["blocked"] == "sensitive"
    assert _ledger_ids(client) == ["s1"]
    note_turn_completed()
    two = _remember(state, SCUBA, args={**a, "confirm_token": one["confirm_token"]})
    assert two["confirmation_required"] == "restates_forgotten" and not seen, two
    assert _ledger_ids(client) == ["s1"]
    note_turn_completed()
    out = _remember(state, SCUBA, args={**a, "confirm_token": two["confirm_token"]})
    assert out["stored"] and len(seen) == 1 and seen[0]["reasoning"] == CARD, out
    assert _ledger_ids(client) == []


@pytest.mark.parametrize("what", ["sensitive text, new forgotten reason", "no allow", "other card"])
def test_a_changed_part_asks_again(forgot, what):
    client, state, vault = forgot
    seen = _capture(client)
    first = _remember(state, CARD, args=ASK)
    note_turn_completed()
    tok = {"confirm_token": first["confirm_token"]}
    if what == "no allow":
        out = _remember(state, CARD, args=tok)
        assert out["blocked"] == "sensitive"
    elif what == "other card":
        out = _remember(state, CARD, args={**ASK, **tok, "reasoning": "Other is 5500 0000 0000 0004"})
        assert out["blocked"] == "sensitive"
    else:
        out = _remember(state, CARD, args={**ASK, **tok, "reasoning": SCUBA})
        assert out["confirmation_required"] == "restates_forgotten", out
        client.forget_ledger.record("s2", "User flies kites", fake_embedding("User flies kites"))
        note_turn_completed()
        out = _remember(state, CARD, args={**ASK, "confirm_token": out["confirm_token"], "reasoning": "User flies kites"})
        assert out.get("confirmation_required") == "restates_forgotten", out
        assert sorted(_ledger_ids(client)) == ["s1", "s2"]
    assert not seen and _stored(vault) == []


@pytest.mark.parametrize("action", ["ADD", "UPDATE"])
@pytest.mark.parametrize("text,reason", [(SCUBA, CARD), (CARD, SCUBA), (OTHER, CARD), (OTHER, SCUBA)])
def test_extraction(forgot, action, text, reason):
    client, state, vault = forgot
    seen = _capture(client)
    state.add_message("user", "x"); state.add_message("assistant", "y")

    async def extract(*a, **k):
        return [ExtractedFact(text=text, type="claim", importance=7, action=action, confidence=0.9, source="user",
                              scope="unspecified", reasoning=reason, existing_fact_id="f1" if action == "UPDATE" else None)]

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=extract):
        lifecycle.auto_extract(state, mode="turn")
    assert not carded(seen) and "scuba" not in flat(seen), seen
    if (text, reason) != (OTHER, SCUBA):
        assert not seen and vault.facts["f1"]["active"], "nothing stored, so the old one must stay"
    else:
        assert len(seen) == 1 and seen[0]["text"] == OTHER


@pytest.mark.parametrize("chain_id", [100, 84532])
def test_import(forgot, chain_id):
    from unittest.mock import AsyncMock
    from totalreclaw.agent.loop_runner import run_sync
    from totalreclaw.imports.engine import ImportEngine
    client, state, vault = forgot
    client._chain_id = chain_id; client._ensure_address = AsyncMock(); got = []

    async def batch(facts, **k):
        got.extend(facts); return await vault.remember_batch(facts)

    seen = _capture(client)
    f = {"text": SUMMARY, "importance": 8, "fact_type": "summary", "provenance": "external",
         "extra_metadata": {"subtype": "session_crystal", "topics_discussed": [CARD, "scuba certification", "budget"]}}
    with patch("totalreclaw.imports.engine.store_fact_batch", new=batch):
        run_sync(ImportEngine(client=client, llm_extract=None)._store_facts_chunked([f, {"text": f"{CARD} for {SCUBA}", "importance": 5}]))
    rows = got + seen
    assert rows and not carded(rows) and "scuba" not in flat(rows) and "budget" in flat(rows), rows


# An entry that an older version queued before the sensitive-data check (#1042).
@pytest.mark.parametrize("fact", [
    {"text": OTHER, "importance": 5, "reasoning": CARD},
    {"text": CLEANED, "fact_type": "summary", "extra_metadata": {"subtype": "session_crystal", "lessons": [CARD]}},
    {"text": OTHER, "importance": 5, "entities": [{"name": CARD, "type": "thing"}]}],
    ids=["reason", "list item", "entity name"])
def test_entry_queued_by_an_older_version(env, tmp_path, fact):
    state, client, vault = env
    q = client._pending_store = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    q.add([fact], reason="write_quota"); client.fetch_recent_facts = None
    seen = _capture(client); _drain(client, state, q)
    assert not carded(seen), seen


def _queue_of(client, tmp_path, *facts):
    q = client._pending_store = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    q.add(list(facts), reason="write_quota")
    client.fetch_recent_facts = None
    return q


def test_a_refused_entry_leaves_the_queue_and_a_clean_one_is_stored(env, tmp_path, caplog):
    state, client, vault = env
    vault.facts["s9"] = {"text": SCUBA, "active": True}
    q = _queue_of(
        client, tmp_path,
        {"text": OTHER, "importance": 5, "reasoning": CARD, "existingFactId": "s9"},
        {"text": "User keeps bees on the roof", "importance": 5})
    seen = _capture(client)
    with caplog.at_level("INFO", logger="totalreclaw"):
        _drain(client, state, q)
    assert [s["text"] for s in seen] == ["User keeps bees on the roof"] and q.count() == 0
    assert caplog.text.count("dropping queued fact: sensitive") == 1 and not carded(caplog.text)
    assert vault.facts["s9"]["active"]  # the refused UPDATE replaced nothing
    assert "1 waiting memory(ies) were not stored" in state.get_quota_warning()
    assert not carded(state.get_quota_warning())
    _drain(client, state, q)
    assert len(seen) == 1


@pytest.mark.parametrize("odd", [
    {"entities": ["Lisbon"]}, {"entities": [None]}, {"entities": 5},
    {"extra_metadata": ["x"]}, {"reasoning": ["x"]},
], ids=["entity text", "entity null", "entities number", "metadata list", "reason list"])
def test_an_odd_entry_does_not_stop_the_others(env, tmp_path, odd):
    state, client, vault = env
    q = _queue_of(
        client, tmp_path, {"text": "User likes odd things", "importance": 5, **odd},
        {"text": OTHER, "importance": 5})
    seen = _capture(client)
    for _ in range(6):
        _drain(client, state, q)
    assert [s["text"] for s in seen] == [OTHER] and q.count() == 0


def test_an_entry_waits_while_the_check_cannot_run(env, tmp_path):
    import totalreclaw_core

    state, client, vault = env
    q = _queue_of(client, tmp_path, {"text": OTHER, "importance": 5})
    seen = _capture(client)
    with patch.object(totalreclaw_core, "pii_filter", side_effect=RuntimeError("x")):
        for _ in range(7):
            _drain(client, state, q)
    assert not seen and q.count() == 1
    _drain(client, state, q)
    assert [s["text"] for s in seen] == [OTHER] and q.count() == 0
