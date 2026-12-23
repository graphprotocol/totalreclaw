"""A late queued batch must not supersede newer facts (internal #834).

* the queue keeps ``source_at`` (when the conversation was said) through
  re-journaling, with a ``queued_at`` fallback for old records;
* a drained batch stamps its facts with that time;
* the judged write skips a drained fact when a stored fact the judge reads as
  "older" is in fact newer than the turn.

No LLM, no relay, no network: the judge is a scripted ``chat_completion``.
"""
from __future__ import annotations

import json
import logging
import math
import time
from unittest.mock import patch

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.agent import pending_drain
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.agent.llm_client import LLMConfig
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.reranker import RerankerResult
from totalreclaw.write_gate import ledger_for, results_to_candidates

from tests.test_write_gate import LaggyClient, _plugin_state

from tests.conftest import QUEUE_VAULT, queue_file, queue_text  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")

CFG = LLMConfig(api_key="k", base_url="https://api.openai.com/v1", model="gpt-4o-mini", api_format="openai")
OWNER = "0xabc0000000000000000000000000000000000001"
T = 1_800_000_000.0  # the turn, epoch seconds


def _iso(epoch: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def _unit(vec):
    n = math.sqrt(sum(x * x for x in vec))
    return [x / n for x in vec]


CAND_TEXT = "Miso is a long-haired breed"
EMB = _unit([1.0, 0.0, 0.0, 0.0])
NEAR = _unit([0.9, 0.43, 0.0, 0.0])  # cosine ~0.9 with EMB


@pytest.fixture(autouse=True)
def _no_embedding_model():
    with patch("totalreclaw.embedding.get_embedding", side_effect=lambda t: list(EMB)):
        yield


@pytest.fixture
def queue(tmp_path, monkeypatch):
    path = tmp_path / "pending.jsonl"
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: path)
    return path


# --------------------------------------------------------------------- queue


def test_enqueue_stamps_source_at_and_drain_returns_it(queue):
    pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": "a"}], source_at="2026-12-01T03:59:00Z", vault=QUEUE_VAULT)
    pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": "b"}], vault=QUEUE_VAULT)
    first, second = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    assert first["source_at"] == "2026-12-01T03:59:00Z"
    assert second["source_at"] == second["source_at"] and second["source_at"].endswith("Z")


def test_legacy_record_falls_back_to_queued_at(queue):
    queue.write_text(json.dumps({
        "owner": OWNER, "queued_at": "2026-12-01T01:02:03Z", "session_id": "",
        "messages": [{"role": "user", "content": "old"}],
    }) + "\n")
    (batch,) = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    assert batch["source_at"] == "2026-12-01T01:02:03Z"


def test_rejournal_keeps_the_original_source_at(queue):
    from totalreclaw.hermes import hooks
    from totalreclaw.hermes.state import PluginState

    pending_drain.enqueue_messages(
        OWNER, [{"role": "user", "content": "a"}], session_id="s1", source_at="2020-01-01T00:00:00Z", vault=QUEUE_VAULT
    )
    (batch,) = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    msgs, sid, att, crystal, src = hooks._batch_fields(batch)
    assert src == "2020-01-01T00:00:00Z"
    with patch.object(hooks, "_owner_address", return_value=OWNER):
        token = hooks._journal_messages(
            object.__new__(PluginState), msgs, sid, crystal=crystal, attempts=att,
            fallback_sid=False, source_at=src,
        )
    assert token
    (again,) = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    assert again["source_at"] == "2020-01-01T00:00:00Z"


def test_requeue_after_outage_keeps_source_at(queue):
    lifecycle_state = object.__new__(type("S", (), {}))
    with patch.object(lifecycle, "_owner_address", return_value=OWNER):
        assert lifecycle.requeue_batch_after_outage(
            lifecycle_state, [{"role": "user", "content": "a"}], None, 0, source_at="2020-01-01T00:00:00Z",
        )
    (batch,) = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    assert batch["source_at"] == "2020-01-01T00:00:00Z"


