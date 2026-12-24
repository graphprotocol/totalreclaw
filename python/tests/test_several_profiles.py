"""One Hermes process that serves several profiles; separate vaults."""
from __future__ import annotations

import json
import sys
import types

import pytest

from totalreclaw.agent import llm_client as L
from totalreclaw import user_settings
from totalreclaw.hermes import chat_gate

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
