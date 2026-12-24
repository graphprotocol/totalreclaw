"""A queued chat is worked on only under the Hermes home it came from."""
from __future__ import annotations

import json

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


def test_batches_of_another_home_are_counted_and_told_once(tmp_path, monkeypatch):
    monkeypatch.setattr(P, "_told_other_homes", False)
    gone = str(tmp_path / "removed")
    P._MEMORY.append({"owner": "0xabc", "home": gone, "messages": TURNS})
    assert P.other_homes("0xabc") == {gone: 1}
    notice = P.take_other_homes_notice("0xabc")
    assert f"{gone} (removed)" in notice
    assert P.take_other_homes_notice("0xabc") is None


def test_an_old_plaintext_batch_belongs_to_the_default_home(tmp_path, monkeypatch):
    vault = P.LocalVault(eoa="0x" + "1" * 40, key=b"k" * 32)
    pending = tmp_path / "queue.jsonl"
    old = {"owner": vault.eoa, "queued_at": "2026-01-01T00:00:00Z", "messages": TURNS}
    pending.write_text(json.dumps(old) + "\n")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "work"))
    assert not P.has_pending(vault.eoa, path=pending, vault=vault)
    monkeypatch.delenv("HERMES_HOME")
    assert P.has_pending(vault.eoa, path=pending, vault=vault)
