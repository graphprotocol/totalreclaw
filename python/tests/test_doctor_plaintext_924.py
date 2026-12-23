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
