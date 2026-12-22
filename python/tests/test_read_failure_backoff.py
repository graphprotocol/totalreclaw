"""Relay read-failure backoff (Hermes 2.7.0rc1 QA, finding #3).

During a relay read outage (HTTP 502 / network errors) every background step
that needs reads (session-start drain, finalize extraction, auto-extraction,
the queued-store drain) spent its time budget on failing reads before it took
its deferral path. A process-level backoff (60 s doubling to 15 min, reset by
the first successful read) now sends those steps straight to deferral. 429 and
quota errors keep the read pause and never set it. User recall keeps one
attempt. Plus: the same-fact judge logs one line per cycle when its cap stops it.
"""
from __future__ import annotations

import asyncio
import logging
import os
import secrets
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from totalreclaw import read_backoff
from totalreclaw.agent import lifecycle, pending_drain
from totalreclaw.agent.same_fact_judge_runner import JudgeBudget, judge_pairs
from totalreclaw.relay import RelayClient, RelayReadError

from tests.conftest import QUEUE_VAULT, queue_file, queue_text  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    c = Clock()
    monkeypatch.setattr(read_backoff, "_clock", c)
    read_backoff.reset()
    yield c
    read_backoff.reset()


# -- the backoff itself ----------------------------------------------------------


def test_backoff_doubles_to_a_15_minute_cap_and_resets(clock):
    assert read_backoff.current() is None
    delays = []
    for _ in range(7):
        delays.append(read_backoff.record_failure("HTTP 502"))
        clock.t += delays[-1] + 1  # window over: the next failure is a probe
    assert delays == [60, 120, 240, 480, 900, 900, 900]
    read_backoff.record_failure("HTTP 502")
    read_backoff.reset()
    assert read_backoff.current() is None
    assert read_backoff.record_failure("HTTP 502") == 60


def test_failure_inside_the_window_does_not_extend_or_double(clock):
    assert read_backoff.record_failure("HTTP 502") == 60
    clock.t += 10
    assert read_backoff.record_failure("HTTP 503") is None  # e.g. a user recall
    cur = read_backoff.current()
    assert cur.delay_s == 60 and cur.label == "HTTP 502" and round(cur.remaining_s) == 50
    clock.t += 51
    assert read_backoff.current() is None  # window over: the next read probes


# -- relay: what sets and clears it ---------------------------------------------


def _relay(handler) -> RelayClient:
    rc = RelayClient(relay_url="https://relay.invalid")

    async def _get_http() -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handler), timeout=10.0)

    rc._get_http = _get_http  # type: ignore[assignment]
    return rc


def _query(rc):
    return asyncio.run(rc.query_subgraph("{ x }", {}))


@pytest.mark.parametrize("status", [500, 502, 503, 504])
def test_5xx_read_sets_the_backoff(status):
    rc = _relay(lambda req: httpx.Response(status, text="bad gateway"))
    with pytest.raises(RelayReadError):
        _query(rc)
    cur = read_backoff.current()
    assert cur is not None and cur.label == f"HTTP {status}" and cur.delay_s == 60
    assert rc.read_block() is None  # not the read pause


def test_network_error_sets_the_backoff():
    def boom(req):
        raise httpx.ConnectError("connection refused", request=req)

    with pytest.raises(httpx.ConnectError):
        _query(_relay(boom))
    cur = read_backoff.current()
    assert cur is not None and cur.label == "ConnectError"


@pytest.mark.parametrize("resp", [
    httpx.Response(429, json={"error": "rate_limited"}),
    httpx.Response(403, json={"error_code": "read_quota_exceeded"}),
    httpx.Response(400, json={"error": "bad query"}),
    httpx.Response(401, json={"error": "unauthorized"}),
])
def test_429_quota_and_client_errors_do_not_set_it(resp):
    with pytest.raises(RelayReadError):
        _query(_relay(lambda req: resp))
    assert read_backoff.current() is None


