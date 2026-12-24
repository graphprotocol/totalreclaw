"""One Hermes process that serves several profiles; separate vaults."""
from __future__ import annotations

import json
import os
import sys
import types

import pytest

from totalreclaw.agent import llm_client as L
from totalreclaw import user_settings
from totalreclaw.hermes import chat_gate, drain_worker, group_notes, memory_provider

#: Taken before a fixture of conftest replaces it.
SETTINGS_PATH = user_settings.settings_path


@pytest.fixture
def several(monkeypatch):
    scope = types.ModuleType("agent.secret_scope")
    scope.is_multiplex_active = lambda: True
    monkeypatch.setitem(sys.modules, "agent.secret_scope", scope)
    constants = types.ModuleType("hermes_constants")
    constants.get_hermes_home_override = lambda: None
    monkeypatch.setattr(L, "_served_another", False)
    monkeypatch.setitem(sys.modules, "hermes_constants", constants)
    return constants


def test_no_model_is_called(several, tmp_path, monkeypatch):
    (tmp_path / "config.yaml").write_text(json.dumps({"model": {"provider": "anthropic", "default": "m"}}))
    (tmp_path / ".env").write_text("ANTHROPIC_API_KEY=k-made-up\n")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assert L.detect_llm_config() is None
    assert "several profiles" in L.llm_unavailable_reason()


def test_nothing_runs_by_itself(several):
    assert chat_gate.decide().kind == chat_gate.PROFILES
    several.get_hermes_home_override = lambda: "/somewhere"
    assert not chat_gate.decide().allowed


def test_a_tool_call_needs_a_known_profile(several):
    assert chat_gate.decide(explicit=True).kind == chat_gate.PROFILES
    several.get_hermes_home_override = lambda: "/somewhere"
    assert chat_gate.decide(explicit=True).allowed


def test_a_hermes_check_that_fails_counts_as_several(several):
    sys.modules["agent.secret_scope"].is_multiplex_active = lambda: 1 / 0
    assert L.several_profiles()


def test_own_credentials_and_state_dir_separate_a_profile(tmp_path, monkeypatch):
    from totalreclaw import chat_groups, forget_guard
    from totalreclaw.credential_provider import _resolve_credentials_path

    def paths(name):
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / name))
        monkeypatch.setenv("TOTALRECLAW_CREDENTIALS_PATH", str(tmp_path / name / "credentials.json"))
        return [
            _resolve_credentials_path(), forget_guard._state_dir(),
            chat_groups._state_dir(), SETTINGS_PATH(),
        ]

    for a, b in zip(paths("a"), paths("b")):
        assert a != b


@pytest.mark.parametrize("chat,expected", [("group", "never"), ("dm", "later")])
def test_the_group_rule_is_the_same(monkeypatch, several, chat, expected):
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", "-100" if chat == "group" else "7")
    monkeypatch.setenv("HERMES_SESSION_CHAT_TYPE", chat)
    monkeypatch.setenv("HERMES_SESSION_USER_ID", "7")
    decision = chat_gate.decide(platform="telegram")
    assert not decision.allowed and decision.kind == chat_gate.PROFILES
    assert group_notes.fate(decision) == expected


def test_its_own_code(several):
    answer = json.loads(chat_gate.refusal(chat_gate.decide(explicit=True)))
    assert answer["error"] == "memory_off_several_profiles"
    assert "gateway.standalone: true" in answer["user_note"]


def test_the_drain_worker_does_not_start(several, monkeypatch):
    started = []
    monkeypatch.setattr(drain_worker._WORKER, "start", started.append)
    assert drain_worker.ensure_started(object()) is True
    assert started == []


def test_the_provider_does_not_ask_for_a_reconcile_pass(several):
    provider = memory_provider.TotalReclawMemoryProvider.__new__(
        memory_provider.TotalReclawMemoryProvider
    )
    provider._chat = {}
    assert provider._memory_allowed() is False


