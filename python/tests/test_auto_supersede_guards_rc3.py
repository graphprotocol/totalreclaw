"""Auto-path supersede guards (internal#842, Hermes 2.7.0rc3 finding).

The auto path never tombstones a sensitive fact, never with an assistant-sourced
fact, and a judge SUPERSET must keep the old fact's digit runs. No LLM and no
relay: the judge is a scripted ``chat_completion``, the vault an in-memory fake.
"""
from __future__ import annotations

import json
import logging
import re
from unittest.mock import patch

import pytest

from totalreclaw import pii
from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.extraction import ExtractedFact

from tests.test_same_fact_judge_p1 import CFG, FakeJudge, PinClient as _P1Client, _plugin_state, _v

IBAN = "User's IBAN for invoices: GB82 WEST 1234 5698 7654 32"
ECHO = ("User's stored IBAN used for invoices is suspected to be a placeholder documentation sample "
        "from a public banking example, probably not a real account")
# Test vectors: ECHO and NEAR_COPY are placed at cosine 0.99 from the stored
# facts to exercise the near-copy path (QA copies were at 1.00; real Harrier
# cosines for such pairs are 0.79-0.97, so only verbatim copies reach 0.95).
# ECHO_LOW is the same echo at the rc3 log value, 0.73 (below the threshold).
NEAR_COPY = "User lives in Lisbon, Portugal, in the Alfama neighbourhood near the river"
ECHO_LOW = ECHO + " today"
PLAIN = "User lives in Lisbon"
MOVED = "User moved to Porto"
FLIGHT = "User flies LH1234 in 2026"


def _ntok(text):
    """The core's 'longer' measure: distinctive tokens (same_fact_judge.py)."""
    from totalreclaw import forget_guard

    return len(forget_guard._tokens_and_anchors(text)[0])


_STORED = {IBAN, PLAIN, FLIGHT, "User flew LH 1234 in 2026", "User flies LH1234 in 2026",
           "User moved to Porto and works at Revolut"}


def fake_embedding(text):
    """Stored texts share one axis; every other text sits at cosine 0.8 from it,
    so the judge (not the duplicate rule) decides each pair."""
    if text == ECHO:  # a near copy (cosine 0.99) of the stored IBAN, as in the rc4 QA echoes
        return list(_v(0, 1, 0.99, 0.141))
    if text == ECHO_LOW:  # cosine 0.73, as in the rc3 log
        return list(_v(0, 1, 0.73, 0.6834))
    if text == NEAR_COPY:
        return list(_v(0, 1, 0.99, 0.141))
    return list(_v(0) if text in _STORED else _v(0, 1, 0.8, 0.6))


class PinClient(_P1Client):
    def seed(self, text, pinned=False, indexed=True):
        fid = super().seed(text, pinned=pinned, indexed=indexed)
        self.facts[fid]["embedding"] = fake_embedding(text)
        return fid


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    with patch("totalreclaw.embedding.get_embedding", side_effect=fake_embedding):
        yield


@pytest.fixture
def judge():
    j = FakeJudge()
    with patch.object(runner, "chat_completion", new=j):
        yield j


def _forced_supersede(target_id, relation, cosine=0.73):
    """Force a judged supersede decision, for the unit tests that call
    ``_apply_judged_write`` directly with a candidate text that is not longer
    than the stored one (the core turns SUPERSET into a skip then). The
    end-to-end tests below use the real ``judge_write_decision`` instead."""
    async def decide(llm_config, text, embedding, candidates, budget, **_):
        text_of = {c["id"]: c["text"] for c in candidates}
        return {
            "action": "supersede",
            "match": {"fact_id": target_id, "text": text_of.get(target_id, ""), "kind": "judged",
                      "similarity": cosine, "pinned": False},
            "relation": relation, "judged": True, "pairs": [],
        }

    return patch.object(lifecycle, "judge_write_decision", new=decide)


def _fact(text, action="ADD", existing=None, source="user"):
    return ExtractedFact(text=text, type="claim", importance=7, action=action,
                         existing_fact_id=existing, source=source)


def _extract(state, facts):
    async def fake_extract(*a, **kw):
        return list(facts)

    async def passthrough(fs, *a, **kw):
        return fs

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake_extract), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough):
        state.add_message("user", "Some conversation about my life and things.")
        state.add_message("assistant", "Noted.")
        return lifecycle.auto_extract(state, llm_config=CFG)


def _summary(caplog):
    return [r.getMessage() for r in caplog.records if r.getMessage().startswith("auto-extract:")][-1]


# ------------------------------------------------------------ end to end