# ------------------------------------------------------- staleness guard


class _Vault:
    """Minimal client for ``_apply_judged_write``: no pin, no recall."""

    async def get_fact_pin_status(self, fact_id):
        return False


def _cand(fid, text, emb, created_at=None):
    c = {"id": fid, "text": text, "embedding": emb, "pinned": False}
    if created_at is not None:
        c["created_at"] = created_at
    return c


class _Judge:
    def __init__(self, verdicts, check="CHANGED"):
        self.verdicts = verdicts  # existing text -> relation
        self.check = check  # answer to the second question about an UPDATE
        self.second_questions = 0

    async def __call__(self, config, system, user, **kw):
        import re

        if re.search(r"^STORED: ", user, re.M):
            self.second_questions += 1
            return json.dumps({"check": self.check})
        existing = re.search(r"^EXISTING: (.*)$", user, re.M).group(1)
        return json.dumps({"relation": self.verdicts.get(existing, "UNRELATED")})


def _apply(cands, verdicts, source_at=None, caplog=None, check="CHANGED"):
    fact = ExtractedFact(text=CAND_TEXT, type="claim", importance=7, action="ADD", source="user")
    budget = runner.JudgeBudget()
    pending: list = []
    claimed: set = set()
    judge = _Judge(verdicts, check)
    with patch.object(runner, "chat_completion", new=judge):
        action = lifecycle._apply_judged_write(
            _Vault(), fact, EMB, cands, [], pending, claimed, CFG, budget, source_at=source_at,
        )
    assert judge.second_questions == budget.update_checks
    return action, fact, claimed, budget


def test_stale_update_is_skipped_for_a_drained_batch(caplog):
    newer = _cand("x", "Miso is a short-haired tabby", NEAR, created_at=T + 300)
    with caplog.at_level(logging.INFO):
        action, fact, claimed, budget = _apply(
            [newer], {"Miso is a short-haired tabby": "UPDATE"}, _iso(T), check="SEPARATE",
        )
    assert action == "skip"
    assert fact.action == "ADD" and fact.existing_fact_id is None and not claimed
    assert budget.stale_skipped == 1
    assert budget.update_checks == 0  # its SEPARATE would store the older statement
    assert "Judge: stale fact skipped; x is newer than the source turn (relation=UPDATE" in caplog.text
    assert budget.summary().endswith("stale-skipped=1")


def test_the_drain_sets_the_time_and_no_second_question_is_asked():
    """As in production: the time comes from the drain, not from an argument."""
    newer = _cand("x", "Miso is a short-haired tabby", NEAR, created_at=T + 300)
    token = lifecycle._FACT_TIME_STAMP.set(_iso(T))
    try:
        action, *_, budget = _apply([newer], {"Miso is a short-haired tabby": "UPDATE"}, check="SEPARATE")
    finally:
        lifecycle._FACT_TIME_STAMP.reset(token)
    assert action == "skip" and budget.update_checks == 0


def test_live_path_unchanged_without_source_at():
    newer = _cand("x", "Miso is a short-haired tabby", NEAR, created_at=T + 300)
    action, fact, claimed, budget = _apply([newer], {"Miso is a short-haired tabby": "UPDATE"}, None)
    assert action == "supersede" and fact.existing_fact_id == "x"
    assert "stale" not in budget.summary()


def test_missing_created_at_is_not_guarded():
    cand = _cand("x", "Miso is a short-haired tabby", NEAR)
    action, *_ = _apply([cand], {"Miso is a short-haired tabby": "UPDATE"}, _iso(T))
    assert action == "supersede"


def test_within_the_slack_is_not_stale():
    cand = _cand("x", "Miso is a short-haired tabby", NEAR, created_at=T + 30)
    action, *_ = _apply([cand], {"Miso is a short-haired tabby": "UPDATE"}, _iso(T))
    assert action == "supersede"


