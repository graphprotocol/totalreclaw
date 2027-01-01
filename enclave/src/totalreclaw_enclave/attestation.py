"""The proof that the connect page checks before it sends any key.

An ``Attestor`` returns a quote over 64 bytes that the caller chooses. ``kind``
is ``"dev"`` (a stand-in that no connect page accepts, ``ENCLAVE_ENV=dev`` only)
or ``"tdx"`` (the quote of the machine, staging and prod).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Protocol, runtime_checkable

from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.machine import Machine, MachineError, hex_bytes

if TYPE_CHECKING:
    from totalreclaw_enclave.settings import Settings

REPORT_DATA_BYTES: Final = 64
DEV_QUOTE_PREFIX: Final = b"tr-dev-quote"


class AttestorError(SafeMessageError):
    """No usable attestor."""


@dataclass(frozen=True, slots=True)
class Quote:
    quote: bytes
    event_log: str


@runtime_checkable
class Attestor(Protocol):
    kind: str

    async def quote(self, report_data: bytes) -> Quote: ...

    async def collateral(self) -> Mapping[str, str] | None:
        """What a verifier needs besides the quote, or ``None`` if this machine has none."""
        ...


class DevAttestor:
    """Repeats the report data. Proves nothing."""

    kind = "dev"

    def __init__(self, settings: Settings) -> None:
        if settings.env != "dev":
            raise AttestorError("the dev attestor is refused unless ENCLAVE_ENV=dev")

    async def quote(self, report_data: bytes) -> Quote:
        if len(report_data) != REPORT_DATA_BYTES:
            raise AttestorError("report data must be 64 bytes")
        return Quote(DEV_QUOTE_PREFIX + report_data, "[]")

    async def collateral(self) -> Mapping[str, str] | None:
        return None


class TdxAttestor:
    """The quote of this machine. Anybody can check it against Intel's certificates."""

    kind = "tdx"

    def __init__(self, settings: Settings) -> None:
        if settings.env == "dev":
            raise AttestorError("the quote of the machine is not for ENCLAVE_ENV=dev")
        self._machine = Machine()

    async def quote(self, report_data: bytes) -> Quote:
        if len(report_data) != REPORT_DATA_BYTES:
            raise AttestorError("report data must be 64 bytes")
        answer = await self._machine.call("GetQuote", {"report_data": report_data.hex()})
        quote, event_log = hex_bytes(answer.get("quote")), answer.get("event_log")
        if report_data not in quote or not isinstance(event_log, str):
            raise MachineError("the machine gave a quote over something else")
        return Quote(bytes(quote), event_log)

    async def collateral(self) -> Mapping[str, str] | None:
        """The page gets it from a public service."""
        return None


def attestor_for(settings: Settings) -> Attestor:
    return DevAttestor(settings) if settings.env == "dev" else TdxAttestor(settings)
