"""App sealing of the enclave's sealed state (spec §3.1, §8; ENC-3).

Sensitive columns and database snapshots are sealed with XChaCha20-Poly1305
by ``totalreclaw_core.SealingKeyring`` (Rust). Its keys are derived from one
32-byte root supplied by a ``RootProvider``:

* ``DevRootProvider`` (``kind = "dev"``): ``SHA-256("tr-enclave-dev-root-v1")``.
  The value is public, so anything sealed under it is readable by anyone.
  It is refused unless ``ENCLAVE_ENV=dev``.
* ``DstackRootProvider`` (``kind = "dstack-kms"``): a key that the key service of
  dstack gives to each approved version of this program. ``ENCLAVE_ENV=staging`` only.
* The NEAR MPC CKD provider (``kind = "ckd"``) for prod (ENC-11, which also
  extends ``root_provider_for``).

The root is fetched lazily. ``create_app`` builds routes before the lifespan
runs, so ``EnclaveSealer`` holds only the provider until ``load()``, which the
``sealing`` subsystem's lifespan calls first at startup. The provider returns
a fresh ``bytearray``; ``SealingKeyring`` copies it into Rust and overwrites it
in place, so Python holds no copy of the root once ``load()`` returns. Only the
text of the answer of dstack's socket stays in memory until Python frees it.

Every sealed value is bound to where it is stored. The ``aad`` argument is
``aad_for(table, column, row_key)``:

=================================  ===================================================
Column                             ``aad``
=================================  ===================================================
``vaults.sealed_bundle``           ``aad_for("vaults", "sealed_bundle", vault_id)``
``conversations.sealed_slot``      ``aad_for("conversations", "sealed_slot", conversation_id)``
``ingest_queue.sealed_payload``    ``aad_for("ingest_queue", "sealed_payload", ingest_id)``
=================================  ===================================================

Python-side zeroization is best effort (spec §10): opened plaintext comes back
as ``bytes``.
Exceptions are ``SealingError`` subclasses whose messages are constants.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import sqlite3
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from typing import TYPE_CHECKING, Final, NoReturn

from totalreclaw_core import SealingKeyring

from totalreclaw_enclave.deps import NotConfiguredError
from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.machine import Machine, MachineError, hex_bytes
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.db import Database
    from totalreclaw_enclave.deps import Deps, RootProvider
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

# Public by design: the dev root protects nothing. Never used outside dev.
DEV_ROOT: Final = hashlib.sha256(b"tr-enclave-dev-root-v1").digest()
# Its public fingerprint. The sealing lifespan refuses any provider (whatever
# its ``kind``) whose root has this id outside ENCLAVE_ENV=dev.
DEV_ROOT_ID: Final = SealingKeyring(bytearray(DEV_ROOT)).root_id()
_DEV_ROOT_REFUSED: Final = "the dev root provider is refused unless ENCLAVE_ENV=dev"

_ROOT_KINDS: Final = {"dev": {"dev"}, "staging": {"dstack-kms", "ckd"}, "prod": {"ckd"}}

_AAD_NAME = re.compile(r"[a-z][a-z_]{0,39}")


class SealingError(SafeMessageError):
    """A sealing operation failed. The message is a constant."""


class SealingNotReady(SealingError):
    """The root is not loaded (before ``load()`` or after ``close()``)."""


class SealOpenError(SealingError):
    """AEAD authentication failed: wrong root, wrong scope, wrong aad, or tampered."""


class SealFormatError(SealingError):
    """The sealed value has a wrong length or an unknown version."""


class RootProviderError(SealingError):
    """No usable root provider (wrong environment, or an invalid root)."""


class OtherRootError(RootProviderError):
    """The database was sealed with another root."""


_CODES: Final[dict[str, tuple[type[SealingError], str]]] = {
    "invalid_root": (RootProviderError, "the root provider returned an invalid root"),
    "invalid_vault_id": (SealingError, "vault_id must be 0x followed by 40 lowercase hex characters"),
    "invalid_aad": (SealingError, "aad must be 1 to 1024 bytes"),
    "invalid_plaintext": (SealingError, "plaintext exceeds the 16 MiB sealing limit"),
    "seal_malformed": (SealFormatError, "sealed value has a wrong length or an unknown version"),
    "seal_open_failed": (
        SealOpenError,
        "sealed value failed authentication (wrong root, scope or aad, or tampered)",
    ),
    "keyring_closed": (SealingNotReady, "the sealing root is not loaded"),
}


@contextmanager
def _translated() -> Iterator[None]:
    """Map core's ``ValueError("<code>: ...")`` to a ``SealingError``."""
    try:
        yield
    except ValueError as exc:
        cls, message = _CODES.get(str(exc).split(":", 1)[0], (SealingError, "sealing failed"))
        raise cls(message) from None


