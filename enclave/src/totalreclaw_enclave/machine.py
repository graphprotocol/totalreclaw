"""The local socket of dstack: which program runs here, quotes, and the key service.

Three methods of its guest API v0 (``docs/guest-api-v0.md`` of dstack 0.6.9), so
no SDK. The paths under ``/v0/`` exist since dstack 0.6; an older one is not used.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Final

import httpx

from totalreclaw_enclave.errors import SafeMessageError

SOCKET: Path = Path("/var/run/dstack.sock")
TIMEOUT_S: Final = 10.0  # the connect page waits 15 s for the proof
_OF_THE_MACHINE: Final = {"ENCLAVE_COMPOSE_HASH": "compose_hash", "ENCLAVE_OS_IMAGE_HASH": "os_image_hash"}
_HASH: Final = re.compile(r"[0-9a-f]{64}")
_NO_ANSWER: Final = "the dstack socket gave no usable answer"


class MachineError(SafeMessageError):
    """The machine did not answer, or not as its contract says. Never holds its answer."""


class Machine:
    def __init__(self, socket: Path | None = None) -> None:
        self._socket = str(socket or SOCKET)

    async def call(self, method: str, body: Mapping[str, Any]) -> dict[str, Any]:
        transport = httpx.AsyncHTTPTransport(uds=self._socket)
        try:
            async with httpx.AsyncClient(transport=transport, timeout=TIMEOUT_S, trust_env=False) as client:
                return _read(await client.post(_url(method), json=body))
        except httpx.HTTPError:
            raise MachineError(_NO_ANSWER) from None

    def identity(self) -> dict[str, Any]:
        """The same call without an event loop, for the start of the process."""
        transport = httpx.HTTPTransport(uds=self._socket)
        try:
            with httpx.Client(transport=transport, timeout=TIMEOUT_S, trust_env=False) as client:
                return _read(client.post(_url("Info"), json={}))
        except httpx.HTTPError:
            raise MachineError(_NO_ANSWER) from None


def _url(method: str) -> str:
    return f"http://dstack/v0/{method}"


def _read(response: httpx.Response) -> dict[str, Any]:
    try:
        answer = response.json() if response.status_code == 200 else None
    except ValueError:
        answer = None
    if not isinstance(answer, dict):
        raise MachineError(_NO_ANSWER)
    return answer


def hex_bytes(value: Any) -> bytearray:
    """A bytearray, so that a key in it can be wiped."""
    try:
        return bytearray.fromhex(value)
    except (TypeError, ValueError):
        raise MachineError(_NO_ANSWER) from None


def with_identity(environ: Mapping[str, str]) -> Mapping[str, str]:
    """The settings with the hashes of the compose file and of the OS image, outside dev.

    The compose file cannot hold its own hash, and what the machine measured is the
    only true answer, so a start with one of them set is refused.
    """
    if environ.get("ENCLAVE_ENV", "").strip() not in ("staging", "prod"):
        return environ
    for name in _OF_THE_MACHINE:
        if name in environ:
            raise MachineError(f"{name} is read from the machine and must not be set")
    found = Machine().identity()
    hashes = {name: found.get(field) for name, field in _OF_THE_MACHINE.items()}
    if not all(isinstance(value, str) and _HASH.fullmatch(value) for value in hashes.values()):
        raise MachineError("the machine did not say which compose file and OS image it runs")
    return {**environ, **hashes}