def test_a_missing_hermes_check_is_logged_once(monkeypatch, caplog):
    monkeypatch.setitem(sys.modules, "agent.secret_scope", types.ModuleType("agent.secret_scope"))
    monkeypatch.setattr(L, "_told_no_multiplex_check", False)
    with caplog.at_level("WARNING"):
        assert not L.several_profiles() and not L.several_profiles()
    assert len([r for r in caplog.records if "is_multiplex_active" in r.message]) == 1


def test_installed_hermes_says_when_it_serves_several(monkeypatch):
    scope = pytest.importorskip("agent.secret_scope")
    monkeypatch.setitem(sys.modules, "agent.secret_scope", scope)
    scope.set_multiplex_active(True)
    try:
        assert L.several_profiles()
    finally:
        scope.set_multiplex_active(False)


def test_a_turn_of_another_profile_counts_until_the_process_ends(monkeypatch):
    scope = types.ModuleType("agent.secret_scope")
    scope.is_multiplex_active = lambda: False
    routed = [True, False]
    scope.serves_routed_profile = lambda: routed.pop(0) if routed else False
    monkeypatch.setitem(sys.modules, "agent.secret_scope", scope)
    monkeypatch.setattr(L, "_served_another", False)
    assert L.several_profiles() and L.several_profiles()


@pytest.mark.parametrize("main,other,allowed", [
    ("", "", True),
    ("", "TOTALRECLAW_CREDENTIALS_PATH=/b\n", False),
    ("TOTALRECLAW_STATE_DIR=/a\n", "", False),
    ("TOTALRECLAW_STATE_DIR=/a\n", "TOTALRECLAW_STATE_DIR=/a\n", True),
])
def test_a_tool_call_needs_the_vault_settings_of_the_process(
    several, tmp_path, monkeypatch, main, other, allowed
):
    for name, text in (("main", main), ("work", other)):
        (tmp_path / name).mkdir()
        (tmp_path / name / ".env").write_text(text)
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "main"))
    monkeypatch.delenv("TOTALRECLAW_CREDENTIALS_PATH", raising=False)
    if main:
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", "/a")
    several.get_hermes_home_override = lambda: str(tmp_path / "work")
    assert chat_gate.decide(explicit=True).allowed is allowed


def test_the_notice_comes_once_a_day_in_a_direct_chat(several, tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.setattr(chat_gate, "_noticed_at", 0.0)
    group = chat_gate.Decision(False, chat_gate.PROFILES, "g", from_group=True)
    direct = chat_gate.Decision(False, chat_gate.PROFILES, direct=True)
    assert chat_gate.profiles_notice(group) is None
    assert "second Hermes profile" in chat_gate.profiles_notice(direct)
    monkeypatch.setattr(chat_gate, "_noticed_at", 0.0)  # a restart
    assert chat_gate.profiles_notice(direct) is None
    os.utime(tmp_path / "profiles_notice", (0, 0))
    assert chat_gate.profiles_notice(direct)


@pytest.mark.parametrize("works,woken", [(True, 1), (False, 0)])
def test_queued_work_starts_after_a_turn_that_reached_a_model(monkeypatch, works, woken):
    from totalreclaw.hermes import hooks
    from totalreclaw.hermes.state import PluginState

    state, woke = PluginState(), []
    monkeypatch.setattr(state, "is_configured", lambda: True)
    monkeypatch.setattr(state, "get_extraction_interval", lambda: 1)
    monkeypatch.setattr(hooks, "_resolve_extraction_llm_config", lambda s: None)
    monkeypatch.setattr(
        hooks, "_auto_extract", lambda chat, **k: setattr(chat, "_extraction_works", works)
    )
    monkeypatch.setattr(hooks, "_wake_drain", woke.append)
    hooks.ingest_turn(state, f"I like tea {works}", "Noted.", session_id=f"s-{works}")
    assert len(woke) == woken