def aad_for(table: str, column: str, row_key: str) -> bytes:
    """``b"<table>.<column>:<row_key>"``: binds a sealed value to its storage slot."""
    if not _AAD_NAME.fullmatch(table) or not _AAD_NAME.fullmatch(column):
        raise SealingError("aad table and column must be lowercase identifiers")
    if not isinstance(row_key, str) or not row_key:
        raise SealingError("aad row_key must be a string and not empty")
    try:
        return f"{table}.{column}:{row_key}".encode()
    except UnicodeEncodeError:
        raise SealingError("aad row_key is not valid Unicode") from None


class DevRootProvider:
    """Deterministic public test root. ``ENCLAVE_ENV=dev`` only."""

    kind = "dev"

    def __init__(self, settings: Settings) -> None:
        if settings.env != "dev":
            raise RootProviderError(_DEV_ROOT_REFUSED)

    async def get_root(self) -> bytearray:
        return bytearray(DEV_ROOT)

    def __repr__(self) -> str:
        return "DevRootProvider()"


class DstackRootProvider:
    """A key from the key service of the machine, the same for each approved version of this program.

    Always from the first key epoch: a newer one would be another root, and nothing
    that is stored could be read with it. Only the path decides which key it is, so
    nothing else may ask for this path.
    """

    kind = "dstack-kms"

    def __init__(self, settings: Settings) -> None:
        if settings.env != "staging":
            raise RootProviderError("the key service of the machine is for ENCLAVE_ENV=staging only")
        self._path = settings.derivation_root
        self._machine = Machine()

    async def get_root(self) -> bytearray:
        # "ed25519" takes any 32 bytes as they are; the key signs nothing here.
        asked = {"path": self._path, "purpose": "sealing-root", "algorithm": "ed25519"}
        answer = await self._machine.call("GetKey", {**asked, "root_epoch": 0, "app_epoch": 0})
        root = hex_bytes(answer.get("key"))
        # A machine that leaves out the epochs did not read ours.
        if (answer.get("root_epoch"), answer.get("app_epoch")) != (0, 0) or len(root) != 32 or not any(root):
            raise MachineError("the key service gave another key than the one asked for")
        return root

    def __repr__(self) -> str:
        return "DstackRootProvider()"


def root_provider_for(settings: Settings) -> RootProvider:
    """The root provider for ``settings.env``. ENC-11 adds the CKD provider."""
    if settings.env == "dev":
        return DevRootProvider(settings)
    if settings.env == "staging":
        return DstackRootProvider(settings)
    raise RootProviderError(
        "no root provider for ENCLAVE_ENV=prod until the NEAR CKD provider lands (ENC-11)"
    )