def test_older_fact_is_still_superseded_in_a_drained_batch():
    older = _cand("x", "Miso is a short-haired tabby", NEAR, created_at=T - 3600)
    action, fact, *_ = _apply([older], {"Miso is a short-haired tabby": "UPDATE"}, _iso(T))
    assert action == "supersede" and fact.existing_fact_id == "x"


def test_mixed_pairs_older_update_newer_update_skips():
    older = _cand("old", "Miso is a tabby cat", _unit([0.95, 0.31, 0, 0]), created_at=T - 3600)
    newer = _cand("new", "Miso is a short-haired tabby", NEAR, created_at=T + 300)
    action, fact, claimed, _ = _apply(
        [older, newer], {"Miso is a tabby cat": "UPDATE", "Miso is a short-haired tabby": "UPDATE"}, _iso(T),
    )
    assert action == "skip" and not claimed


def test_mixed_pairs_older_update_newer_related_supersedes_older():
    older = _cand("old", "Miso is a tabby cat", _unit([0.95, 0.31, 0, 0]), created_at=T - 3600)
    newer = _cand("new", "Miso is a short-haired tabby", NEAR, created_at=T + 300)
    action, fact, *_ = _apply(
        [older, newer], {"Miso is a tabby cat": "UPDATE", "Miso is a short-haired tabby": "RELATED"}, _iso(T),
    )
    assert action == "supersede" and fact.existing_fact_id == "old"


def test_judge_decision_carries_pairs_and_core_accepts_extra_candidate_key():
    cands = [_cand("x", "Miso is a short-haired tabby", NEAR, created_at=T)]
    with patch.object(runner, "chat_completion", new=_Judge({"Miso is a short-haired tabby": "UPDATE"})):
        decision = run_sync(runner.judge_write_decision(CFG, CAND_TEXT, EMB, cands, runner.JudgeBudget()))
    assert decision["action"] == "supersede"
    assert decision["pairs"] == [{"fact_id": "x", "verdict": "UPDATE"}]
    assert set(decision) >= {"action", "match", "relation", "judged"}


def test_candidates_carry_created_at():
    res = RerankerResult(id="a", text="t", embedding=[0.1], created_at=T)
    (c,) = results_to_candidates([res])
    assert c["created_at"] == T
    assert "created_at" not in results_to_candidates([RerankerResult(id="b", text="t")])[0]
    led = ledger_for(object())
    led.record("f1", "text", [0.1])
    assert abs(led.candidates()[0]["created_at"] - time.time()) < 5


# ------------------------------------------------------------ stamping


class _BatchClient(LaggyClient):
    def __init__(self):
        super().__init__()
        self.batches: list[list[dict]] = []

    async def remember_batch(self, facts, source="python-client"):
        self.batches.append([dict(f) for f in facts])
        return await super().remember_batch(facts, source=source)


def _extract(state, facts, llm_config=None, **kw):
    async def fake_extract(*a, **k):
        return list(facts)

    async def passthrough(fs, *a, **k):
        return fs

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake_extract), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough), \
         patch("totalreclaw.agent.lifecycle.drop_sensitive_facts", new=lambda fs: fs):
        state.add_message("user", "Some conversation about my life and things.")
        state.add_message("assistant", "Noted.")
        return lifecycle.auto_extract(state, llm_config=llm_config, **kw)


def test_drained_fact_is_stamped_with_the_source_time():
    client = _BatchClient()
    state = _plugin_state(client)
    stored = _extract(
        state,
        [ExtractedFact(text="User likes green tea", type="claim", importance=7, action="ADD", source="user")],
        source_at="2026-12-01T03:59:00Z",
    )
    assert stored == ["User likes green tea"]
    assert client.batches[0][0]["extracted_at"] == "2026-12-01T03:59:00Z"