def test_first_successful_read_resets_it():
    read_backoff.record_failure("HTTP 502")
    assert read_backoff.current() is not None
    assert _query(_relay(lambda req: httpx.Response(200, json={"data": {}}))) == {"data": {}}
    assert read_backoff.current() is None
    assert read_backoff.record_failure("HTTP 502") == 60


def test_user_recall_still_makes_one_attempt_during_the_backoff():
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(502, text="bad gateway")

    rc = _relay(handler)
    with pytest.raises(RelayReadError):
        _query(rc)
    with pytest.raises(RelayReadError):
        _query(rc)  # the relay layer never short-circuits on the backoff
    assert len(calls) == 2


# -- background steps defer at once ---------------------------------------------


def test_auto_extract_defers_at_once_and_logs_one_line(caplog):
    from tests.test_defer_extraction_reads_paused import _Env

    env = _Env()
    env.turn()
    read_backoff.record_failure("HTTP 502")
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        assert env.run() == []
    assert env.llm_calls == []
    env.client.recall.assert_not_called()
    env.client.fetch_recent_facts.assert_not_called()
    env.client.remember_batch.assert_not_called()
    assert env.state.has_unprocessed_messages()  # kept for the next cycle
    lines = [r.getMessage() for r in caplog.records if "relay reads failing" in r.getMessage()]
    assert lines == ["relay reads failing (HTTP 502); deferring extraction, backoff 60s, 2 message(s) kept in the session buffer"]
    from tests.test_defer_extraction_reads_paused import USER4

    assert USER4 not in caplog.text


def test_auto_extract_catches_up_after_the_backoff_ends(clock):
    from tests.test_defer_extraction_reads_paused import _Env

    env = _Env()
    env.turn()
    read_backoff.record_failure("HTTP 502")
    env.run()
    assert env.llm_calls == []
    clock.t += 61
    env.run()
    assert len(env.llm_calls) == 1


def test_queueing_policy_persists_the_buffer_instead_of_reading(tmp_path, monkeypatch, caplog):
    """finalize / idle roll / drain use the queue policy: the buffer is queued."""
    from tests.test_defer_extraction_reads_paused import _Env
    from totalreclaw.hermes import hooks

    p = tmp_path / "pending.jsonl"
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: p)
    env = _Env()
    env.turn()
    read_backoff.record_failure("HTTP 502")
    with patch.object(hooks, "_get_hermes_llm_config", return_value=object()), \
         caplog.at_level(logging.INFO, logger="totalreclaw"):
        hooks._auto_extract_queueing(env.state, mode="full", llm_config=object())
    env.client.recall.assert_not_called()
    assert queue_file(p).exists() and "relay reads failing (HTTP 502)" in caplog.text


class _Q:
    def __init__(self):
        from totalreclaw.agent.pending_store import PendingStoreQueue

        self.queue = PendingStoreQueue.for_owner("0xabc", secrets.token_bytes(32))
        self.queue.add([{"text": "a queued fact"}], reason="write_quota")
        self.pending_store = self.queue
        self.fetch_recent_facts = AsyncMock(return_value=[])
        self.remember_batch = AsyncMock(return_value=["f1"])


def test_queued_store_drain_waits_for_the_backoff(tmp_path, monkeypatch, caplog, clock):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    client = _Q()
    state = MagicMock()
    read_backoff.record_failure("HTTP 502")
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        assert lifecycle.drain_pending_stores(state, client) == 0
    client.fetch_recent_facts.assert_not_called()
    client.remember_batch.assert_not_called()
    assert client.queue.count() == 1  # stays queued
    assert "relay reads failing (HTTP 502); deferring queued-store drain, backoff 60s, 1 fact(s) queued" in caplog.text
    assert "a queued fact" not in caplog.text
    clock.t += 61
    with patch("totalreclaw.embedding.get_embedding", return_value=None):
        assert lifecycle.drain_pending_stores(state, client) == 1


