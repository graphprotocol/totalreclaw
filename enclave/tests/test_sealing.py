from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import pickle
from collections.abc import Callable
from pathlib import Path

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from tests.support import MEMORY_TEXT, VAULT_A, VAULT_B, prod_env, staging_env
from totalreclaw_enclave.audit import AuditLogger, unkeyed_vault_hash
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.deps import Deps, NotConfiguredError, RootProvider, Sealer, build_deps
from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.sealing import (
    DEV_ROOT,
    DEV_ROOT_ID,
    DevRootProvider,
    EnclaveSealer,
    RootProviderError,
    SealFormatError,
    SealingError,
    SealingNotReady,
    SealOpenError,
    aad_for,
    root_provider_for,
    sealing_subsystem,
)
from totalreclaw_enclave.settings import Settings, load_settings
from totalreclaw_enclave.subsystems import default_subsystems
from totalreclaw_enclave.web import create_app

BUNDLE_AAD = aad_for("vaults", "sealed_bundle", VAULT_A)
OTHER_ROOT = bytes([0x42]) * 32


class FixedRootProvider:
    """Test provider: a fixed root; records every buffer it hands out."""

    kind = "test"

    def __init__(self, root: bytes = OTHER_ROOT) -> None:
        self._root = root
        self.handed_out: list[bytearray] = []

    async def get_root(self) -> bytearray:
        await asyncio.sleep(0)
        buffer = bytearray(self._root)
        self.handed_out.append(buffer)
        return buffer


class BytesRootProvider:
    kind = "test"

    async def get_root(self) -> bytes:
        return OTHER_ROOT


async def loaded(provider: RootProvider) -> EnclaveSealer:
    sealer = EnclaveSealer(provider)
    await sealer.load()
    return sealer


def test_aad_for_names_table_column_and_row() -> None:
    assert BUNDLE_AAD == b"vaults.sealed_bundle:" + VAULT_A.encode()
    assert aad_for("ingest_queue", "sealed_payload", "ing-1") == b"ingest_queue.sealed_payload:ing-1"
    for table, column, row in [
        ("Vaults", "sealed_bundle", "x"),
        ("vaults", "sealed.bundle", "x"),
        ("vaults", "sealed_bundle", ""),
        ("vaults", "sealed_bundle", 7),
        ("vaults", "sealed_bundle", "x\ud800"),
    ]:
        with pytest.raises(SealingError):
            aad_for(table, column, row)


def test_dev_root_is_a_public_constant_handed_out_as_fresh_buffers(dev_settings: Settings) -> None:
    assert DEV_ROOT == hashlib.sha256(b"tr-enclave-dev-root-v1").digest()
    provider = root_provider_for(dev_settings)
    assert isinstance(provider, DevRootProvider) and isinstance(provider, RootProvider)
    assert provider.kind == "dev" and repr(provider) == "DevRootProvider()"
    first, second = asyncio.run(provider.get_root()), asyncio.run(provider.get_root())
    assert isinstance(first, bytearray) and first == bytearray(DEV_ROOT) and first is not second


@pytest.mark.parametrize("env_builder", [staging_env, prod_env])
def test_dev_root_is_refused_outside_dev(
    tmp_path: Path, env_builder: Callable[[Path], dict[str, str]]
) -> None:
    settings = load_settings(env_builder(tmp_path))
    with pytest.raises(RootProviderError, match="unless ENCLAVE_ENV=dev"):
        DevRootProvider(settings)


async def test_sealer_fetches_the_root_lazily_once_and_wipes_the_buffer() -> None:
    provider = FixedRootProvider()
    sealer = EnclaveSealer(provider)
    assert isinstance(sealer, Sealer)
    assert provider.handed_out == [] and not sealer.ready
    with pytest.raises(SealingNotReady):
        sealer.seal_for_vault(VAULT_A, b"x", aad=BUNDLE_AAD)
    await asyncio.gather(sealer.load(), sealer.load(), sealer.load())
    await sealer.load()
    assert sealer.ready and len(provider.handed_out) == 1
    assert provider.handed_out[0] == bytearray(32)