def test_live_fact_has_no_extracted_at():
    client = _BatchClient()
    state = _plugin_state(client)
    _extract(
        state,
        [ExtractedFact(text="User likes green tea", type="claim", importance=7, action="ADD", source="user")],
    )
    assert "extracted_at" not in client.batches[0][0]


# ----------------------------------- extractor-proposed UPDATE / DELETE


def _fact(text, action="ADD", existing=None):
    return ExtractedFact(text=text, type="claim", importance=7, action=action,
                         existing_fact_id=existing, source="user")


def _seed_ledger(client, fact_id, text, created_at):
    from totalreclaw.write_gate import record_write

    client.facts[fact_id] = {"text": text, "embedding": list(EMB), "pinned": False}
    record_write(client, fact_id, text, list(EMB), created_at=created_at)


def test_stale_extractor_update_does_not_tombstone_a_newer_fact(caplog):
    client = _BatchClient()
    state = _plugin_state(client)
    _seed_ledger(client, "x", "Miso is a short-haired tabby", T + 300)
    with caplog.at_level(logging.INFO):
        _extract(state, [_fact(CAND_TEXT, "UPDATE", "x")], source_at=_iso(T))
    assert client.forgotten == []  # the newer fact stays
    assert "stale target skipped; x is newer than the source turn (action=UPDATE)" in caplog.text
    assert "stale-skipped=1" in caplog.text


def test_stale_extractor_delete_is_dropped(caplog):
    client = _BatchClient()
    state = _plugin_state(client)
    _seed_ledger(client, "x", "Miso is a short-haired tabby", T + 300)
    with caplog.at_level(logging.INFO):
        _extract(state, [_fact("", "DELETE", "x")], source_at=_iso(T))
    assert client.forgotten == []
    assert "stale target skipped" in caplog.text


def test_extractor_update_of_an_older_fact_still_applies_on_a_drained_batch():
    client = _BatchClient()
    state = _plugin_state(client)
    _seed_ledger(client, "x", "Miso is a tabby", T - 3600)
    _extract(state, [_fact(CAND_TEXT, "UPDATE", "x")], source_at=_iso(T))
    assert client.forgotten == ["x"]


def test_live_extractor_update_is_unchanged():
    client = _BatchClient()
    state = _plugin_state(client)
    _seed_ledger(client, "x", "Miso is a short-haired tabby", T + 300)
    _extract(state, [_fact(CAND_TEXT, "UPDATE", "x")])  # no source_at
    assert client.forgotten == ["x"]


# ------------------------------------------- ledger time of drained writes

T2 = 1_700_000_000.0


def test_backlog_drain_keeps_the_newer_correction(monkeypatch):
    """Lisbon (turn T2) then Porto (turn T2+30 min) drain in order, 14 h later.
    The ledger must hold Lisbon at its turn time, so Porto is not judged to be
    older than a fact 'newer' than itself and dropped."""
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    client = _BatchClient()
    state = _plugin_state(client)
    with patch.object(runner, "chat_completion", new=_Judge({"User lives in Lisbon": "UPDATE"})):
        a = _extract(state, [_fact("User lives in Lisbon")], llm_config=CFG, source_at=_iso(T2))
        lisbon_id = next(iter(client.facts))
        from totalreclaw.write_gate import ledger_for

        assert ledger_for(client).candidates()[0]["created_at"] == T2  # the turn, not the drain
        b = _extract(state, [_fact("User moved to Porto")], llm_config=CFG, source_at=_iso(T2 + 1800))
    assert a == ["User lives in Lisbon"]
    assert b == ["User moved to Porto"]  # not dropped as stale
    assert client.forgotten == [lisbon_id]  # the old fact is superseded


def test_view_cache_keeps_created_at():
    from totalreclaw.write_gate import record_write, view_cache_for

    client = _BatchClient()
    record_write(client, "f1", "text", list(EMB), created_at=T2)
    (c,) = view_cache_for(client).candidates()
    assert c["created_at"] == T2
