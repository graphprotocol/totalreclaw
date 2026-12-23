"""#926: pairing and setup decide by the credentials file, not by is_configured().

A file that holds a phrase, a key bundle or a keychain marker is an account,
loaded or not: pairing replaces it only in replace mode, and every replacement
keeps a copy. Public test phrase only.
"""
from __future__ import annotations

import asyncio
import io
import json
import os
import stat
from pathlib import Path

import pytest

from totalreclaw import credential_provider
from totalreclaw import credentials_wrap as cw
from totalreclaw.agent.state import AgentState
from totalreclaw.hermes import pair_tool, pair_tool_completion, tools
from totalreclaw.hermes import cli as hermes_cli
from totalreclaw.hermes.state import PluginState

PHRASE = "abandon " * 11 + "about"
OTHER = "legal winner thank year wave sausage worth useful legal winner thank yellow"
REFUSED = " ".join(["abandon"] * 12)

# What a file can hold. None of the first two can be loaded on this host.
ACCOUNTS = {
    "marker": {"mnemonic": cw.MARKER_PREFIX + "0x" + "0" * 40},
    "legacy_marker": {"recovery_phrase": cw.MARKER_PREFIX + "0x" + "0" * 40},
    "refused": {"mnemonic": REFUSED},
    "phrase": {"mnemonic": PHRASE},
    "other_version": {"version": 2, "schema": "derived-bundle-v1"},
}


@pytest.fixture
def creds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "home"
    (home / ".totalreclaw").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv(cw.ENV_NO_KEYCHAIN, "1")
    for name in (
        "TOTALRECLAW_CREDENTIALS_PATH", "TOTALRECLAW_RECOVERY_PHRASE",
        "TOTALRECLAW_CREDENTIALS_PROVIDER", "TOTALRECLAW_PAIR_MODE",
    ):
        monkeypatch.delenv(name, raising=False)
    return home / ".totalreclaw" / "credentials.json"


@pytest.fixture
def sessions(monkeypatch: pytest.MonkeyPatch) -> list:
    started: list = []

    async def fake_relay(state, mode, *, replace=False):
        started.append(replace)
        return "https://pair.example/x", "123456", "2030-01-01T00:00:00Z"

    monkeypatch.setattr(pair_tool, "_pair_relay", fake_relay)
    return started


def _unloaded_state() -> PluginState:
    """A process that started before the file was there."""
    state = PluginState()
    assert not state.is_configured()
    return state


def _write(path: Path, content: dict) -> str:
    text = json.dumps(content)
    path.write_text(text)
    return text


def _copies(path: Path) -> list:
    return [p.read_text() for p in path.parent.glob("credentials.json.replaced-*")]


@pytest.mark.parametrize("name", ACCOUNTS)
async def test_pairing_over_stored_credentials_needs_replace(name, creds, sessions):
    state = _unloaded_state()
    text = _write(creds, ACCOUNTS[name])

    answer = json.loads(await pair_tool.pair({}, state))
    assert answer["already_configured"] is True
    assert "replace=true" in answer["message"]
    assert sessions == []

    await pair_tool.pair({"replace": True}, state)
    assert sessions == [True]
    assert creds.read_text() == text


async def test_pairing_with_nothing_stored_is_a_normal_session(creds, sessions):
    _write(creds, {"server_url": "https://relay.example"})
    await pair_tool.pair({}, _unloaded_state())
    assert sessions == [False]


async def test_local_pairing_refuses_over_stored_credentials(creds, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_PAIR_MODE", "local")
    state = _unloaded_state()
    text = _write(creds, ACCOUNTS["marker"])
    answer = json.loads(await pair_tool.pair({"replace": True}, state))
    assert "not available in local pair mode" in answer["error"]
    assert creds.read_text() == text


@pytest.mark.parametrize("name", ["marker", "refused", "phrase"])
def test_a_completed_pairing_keeps_a_copy_without_the_replace_flag(name, creds):
    state = _unloaded_state()
    text = _write(creds, ACCOUNTS[name])
    result = pair_tool_completion.complete_pairing(OTHER, object(), state)
    assert result.state == "active", result.error
    assert _copies(creds) == [text]


def test_a_first_pairing_makes_no_copy(creds):
    result = pair_tool_completion.complete_pairing(OTHER, object(), _unloaded_state())
    assert result.state == "active", result.error
    assert _copies(creds) == []


def test_a_completed_pairing_writes_nothing_if_no_copy_can_be_made(creds, monkeypatch):
    state = _unloaded_state()
    text = _write(creds, ACCOUNTS["refused"])

    def fail(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(credential_provider, "copy_file_aside", fail)
    result = pair_tool_completion.complete_pairing(OTHER, object(), state)
    assert result.state == "error"
    assert creds.read_text() == text


@pytest.mark.parametrize("command", ["restore", "generate"])
def test_setup_keeps_a_copy_before_it_replaces(command, creds, monkeypatch):
    monkeypatch.setattr(hermes_cli, "_try_eager_resolve_scope_address", lambda *a: None)
    text = _write(creds, ACCOUNTS["refused"])
    out = _run(command, creds)
    assert json.loads(creds.read_text())["mnemonic"] != REFUSED
    assert _copies(creds) == [text]
    assert stat.S_IMODE(next(creds.parent.glob("*.replaced-*")).stat().st_mode) == 0o600
    assert "A copy" in out and "abandon abandon" not in out


def test_setup_with_no_file_makes_no_copy(creds, monkeypatch):
    monkeypatch.setattr(hermes_cli, "_try_eager_resolve_scope_address", lambda *a: None)
    _run("restore", creds)
    assert _copies(creds) == []


def test_setup_writes_nothing_if_no_copy_can_be_made(creds, monkeypatch):
    text = _write(creds, ACCOUNTS["refused"])

    def fail(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(credential_provider, "copy_file_aside", fail)
    with pytest.raises(OSError):
        hermes_cli._write_credentials(creds, OTHER)
    assert creds.read_text() == text


def _run(command: str, path: Path) -> str:
    out = io.StringIO()
    channel = hermes_cli._IO(stdin=io.StringIO(OTHER + "\n\n"), stdout=out, stderr=out)
    run = hermes_cli._run_restore if command == "restore" else hermes_cli._run_generate
    assert run(channel, path) == 0
    return out.getvalue()


def test_the_setup_function_keeps_a_stored_text_in_an_unusual_form(creds):
    stored = PHRASE.replace(" ", "\u00a0")
    text = _write(creds, {"mnemonic": stored})
    state = PluginState()
    assert state.is_configured()
    before = state.get_client()._keys

    answer = json.loads(tools.setup({"recovery_phrase": PHRASE}, state))

    assert answer["configured"] is True
    assert json.loads(creds.read_text()) == json.loads(text)
    assert state.get_client()._keys == before
