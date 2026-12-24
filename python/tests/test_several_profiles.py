"""One Hermes process that serves several profiles; separate vaults."""
from __future__ import annotations

import json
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
    assert "one Hermes process for each profile" in answer["user_note"]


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
