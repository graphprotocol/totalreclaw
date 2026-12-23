"""``totalreclaw doctor`` says when the credentials file is plaintext (#924 B).

An advisory: the exit code does not change, and nothing from the file is
printed.
"""
from __future__ import annotations

import json

import pytest

from totalreclaw import cli as tr_cli
from totalreclaw import credentials_wrap as cw
from tests.test_tls_pq_925 import _healthy_doctor

PHRASE = "abandon " * 11 + "about"
SENTENCE = "stored in plaintext"
ADDR = "0x" + "ab" * 20

_BUNDLE = {
    "version": 2,
    "schema": "derived-bundle-v1",
    "account": {"smart_account": ADDR},
    "signing": {"address": "0x" + "cd" * 20, "private_key": "ee" * 32},
}


def _doctor(tmp_path, capsys, data) -> str:
    path = tmp_path / "credentials.json"
    path.write_text(json.dumps(data))
    tr_cli.run_doctor(credentials_path=path, relay_url="http://invalid.invalid")
    return capsys.readouterr().out


@pytest.mark.parametrize(
    "data",
    [{"mnemonic": PHRASE}, {"recovery_phrase": PHRASE}, _BUNDLE],
    ids=["phrase", "legacy-key", "bundle"],
)
def test_plaintext_file_is_named(tmp_path, capsys, data):
    out = _doctor(tmp_path, capsys, data)
    line = next(l for l in out.splitlines() if SENTENCE in l)
    assert "[WARN]" in line
    assert "shell or file tool can read them" in out
    assert "runs as your user" in out, "the honest limit"
    assert "abandon abandon" not in out and "ee" * 32 not in out


@pytest.mark.parametrize(
    "data",
    [
        {"mnemonic": cw.MARKER_PREFIX + ADDR, "keychain_wrapped": True},
        {**_BUNDLE, "signing": {}, "keychain_wrapped": True},
        {},
    ],
    ids=["phrase-in-keychain", "bundle-in-keychain", "no-credentials"],
)
def test_nothing_said_without_plaintext(monkeypatch, tmp_path, capsys, data):
    monkeypatch.setattr(cw, "detect_backend", lambda: "test-fake")
    monkeypatch.setattr(cw, "load_secret", lambda account: PHRASE)
    monkeypatch.delenv(cw.ENV_NO_KEYCHAIN, raising=False)
    assert SENTENCE not in _doctor(tmp_path, capsys, data)


def test_the_advisory_does_not_change_the_exit_code(monkeypatch, tmp_path, capsys):
    code, out = _healthy_doctor(monkeypatch, tmp_path, capsys, creds=True)
    assert SENTENCE in out and code == 0


@pytest.mark.parametrize(
    "data",
    [
        {"mnemonic": cw.MARKER_PREFIX + ADDR, "recovery_phrase": PHRASE, "keychain_wrapped": True},
        {**_BUNDLE, "keychain_wrapped": True},
        {**_BUNDLE, "signing": {}, "vault": {"encryption_key": "ee" * 32}, "keychain_wrapped": True},
        {**_BUNDLE, "signing": {}, "mnemonic": PHRASE, "keychain_wrapped": True},
    ],
    ids=["second-name", "key-despite-flag", "vault-key-despite-flag", "phrase-beside-bundle"],
)
def test_any_field_that_holds_a_secret_counts(monkeypatch, tmp_path, capsys, data):
    monkeypatch.setattr(cw, "detect_backend", lambda: "test-fake")
    monkeypatch.setattr(cw, "load_secret", lambda account: PHRASE)
    monkeypatch.delenv(cw.ENV_NO_KEYCHAIN, raising=False)
    out = _doctor(tmp_path, capsys, data)
    assert SENTENCE in out
    assert "abandon abandon" not in out and "ee" * 32 not in out


_WRAPPED = {"mnemonic": cw.MARKER_PREFIX + ADDR, "keychain_wrapped": True}


@pytest.mark.parametrize(
    "name, content",
    [
        ("credentials.json.bak", json.dumps({"mnemonic": PHRASE})),
        ("credentials.json.bak.replaced-20260101T000000000Z-ab12cd", json.dumps(_BUNDLE)),
        ("credentials.json.unreadable-20260101T000000000Z-ab12cd", PHRASE),
    ],
    ids=["bak", "rotated-bak", "unreadable"],
)
def test_a_copy_with_a_secret_is_named(monkeypatch, tmp_path, capsys, name, content):
    monkeypatch.setattr(cw, "detect_backend", lambda: "test-fake")
    monkeypatch.setattr(cw, "load_secret", lambda account: PHRASE)
    monkeypatch.delenv(cw.ENV_NO_KEYCHAIN, raising=False)
    (tmp_path / name).write_text(content)
    out = _doctor(tmp_path, capsys, _WRAPPED)
    line = next(l for l in out.splitlines() if "Other copies" in l)
    assert "[WARN]" in line and name in line
    assert "abandon abandon" not in out and "ee" * 32 not in out


def test_a_copy_without_a_secret_is_not_named(tmp_path, capsys):
    (tmp_path / "credentials.json.bak").write_text(json.dumps(_WRAPPED))
    (tmp_path / "credentials.json.lock").write_text("")
    assert "Other copies" not in _doctor(tmp_path, capsys, {})


@pytest.mark.parametrize("data", [["a", "list"], "text", 7])
def test_a_file_that_is_not_an_object_does_not_crash_doctor(tmp_path, capsys, data):
    out = _doctor(tmp_path, capsys, data)
    assert "not a JSON object" in out


@pytest.mark.parametrize(
    "content",
    [PHRASE, '["' + PHRASE + '"]', b"\xff\xfe"],
    ids=["not-json", "not-an-object", "not-utf-8"],
)
def test_a_broken_file_gets_the_plaintext_warning(tmp_path, capsys, content):
    path = tmp_path / "credentials.json"
    path.write_bytes(content if isinstance(content, bytes) else content.encode())
    tr_cli.run_doctor(credentials_path=path, relay_url="http://invalid.invalid")
    out = capsys.readouterr().out
    assert "may hold your recovery phrase in plaintext" in out
    assert "abandon abandon" not in out


def test_a_cut_short_write_is_named(tmp_path, capsys):
    name = ".credentials.json.ab12cd.tmp"
    (tmp_path / name).write_text(json.dumps({"mnemonic": PHRASE}))
    assert name in _doctor(tmp_path, capsys, {})


@pytest.mark.parametrize(
    "env, value",
    [
        ("TOTALRECLAW_CREDENTIALS_PROVIDER", "external"),
        ("TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH", "/run/secrets/x"),
        ("TOTALRECLAW_CREDENTIALS_PATH", "/elsewhere/credentials.json"),
    ],
)
def test_another_credentials_source_is_named_as_not_checked(
    monkeypatch, tmp_path, capsys, env, value
):
    monkeypatch.setenv(env, value)
    out = _doctor(tmp_path, capsys, {})
    assert "doctor does not check it" in out and value not in out
