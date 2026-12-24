"""A queued chat is worked on only under the Hermes home it came from."""
from __future__ import annotations

import pytest

from totalreclaw.agent import pending_drain as P

TURNS = [{"role": "user", "content": "hello"}]


@pytest.fixture(autouse=True)
def _empty(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("HERMES_HOME", raising=False)
    P.clear_memory_queue()
    yield
    P.clear_memory_queue()


def test_only_the_own_home_takes_a_batch(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "work"))
    P.enqueue_messages("0xabc", TURNS)

    monkeypatch.delenv("HERMES_HOME")
    assert not P.has_pending("0xabc")
    assert P.claim_pending("0xabc") == []

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "work"))
    assert [b["messages"] for b in P.claim_pending("0xabc")] == [TURNS]


def test_a_batch_without_a_home_belongs_to_the_default_one(tmp_path, monkeypatch):
    P._MEMORY.append({"owner": "0xabc", "queued_at": "2026-01-01T00:00:00Z", "messages": TURNS})

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "work"))
    assert not P.has_pending("0xabc")

    monkeypatch.delenv("HERMES_HOME")
    assert P.has_pending("0xabc")
