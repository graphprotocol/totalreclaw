"""Error messages never contain any part of the recovery phrase (#926)."""
from __future__ import annotations

import json
import logging
import traceback
from pathlib import Path

import pytest
from eth_account import Account

from totalreclaw import bundle, cli, client as client_module, credentials_wrap, crypto
from totalreclaw.agent.state import AgentState
from totalreclaw.client import TotalReclaw
from totalreclaw.hermes import cli as hermes_cli
from totalreclaw.hermes import tools as hermes_tools

# A public BIP-39 test vector (all-0x7f entropy): its words are distinctive.
VECTOR = "legal winner thank year wave sausage worth useful legal winner thank yellow"
WORDS = ("legal", "winner", "sausage", "yellow")
PATH = "m/44'/60'/0'/0/0"

#: Phrases that are refused.
REFUSED = {
    "double_space": VECTOR.replace(" ", "  ", 1),
    "newline": VECTOR.replace(" ", "\n", 1),
    "tab": VECTOR.replace(" ", "\t", 1),
    "surrogate_at_end": VECTOR + "\udcff",
    "surrogate_inside": VECTOR.replace("winner", "win\udcffner", 1),
}

#: Phrases that work today.
ACCEPTED = {
    "canonical": VECTOR,
    "outer_whitespace": "  " + VECTOR + "\n",
    "leading_next_line": "\u0085" + VECTOR,
    "no_break_spaces": VECTOR.replace(" ", "\u00a0"),
}

ENTRY_POINTS = {
    "eoa_account": client_module._get_eoa_account,
    "eoa_address": client_module._get_eoa_address,
    "keychain_account": credentials_wrap.account_for_mnemonic,
    "client": lambda p: TotalReclaw(recovery_phrase=p),
    "agent_state": lambda p: AgentState().configure(p, persist=False),
}


def leaked(*texts: str) -> list[str]:
    return [w for w in WORDS if any(w in t for t in texts)]


def assert_clean(error: BaseException, *more: str) -> None:
    assert error.__context__ is None and error.__cause__ is None
    assert not leaked(
        str(error),
        repr(error),
        repr(error.args),
        "".join(traceback.format_exception(error)),
        *more,
    )


@pytest.fixture(autouse=True)
def _no_stored_credential(monkeypatch, tmp_path):
    """``AgentState()`` configures itself from a stored credential. The suite's
    fake HOME is shared, so an earlier test can leave one there."""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("TOTALRECLAW_CREDENTIALS_PATH", str(tmp_path / "none.json"))
    monkeypatch.delenv("TOTALRECLAW_RECOVERY_PHRASE", raising=False)


@pytest.fixture(autouse=True)
def _debug_logs(caplog):
    caplog.set_level(logging.DEBUG)


@pytest.mark.parametrize("form", REFUSED)
@pytest.mark.parametrize("entry", ENTRY_POINTS)
def test_refused_phrase_is_in_no_error_or_log(entry, form, caplog, capsys):
    with pytest.raises(ValueError) as caught:
        ENTRY_POINTS[entry](REFUSED[form])
    assert type(caught.value) is ValueError
    output = capsys.readouterr()
    assert_clean(caught.value, caplog.text, output.out, output.err)


@pytest.mark.parametrize("form", REFUSED)
def test_env_var_phrase_is_in_no_error_or_log(form, monkeypatch, caplog, capsys):
    monkeypatch.setenv("TOTALRECLAW_RECOVERY_PHRASE", REFUSED[form])
    with pytest.raises(ValueError) as caught:
        AgentState()
    output = capsys.readouterr()
    assert_clean(caught.value, caplog.text, output.out, output.err)


@pytest.mark.parametrize("form", REFUSED)
def test_setup_tool_returns_and_logs_no_part_of_the_phrase(form, caplog):
    result = hermes_tools.setup({"recovery_phrase": REFUSED[form]}, AgentState())
    assert "error" in json.loads(result)
    assert not leaked(result, caplog.text)


@pytest.mark.parametrize("form", REFUSED)
def test_doctor_prints_no_part_of_the_phrase(form, tmp_path, caplog, capsys):
    credentials = tmp_path / "credentials.json"
    credentials.write_text(json.dumps({"mnemonic": REFUSED[form]}))
    cli.run_doctor(credentials_path=credentials, relay_url="http://127.0.0.1:9")
    output = capsys.readouterr()
    assert not leaked(output.out, output.err, caplog.text)


CORE_CALLS = {
    "keys": crypto.derive_keys_from_mnemonic,
    "lsh_seed": lambda p: crypto.derive_lsh_seed(p, bytes(32)),
    "bundle": lambda p: bundle.derive_bundle_from_mnemonic(p, 100, "external", "0x" + "1" * 40),
}


@pytest.mark.parametrize("form", ["surrogate_at_end", "surrogate_inside"])
@pytest.mark.parametrize("call", CORE_CALLS)
def test_core_calls_raise_no_part_of_an_unencodable_phrase(call, form):
    with pytest.raises(ValueError) as caught:
        CORE_CALLS[call](REFUSED[form])
    assert type(caught.value) is ValueError
    assert_clean(caught.value)


def _raise_with_the_phrase(*_args, **_kwargs):
    raise RuntimeError(f"library error: {VECTOR}")


def test_every_eth_account_error_is_replaced(monkeypatch, tmp_path, caplog, capsys):
    monkeypatch.setattr(Account, "from_mnemonic", _raise_with_the_phrase)
    monkeypatch.setattr(Account, "create_with_mnemonic", _raise_with_the_phrase)
    for call in (
        lambda: client_module._get_eoa_account(VECTOR),
        lambda: credentials_wrap.account_for_mnemonic(VECTOR),
        hermes_cli._generate_mnemonic,
    ):
        with pytest.raises(ValueError) as caught:
            call()
        assert_clean(caught.value)
    assert hermes_cli._validate_mnemonic(VECTOR) is False
    result = hermes_tools.setup({}, AgentState())
    assert "error" in json.loads(result)
    credentials = tmp_path / "credentials.json"
    credentials.write_text(json.dumps({"mnemonic": VECTOR}))
    cli.run_doctor(credentials_path=credentials, relay_url="http://127.0.0.1:9")
    output = capsys.readouterr()
    assert not leaked(result, caplog.text, output.out, output.err)


def test_eth_account_takes_the_phrase_in_one_module_only():
    package = Path(client_module.__file__).parent
    callers = sorted(
        path.relative_to(package).as_posix()
        for path in package.rglob("*.py")
        if any(
            call in path.read_text(encoding="utf-8")
            for call in ("Account.from_mnemonic(", "Account.create_with_mnemonic(")
        )
    )
    assert callers == ["phrase_account.py"]


@pytest.mark.parametrize("form", ACCEPTED)
def test_a_phrase_that_works_today_gives_the_same_address(form):
    phrase = ACCEPTED[form]
    Account.enable_unaudited_hdwallet_features()
    today = Account.from_mnemonic(phrase.strip(), account_path=PATH)
    account = client_module._get_eoa_account(phrase)
    assert (account.address, account.key) == (today.address, today.key)
    assert credentials_wrap.account_for_mnemonic(phrase) == today.address
    assert TotalReclaw(recovery_phrase=phrase).eoa_address == today.address


def test_known_address_of_the_public_vector():
    phrase = " ".join(["abandon"] * 11 + ["about"])
    assert (
        client_module._get_eoa_address(phrase)
        == "0x9858EfFD232B4033E47d90003D41EC34EcaEda94"
    )
