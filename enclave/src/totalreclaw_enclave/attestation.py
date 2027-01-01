"""The proof that the connect page checks before it sends any key.

An ``Attestor`` returns a quote over 64 bytes that the caller chooses. ``kind``
is ``"dev"`` (a stand-in that no connect page accepts, ``ENCLAVE_ENV=dev`` only)
or ``"tdx"`` (the quote of the machine; ENC-13 adds it).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Protocol, runtime_checkable

from totalreclaw_enclave.errors import SafeMessageError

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


def attestor_for(settings: Settings) -> Attestor:
    if settings.env == "dev":
        return DevAttestor(settings)
    raise AttestorError("no attestor outside ENCLAVE_ENV=dev yet (ENC-13)")
