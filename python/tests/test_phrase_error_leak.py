"""Error messages never contain any part of the recovery phrase (#926)."""
from __future__ import annotations

import asyncio
import http.client
import json
import logging
import threading
import traceback
from dataclasses import fields
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from eth_account import Account

from totalreclaw import bundle, cli, client as client_module, credentials_wrap, crypto
from totalreclaw import credential_provider, onboarding, operations
from totalreclaw.agent.state import AgentState
from totalreclaw.client import TotalReclaw
from totalreclaw.hermes import cli as hermes_cli
from totalreclaw.hermes import hooks, pair_tool, pair_tool_completion
from totalreclaw.hermes import tools as hermes_tools
from totalreclaw.pair import crypto as pair_crypto
from totalreclaw.pair import completion_sidecar, http_server, remote_client, session_store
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
    # A refused stored phrase: the start stays unconfigured (#926 §4.1).
    state = AgentState()
    assert not state.is_configured()
    output = capsys.readouterr()
    reply = state.refused_phrase.tool_message()
    assert not leaked(reply, caplog.text, output.out, output.err)


@pytest.mark.parametrize("form", REFUSED)
def test_setup_tool_returns_and_logs_no_part_of_the_phrase(form, caplog):
    result = hermes_tools.setup({"recovery_phrase": REFUSED[form]}, AgentState())
    # A phrase that is being entered gets standard spacing first (#926 §4.5 row 17).
    spacing_only = form in ("double_space", "newline", "tab")
    assert ("error" in json.loads(result)) is not spacing_only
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

LONG = VECTOR


def _stored(monkeypatch, creds):
    provider = SimpleNamespace(load=lambda: creds)
    monkeypatch.setattr(credential_provider, "get_credential_provider", lambda *a, **k: provider)


@pytest.mark.parametrize(
    "version,shown",
    [(7, "version=7."), (LONG, "version=str."), ([LONG], "version=list.")],
)
def test_unknown_version_shows_no_value(version, shown, monkeypatch):
    _stored(monkeypatch, {"version": version})
    with pytest.raises(ValueError) as info:
        AgentState()
    assert shown in str(info.value)
    assert not leaked(str(info.value))


def test_unknown_payload_type_shows_no_value(caplog):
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


def test_default_repr_of_stored_secrets():
    for cls, names in (
        (operations.WalletContext, ("eoa_private_key",)),
        (credential_provider.ExternalCredentialProvider, ("inline_json",)),
        (session_store.PairSession, ("sk_gateway_b64", "secondary_code")),
    ):
        shown = {field.name: field.repr for field in fields(cls)}
        assert not any(shown[name] for name in names), cls.__name__


# ── Logs hold the error class only ──────────────────────────────────────────


def _raise_vector(*_args, **_kwargs):
    raise RuntimeError(VECTOR)


async def _raise_vector_async(*_args, **_kwargs):
    raise RuntimeError(VECTOR)


def _assert_logs_name_only(caplog, name="RuntimeError"):
    assert name in caplog.text
    assert not leaked(caplog.text)


def _remote_upload(payload_type=None, **handlers):
    gateway, device = generate_gateway_keypair(), generate_gateway_keypair()
    nonce, ciphertext = encrypt_pairing_payload(
        sk_local_b64=device.sk_b64, pk_remote_b64=gateway.pk_b64, sid="tok", plaintext=VECTOR.encode()
    )
    frame = {"type": "forward", "client_pubkey": device.pk_b64, "nonce": nonce, "ciphertext": ciphertext}
    if payload_type:
        frame["payload_type"] = payload_type
    session = remote_client.RemotePairSession(
        url="u", pin="1", token="tok", expires_at="x", keypair=gateway,
        _ws=_OneFrameSocket(json.dumps(frame)),
    )
    with pytest.raises((RuntimeError, ValueError)):
        asyncio.run(remote_client.await_phrase_upload(session, **handlers))


def test_remote_phrase_completion_logs_the_class(caplog):
    _remote_upload(complete_pairing=_raise_vector_async)
    _assert_logs_name_only(caplog)


def test_remote_bundle_completion_logs_the_class(monkeypatch, caplog):
    parsed = SimpleNamespace(
        account=SimpleNamespace(smart_account=""), signing=SimpleNamespace(address="")
    )
    monkeypatch.setattr(bundle, "parse_bundle_v1", lambda _: parsed)
    _remote_upload(
        "derived-bundle-v1",
        complete_pairing=_raise_vector_async,
        complete_pairing_bundle=_raise_vector_async,
    )
    _assert_logs_name_only(caplog)


def test_remote_bundle_validation_logs_the_class(monkeypatch, caplog):
    def refuse(_):
        raise ValueError(VECTOR)

    monkeypatch.setattr(bundle, "parse_bundle_v1", refuse)
    _remote_upload("derived-bundle-v1", complete_pairing=_raise_vector_async)
    _assert_logs_name_only(caplog, "ValueError")


