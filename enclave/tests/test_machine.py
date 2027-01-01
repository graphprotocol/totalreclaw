"""The proof of the machine, its identity and the staging root, against a fake dstack socket."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from tests.fake_machine import COMPOSE_HASH, OS_IMAGE_HASH, FakeMachine, fake_machine
from tests.support import prod_env, staging_env
from totalreclaw_enclave import __main__ as entry
from totalreclaw_enclave import machine as machine_module
from totalreclaw_enclave.attestation import AttestorError, TdxAttestor, attestor_for
from totalreclaw_enclave.machine import Machine, MachineError, with_identity
from totalreclaw_enclave.sealing import DstackRootProvider, RootProviderError, root_provider_for
from totalreclaw_enclave.settings import Settings, load_settings
from totalreclaw_enclave.wellknown import ENCLAVE_DOC_PATH

HASHES = ("ENCLAVE_COMPOSE_HASH", "ENCLAVE_OS_IMAGE_HASH")


@pytest.fixture
def box(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeMachine]:
    with fake_machine() as machine:
        monkeypatch.setattr(machine_module, "SOCKET", machine.path)
        yield machine


@pytest.fixture
def staging(tmp_path: Path) -> Settings:
    return load_settings(staging_env(tmp_path))


def without_hashes(env: dict[str, str]) -> dict[str, str]:
    return {name: value for name, value in env.items() if name not in HASHES}


def test_the_hashes_come_from_the_machine(box: FakeMachine, tmp_path: Path) -> None:
    settings = load_settings(with_identity(without_hashes(staging_env(tmp_path))))
    assert (settings.compose_hash, settings.os_image_hash) == (COMPOSE_HASH, OS_IMAGE_HASH)


@pytest.mark.parametrize("name", HASHES)
def test_a_hash_that_somebody_sets_is_refused(box: FakeMachine, tmp_path: Path, name: str) -> None:
    for env in (staging_env(tmp_path), prod_env(tmp_path)):
        with pytest.raises(MachineError, match=name):
            with_identity(without_hashes(env) | {name: COMPOSE_HASH})
    assert box.seen == []


def test_dev_asks_no_machine(box: FakeMachine) -> None:
    assert with_identity({"ENCLAVE_ENV": "dev"}) == {"ENCLAVE_ENV": "dev"}
    assert box.seen == []


@pytest.mark.parametrize("found", [None, "", "1c" * 31, "zz" * 32, 7])
def test_an_odd_identity_stops_the_start(box: FakeMachine, tmp_path: Path, found: Any) -> None:
    box.changed["Info"] = {"compose_hash": found}
    with pytest.raises(MachineError):
        with_identity(without_hashes(staging_env(tmp_path)))


async def test_a_quote_is_over_the_data_that_was_asked_for(box: FakeMachine, staging: Settings) -> None:
    attestor = attestor_for(staging)
    assert isinstance(attestor, TdxAttestor) and attestor.kind == "tdx"
    data = bytes(range(64))
    quote = await attestor.quote(data)
    assert data in quote.quote and quote.event_log == "[]"
    assert box.seen == [("GetQuote", {"report_data": data.hex()})]
    assert await attestor.collateral() is None
    with pytest.raises(AttestorError):
        await attestor.quote(data[:63])


@pytest.mark.parametrize(
    "change",
    [{"quote": "04" * 700}, {"quote": "xx"}, {"quote": None}, {"event_log": None}, {"event_log": []}],
)
async def test_another_quote_is_refused(box: FakeMachine, staging: Settings, change: dict[str, Any]) -> None:
    box.changed["GetQuote"] = change
    with pytest.raises(MachineError):
        await attestor_for(staging).quote(bytes(range(64)))


async def test_the_staging_root_stays_the_same_when_the_key_service_changes_its_keys(
    box: FakeMachine, staging: Settings
) -> None:
    provider = root_provider_for(staging)
    assert isinstance(provider, DstackRootProvider) and provider.kind == "dstack-kms"
    first = await provider.get_root()
    assert isinstance(first, bytearray) and len(first) == 32 and first.hex() not in repr(provider)
    box.epochs = (2, 1)
    assert await provider.get_root() == first
    assert box.seen[0] == (
        "GetKey",
        {
            "path": staging.derivation_root,
            "purpose": "sealing-root",
            "algorithm": "ed25519",
            "root_epoch": 0,
            "app_epoch": 0,
        },
    )


@pytest.mark.parametrize(
    "change", [{"root_epoch": 1}, {"app_epoch": 1}, {"key": "11" * 31}, {"key": "00" * 32}, {"key": None}]
)
async def test_another_root_is_refused(box: FakeMachine, staging: Settings, change: dict[str, Any]) -> None:
    box.changed["GetKey"] = change
    with pytest.raises(MachineError):
        await root_provider_for(staging).get_root()


async def test_production_takes_no_root_from_the_key_service(
    box: FakeMachine, tmp_path: Path, dev_settings: Settings
) -> None:
    production = load_settings(prod_env(tmp_path))
    with pytest.raises(RootProviderError, match="ENC-11"):
        root_provider_for(production)
    for settings in (production, dev_settings):
        with pytest.raises(RootProviderError):
            DstackRootProvider(settings)
    with pytest.raises(AttestorError):
        TdxAttestor(dev_settings)
    assert box.seen == []


async def test_trouble_with_the_socket_has_a_fixed_text(box: FakeMachine, tmp_path: Path) -> None:
    box.status = 400
    with pytest.raises(MachineError) as refused:
        await Machine().call("GetKey", {"path": "x"})
    assert "secret-detail" not in str(refused.value) and refused.value.__cause__ is None
    with pytest.raises(MachineError):
        await Machine(tmp_path / "none.sock").call("Info", {})


def test_staging_starts_with_the_machine(
    box: FakeMachine, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, restore_logging: None
) -> None:
    monkeypatch.delenv("TOTALRECLAW_SERVER_URL")  # set by conftest.py; the service refuses it
    for name, value in without_hashes(staging_env(tmp_path)).items():
        monkeypatch.setenv(name, value)
    started: list[Starlette] = []
    monkeypatch.setattr(entry.uvicorn, "run", lambda app, **_kwargs: started.append(app))
    assert entry.main() == 0
    with TestClient(started[0], base_url="https://enclave-staging.totalreclaw.xyz") as client:
        assert client.app.state.deps.sealer.root_kind == "dstack-kms"  # type: ignore[attr-defined]
        assert client.get("/healthz").status_code == 200
        assert COMPOSE_HASH in client.get(ENCLAVE_DOC_PATH).text


def test_production_does_not_start(
    box: FakeMachine, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("TOTALRECLAW_SERVER_URL")
    for name, value in without_hashes(prod_env(tmp_path)).items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(entry.uvicorn, "run", lambda *a, **k: pytest.fail("uvicorn must not start"))
    assert entry.main() == 2
    assert "ENC-11" in capsys.readouterr().err