async def test_provider_must_return_a_valid_bytearray() -> None:
    with pytest.raises(RootProviderError, match="bytearray"):
        await loaded(BytesRootProvider())  # type: ignore[arg-type]
    short = FixedRootProvider(root=bytes([0x42]) * 31)
    with pytest.raises(RootProviderError, match="invalid root"):
        await loaded(short)
    assert short.handed_out[0] == bytearray(31)


class SlowRootProvider:
    """Fails once if asked to, then hands out the root when ``release`` is set."""

    kind = "ckd"

    def __init__(self, *, fail_first: bool = False) -> None:
        self.release, self.asked = asyncio.Event(), asyncio.Event()
        self.handed_out: list[bytearray] = []
        self.fail = fail_first

    async def get_root(self) -> bytearray:
        self.asked.set()
        if self.fail:
            self.fail = False
            raise ConnectionError("no answer")
        await self.release.wait()
        self.handed_out.append(bytearray(OTHER_ROOT))
        return self.handed_out[-1]


async def test_a_failed_fetch_can_be_tried_again() -> None:
    provider = SlowRootProvider(fail_first=True)
    provider.release.set()
    sealer = EnclaveSealer(provider)
    with pytest.raises(ConnectionError):
        await sealer.load()
    assert not sealer.ready
    await sealer.load()
    assert sealer.ready


async def test_close_while_the_root_is_loading_keeps_nothing() -> None:
    provider = SlowRootProvider()
    sealer = EnclaveSealer(provider)
    loads = [asyncio.create_task(sealer.load()) for _ in range(2)]
    await provider.asked.wait()
    sealer.close()
    provider.release.set()
    results = await asyncio.gather(*loads, return_exceptions=True)
    assert [type(result) for result in results] == [SealingNotReady, SealingNotReady]
    assert not sealer.ready and provider.handed_out == [bytearray(32)]


async def test_the_sealer_cannot_be_copied_or_pickled() -> None:
    sealer = await loaded(FixedRootProvider())
    for attempt in (copy.copy, copy.deepcopy, pickle.dumps):
        with pytest.raises(TypeError, match="cannot be pickled or copied"):
            attempt(sealer)


async def test_snapshot_scope_and_the_size_limit() -> None:
    sealer = await loaded(FixedRootProvider())
    limit = 16 * 1024 * 1024
    sealed = sealer.seal_for_snapshot(b"page", aad=b"snapshot:1")
    assert sealer.open_for_snapshot(sealed, aad=b"snapshot:1") == b"page"
    with pytest.raises(SealOpenError):
        sealer.open_for_instance(sealed, aad=b"snapshot:1")
    with pytest.raises(SealingError, match="16 MiB"):
        sealer.seal_for_snapshot(bytes(limit + 1), aad=b"snapshot:1")
    with pytest.raises(SealFormatError):
        sealer.open_for_snapshot(b"\x01" + bytes(limit + 41), aad=b"snapshot:1")


async def test_restart_with_the_same_root_opens_and_a_wrong_root_fails(dev_settings: Settings) -> None:
    sealed = (await loaded(DevRootProvider(dev_settings))).seal_for_vault(VAULT_A, b"bundle", aad=BUNDLE_AAD)
    restarted = await loaded(DevRootProvider(dev_settings))
    assert restarted.open_for_vault(VAULT_A, sealed, aad=BUNDLE_AAD) == b"bundle"
    with pytest.raises(SealOpenError):
        (await loaded(FixedRootProvider())).open_for_vault(VAULT_A, sealed, aad=BUNDLE_AAD)


