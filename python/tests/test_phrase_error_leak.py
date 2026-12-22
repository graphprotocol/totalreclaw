"""Error messages never contain any part of the recovery phrase (#926)."""
from __future__ import annotations

import asyncio
import json
import logging
import threading
import traceback
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from eth_account import Account

from totalreclaw import bundle, cli, client as client_module, credentials_wrap, crypto
from totalreclaw import credential_provider, onboarding
from totalreclaw.agent.state import AgentState
from totalreclaw.client import TotalReclaw
from totalreclaw.hermes import cli as hermes_cli
from totalreclaw.hermes import pair_tool
from totalreclaw.hermes import tools as hermes_tools
from totalreclaw.pair import crypto as pair_crypto
from totalreclaw.pair import remote_client
from totalreclaw.pair.crypto import encrypt_pairing_payload, generate_gateway_keypair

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


# ── A pairing payload that is not UTF-8 ─────────────────────────────────────


class _OneFrameSocket:
    def __init__(self, frame: str):
        self.frame = frame
        self.sent: list = []

    async def recv(self) -> str:
        return self.frame

    async def send(self, message: str) -> None:
        self.sent.append(json.loads(message))

    async def close(self) -> None:
        pass


@pytest.mark.parametrize("payload_type", [None, "derived-bundle-v1"])
def test_payload_that_is_not_utf8(payload_type, caplog):
    gateway, device = generate_gateway_keypair(), generate_gateway_keypair()
    nonce, ciphertext = encrypt_pairing_payload(
        sk_local_b64=device.sk_b64,
        pk_remote_b64=gateway.pk_b64,
        sid="tok",
        plaintext=VECTOR.encode() + b"\xff",
    )
    frame = {"type": "forward", "client_pubkey": device.pk_b64, "nonce": nonce, "ciphertext": ciphertext}
    if payload_type:
        frame["payload_type"] = payload_type
    socket = _OneFrameSocket(json.dumps(frame))
    session = remote_client.RemotePairSession(
        url="https://relay.test/pair/p/tok",
        pin="123456",
        token="tok",
        expires_at="2026-12-22T00:00:00Z",
        keypair=gateway,
        _ws=socket,
    )

    async def never(_):
        raise AssertionError("must not complete")

    with pytest.raises(ValueError) as info:
        asyncio.run(
            remote_client.await_phrase_upload(
                session, complete_pairing=never, complete_pairing_bundle=never
            )
        )
    assert_clean(info.value, caplog.text)
    assert socket.sent == [{"type": "nack", "error": "bad_utf8"}]


@pytest.mark.parametrize("fails_in", ["upload", "configure"])
def test_pairing_thread_logs_the_error_class(fails_in, monkeypatch, caplog):
    session = SimpleNamespace(
        url="https://relay.test/pair/p/tok", pin="123456", token="tok", expires_at="x"
    )

    async def opened(**_):
        return session

    async def upload(_session, *, complete_pairing, **_):
        if fails_in == "upload":
            raise RuntimeError(VECTOR)
        return await complete_pairing(VECTOR)

    monkeypatch.setattr(remote_client, "open_remote_pair_session", opened)
    monkeypatch.setattr(remote_client, "await_phrase_upload", upload)
    state = MagicMock()
    state.configure.side_effect = RuntimeError(VECTOR)

    pair_tool._run_relay_pair_on_thread(state, "import")
    for thread in threading.enumerate():
        if thread.name.startswith("totalreclaw-pair-relay"):
            thread.join(10)

    assert "RuntimeError" in caplog.text
    assert not leaked(caplog.text)


# ── Credential files that are not UTF-8 ─────────────────────────────────────


@pytest.fixture
def not_utf8_file(tmp_path):
    path = tmp_path / "credentials.json"
    path.write_bytes(json.dumps({"mnemonic": VECTOR}).encode() + b"\xff")
    return path


def test_doctor_reports_a_file_that_is_not_utf8(not_utf8_file, capsys, caplog):
    assert cli.run_doctor(credentials_path=not_utf8_file) != 0
    out = capsys.readouterr()
    assert "corrupt" in out.out
    assert "0xff" not in out.out
    assert not leaked(out.out, out.err, caplog.text)


def test_readers_treat_a_file_that_is_not_utf8_as_broken(not_utf8_file, tmp_path):
    broken = tmp_path / "broken.json"
    broken.write_text("{not json")
    for read in (
        lambda p: credential_provider.FileCredentialProvider(p).load(),
        lambda p: credential_provider.ExternalCredentialProvider(inline_json=None, file_path=p).load(),
        onboarding.detect_first_run,
    ):
        assert read(not_utf8_file) == read(broken)


# ── Values from the file ────────────────────────────────────────────────────

LONG = "x" * 16 + VECTOR


def test_unknown_version_is_cut(monkeypatch):
    provider = SimpleNamespace(load=lambda: {"version": LONG})
    monkeypatch.setattr(credential_provider, "get_credential_provider", lambda *a, **k: provider)
    with pytest.raises(ValueError) as info:
        AgentState()
    assert not leaked(str(info.value))


def test_unknown_payload_type_is_cut(caplog):
    gateway, device = generate_gateway_keypair(), generate_gateway_keypair()
    nonce, ciphertext = encrypt_pairing_payload(
        sk_local_b64=device.sk_b64, pk_remote_b64=gateway.pk_b64, sid="tok", plaintext=b"x"
    )
    frame = {
        "type": "forward",
        "client_pubkey": device.pk_b64,
        "nonce": nonce,
        "ciphertext": ciphertext,
        "payload_type": LONG,
    }
    session = remote_client.RemotePairSession(
        url="u", pin="1", token="tok", expires_at="x", keypair=gateway,
        _ws=_OneFrameSocket(json.dumps(frame)),
    )

    async def never(_):
        raise AssertionError("must not complete")

    with pytest.raises(RuntimeError) as info:
        asyncio.run(remote_client.await_phrase_upload(session, complete_pairing=never))
    assert not leaked(str(info.value), caplog.text)


def test_doctor_does_not_print_a_cached_value_that_is_no_address(tmp_path, capsys):
    path = tmp_path / "credentials.json"
    path.write_text(json.dumps({"mnemonic": VECTOR, "scope_address": VECTOR}))
    cli.run_doctor(credentials_path=path, relay_url="http://127.0.0.1:9")
    assert not leaked(capsys.readouterr().out)


def test_default_repr_holds_no_secret():
    keys = crypto.DerivedKeys(salt=b"salt-s", auth_key=b"auth-s", encryption_key=b"enc-s", dedup_key=b"dedup-s")
    assert not any(v in repr(keys) for v in ("salt-s", "auth-s", "enc-s", "dedup-s"))
    assert "sk-s" not in repr(pair_crypto.GatewayKeypair(sk_b64="sk-s", pk_b64="pk"))
    assert "k-s" not in repr(pair_crypto.SessionKeys(k_enc=b"k-s"))
    session = remote_client.RemotePairSession(
        url="url-s", pin="pin-s", token="tok-s", expires_at="x",
        keypair=pair_crypto.GatewayKeypair(sk_b64="sk-s", pk_b64="pk"), _ws=None,
    )
    assert not any(v in repr(session) for v in ("url-s", "pin-s", "tok-s", "sk-s"))