def test_session_start_drain_leaves_batches_queued(tmp_path, monkeypatch, caplog):
    from totalreclaw.hermes import hooks
    from totalreclaw.hermes.state import PluginState

    owner = "0xabc0000000000000000000000000000000000001"
    p = tmp_path / "pending.jsonl"
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: p)
    for i in range(3):
        pending_drain.enqueue_messages(owner, [{"role": "user", "content": f"m{i}"}], vault=QUEUE_VAULT)
    with patch.dict(os.environ, {}, clear=True):
        with patch.object(Path, "exists", return_value=False):
            state = PluginState()
    state._client = MagicMock()
    state.start_session(external_id="s1")
    read_backoff.record_failure("HTTP 502")
    with patch.object(hooks, "_owner_addresses", return_value=[owner]), \
         patch.object(hooks, "_maybe_reconfigure_from_disk"), \
         patch.object(hooks, "_eager_account_register"), \
         patch.object(state, "is_configured", return_value=True), \
         patch.object(hooks, "_drain_into_state") as drain, \
         caplog.at_level(logging.INFO, logger="totalreclaw"):
        try:
            hooks.on_session_start(state, session_id="s1")
        except Exception:
            pass  # later start-up steps are not under test
    drain.assert_not_called()
    assert pending_drain.count_pending([owner], vault=QUEUE_VAULT) == 3
    assert "relay reads failing (HTTP 502); deferring session-start drain, backoff 60s, 3 batch(es) queued" in caplog.text


def test_finalize_defers_the_conversation_at_once(tmp_path, monkeypatch, caplog):
    from totalreclaw.hermes import hooks
    from tests.test_finalize_budget import OWNER, _state

    p = tmp_path / "pending.jsonl"
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: p)
    monkeypatch.setattr(hooks, "_stage_seconds", {"extract": 0.5, "crystal": 0.5})  # plenty of budget
    read_backoff.record_failure("HTTP 502")
    st = _state()
    extract, debrief = MagicMock(return_value=["f"]), MagicMock(return_value=[])
    with patch.object(hooks, "_owner_address", return_value=OWNER), \
         patch.object(hooks, "_get_hermes_llm_config", return_value=None), \
         patch.object(hooks, "_auto_extract", extract), \
         patch.object(hooks, "_session_debrief", debrief), \
         caplog.at_level(logging.INFO, logger="totalreclaw"):
        hooks.on_session_finalize(st, session_id="s1", reason="cli_close")
    extract.assert_not_called()
    debrief.assert_not_called()
    (batch,) = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    assert len(batch["messages"]) == 10 and batch["crystal"] is True
    assert "relay reads failing (HTTP 502); deferring extraction" in caplog.text
    assert "budget left to extract" not in caplog.text


# -- same-fact judge cap line ----------------------------------------------------


@pytest.fixture
def judge_stub(monkeypatch):
    async def fake_one(llm_config, existing, candidate, timeout, gate):
        return "SAME"

    monkeypatch.setattr("totalreclaw.agent.same_fact_judge_runner._judge_one", fake_one)


PAIRS = [(f"existing secret {i}", f"candidate secret {i}") for i in range(5)]


def test_call_cap_logs_one_line_per_cycle_without_text(judge_stub, caplog):
    budget = JudgeBudget(max_calls=3)
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        v = asyncio.run(judge_pairs(object(), PAIRS, budget))
        asyncio.run(judge_pairs(object(), PAIRS, budget))  # same cycle: no second line
    assert v == ["SAME"] * 3 + [None] * 2
    lines = [r.getMessage() for r in caplog.records if "same-fact judge: cycle cap reached" in r.getMessage()]
    assert len(lines) == 1
    assert "reason=calls" in lines[0] and "calls=3/3" in lines[0] and "judged=3" in lines[0]
    assert "secret" not in caplog.text


def test_deadline_cap_logs_reason_deadline(judge_stub, caplog):
    t = [0.0]
    budget = JudgeBudget(cycle_budget_s=20.0, clock=lambda: t[0])
    budget.reserve()  # starts the clock
    t[0] = 19.8  # under the 0.5 s minimum left
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        asyncio.run(judge_pairs(object(), PAIRS[:2], budget))
    assert "reason=deadline" in caplog.text