async def test_scope_aad_and_tampering_are_rejected_without_leaking() -> None:
    sealer = await loaded(FixedRootProvider())
    sealed = sealer.seal_for_vault(VAULT_A, MEMORY_TEXT.encode(), aad=BUNDLE_AAD)
    instance = sealer.seal_for_instance(b"tls key", aad=b"instance:tls")
    assert sealer.open_for_instance(instance, aad=b"instance:tls") == b"tls key"
    attempts = [
        (SealOpenError, lambda: sealer.open_for_vault(VAULT_B, sealed, aad=BUNDLE_AAD)),
        (
            SealOpenError,
            lambda: sealer.open_for_vault(VAULT_A, sealed, aad=aad_for("vaults", "sealed_bundle", VAULT_B)),
        ),
        (SealOpenError, lambda: sealer.open_for_instance(sealed, aad=BUNDLE_AAD)),
        (SealOpenError, lambda: sealer.open_for_snapshot(instance, aad=b"instance:tls")),
        (SealOpenError, lambda: sealer.open_for_vault(VAULT_A, sealed[:-1], aad=BUNDLE_AAD)),
        (SealFormatError, lambda: sealer.open_for_vault(VAULT_A, b"\x02" + sealed[1:], aad=BUNDLE_AAD)),
        (SealFormatError, lambda: sealer.open_for_vault(VAULT_A, sealed[:40], aad=BUNDLE_AAD)),
        (SealingError, lambda: sealer.seal_for_vault(VAULT_A.upper(), b"x", aad=BUNDLE_AAD)),
        (SealingError, lambda: sealer.seal_for_vault(VAULT_A, b"x", aad=b"")),
    ]
    for expected, attempt in attempts:
        with pytest.raises(expected) as excinfo:
            attempt()
        exc = excinfo.value
        assert isinstance(exc, SafeMessageError) and exc.__cause__ is None and exc.__suppress_context__
        assert MEMORY_TEXT[:12] not in str(exc) and VAULT_A[2:12] not in str(exc)


async def test_vault_hash_is_root_keyed_and_feeds_the_audit_log(db: Database, clock: FixedClock) -> None:
    sealer = await loaded(FixedRootProvider())
    keyed = sealer.vault_hash(VAULT_A)
    assert len(keyed) == 16 and keyed != unkeyed_vault_hash(VAULT_A)
    assert keyed == (await loaded(FixedRootProvider())).vault_hash(VAULT_A)
    assert keyed != (await loaded(FixedRootProvider(root=bytes(range(32))))).vault_hash(VAULT_A)
    await AuditLogger(db, clock, sealer.vault_hash).record(
        "vault.paired", vault_id=VAULT_A.upper().replace("0X", "0x")
    )
    row = await db.fetchone("SELECT vault_hash FROM audit_log WHERE event = 'vault.paired'")
    assert row is not None and row["vault_hash"] == keyed


async def test_row_and_token_codes_come_from_the_root() -> None:
    sealer = await loaded(FixedRootProvider())
    assert len(sealer.row_mac(b"row")) == len(sealer.token_mac(b"row")) == 32
    assert sealer.row_mac(b"row") == (await loaded(FixedRootProvider())).row_mac(b"row")
    assert sealer.row_mac(b"row") != sealer.token_mac(b"row")


async def test_close_wipes_the_root_and_load_can_run_again() -> None:
    provider = FixedRootProvider()
    sealer = await loaded(provider)
    root_id = sealer.root_id()
    assert repr(sealer) == "EnclaveSealer(root_kind='test', ready=True)"
    sealer.close()
    sealer.close()
    assert not sealer.ready and repr(sealer) == "EnclaveSealer(root_kind='test', ready=False)"
    for attempt in (
        lambda: sealer.root_id(),
        lambda: sealer.vault_hash(VAULT_A),
        lambda: sealer.row_mac(b"x"),
        lambda: sealer.token_mac(b"x"),
        lambda: sealer.open_for_instance(b"x" * 41, aad=b"a"),
    ):
        with pytest.raises(SealingNotReady):
            attempt()
    await sealer.load()
    assert sealer.root_id() == root_id and len(provider.handed_out) == 2


