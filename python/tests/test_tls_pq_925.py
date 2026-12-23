"""Post-quantum TLS status of the host (#925).

``totalreclaw doctor`` says whether the interpreter's OpenSSL can offer
``X25519MLKEM768``, and the client logs one line when it cannot. Version
check only: Python cannot read the negotiated group.
"""
from __future__ import annotations

import asyncio
import json
import logging
import ssl

import pytest

from totalreclaw import cli as tr_cli
from totalreclaw import tls_info
from totalreclaw.relay import RelayClient

_OLD = ("OpenSSL 3.0.13 30 Jan 2024", (3, 0, 0, 13, 0))
_NEW = ("OpenSSL 3.5.9 1 Jul 2025", (3, 5, 0, 9, 0))


def _openssl(monkeypatch, pair) -> None:
    monkeypatch.setattr(ssl, "OPENSSL_VERSION", pair[0])
    monkeypatch.setattr(ssl, "OPENSSL_VERSION_INFO", pair[1])


@pytest.fixture(autouse=True)
def _fresh_notice(monkeypatch):
    monkeypatch.setattr(tls_info, "_notice_logged", False)
    monkeypatch.delenv("TOTALRECLAW_TLS_NOTICE", raising=False)


@pytest.mark.parametrize(
    "version, info, library, capable",
    [
        ("OpenSSL 3.0.13 30 Jan 2024", (3, 0, 0, 13, 0), "OpenSSL", False),
        ("OpenSSL 3.4.1 11 Feb 2025", (3, 4, 0, 1, 0), "OpenSSL", False),
        ("OpenSSL 3.5.0 8 Apr 2025", (3, 5, 0, 0, 0), "OpenSSL", True),
        ("OpenSSL 3.6.0 1 Oct 2025", (3, 6, 0, 0, 0), "OpenSSL", True),
        ("LibreSSL 4.0.0", (4, 0, 0, 0, 0), "LibreSSL", False),
        ("BoringSSL", (1, 1, 1, 0, 0), "other", False),
    ],
)
def test_status_is_read_from_the_library_version(monkeypatch, version, info, library, capable):
    _openssl(monkeypatch, (version, info))
    status = tls_info.tls_pq_status()
    assert status.openssl_version == version
    assert status.library == library
    assert status.version_tuple == info[:3]
    assert status.hybrid_capable is capable


def test_status_version_tuple_is_major_minor_fix(monkeypatch):
    _openssl(monkeypatch, _NEW)
    assert tls_info.tls_pq_status().version_tuple == (3, 5, 0)


def _healthy_doctor(monkeypatch, tmp_path, capsys, *, creds: bool):
    """Run doctor with a reachable relay and nothing else wrong."""
    import importlib

    import httpx

    class _Resp:
        status_code = 200

    class _Http:
        def __init__(self, *a, **k): ...
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def get(self, url): return _Resp()

    monkeypatch.setattr(httpx, "Client", _Http)
    real_import = importlib.import_module

    def _no_hermes(name, *a, **k):
        if name == "hermes_agent":
            raise ImportError(name)
        return real_import(name, *a, **k)

    monkeypatch.setattr(importlib, "import_module", _no_hermes)
    path = tmp_path / "credentials.json"
    if creds:
        path.write_text(json.dumps({
            "mnemonic": "abandon " * 11 + "about",
            "scope_address": "0x" + "ab" * 20,
        }))
    code = tr_cli.run_doctor(credentials_path=path, relay_url="http://relay.test")
    return code, capsys.readouterr().out


def test_doctor_old_openssl_is_an_advisory_not_an_issue(monkeypatch, tmp_path, capsys):
    _openssl(monkeypatch, _OLD)
    code, out = _healthy_doctor(monkeypatch, tmp_path, capsys, creds=True)
    assert code == 0 and "All checks passed" in out
    line = next(l for l in out.splitlines() if "TLS:" in l)
    assert "[WARN]" in line
    assert "OpenSSL 3.0.13 is older than 3.5, so it is assumed" in line
    assert "docs/guides/hermes-setup.md#post-quantum-tls" in line
    assert out.index("TLS:") < out.index("credentials.json")


def test_doctor_new_openssl(monkeypatch, tmp_path, capsys):
    _openssl(monkeypatch, _NEW)
    code, out = _healthy_doctor(monkeypatch, tmp_path, capsys, creds=True)
    line = next(l for l in out.splitlines() if "TLS:" in l)
    assert code == 0 and "[OK]" in line
    assert "OpenSSL 3.5.9 can offer X25519MLKEM768" in line
    assert "only if the relay offers it too" in line


def test_an_unchecked_library_is_unknown(monkeypatch):
    _openssl(monkeypatch, ("BoringSSL", (1, 1, 1, 0, 0)))
    message = tls_info.classical_tls_message(tls_info.tls_pq_status())
    assert "unknown" in message and "older than" not in message


def test_doctor_prints_tls_before_setup(monkeypatch, tmp_path, capsys):
    _openssl(monkeypatch, _OLD)
    code, out = _healthy_doctor(monkeypatch, tmp_path, capsys, creds=False)
    assert code == 2 and "TLS: OpenSSL 3.0.13" in out


def _notices(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == "totalreclaw.tls_info"]


def _open_pair_session(monkeypatch) -> None:
    import websockets

    from totalreclaw.pair.remote_client import open_remote_pair_session

    async def _no_network(*a, **k):
        raise ConnectionError("test")

    monkeypatch.setattr(websockets, "connect", _no_network)
    with pytest.raises(ConnectionError):
        asyncio.run(open_remote_pair_session(relay_base_url="ws://relay.test"))


@pytest.mark.parametrize("first", ["relay", "pair"])
def test_one_notice_per_process(monkeypatch, caplog, first):
    _openssl(monkeypatch, _OLD)
    with caplog.at_level(logging.INFO, logger="totalreclaw.tls_info"):
        if first == "pair":
            _open_pair_session(monkeypatch)
        RelayClient(relay_url="http://relay.test")
        RelayClient(relay_url="http://relay.test")
        _open_pair_session(monkeypatch)
    lines = _notices(caplog)
    assert len(lines) == 1
    assert "classical TLS" in lines[0] and "docs/" not in lines[0]


@pytest.mark.parametrize("pair, env", [(_NEW, None), (_OLD, "0")])
def test_no_notice(monkeypatch, caplog, pair, env):
    _openssl(monkeypatch, pair)
    if env is not None:
        monkeypatch.setenv("TOTALRECLAW_TLS_NOTICE", env)
    with caplog.at_level(logging.INFO, logger="totalreclaw.tls_info"):
        RelayClient(relay_url="http://relay.test")
    assert _notices(caplog) == []


@pytest.mark.parametrize("place", ["relay", "pair"])
def test_each_place_logs_on_its_own(monkeypatch, caplog, place):
    _openssl(monkeypatch, _OLD)
    with caplog.at_level(logging.INFO, logger="totalreclaw.tls_info"):
        if place == "relay":
            RelayClient(relay_url="http://relay.test")
        else:
            _open_pair_session(monkeypatch)
    assert len(_notices(caplog)) == 1
