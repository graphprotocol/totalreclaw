"""Curated-target guard (internal#847, Hermes 2.7.0rc4 H11).

A fact the user just curated (retype / set_scope / pin / unpin / remember with
``replaces``) must survive the next auto-extraction cycle: the judge reads the
user's own request as an UPDATE of it. No LLM and no relay: scripted judge,
in-memory vault.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from totalreclaw import curated_ledger
from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.agent.loop_runner import run_sync

from tests.test_same_fact_judge_p1 import CFG, FakeJudge, _plugin_state
from tests.test_auto_supersede_guards_rc3 import (
    MOVED, PLAIN, PinClient, _extract, _fact, _summary, fake_embedding,
)

ISO = "%Y-%m-%dT%H:%M:%SZ"


class CuratingClient(PinClient):
    """Vault whose retype / set_scope / pin / unpin write a replacement fact."""

    async def _rewrite(self, fact_id):
        old = self.facts.pop(fact_id)
        new = self._new_id()
        self.facts[new] = dict(old)
        self.indexed.add(new)
        return new

    async def retype(self, fact_id, new_type, profile=None):
        return {"success": True, "fact_id": fact_id, "new_fact_id": await self._rewrite(fact_id),
                "previous_type": "claim", "new_type": new_type}

    async def set_scope(self, fact_id, new_scope, profile=None):
        return {"success": True, "fact_id": fact_id, "new_fact_id": await self._rewrite(fact_id),
                "previous_scope": "unspecified", "new_scope": new_scope}

    async def pin_fact(self, fact_id, profile=None):
        new = await self._rewrite(fact_id)
        self.facts[new]["pinned"] = True
        return {"fact_id": fact_id, "new_fact_id": new, "previous_status": "active", "new_status": "pinned"}

    async def unpin_fact(self, fact_id, profile=None):
        new = await self._rewrite(fact_id)
        self.facts[new]["pinned"] = False
        return {"success": True, "fact_id": fact_id, "new_fact_id": new,
                "previous_status": "pinned", "new_status": "active"}

    async def get_fact_state(self, fact_id):
        f = self.facts.get(fact_id)
        return {"active": f is not None, "pinned": bool(f and f["pinned"])}

    async def ensure_keyed_fact(self, fact_id):
        # The real client refuses a fact that is not confirmed index scheme 1
        # before a pinned change may ask for confirmation (internal#573).
        # This vault holds keyed facts only, so the check passes.
        return None


@pytest.fixture(autouse=True)
def _env(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / "state"))
    with patch("totalreclaw.embedding.get_embedding", side_effect=fake_embedding):
        yield


@pytest.fixture
def judge():
    j = FakeJudge()
    with patch.object(runner, "chat_completion", new=j):
        yield j


def _tool(name, state, args):
    from totalreclaw.hermes import tools

    return json.loads(run_sync(getattr(tools, name)(args, state)))


def _ledger_file():
    return Path(os.environ["TOTALRECLAW_STATE_DIR"]) / "curated-facts.json"


def _assert_protected(client, new_id, judge, caplog):
    judge.script = {(PLAIN, MOVED): "UPDATE"}
    state = _plugin_state(client)
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact(MOVED)])
    assert judge.calls == [(PLAIN, MOVED)]
    assert stored == [MOVED]
    assert client.forgotten == []
    assert new_id in client.facts
    assert "reason=user_curated" in caplog.text
    assert "protected=1" in _summary(caplog)


# ----------------------------------------------------------- 1 and 2: end to end


def test_h11_retype_then_judged_update_does_not_supersede(judge, caplog):
    client = CuratingClient()
    old = client.seed(PLAIN)
    out = _tool("retype", _plugin_state(client), {"fact_id": old, "new_type": "preference"})
    assert out["retyped"] is True
    _assert_protected(client, out["new_fact_id"], judge, caplog)
    assert json.loads(_ledger_file().read_text())["entries"][out["new_fact_id"]]["via"] == "retype"


def test_set_scope_then_judged_update_does_not_supersede(judge, caplog):
    client = CuratingClient()
    old = client.seed(PLAIN)
    out = _tool("set_scope", _plugin_state(client), {"fact_id": old, "new_scope": "health"})
    assert out["scope_set"] is True
    _assert_protected(client, out["new_fact_id"], judge, caplog)


def test_pin_then_unpin_then_judged_update_does_not_supersede(judge, caplog):
    client = CuratingClient()
    old = client.seed(PLAIN)
    state = _plugin_state(client)
    pinned = _tool("pin", state, {"fact_id": old})
    assert pinned["pinned"] is True
    from totalreclaw.pii import note_turn_completed
    from totalreclaw.pin_confirm import pinned_change_notice  # noqa: F401

    unpinned_args = {"fact_id": pinned["new_fact_id"]}
    out = _tool("unpin", state, unpinned_args)
    if out.get("confirmation_required"):  # unpinning a pinned fact needs the user's yes
        note_turn_completed()
        out = _tool("unpin", state, {**unpinned_args, "confirm_token": out["confirm_token"]})
    assert out["unpinned"] is True
    entries = json.loads(_ledger_file().read_text())["entries"]
    assert entries[out["new_fact_id"]]["via"] == "unpin"
    assert entries[pinned["new_fact_id"]]["via"] == "pin"
    _assert_protected(client, out["new_fact_id"], judge, caplog)


def test_remember_with_replaces_is_protected(judge, caplog):
    client = CuratingClient()
    old = client.seed("User lives in Madrid")
    out = _tool("remember", _plugin_state(client), {"text": PLAIN, "replaces": old, "force": True})
    assert out["stored"] is True
    new_id = [fid for fid, f in client.facts.items() if f["text"] == PLAIN][0]
    assert json.loads(_ledger_file().read_text())["entries"][new_id]["via"] == "replaces"
    judge.script = {(PLAIN, MOVED): "UPDATE"}
    client.forgotten.clear()
    with caplog.at_level(logging.INFO):
        stored = _extract(_plugin_state(client), [_fact(MOVED)])
    assert stored == [MOVED] and client.forgotten == [] and new_id in client.facts
    assert "reason=user_curated" in caplog.text
    assert "protected=1" in _summary(caplog)


def test_recording_failure_never_changes_the_tool_result(judge):
    client = CuratingClient()
    old = client.seed(PLAIN)
    with patch.object(curated_ledger, "record", side_effect=RuntimeError("disk")):
        out = _tool("retype", _plugin_state(client), {"fact_id": old, "new_type": "preference"})
    assert out["retyped"] is True


# ----------------------------------------------------------- 3: plain remember


def test_plain_explicit_remember_is_not_protected(judge):
    client = CuratingClient()
    out = _tool("remember", _plugin_state(client), {"text": PLAIN})
    assert out["stored"] is True
    assert not _ledger_file().exists()
    judge.script = {(PLAIN, MOVED): "UPDATE"}
    assert _extract(_plugin_state(client), [_fact(MOVED)]) == [MOVED]
    assert client.forgotten == [out["fact_id"]]


# ----------------------------------------------------------------- 4: the window


def _reason(source_at=None, target="t1"):
    return lifecycle._protected_target_reason(_fact(MOVED), target, PLAIN, "UPDATE", source_at=source_at)


def test_window_live_cycle_after_two_hours_is_not_protected():
    curated_ledger.record("t1", "retype", now=time.time() - 3 * 3600)
    assert _reason() is None


def test_window_within_two_hours_is_protected():
    curated_ledger.record("t1", "retype", now=time.time() - 3600)
    assert _reason() == "user_curated"


def test_window_drained_turn_before_the_curation_is_protected():
    now = time.time()
    curated_ledger.record("t1", "retype", now=now - 3 * 3600)
    assert _reason(time.strftime(ISO, time.gmtime(now - 4 * 3600))) == "user_curated"


def test_window_drained_turn_after_the_curation_is_not_protected():
    now = time.time()
    curated_ledger.record("t1", "retype", now=now - 3 * 3600)
    after = now - 3 * 3600 + lifecycle.STALE_SLACK_SECONDS + 120
    assert _reason(time.strftime(ISO, time.gmtime(after))) is None


def test_unknown_target_is_not_protected():
    curated_ledger.record("t1", "retype")
    assert _reason(target="other") is None


# ------------------------------------------------------------- 5: fail closed


def test_corrupt_ledger_fails_closed_with_one_warning(caplog):
    path = _ledger_file()
    path.parent.mkdir(parents=True)
    path.write_text("{not json")
    with caplog.at_level(logging.DEBUG):
        assert _reason() == "user_curated"
        assert _reason() == "user_curated"
        assert _reason() == "user_curated"
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING and "curated ledger" in r.getMessage()]
    assert len(warnings) == 1
    assert "not json" not in caplog.text
    with pytest.raises(curated_ledger.CuratedLedgerError):
        curated_ledger.curated_at("t1")


def test_missing_ledger_is_none():
    assert curated_ledger.curated_at("t1") is None


def test_record_replaces_a_corrupt_file():
    path = _ledger_file()
    path.parent.mkdir(parents=True)
    path.write_text("garbage")
    curated_ledger.record("t1", "pin")
    assert curated_ledger.curated_at("t1") is not None


# ------------------------------------------- 6: extractor UPDATE / DELETE demoted


def test_extractor_update_on_curated_target_becomes_add(caplog):
    client = CuratingClient()
    old = client.seed(PLAIN)
    curated_ledger.record(old, "retype")
    with caplog.at_level(logging.INFO):
        stored = _extract(_plugin_state(client), [_fact(MOVED, "UPDATE", old)])
    assert stored == [MOVED] and client.forgotten == [] and old in client.facts
    assert "UPDATE of %s not applied (reason=user_curated)" % old in caplog.text
    assert "protected=1" in _summary(caplog)


def test_extractor_delete_on_curated_target_is_noop():
    client = CuratingClient()
    old = client.seed(PLAIN)
    curated_ledger.record(old, "retype")
    assert _extract(_plugin_state(client), [_fact("", "DELETE", old)]) == []
    assert client.forgotten == [] and old in client.facts


def _drained_extract(state, facts, source_at):
    async def fake_extract(*a, **kw):
        return list(facts)

    async def passthrough(fs, *a, **kw):
        return fs

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake_extract), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough):
        state.add_message("user", "Some conversation about my life and things.")
        state.add_message("assistant", "Noted.")
        return lifecycle.auto_extract(state, llm_config=CFG, source_at=source_at)


def test_drained_cycle_passes_source_at_to_the_demotion():
    client = CuratingClient()
    old = client.seed(PLAIN)
    now = time.time()
    curated_ledger.record(old, "retype", now=now - 3 * 3600)
    early = time.strftime(ISO, time.gmtime(now - 4 * 3600))
    assert _drained_extract(_plugin_state(client), [_fact(MOVED, "UPDATE", old)], early) == [MOVED]
    assert client.forgotten == [] and old in client.facts


# ---------------------------------------------------- 7: queued-UPDATE drain


def test_tombstone_replaced_fact_refuses_a_curated_target(caplog):
    client = CuratingClient()
    old = client.seed(PLAIN)
    curated_ledger.record(old, "set_scope")
    with caplog.at_level(logging.INFO):
        assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user") is False
    assert client.forgotten == []
    assert "reason=user_curated" in caplog.text


def test_tombstone_replaced_fact_uses_the_queued_time():
    client = CuratingClient()
    old = client.seed(PLAIN)
    now = time.time()
    curated_ledger.record(old, "set_scope", now=now - 3 * 3600)
    early = time.strftime(ISO, time.gmtime(now - 4 * 3600))
    assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user", source_at=early) is False
    assert client.forgotten == []
    assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user") is True
    assert client.forgotten == [old]


# ------------------------------------------------------------------ 8: the file


def test_ledger_file_mode_and_content():
    curated_ledger.record("fact-abc", "retype", now=1000.0)
    path = _ledger_file()
    assert (path.stat().st_mode & 0o777) == 0o600
    assert json.loads(path.read_text()) == {"v": 1, "entries": {"fact-abc": {"at": 1000.0, "via": "retype"}}}
    assert [p.name for p in path.parent.iterdir() if p.name.endswith(".tmp")] == []


def test_tool_path_stores_ids_never_text():
    client = CuratingClient()
    old = client.seed(PLAIN)
    _tool("retype", _plugin_state(client), {"fact_id": old, "new_type": "preference"})
    assert "Lisbon" not in _ledger_file().read_text()


def test_prune_at_ttl():
    now = 10_000_000.0
    curated_ledger.record("old", "pin", now=now - curated_ledger.CURATED_TTL_SECONDS - 5)
    curated_ledger.record("fresh", "pin", now=now - 10)
    curated_ledger.record("newest", "pin", now=now)
    assert set(json.loads(_ledger_file().read_text())["entries"]) == {"fresh", "newest"}


def test_cap_drops_the_oldest():
    base = time.time() - 3600
    for i in range(curated_ledger.CURATED_MAX_ENTRIES + 5):
        curated_ledger.record(f"f{i}", "pin", now=base + i)
    entries = json.loads(_ledger_file().read_text())["entries"]
    assert len(entries) == curated_ledger.CURATED_MAX_ENTRIES
    assert "f0" not in entries and f"f{curated_ledger.CURATED_MAX_ENTRIES + 4}" in entries


def test_two_processes_recording_at_once_both_persist(tmp_path):
    code = (
        "import sys\n"
        "from totalreclaw import curated_ledger\n"
        "tag = sys.argv[1]\n"
        "for i in range(30):\n"
        "    curated_ledger.record(f'{tag}-{i}', 'pin')\n"
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)}
    procs = [subprocess.Popen([sys.executable, "-c", code, tag], env=env) for tag in ("a", "b")]
    assert [p.wait(timeout=120) for p in procs] == [0, 0]
    entries = json.loads(_ledger_file().read_text())["entries"]
    assert {f"{t}-{i}" for t in "ab" for i in range(30)} <= set(entries)


# ------------------------------------------- unreadable / malformed ledger files


def _write_raw(data: bytes):
    path = _ledger_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def test_invalid_utf8_fails_closed_with_one_warning_and_heals(caplog):
    _write_raw(b'{"v":1,\xff\xfe}')
    with pytest.raises(curated_ledger.CuratedLedgerError):
        curated_ledger.curated_at("t1")
    with caplog.at_level(logging.DEBUG):
        assert _reason() == "user_curated"
        assert _reason() == "user_curated"
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING and "curated ledger" in r.getMessage()]
    assert len(warnings) == 1  # the first raise above already warned: none new after it
    curated_ledger.record("t2", "pin")
    assert curated_ledger.curated_at("t2") is not None
    assert json.loads(_ledger_file().read_text())["v"] == 1


@pytest.mark.parametrize("body", [
    b"[]", b'"x"', b"null", b'{"v":1,"entries":[]}', b'{"v":1,"entries":"x"}', b"[" * 100000,
])
def test_wrong_shape_is_corrupt_and_heals(body):
    _write_raw(body)
    with pytest.raises(curated_ledger.CuratedLedgerError):
        curated_ledger.curated_at("t1")
    curated_ledger.record("t2", "pin")
    assert curated_ledger.curated_at("t2") is not None


@pytest.mark.parametrize("entry", ['"x"', "[]", '{"at":"yesterday"}', '{"at":true}', '{"at":NaN}', "{}",
    '{"at":%s}' % ("9" * 400), '{"at":1e999}', '{"at":-1e999}',
])
def test_bad_entries_are_skipped_safely(entry):
    _write_raw(('{"v":1,"entries":{"bad":%s,"ok":{"at":%s,"via":"pin"}}}' % (entry, time.time())).encode())
    assert curated_ledger.curated_at("bad") is None
    assert curated_ledger.curated_at("ok") is not None
    curated_ledger.record("t2", "pin")
    assert curated_ledger.curated_at("t2") is not None


def test_unwritable_state_dir_warns_once(tmp_path, monkeypatch, caplog):
    blocker = tmp_path / "file"
    blocker.write_text("x")
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(blocker / "sub"))
    with caplog.at_level(logging.DEBUG):
        curated_ledger.record("fact-secret-id", "pin")
        curated_ledger.record("fact-secret-id", "pin")
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING and "curated ledger" in r.getMessage()]
    assert len(warnings) == 1
    assert "fact-secret-id" not in warnings[0].getMessage()
    assert str(blocker) not in warnings[0].getMessage()