def _sealed_app(
    settings: Settings, clock: FixedClock, provider: RootProvider
) -> tuple[Starlette, Deps, EnclaveSealer]:
    sealer = EnclaveSealer(provider)
    deps = build_deps(
        settings, clock=clock, root_provider=provider, sealer=sealer, vault_hasher=sealer.vault_hash
    )
    app = create_app(settings, deps, subsystems=(sealing_subsystem(sealer), *default_subsystems()))
    return app, deps, sealer


async def test_sealing_lifespan_loads_the_root_first_and_audits_it(
    dev_settings: Settings, clock: FixedClock
) -> None:
    app, deps, sealer = _sealed_app(dev_settings, clock, DevRootProvider(dev_settings))
    with TestClient(app) as client:
        assert sealer.ready
        assert client.get("/healthz").status_code == 200
        root_id = sealer.root_id()
        assert deps.audit.vault_hash(VAULT_A) == sealer.vault_hash(VAULT_A) != unkeyed_vault_hash(VAULT_A)
    assert not sealer.ready
    await deps.db.open(now=clock.now())
    try:
        rows = await deps.db.fetchall("SELECT event, details FROM audit_log ORDER BY rowid")
    finally:
        await deps.db.close()
    assert [r["event"] for r in rows] == ["enclave.boot", "sealing.ready"]
    assert json.loads(rows[1]["details"]) == {"root_kind": "dev", "root_id": root_id}


def test_a_database_belongs_to_one_root(dev_settings: Settings, clock: FixedClock) -> None:
    for _ in range(2):
        app, _deps, _sealer = _sealed_app(dev_settings, clock, DevRootProvider(dev_settings))
        with TestClient(app) as client:
            assert client.get("/healthz").status_code == 200
    app, _deps, sealer = _sealed_app(dev_settings, clock, FixedRootProvider())
    with pytest.raises(RootProviderError, match="another sealing root"), TestClient(app):
        pass
    assert not sealer.ready


def test_sealing_lifespan_refuses_the_dev_root_outside_dev(
    tmp_path: Path, dev_settings: Settings, clock: FixedClock
) -> None:
    staging = load_settings(staging_env(tmp_path))
    app, _deps, sealer = _sealed_app(staging, clock, DevRootProvider(dev_settings))
    with pytest.raises(RootProviderError, match="this kind of root"), TestClient(app):
        pass
    assert not sealer.ready


def test_production_refuses_the_root_of_the_key_service(tmp_path: Path, clock: FixedClock) -> None:
    provider = FixedRootProvider()
    provider.kind = "dstack-kms"
    app, _deps, sealer = _sealed_app(load_settings(prod_env(tmp_path)), clock, provider)
    with pytest.raises(RootProviderError, match="this kind of root"), TestClient(app):
        pass
    assert provider.handed_out == [] and not sealer.ready


class SpoofedDevRootProvider:
    """Claims to be the CKD provider but hands out the public dev root."""

    kind = "ckd"

    async def get_root(self) -> bytearray:
        return bytearray(DEV_ROOT)


def test_sealing_lifespan_refuses_the_dev_root_by_value_outside_dev(
    tmp_path: Path, clock: FixedClock
) -> None:
    prod_like = load_settings(prod_env(tmp_path))
    app, _deps, sealer = _sealed_app(prod_like, clock, SpoofedDevRootProvider())
    with pytest.raises(RootProviderError, match="unless ENCLAVE_ENV=dev"), TestClient(app):
        pass
    assert not sealer.ready
    assert DEV_ROOT_ID == asyncio.run(_root_id_of(SpoofedDevRootProvider()))


async def _root_id_of(provider: RootProvider) -> str:
    return (await loaded(provider)).root_id()


def test_sealing_lifespan_refuses_a_sealer_that_deps_does_not_carry(
    dev_settings: Settings, deps: Deps
) -> None:
    stray = EnclaveSealer(DevRootProvider(dev_settings))
    app = create_app(dev_settings, deps, subsystems=(sealing_subsystem(stray),))
    with pytest.raises(NotConfiguredError, match="deps.sealer"), TestClient(app):
        pass