def test_sidecar_configure_failure_logs_the_class(monkeypatch, caplog):
    session = SimpleNamespace(
        url="https://relay.test/pair/p/tok", pin="123456", token="tok", expires_at="x"
    )

    async def opened(**_):
        return session

    async def upload(_session, *, complete_pairing, **_):
        return await complete_pairing(VECTOR)

    monkeypatch.setattr(remote_client, "open_remote_pair_session", opened)
    monkeypatch.setattr(remote_client, "await_phrase_upload", upload)
    monkeypatch.setattr(AgentState, "configure", _raise_vector)
    asyncio.run(
        completion_sidecar._drive_full_pair_session(
            handshake_id="test", mode="import", relay_url=None, replace=False
        )
    )
    _assert_logs_name_only(caplog)


def test_sidecar_unhandled_error_logs_the_class(monkeypatch, caplog):
    monkeypatch.setattr(completion_sidecar, "_configure_sidecar_logging", lambda: None)
    monkeypatch.setattr(completion_sidecar, "_drive_full_pair_session", _raise_vector_async)
    monkeypatch.setenv(completion_sidecar._ENV_HANDSHAKE_ID, "test")
    assert completion_sidecar._main(["--run"]) == 1
    _assert_logs_name_only(caplog)


def test_lazy_reconfigure_logs_the_class(caplog):
    state = MagicMock()
    state.is_configured.return_value = False
    state._try_auto_configure.side_effect = RuntimeError(VECTOR)
    assert hooks._maybe_reconfigure_from_disk(state) is False
    _assert_logs_name_only(caplog)


def test_completion_handler_returns_and_logs_the_class(caplog):
    state = MagicMock()
    state.configure.side_effect = RuntimeError(VECTOR)
    result = pair_tool_completion.complete_pairing(VECTOR, SimpleNamespace(sid="sid"), state)
    assert result.error == "RuntimeError"
    _assert_logs_name_only(caplog)


@pytest.mark.parametrize("how", ["raises", "returns"])
def test_local_pair_page_gets_a_fixed_error(how, tmp_path, caplog):
    path = session_store.default_pair_sessions_path(tmp_path)
    gateway, device = generate_gateway_keypair(), generate_gateway_keypair()
    session = session_store.create_pair_session(
        path, mode="import", sk_b64=gateway.sk_b64, pk_b64=gateway.pk_b64, secondary_code="482914"
    )

    def complete(_phrase, _session):
        if how == "raises":
            _raise_vector()
        return http_server.CompletePairingResult(state="error", error=VECTOR)

    server = http_server.build_pair_http_server(
        http_server.PairHttpConfig(
            sessions_path=path, complete_pairing=complete, bind_host="127.0.0.1", bind_port=0
        )
    )
    server.start()
    try:
        nonce, ciphertext = encrypt_pairing_payload(
            sk_local_b64=device.sk_b64,
            pk_remote_b64=gateway.pk_b64,
            sid=session.sid,
            plaintext=VECTOR.encode(),
        )
        body = {"v": 1, "sid": session.sid, "pk_d": device.pk_b64, "nonce": nonce, "ct": ciphertext, "pin": "482914"}
        connection = http.client.HTTPConnection(server.host, server.port, timeout=5)
        connection.request("POST", f"/pair/{session.sid}", json.dumps(body), {"Content-Type": "application/json"})
        response = connection.getresponse()
        assert (response.status, json.loads(response.read())) == (500, {"error": "completion_failed"})
        connection.close()
    finally:
        server.stop()
    assert not leaked(caplog.text)


# ── Keychain errors carry nothing else ──────────────────────────────────────


@pytest.mark.parametrize(
    "call,broken",
    [
        (lambda: credentials_wrap.store_secret("a", "s"), "_store_linux"),
        (lambda: credentials_wrap.load_secret("a"), "_load_linux"),
        (lambda: credentials_wrap.resolve_mnemonic({"mnemonic": credentials_wrap.MARKER_PREFIX + "a"}), "load_secret"),
        (lambda: credentials_wrap.unwrap_bundle("0x" + "1" * 40), "load_secret"),
    ],
    ids=["store", "load", "resolve", "unwrap"],
)
def test_keychain_errors_have_no_context(call, broken, monkeypatch, caplog):
    monkeypatch.setattr(credentials_wrap, "is_kill_switch_on", lambda: False)
    monkeypatch.setattr(credentials_wrap, "detect_backend", lambda: "linux_ss")
    monkeypatch.setattr(credentials_wrap, broken, _raise_vector)
    with pytest.raises(Exception) as info:
        call()
    assert_clean(info.value, caplog.text)


@pytest.mark.parametrize("stored", ["{" + VECTOR, json.dumps([VECTOR])])
def test_keychain_entry_that_is_not_a_bundle(stored, monkeypatch, caplog):
    _stored(
        monkeypatch,
        {"version": 2, "keychain_wrapped": True, "account": {"smart_account": "0x" + "1" * 40}},
    )
    monkeypatch.setattr(credentials_wrap, "unwrap_bundle", lambda _: stored)
    # The start stays unconfigured and says why.
    state = AgentState()
    assert not state.is_configured()
    assert not leaked(state.refused_phrase.tool_message(), caplog.text)
    # The fixed error, not the decode error (which is a ValueError too).
    with pytest.raises(ValueError) as info:
        state._configure_from_v2_credentials(credential_provider.get_credential_provider().load())
    assert str(info.value) == "The keychain entry for this bundle is not a JSON object."
    assert_clean(info.value, caplog.text)
