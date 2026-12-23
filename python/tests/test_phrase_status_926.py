"""Hermes and the BIP-39 status check (spec #926 §4).

Only public BIP-39 test vectors, from ``tests/parity/fixtures``.
"""
from __future__ import annotations

import io
import json
import logging
from pathlib import Path
from types import SimpleNamespace

import pytest

from totalreclaw import phrase_account
from totalreclaw.agent.state import AgentState
from totalreclaw.cli import run_doctor
from totalreclaw.client import TotalReclaw
from totalreclaw.hermes import auto_migrate, hooks, import_tools, memory_provider, pair_tool
from totalreclaw.hermes import cli as hermes_cli
from totalreclaw.hermes import tools as hermes_tools
from totalreclaw.pair import http_server

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "tests" / "parity" / "fixtures"


def _fixture(name):
    return json.loads((FIXTURES / name).read_text())


STATUS_CASES = {c["name"]: c for c in _fixture("phrase-status-v1.json")["cases"]}
CANONICAL = _fixture("phrase-canonical-v1.json")
FORMS = {f["form"]: f for f in CANONICAL["stored_forms"]}

VALID = CANONICAL["canonical_input"]["phrase"]
VALID_24 = STATUS_CASES["valid_24"]["phrase"]
BAD = " ".join(["abandon"] * 12)


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("TOTALRECLAW_CREDENTIALS_PATH", str(tmp_path / "credentials.json"))
    monkeypatch.setenv("TOTALRECLAW_NO_KEYCHAIN", "1")
    for name in ("TOTALRECLAW_RECOVERY_PHRASE", "TOTALRECLAW_CREDENTIALS_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    caplog.set_level(logging.DEBUG)


def test_the_messages_are_the_ones_in_the_spec():
    spec = (ROOT / "docs/specs/totalreclaw/pqai/926-bip39-checksum.md").read_text()
    for message in (
        phrase_account.PHRASE_CHECKSUM_MESSAGE,
        phrase_account.NON_CANONICAL_WARNING,
    ):
        assert message in spec
    # With the sentence about keeping the old text, the same as the MCP server.
    assert phrase_account.NON_CANONICAL_MESSAGE == (
        "Your recovery phrase is stored with extra spaces, tabs or line breaks between "
        "the words, and this app cannot read it in that form. Keep an exact copy of the "
        "old text first. Write it with single spaces between the words, or pair again."
    )


# --- start with a stored phrase ----------------------------------------------


@pytest.mark.parametrize("phrase", [BAD, " ".join(["abandon"] * 24)], ids=["12", "24"])
def test_a_wrong_checksum_is_refused_with_the_fixed_message(phrase):
    with pytest.raises(ValueError) as info:
        TotalReclaw(recovery_phrase=phrase)
    assert str(info.value) == phrase_account.PHRASE_CHECKSUM_MESSAGE
    assert info.value.__context__ is None


def test_a_spacing_eth_account_cannot_read_is_refused_with_the_fixed_message():
    with pytest.raises(ValueError) as info:
        TotalReclaw(recovery_phrase=FORMS["a"]["phrase"])
    assert str(info.value) == phrase_account.NON_CANONICAL_MESSAGE


@pytest.mark.parametrize("form", ["b", "c", "d"])
def test_a_stored_form_that_works_today_derives_the_same(form):
    stored = FORMS[form]
    client = TotalReclaw(recovery_phrase=stored["phrase"])
    # Form d is trimmed by strip() before every derivation: the canonical values.
    expected = CANONICAL["canonical_input"] if form == "d" else stored["t_core"]
    assert client._keys.auth_key.hex() == expected["keys"]["auth_key"]
    assert client._keys.encryption_key.hex() == expected["keys"]["encryption_key"]
    eoa = (
        CANONICAL["canonical_input"]["eoa"]["address"]
        if form == "d"
        else stored["t_nfkd"]["eoa_address"]
    )
    assert client.eoa_address.lower() == eoa.lower()


def test_every_phrase_that_worked_before_still_derives_the_same_keys():
    """Against the frozen output of the last core release before #926."""
    worked = 0
    for case in _fixture("phrase-derivation-frozen-v1.json")["cases"]:
        phrase = case["phrase"].strip()
        if not case.get("strict"):
            continue
        try:
            phrase_account.account_from_phrase(phrase)
        except ValueError:
            continue  # eth_account refused it before this change too
        keys = TotalReclaw(recovery_phrase=case["phrase"])._keys
        assert keys.auth_key.hex() == case["strict"]["auth_key"], case["name"]
        assert keys.encryption_key.hex() == case["strict"]["encryption_key"], case["name"]
        worked += 1
    assert worked >= 2


# --- doctor ------------------------------------------------------------------


def _doctor(tmp_path, capsys, phrase):
    path = tmp_path / "credentials.json"
    path.write_text(json.dumps({"mnemonic": phrase}))
    run_doctor(credentials_path=path, relay_url="http://127.0.0.1:9")
    assert json.loads(path.read_text()) == {"mnemonic": phrase}
    return capsys.readouterr().out


def test_doctor_names_no_word_count_for_a_valid_phrase(tmp_path, capsys):
    out = _doctor(tmp_path, capsys, VALID_24)
    assert "Recovery phrase is a valid BIP-39 phrase" in out
    assert "12-word" not in out


def test_doctor_warns_for_a_form_that_is_not_standard(tmp_path, capsys):
    out = _doctor(tmp_path, capsys, FORMS["c"]["phrase"])
    assert phrase_account.NON_CANONICAL_WARNING in out


@pytest.mark.parametrize(
    "phrase, message",
    [(BAD, "PHRASE_CHECKSUM_MESSAGE"), (FORMS["a"]["phrase"], "NON_CANONICAL_MESSAGE")],
    ids=["bad_checksum", "double_space"],
)
def test_doctor_fails_with_the_fixed_message(tmp_path, capsys, phrase, message):
    assert getattr(phrase_account, message) in _doctor(tmp_path, capsys, phrase)


# --- input boundaries --------------------------------------------------------


def _wizard(text):
    out, err = io.StringIO(), io.StringIO()
    return hermes_cli._IO(stdin=io.StringIO(text), stdout=out, stderr=err), out, err


@pytest.mark.parametrize("per_line", [24, 1], ids=["one-line", "one-per-line"])
def test_restore_takes_a_24_word_phrase(tmp_path, monkeypatch, per_line):
    monkeypatch.setattr(hermes_cli, "_try_eager_resolve_scope_address", lambda *a: None)
    words = VALID_24.upper().split()
    lines = [" ".join(words[i : i + per_line]) for i in range(0, len(words), per_line)]
    wizard, _out, err = _wizard("\n".join(lines) + "\n\n")
    path = tmp_path / "credentials.json"
    assert hermes_cli._run_restore(wizard, path) == 0, err.getvalue()
    assert json.loads(path.read_text())["mnemonic"] == VALID_24


def test_restore_of_a_wrong_checksum_says_so_and_writes_nothing(tmp_path):
    wizard, _out, err = _wizard(BAD + "\n\n")
    path = tmp_path / "credentials.json"
    assert hermes_cli._run_restore(wizard, path) == 1
    assert phrase_account.PHRASE_CHECKSUM_MESSAGE in err.getvalue()
    assert not path.exists()


def test_the_entry_order_gives_the_standard_form():
    pasted = "\ufeff " + VALID.upper().replace(" ", "\u00a0 \t") + " \n"
    assert phrase_account.entered_phrase(pasted) == VALID


def test_tools_setup_stores_the_standard_form(tmp_path, monkeypatch):
    result = hermes_tools.setup(
        {"recovery_phrase": VALID.upper().replace(" ", "  ")}, AgentState()
    )
    assert json.loads(result)["configured"] is True
    assert json.loads((tmp_path / "credentials.json").read_text())["mnemonic"] == VALID


def test_tools_setup_refuses_a_wrong_checksum(tmp_path):
    result = hermes_tools.setup({"recovery_phrase": BAD}, AgentState())
    assert json.loads(result)["error"] == phrase_account.PHRASE_CHECKSUM_MESSAGE
    assert not (tmp_path / "credentials.json").exists()


def test_the_local_page_check_is_core_status():
    validator = http_server._default_mnemonic_validator
    assert validator(VALID) and validator(VALID_24)
    assert not validator(BAD)
    assert not validator(FORMS["c"]["phrase"])


# --- auto migration ----------------------------------------------------------


def test_migration_leaves_a_non_standard_phrase_on_the_phrase_path(
    tmp_path, monkeypatch, caplog
):
    path = tmp_path / "credentials.json"
    stored = json.dumps({"mnemonic": FORMS["b"]["phrase"], "scope_address": "0x" + "1" * 40})
    path.write_text(stored)
    reached = []
    monkeypatch.setattr(auto_migrate, "_resolve_smart_account", lambda *a: reached.append(1))
    assert auto_migrate.maybe_migrate() is False
    assert reached == []
    assert path.read_text() == stored
    assert "not in its standard form" in caplog.text
    assert "abandon" not in caplog.text


# --- a refused stored phrase: the plugin loads unconfigured -------------------

REFUSED_STORED = {
    "bad_checksum": (BAD, "PHRASE_CHECKSUM_MESSAGE"),
    "double_space": (FORMS["a"]["phrase"], "NON_CANONICAL_MESSAGE"),
}

#: Every tool that needs a configured account.
TOOLS = [
    (hermes_tools, name)
    for name in (
        "remember", "recall", "forget", "pin", "unpin", "retype", "set_scope",
        "export_all", "status", "upgrade", "top_up", "debrief",
    )
] + [(import_tools, "import_from"), (import_tools, "import_batch")]


def _stored(tmp_path, monkeypatch, source, phrase):
    """Store ``phrase`` and return what the credentials file holds."""
    path = tmp_path / "credentials.json"
    if source == "env":
        monkeypatch.setenv("TOTALRECLAW_RECOVERY_PHRASE", phrase)
    else:
        path.write_text(json.dumps({"mnemonic": phrase}))
    return path, path.read_bytes() if path.exists() else None


@pytest.fixture
def pair_sessions(monkeypatch):
    """Record pairing sessions instead of opening them."""
    opened = []

    async def relay(state, mode, *, replace=False):
        opened.append(replace)
        return "https://relay.invalid/pair", "123456", "2030-01-01T00:00:00Z"

    monkeypatch.setattr(pair_tool, "_pair_relay", relay)
    return opened


@pytest.mark.parametrize("source", ["file", "env"])
@pytest.mark.parametrize("kind", REFUSED_STORED)
async def test_a_refused_stored_phrase_loads_unconfigured_and_every_tool_says_why(
    tmp_path, monkeypatch, caplog, source, kind
):
    phrase, message = REFUSED_STORED[kind]
    path, before = _stored(tmp_path, monkeypatch, source, phrase)
    state = AgentState()
    assert not state.is_configured()
    for module, name in TOOLS:
        error = json.loads(await getattr(module, name)({}, state))["error"]
        assert error.startswith(getattr(phrase_account, message)), name
        assert "set up" not in error, name
    assert (path.read_bytes() if path.exists() else None) == before
    assert "abandon" not in caplog.text


async def test_pairing_with_a_refused_file_needs_replace(
    tmp_path, monkeypatch, pair_sessions
):
    path, before = _stored(tmp_path, monkeypatch, "file", BAD)
    state = AgentState()
    answer = json.loads(await pair_tool.pair({}, state))
    assert answer["already_configured"] is True
    assert answer["message"].startswith(phrase_account.PHRASE_CHECKSUM_MESSAGE)
    assert "replace=true" in answer["message"]
    assert pair_sessions == []

    assert json.loads(await pair_tool.pair({"replace": True}, state))["replace"] is True
    assert pair_sessions == [True]
    assert path.read_bytes() == before


@pytest.mark.parametrize("args", [{}, {"replace": True}], ids=["plain", "replace"])
async def test_pairing_and_setup_refuse_while_the_env_var_is_refused(
    tmp_path, monkeypatch, pair_sessions, args
):
    _stored(tmp_path, monkeypatch, "env", BAD)
    state = AgentState()
    assert json.loads(await pair_tool.pair(args, state)) == {
        "error": phrase_account.ENV_PHRASE_REFUSED_MESSAGE
    }
    assert pair_sessions == []
    for setup_args in ({}, {"recovery_phrase": VALID}):
        assert json.loads(hermes_tools.setup(setup_args, state)) == {
            "error": phrase_account.ENV_PHRASE_REFUSED_MESSAGE
        }
    wizard, _out, err = _wizard(f"restore\n{VALID}\n\n")
    path = tmp_path / "credentials.json"
    assert hermes_cli.run_setup(path, io=wizard, allow_non_tty=True) == 1
    assert phrase_account.ENV_PHRASE_REFUSED_MESSAGE in err.getvalue()
    assert not path.exists()


def test_the_setup_tool_never_writes_over_a_refused_file(tmp_path, monkeypatch):
    path, before = _stored(tmp_path, monkeypatch, "file", BAD)
    state = AgentState()
    for args in ({}, {"recovery_phrase": VALID}):
        error = json.loads(hermes_tools.setup(args, state))["error"]
        assert error.startswith(phrase_account.PHRASE_CHECKSUM_MESSAGE)
    assert path.read_bytes() == before


def test_the_agent_is_not_told_that_there_is_no_account(tmp_path, monkeypatch):
    _stored(tmp_path, monkeypatch, "file", BAD)
    state = AgentState()
    nudge = hooks.pre_llm_call(state, user_message="hi")["context"]
    provider = memory_provider.TotalReclawMemoryProvider(state)
    for text in (nudge, provider.system_prompt_block()):
        assert phrase_account.PHRASE_CHECKSUM_MESSAGE in text
        assert "create a new account" not in text
        assert "has not yet paired" not in text


def test_a_corrected_file_clears_the_refusal(tmp_path, monkeypatch):
    path, _ = _stored(tmp_path, monkeypatch, "file", BAD)
    state = AgentState()
    assert state.refused_phrase is not None
    path.write_text(json.dumps({"mnemonic": VALID}))
    hooks._maybe_reconfigure_from_disk(state)
    assert state.is_configured()
    assert state.refused_phrase is None


# --- the status warning ------------------------------------------------------


@pytest.mark.parametrize(
    "phrase, warned", [(FORMS["c"]["phrase"], True), (VALID, False)], ids=["c", "standard"]
)
async def test_status_warns_like_doctor(monkeypatch, phrase, warned):
    client = TotalReclaw(recovery_phrase=phrase)

    async def billing():
        return SimpleNamespace(
            tier="free", free_writes_used=0, free_writes_limit=1,
            upgrade_writes_limit=None, write_grace=None, expires_at=None,
        )

    async def address():
        return "0x" + "1" * 40

    monkeypatch.setattr(client, "status", billing)
    monkeypatch.setattr(client, "get_wallet_address", address)
    state = SimpleNamespace(get_client=lambda: client)
    answer = json.loads(await hermes_tools.status({}, state))
    assert answer.get("recovery_phrase_warning") == (
        phrase_account.NON_CANONICAL_WARNING if warned else None
    )