def test_iban_regression_assistant_echo_does_not_tombstone(judge, caplog):
    client = PinClient()
    old = client.seed(IBAN)
    state = _plugin_state(client)
    # Real judge path: SUPERSET with a candidate longer than the stored fact
    # resolves to a supersede in the core (same_fact_judge.py).
    assert _ntok(ECHO) > _ntok(IBAN)
    judge.script = {(IBAN, ECHO): "SUPERSET"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact(ECHO, source="assistant")])
    assert judge.calls == [(IBAN, ECHO)]
    # internal#842: an assistant echo never tombstones or replaces the original,
    # and (near copy of a sensitive target) is not stored next to it either.
    assert stored == []
    assert client.forgotten == []
    assert old in client.facts and client.writes == []
    assert "protected=1" in _summary(caplog)
    assert "skipped as an echo" in caplog.text
    assert "GB82" not in caplog.text


def test_low_similarity_assistant_superset_of_sensitive_target_is_stored_original_intact(judge, caplog):
    client = PinClient()
    old = client.seed(IBAN)
    state = _plugin_state(client)
    assert _ntok(ECHO_LOW) > _ntok(IBAN)
    judge.script = {(IBAN, ECHO_LOW): "SUPERSET"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact(ECHO_LOW, source="assistant")])
    assert stored == [ECHO_LOW]
    assert client.forgotten == [] and old in client.facts
    assert "supersede of %s not applied (reason=sensitive_target" % old in caplog.text
    assert "GB82" not in caplog.text


def test_sensitive_target_alone(judge):
    client = PinClient()
    old = client.seed(IBAN)
    state = _plugin_state(client)
    judge.script = {(IBAN, MOVED): "UPDATE"}
    assert _extract(state, [_fact(MOVED)]) == [MOVED]
    assert client.forgotten == [] and old in client.facts


def test_assistant_source_alone(judge, caplog):
    client = PinClient()
    old = client.seed(PLAIN)
    state = _plugin_state(client)
    judge.script = {(PLAIN, MOVED): "UPDATE"}
    with caplog.at_level(logging.INFO):
        assert _extract(state, [_fact(MOVED, source="assistant")]) == [MOVED]
    assert client.forgotten == [] and old in client.facts
    assert "reason=assistant_source" in caplog.text


def test_user_update_of_allow_target_still_supersedes(judge):
    client = PinClient()
    old = client.seed(PLAIN)
    state = _plugin_state(client)
    judge.script = {(PLAIN, MOVED): "UPDATE"}
    assert _extract(state, [_fact(MOVED)]) == [MOVED]
    assert client.forgotten == [old]


def test_judge_off_path_unchanged(monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "off")
    client = PinClient()
    client.seed(PLAIN)
    state = _plugin_state(client)
    assert _extract(state, [_fact(MOVED, source="assistant")]) == [MOVED]
    assert client.forgotten == []


# --------------------------------------------------------- payload_missing

LONGER_NO_DIGITS = "User travels often by plane across Europe for work and likes the window seat"


def test_real_judge_longer_superset_dropping_digits_is_stored_as_new(judge, caplog):
    client = PinClient()
    old = client.seed(FLIGHT)
    state = _plugin_state(client)
    assert _ntok(LONGER_NO_DIGITS) > _ntok(FLIGHT)
    judge.script = {(FLIGHT, LONGER_NO_DIGITS): "SUPERSET"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact(LONGER_NO_DIGITS)])
    assert stored == [LONGER_NO_DIGITS]
    assert client.forgotten == [] and old in client.facts
    assert "reason=payload_missing" in caplog.text and "protected=1" in _summary(caplog)



def _judged(target_text, new_text, relation, source="user", cosine=0.73):
    fact = _fact(new_text, source=source)
    cands = [{"id": "t1", "text": target_text, "embedding": fake_embedding(new_text), "pinned": False}]
    budget = runner.JudgeBudget()

    class Vault:
        async def get_fact_pin_status(self, fid):
            return False

    with _forced_supersede("t1", relation, cosine):
        action = lifecycle._apply_judged_write(
            Vault(), fact, fake_embedding(new_text), cands, [], [], set(), CFG, budget, source_at="",
        )
    return action, fact, budget


def test_superset_dropping_digit_runs_is_stored_as_new():
    action, fact, budget = _judged(FLIGHT, "User travels often by plane", "SUPERSET")
    assert action == "store" and fact.action == "ADD" and fact.existing_fact_id is None
    assert budget.protected_skipped == 1


def test_superset_dropping_only_the_year_is_stored_as_new():
    action, *_ = _judged(FLIGHT, "User flies LH1234 and likes it", "SUPERSET")
    assert action == "store"


def test_superset_keeping_every_digit_run_supersedes():
    action, fact, budget = _judged("User flew LH 1234 in 2026", "User flew LH1234 in 2026, in business", "SUPERSET")
    assert action == "supersede" and fact.existing_fact_id == "t1"
    assert budget.protected_skipped == 0


def test_update_that_changes_a_number_still_supersedes():
    action, fact, _ = _judged("User flies LH1234 in 2026", "User flies LH5678 in 2027", "UPDATE")
    assert action == "supersede" and fact.existing_fact_id == "t1"


