"""Dependency container passed to every subsystem.

``Deps`` is built once per process (``build_deps``) and handed to each
``Subsystem.routes`` / ``Subsystem.lifespan`` factory. Later leaves add
fields with defaults (never reorder existing ones).

``RootProvider`` and ``Sealer`` are the sealing interfaces. ENC-3 implements
them in ``totalreclaw_enclave.sealing`` (``DevRootProvider``,
``EnclaveSealer``) and ``__main__`` passes them to ``build_deps``; ENC-11 adds
the CKD root provider.

``create_app`` calls every ``routes(settings, deps)`` factory before the
lifespan runs, so ``Deps`` exists before any root does. A ``Sealer`` (and a
root-keyed ``vault_hasher``) must therefore hold the async ``RootProvider``
and fetch the root lazily, never at construction.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Protocol, runtime_checkable

from totalreclaw_enclave.audit import AuditLogger, VaultHasher, unkeyed_vault_hash
from totalreclaw_enclave.clock import Clock, SystemClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.settings import Settings

if TYPE_CHECKING:
    from totalreclaw_enclave.mcp.auth import TokenResolver
    from totalreclaw_enclave.rows import SignedRows


class NotConfiguredError(SafeMessageError):
    """A subsystem asked for a dependency this build has not wired yet."""


@runtime_checkable
class RootProvider(Protocol):
    """Source of the 32-byte sealing root (spec §8 "Key handling").

    ``kind`` is ``"dev"`` (deterministic test root, ``ENCLAVE_ENV=dev`` only;
    ENC-3), ``"dstack-kms"`` (the machine's key service, staging only) or
    ``"ckd"`` (NEAR MPC CKD; ENC-11). The root lives in memory only.
    ``get_root`` returns a fresh ``bytearray`` on every call; the caller copies
    it into ``totalreclaw_core.SealingKeyring``, which overwrites it in place.
    """

    kind: str

    async def get_root(self) -> bytearray: ...


@runtime_checkable
class Sealer(Protocol):
    """XChaCha20-Poly1305 app sealing (spec §3.1; ENC-3).

    Per-vault key = HKDF(root, "tr-enclave-seal-v1" || vault_id); per-instance
    key = HKDF(root, "tr-enclave-seal-v1" || "instance"). ``open_*`` raises
    ``sealing.SealOpenError`` on any AEAD failure (wrong root, tampered blob,
    wrong ``aad``).
    """

    def seal_for_vault(self, vault_id: str, plaintext: bytes, *, aad: bytes) -> bytes: ...

    def open_for_vault(self, vault_id: str, sealed: bytes, *, aad: bytes) -> bytes: ...

    def seal_for_instance(self, plaintext: bytes, *, aad: bytes) -> bytes: ...

    def open_for_instance(self, sealed: bytes, *, aad: bytes) -> bytes: ...

    def row_mac(self, message: bytes) -> bytes: ...

    def token_mac(self, message: bytes) -> bytes: ...


@dataclass(frozen=True, slots=True)
class Deps:
    settings: Settings
    db: Database
    clock: Clock
    audit: AuditLogger
    root_provider: RootProvider | None = None
    sealer: Sealer | None = None
    # Access token -> vault for POST /mcp. None: every /mcp request gets 401.
    token_resolver: TokenResolver | None = None
    # Called with a vault whose keys were just deleted.
    on_vault_removed: list[Callable[[str], None]] = field(default_factory=list)

    def vault_removed(self, vault_id: str) -> None:
        for tell in self.on_vault_removed:
            tell(vault_id)

    def require_root_provider(self) -> RootProvider:
        if self.root_provider is None:
            raise NotConfiguredError("no RootProvider is wired (ENC-3 / ENC-11)")
        return self.root_provider

    def signed_rows(self) -> SignedRows:
        from totalreclaw_enclave.rows import SignedRows, row_epoch

        epoch = row_epoch(session_keys=self.settings.session_keys)
        return SignedRows(self.require_sealer(), self.audit, epoch=epoch)

    def require_sealer(self) -> Sealer:
        if self.sealer is None:
            raise NotConfiguredError("no Sealer is wired (ENC-3)")
        return self.sealer


def build_deps(
    settings: Settings,
    *,
    clock: Clock | None = None,
    root_provider: RootProvider | None = None,
    sealer: Sealer | None = None,
    vault_hasher: VaultHasher = unkeyed_vault_hash,
    token_resolver: TokenResolver | None = None,
) -> Deps:
    """Construct (not open) the process dependencies. ``create_app`` opens the DB.

    ``service.service_app`` passes the root provider, the sealer and its vault
    hasher. With a sealer, ``POST /mcp`` accepts the tokens of the sign-in server.
    """
    clock = clock if clock is not None else SystemClock()
    db = Database(settings.db_path)
    audit = AuditLogger(db, clock, vault_hasher)
    if token_resolver is None and sealer is not None:
        from totalreclaw_enclave.mcp.auth import mcp_resource_url
        from totalreclaw_enclave.oauth.resolver import StoreTokenResolver
        from totalreclaw_enclave.rows import SignedRows, row_epoch

        token_resolver = StoreTokenResolver(
            db,
            clock,
            SignedRows(sealer, audit, epoch=row_epoch(session_keys=settings.session_keys)),
            resource=mcp_resource_url(settings),
            grant_max_age_s=settings.grant_max_age_days * 86400,
        )
    return Deps(
        settings=settings,
        db=db,
        clock=clock,
        audit=audit,
        root_provider=root_provider,
        sealer=sealer,
        token_resolver=token_resolver,
    )