class EnclaveSealer:
    """``deps.Sealer`` over ``SealingKeyring``; also the keyed audit ``VaultHasher``.

    Construction stores the provider only. ``load()`` fetches the root once
    (idempotent, safe to call concurrently); ``close()`` wipes it. Every other
    method raises ``SealingNotReady`` while no root is loaded.
    """

    def __init__(self, root_provider: RootProvider) -> None:
        self._provider = root_provider
        self._keyring: SealingKeyring | None = None
        self._lock = asyncio.Lock()
        self._closed_times = 0

    @property
    def root_kind(self) -> str:
        return self._provider.kind

    @property
    def ready(self) -> bool:
        return self._keyring is not None

    async def load(self) -> None:
        """Fetch the root. A ``close()`` while this waits wins: the root is wiped, not kept."""
        closed_times = self._closed_times
        async with self._lock:
            if self._keyring is not None:
                return
            self._still_open(closed_times)
            root = await self._provider.get_root()
            if type(root) is not bytearray:
                raise RootProviderError("RootProvider.get_root must return a bytearray")
            try:
                self._still_open(closed_times)
                with _translated():
                    self._keyring = SealingKeyring(root)
            finally:
                root[:] = bytes(len(root))

    def _still_open(self, closed_times: int) -> None:
        if self._closed_times != closed_times:
            raise SealingNotReady("the sealer was closed while the root was loading")

    def close(self) -> None:
        self._closed_times += 1
        keyring, self._keyring = self._keyring, None
        if keyring is not None:
            keyring.close()

    def _require(self) -> SealingKeyring:
        if self._keyring is None:
            raise SealingNotReady("the sealing root is not loaded")
        return self._keyring

    def seal_for_vault(self, vault_id: str, plaintext: bytes, *, aad: bytes) -> bytes:
        with _translated():
            return self._require().seal_vault(vault_id, plaintext, aad)

    def open_for_vault(self, vault_id: str, sealed: bytes, *, aad: bytes) -> bytes:
        with _translated():
            return self._require().open_vault(vault_id, sealed, aad)

    def seal_for_instance(self, plaintext: bytes, *, aad: bytes) -> bytes:
        with _translated():
            return self._require().seal_instance(plaintext, aad)

    def open_for_instance(self, sealed: bytes, *, aad: bytes) -> bytes:
        with _translated():
            return self._require().open_instance(sealed, aad)

    def seal_for_snapshot(self, plaintext: bytes, *, aad: bytes) -> bytes:
        with _translated():
            return self._require().seal_snapshot(plaintext, aad)

    def open_for_snapshot(self, sealed: bytes, *, aad: bytes) -> bytes:
        with _translated():
            return self._require().open_snapshot(sealed, aad)

    def vault_hash(self, vault_id: str) -> str:
        """``VaultHasher`` for ``AuditLogger``: HMAC-SHA256 keyed from the root, 16 hex."""
        with _translated():
            return self._require().vault_hash(vault_id)

    def row_mac(self, message: bytes) -> bytes:
        """Authentication code of a database row, 32 bytes. Compare it with ``hmac.compare_digest``."""
        with _translated():
            return self._require().row_mac(message)

    def token_mac(self, message: bytes) -> bytes:
        """A 32-byte value that only this root can calculate from ``message``."""
        with _translated():
            return self._require().token_mac(message)

    def root_id(self) -> str:
        """Public 16-hex fingerprint of the loaded root (logs, snapshot headers)."""
        with _translated():
            return self._require().root_id()

    def __reduce_ex__(self, _protocol: object) -> NoReturn:
        # Also what copy.copy and copy.deepcopy use.
        raise TypeError("EnclaveSealer cannot be pickled or copied")

    def __repr__(self) -> str:
        return f"EnclaveSealer(root_kind={self.root_kind!r}, ready={self.ready})"


async def _claim_database(db: Database, root_id: str) -> None:
    """Tie the database to this root at the first start; refuse another root later.

    With another root nothing in the database opens, and new values would be
    sealed next to the old ones under a second key.
    """

    def tx(conn: sqlite3.Connection) -> bool:
        conn.execute("INSERT OR IGNORE INTO enclave_root (only, root_id) VALUES (1, ?)", (root_id,))
        return bool(conn.execute("SELECT root_id FROM enclave_root").fetchone()[0] == root_id)

    if not await db.run(tx):
        raise OtherRootError("this database belongs to another sealing root")


def sealing_subsystem(sealer: EnclaveSealer) -> Subsystem:
    """No routes. The lifespan loads the root at startup and wipes it at shutdown.

    Register it first (``__main__`` does) so later lifespans find the root loaded.
    """

    @asynccontextmanager
    async def lifespan(settings: Settings, deps: Deps) -> AsyncIterator[None]:
        if deps.sealer is not sealer:
            raise NotConfiguredError("deps.sealer must be the sealer the sealing subsystem loads")
        if sealer.root_kind not in _ROOT_KINDS[settings.env] and settings.env != "dev":
            raise RootProviderError("this kind of root is refused for ENCLAVE_ENV")
        await sealer.load()
        try:
            root_id = sealer.root_id()
            # By value, not by label: a provider cannot pass the dev root off as "ckd".
            if root_id == DEV_ROOT_ID and settings.env != "dev":
                raise RootProviderError(_DEV_ROOT_REFUSED)
            await _claim_database(deps.db, root_id)
            logger.info("sealing.ready", extra={"root_kind": sealer.root_kind, "root_id": root_id})
            await deps.audit.record(
                "sealing.ready", details={"root_kind": sealer.root_kind, "root_id": root_id}
            )
            yield
        finally:
            sealer.close()

    return Subsystem(name="sealing", routes=lambda _settings, _deps: (), lifespan=lifespan)
