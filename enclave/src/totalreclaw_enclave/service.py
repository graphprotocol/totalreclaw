"""The complete service: every subsystem over one root, one database and one clock."""

from __future__ import annotations

from typing import TYPE_CHECKING

from starlette.applications import Starlette

from totalreclaw_enclave.connect import connect_subsystem
from totalreclaw_enclave.connections import connections_subsystem
from totalreclaw_enclave.connections_page import connections_page_subsystem
from totalreclaw_enclave.deps import build_deps
from totalreclaw_enclave.sealing import EnclaveSealer, sealing_subsystem
from totalreclaw_enclave.subsystems import default_subsystems
from totalreclaw_enclave.web import create_app

if TYPE_CHECKING:
    from totalreclaw_enclave.attestation import Attestor
    from totalreclaw_enclave.clock import Clock
    from totalreclaw_enclave.deps import RootProvider
    from totalreclaw_enclave.settings import Settings


def service_app(
    settings: Settings, root_provider: RootProvider, attestor: Attestor, *, clock: Clock | None = None
) -> Starlette:
    """The app that ``__main__`` serves. The root is fetched when the app starts, not here."""
    sealer = EnclaveSealer(root_provider)
    deps = build_deps(
        settings, clock=clock, root_provider=root_provider, sealer=sealer, vault_hasher=sealer.vault_hash
    )
    # Sealing first: every later lifespan finds the root loaded.
    parts = (
        sealing_subsystem(sealer),
        *default_subsystems(),
        connect_subsystem(attestor),
        connections_page_subsystem(attestor),
        connections_subsystem(),
    )
    return create_app(settings, deps, subsystems=parts)