def test_digit_stream_ignores_spacing_and_fullwidth_digits():
    fact = _fact("account GB82WEST12345698 saved, plus more")
    assert lifecycle._protected_target_reason(fact, "t", "account GB82 WEST 1234 5698", "SUPERSET") is None
    full = _fact("code １２３４ stays")
    assert lifecycle._protected_target_reason(full, "t", "code 1234 stays", "SUPERSET") is None


# ---------------------------------------------- extractor UPDATE / DELETE


def test_extractor_update_assistant_becomes_add(caplog):
    client = PinClient()
    old = client.seed(PLAIN)
    state = _plugin_state(client)
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact(MOVED, "UPDATE", old, source="assistant")])
    assert stored == [MOVED] and client.forgotten == []
    assert "UPDATE of %s not applied (reason=assistant_source); the stored fact stays" % old in caplog.text
    assert "protected=1" in _summary(caplog)


def test_extractor_delete_of_sensitive_target_is_noop():
    client = PinClient()
    old = client.seed(IBAN)
    state = _plugin_state(client)
    assert _extract(state, [_fact("", "DELETE", old)]) == []
    assert client.forgotten == [] and old in client.facts


def test_extractor_user_update_of_allow_target_unchanged():
    client = PinClient()
    old = client.seed(PLAIN)
    state = _plugin_state(client)
    assert _extract(state, [_fact(MOVED, "UPDATE", old)]) == [MOVED]
    assert client.forgotten == [old]


# --------------------------------------------------------- replace_pending


def test_replace_pending_does_not_inherit_a_user_target():
    pending_fact = _fact("User moved to Porto and works at Revolut", "UPDATE", "old1")
    pending = [(pending_fact, fake_embedding(pending_fact.text), {})]
    in_batch = [{"id": "pending-0", "text": pending_fact.text, "embedding": fake_embedding(pending_fact.text),
                 "pending": True}]
    mem = [{"id": "old1", "text": PLAIN, "embedding": fake_embedding(PLAIN), "pinned": False}]
    fact = _fact(MOVED, source="assistant")
    budget = runner.JudgeBudget()
    judge = FakeJudge({(pending_fact.text, MOVED): "UPDATE"})

    class Vault:
        async def get_fact_pin_status(self, fid):
            return False

    with patch.object(runner, "chat_completion", new=judge):
        action = lifecycle._apply_judged_write(
            Vault(), fact, fake_embedding(MOVED), mem, in_batch, pending, set(), CFG, budget, source_at="",
        )
    # Nor does it take the place of the batch fact the user said (internal#928).
    assert action == "store"
    assert fact.action == "ADD" and fact.existing_fact_id is None
    assert [p[0] for p in pending] == [pending_fact]
    assert budget.protected_skipped == 1


# ------------------------------------------------------------ fail closed


def test_filter_error_fails_closed():
    fact = _fact(MOVED)
    with patch.object(lifecycle, "pii_check", side_effect=RuntimeError("boom")):
        assert lifecycle._protected_target_reason(fact, "t", PLAIN) == "sensitive_target"
    flagged = pii.PiiResult(decision="flag", category=pii.FILTER_ERROR_CATEGORY)
    with patch.object(lifecycle, "pii_check", return_value=flagged):
        assert lifecycle._protected_target_reason(fact, "t", PLAIN) == "sensitive_target"


def test_unknown_target_text_skips_the_sensitive_rule():
    assert lifecycle._protected_target_reason(_fact(MOVED), "t", None) is None
    assert lifecycle._protected_target_reason(_fact(MOVED, source="assistant"), "t", None) == "assistant_source"


# ------------------------------------- judge off, and the queued-UPDATE drain


def test_judge_off_extractor_assistant_update_becomes_add(monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "off")
    client = PinClient()
    old = client.seed(PLAIN)
    state = _plugin_state(client)
    assert _extract(state, [_fact(MOVED, "UPDATE", old, source="assistant")]) == [MOVED]
    assert client.forgotten == [] and old in client.facts


def test_queued_assistant_update_does_not_tombstone_on_drain(caplog):
    client = PinClient()
    old = client.seed(PLAIN)
    with caplog.at_level(logging.INFO):
        assert lifecycle._tombstone_replaced_fact(client, old, "new1", "assistant") is False
    assert client.forgotten == []
    assert "UPDATE of %s not applied (reason=assistant_source); the stored fact stays" % old in caplog.text


def test_queued_update_of_a_sensitive_known_target_does_not_tombstone_on_drain():
    from totalreclaw.write_gate import record_write

    client = PinClient()
    old = client.seed(IBAN)
    record_write(client, old, IBAN, fake_embedding(IBAN))
    assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user") is False
    assert client.forgotten == []


def test_queued_user_update_of_a_plain_target_still_tombstones_on_drain():
    client = PinClient()
    old = client.seed(PLAIN)
    assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user") is True
    assert client.forgotten == [old]