def test_no_cap_line_when_everything_fits(judge_stub, caplog):
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        asyncio.run(judge_pairs(object(), PAIRS[:3], JudgeBudget()))
    assert "cycle cap reached" not in caplog.text


# -- review round: probe, 2xx without data, recovery notice, edge cases -------------


def test_200_with_errors_and_no_data_neither_clears_nor_sets_it():
    read_backoff.record_failure("HTTP 502")
    rc = _relay(lambda req: httpx.Response(200, json={"errors": [{"message": "x"}]}))
    assert _query(rc) == {"errors": [{"message": "x"}]}
    assert read_backoff.current() is not None  # not cleared
    read_backoff.reset()
    _query(rc)
    assert read_backoff.current() is None  # and not set


def test_200_with_data_clears_it():
    read_backoff.record_failure("HTTP 502")
    _query(_relay(lambda req: httpx.Response(200, json={"data": {"facts": []}})))
    assert read_backoff.current() is None


def test_probe_that_fails_defers_instead_of_extracting_blind(clock, caplog):
    """The window expired, the cycle's own read fails and re-arms it: no extraction."""
    from tests.test_defer_extraction_reads_paused import _Env

    env = _Env()
    env.turn()
    read_backoff.record_failure("HTTP 502")
    clock.t += 61  # expired: this cycle probes

    async def failing(*a, **k):
        read_backoff.record_failure("HTTP 502")
        raise RelayReadError(httpx.Response(502, request=httpx.Request("POST", "https://r.invalid")))

    env.client.recall = AsyncMock(side_effect=failing)
    env.client.fetch_recent_facts = AsyncMock(side_effect=failing)
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        assert env.run() == []
    assert env.llm_calls == []  # no extraction on an empty vault view
    assert env.state.has_unprocessed_messages()
    assert "deferring extraction, backoff 120s, 2 message(s) kept in the session buffer" in caplog.text


def test_queued_drain_keeps_entries_when_its_fetch_fails(tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    client = _Q()

    async def failing(limit=50):
        read_backoff.record_failure("HTTP 502")
        return []

    client.fetch_recent_facts = failing
    with patch("totalreclaw.embedding.get_embedding", return_value=None):
        assert lifecycle.drain_pending_stores(MagicMock(), client) == 0
    client.remember_batch.assert_not_called()
    assert client.queue.count() == 1
    (entry,) = client.queue.take(5)
    assert entry["attempts"] == 0


def test_deferred_drain_does_not_announce_recovery_or_reset_the_latch():
    client = _Q()
    state = MagicMock()
    state.write_quota_announced = True
    read_backoff.record_failure("HTTP 502")
    lifecycle._after_successful_write(state, client)
    state.push_quota_notice.assert_not_called()
    state.reset_write_quota_announcement.assert_not_called()


def test_recovery_notice_still_sent_when_the_queue_is_empty():
    client = _Q()
    client.queue.finish(client.queue.take(10))  # nothing queued
    state = MagicMock()
    state.write_quota_announced = True
    read_backoff.record_failure("HTTP 502")
    lifecycle._after_successful_write(state, client)
    state.push_quota_notice.assert_called_once()
    state.reset_write_quota_announcement.assert_called_once()


def test_empty_queue_drain_logs_nothing_while_backing_off(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    client = _Q()
    client.queue.finish(client.queue.take(10))
    read_backoff.record_failure("HTTP 502")
    with caplog.at_level(logging.INFO, logger="totalreclaw"):
        assert lifecycle.drain_pending_stores(MagicMock(), client) == 0
    assert "relay reads failing" not in caplog.text


def test_exponent_is_clamped(clock):
    for _ in range(80):
        d = read_backoff.record_failure("HTTP 502")
        clock.t += 1000
    assert d == 900
