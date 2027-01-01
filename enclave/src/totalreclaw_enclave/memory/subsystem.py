"""``POST /mcp`` with the memory tools."""

from __future__ import annotations

from collections.abc import Sequence
from contextlib import AbstractAsyncContextManager
from typing import TYPE_CHECKING

from starlette.routing import BaseRoute

from totalreclaw_enclave.mcp.endpoint import mcp_subsystem
from totalreclaw_enclave.memory.tools import MemoryTools
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings


def memory_subsystems() -> tuple[Subsystem, Subsystem]:
    """The sessions of the vaults, then the endpoint: requests end before the sessions do."""
    built: list[MemoryTools] = []

    def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
        built.append(MemoryTools(settings, deps))
        return []

    def lifespan(_settings: Settings, _deps: Deps) -> AbstractAsyncContextManager[None]:
        return built[0].running()

    return (
        Subsystem(name="memory", routes=routes, lifespan=lifespan),
        mcp_subsystem(tools=lambda _settings, _deps: built[0].specs()),
    )
