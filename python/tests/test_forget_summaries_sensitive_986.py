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
    assert "4111" not in flat(seen) and "scuba" not in flat(seen)


@pytest.mark.parametrize("name", LISTS)
def test_every_item_goes(forgot, name):
    client, state, vault = forgot
    seen = _capture(client); talk(state)
    with patch.object(lifecycle, "generate_crystal",
                      return_value=Crystal(narrative=SUMMARY, **{name: [CARD, "scuba certification"]})):
        lifecycle.session_debrief(state)
    assert len(seen) == 1 and "4111" not in flat(seen) and "scuba" not in flat(seen), seen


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
        assert "4111" not in flat(held), "a card number waits in the queue"
        client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
        client.remember = ok; client.fetch_recent_facts = None
        seen = _capture(client)
        _drain(client, state, q)
    assert len(seen) == 1 and seen[0]["text"] == CLEANED, seen
    assert seen[0]["extra_metadata"]["topics_discussed"] == ["budget"]
    assert "4111" not in flat(seen) and "scuba" not in flat(seen)
    assert "4111" not in caplog.text and "scuba" not in caplog.text.lower()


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
    assert "4111" not in flat(seen) and "scuba" not in flat(seen), seen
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
    assert rows and "4111" not in flat(rows) and "scuba" not in flat(rows) and "budget" in flat(rows), rows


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
    assert "4111" not in flat(seen), seen
