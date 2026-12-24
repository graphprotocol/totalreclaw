"""A credentials file that cannot be read can be the only copy of a phrase (#926).

Before anything writes over it, its bytes are copied to a new file beside it.
"""
from __future__ import annotations

import io
import json
import logging
import stat

import pytest

from totalreclaw import credential_provider, credentials_wrap
from totalreclaw.agent.state import AgentState
from totalreclaw.hermes import cli as hermes_cli
from totalreclaw.hermes import pair_tool_completion

# Public BIP-39 test vectors.
VECTOR = "legal winner thank year wave sausage worth useful legal winner thank yellow"
NEW = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

UNREADABLE = {
    "not_utf8": VECTOR.encode("utf-16"),
    "broken_json": ('{"mnemonic": "' + VECTOR).encode(),
    "not_an_object": json.dumps(VECTOR).encode(),
}


@pytest.fixture(autouse=True)
def path(tmp_path, monkeypatch, caplog):
    target = tmp_path / "credentials.json"
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("TOTALRECLAW_CREDENTIALS_PATH", str(target))
    monkeypatch.setenv("TOTALRECLAW_NO_KEYCHAIN", "1")
    for name in ("TOTALRECLAW_RECOVERY_PHRASE", "TOTALRECLAW_CREDENTIALS_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    caplog.set_level(logging.DEBUG)
    return target


def copies(path):
    return sorted(path.parent.glob("credentials.json.*"))


def holds_no_content(text):
    assert not [w for w in ("winner", "sausage", "yellow") if w in text]


def _save(path):
    assert credential_provider.FileCredentialProvider(path).save({"mnemonic": NEW})


def _setup_writer(path):
    hermes_cli._write_credentials(path, NEW)


def _env_start(path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_RECOVERY_PHRASE", NEW)
    assert AgentState().is_configured()


def _phrase_pairing(path):
    result = pair_tool_completion.complete_pairing(NEW, object(), AgentState())
    assert result.state == "active", result.error


WRITERS = {
    "save": lambda path, _: _save(path),
    "setup": lambda path, _: _setup_writer(path),
    "env_start": _env_start,
    "phrase_pairing": lambda path, _: _phrase_pairing(path),
}


@pytest.mark.parametrize("content", UNREADABLE)
@pytest.mark.parametrize("writer", WRITERS)
def test_an_unreadable_file_is_copied_before_it_is_written(
    writer, content, path, monkeypatch, caplog
):
    path.write_bytes(UNREADABLE[content])

    WRITERS[writer](path, monkeypatch)

    [kept] = copies(path)
    assert kept.read_bytes() == UNREADABLE[content]
    assert stat.S_IMODE(kept.stat().st_mode) == 0o600
    assert json.loads(path.read_text())["mnemonic"] == NEW
    assert str(kept) in caplog.text
    holds_no_content(caplog.text)


@pytest.mark.parametrize("writer", WRITERS)
def test_an_empty_file_needs_no_copy(writer, path, monkeypatch):
    path.write_bytes(b"")
    WRITERS[writer](path, monkeypatch)
    assert copies(path) == []
    assert json.loads(path.read_text())["mnemonic"] == NEW


def test_a_readable_file_is_not_copied(path):
    path.write_text(json.dumps({"mnemonic": VECTOR}))
    _save(path)
    assert copies(path) == []


def test_an_earlier_copy_is_never_overwritten(path):
    for content in ("first {", "second {"):
        path.write_text(content)
        _save(path)
    assert sorted(c.read_text() for c in copies(path)) == ["first {", "second {"]


@pytest.fixture
def copy_fails(monkeypatch):
    def fail(*_args, **_kwargs):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(credential_provider, "copy_file_aside", fail)


def _untouched(path, caplog):
    assert path.read_bytes() == UNREADABLE["broken_json"]
    assert "nothing was written" in caplog.text
    holds_no_content(caplog.text)


def test_save_does_not_write_without_a_copy(path, copy_fails, caplog):
    path.write_bytes(UNREADABLE["broken_json"])
    with pytest.raises(credential_provider.CredentialsNotKept) as info:
        _save(path)
    assert info.value.__context__ is None
    _untouched(path, caplog)


def test_setup_does_not_write_without_a_copy(path, copy_fails, caplog):
    path.write_bytes(UNREADABLE["broken_json"])
    out, err = io.StringIO(), io.StringIO()
    wizard = hermes_cli._IO(stdin=io.StringIO(NEW + "\n\n"), stdout=out, stderr=err)
    assert hermes_cli._run_restore(wizard, path) != 0
    assert "nothing was written" in err.getvalue()
    holds_no_content(err.getvalue() + out.getvalue())
    _untouched(path, caplog)


def test_env_start_runs_but_does_not_write_without_a_copy(
    path, copy_fails, monkeypatch, caplog
):
    path.write_bytes(UNREADABLE["broken_json"])
    _env_start(path, monkeypatch)
    _untouched(path, caplog)


def test_phrase_pairing_fails_without_a_copy(path, copy_fails, caplog):
    path.write_bytes(UNREADABLE["broken_json"])
    state = AgentState()
    result = pair_tool_completion.complete_pairing(NEW, object(), state)
    assert result.state == "error"
    assert not state.is_configured()
    _untouched(path, caplog)


@pytest.mark.parametrize("generate", [False, True], ids=["restore", "generate"])
def test_setup_says_where_the_copy_is(generate, path, monkeypatch):
    path.write_bytes(UNREADABLE["broken_json"])
    monkeypatch.setattr(hermes_cli, "_try_eager_resolve_scope_address", lambda *a: None)
    out, err = io.StringIO(), io.StringIO()
    wizard = hermes_cli._IO(stdin=io.StringIO(NEW + "\n\n"), stdout=out, stderr=err)
    run = hermes_cli._run_generate if generate else hermes_cli._run_restore
    assert run(wizard, path) == 0
    [kept] = copies(path)
    assert str(kept) in out.getvalue()


def test_a_good_keychain_store_succeeds(monkeypatch):
    stored = {}
    monkeypatch.delenv("TOTALRECLAW_NO_KEYCHAIN", raising=False)
    monkeypatch.setattr(credentials_wrap, "detect_backend", lambda: "linux_ss")
    monkeypatch.setattr(credentials_wrap, "_store_linux", stored.__setitem__)
    monkeypatch.setattr(credentials_wrap, "_load_linux", stored.__getitem__)

    wrapped = credentials_wrap.wrap_credentials({"mnemonic": VECTOR})

    assert credentials_wrap.is_marker(wrapped["mnemonic"])
    assert list(stored.values()) == [VECTOR]


def test_a_directory_at_the_path_is_an_ordinary_failed_write(path):
    path.mkdir()
    assert credential_provider.FileCredentialProvider(path).save({"mnemonic": NEW}) is False
