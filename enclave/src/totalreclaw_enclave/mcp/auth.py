"""Bearer-token authentication for ``POST /mcp`` (spec §4.1, ``/mcp`` row).

Every request to ``/mcp`` must carry ``Authorization: Bearer <access token>``,
``initialize`` and ``server/discover`` included. A request without one gets
``401`` + ``WWW-Authenticate: Bearer resource_metadata="<public_url>/.well-known/oauth-protected-resource"``
(RFC 9728 §5.1); a token that is malformed, unknown, revoked or expired gets
the same challenge with ``error="invalid_token"`` (RFC 6750 §3.1). When the
token cannot be checked at all, the answer is ``503``: after a ``401`` a host may
drop a connection that is fine.

The token → vault lookup is the ``TokenResolver`` hook. ENC-4 defines it and
ships only ``DenyAllTokenResolver`` (the default until ENC-5 wires the real
one into ``deps.build_deps``), so ``/mcp`` fails closed. On success the
resolved ``VaultGrant`` is stored in the ASGI scope under ``GRANT_SCOPE_KEY``,
where the tool registry reads it for every ``tools/call``.

The enclave is a single protected resource: ENC-5 must issue access tokens
only for ``mcp_resource_url(settings)`` (RFC 8707) and advertise
``MCP_SCOPES`` in its RFC 9728 document at ``PROTECTED_RESOURCE_METADATA_PATH``.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final, Protocol, runtime_checkable

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

if TYPE_CHECKING:
    from totalreclaw_enclave.clock import Clock
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

MCP_PATH: Final = "/mcp"
PROTECTED_RESOURCE_METADATA_PATH: Final = "/.well-known/oauth-protected-resource"
MCP_SCOPES: Final[tuple[str, ...]] = ("memory.read", "memory.write", "account.read")
GRANT_SCOPE_KEY: Final = "totalreclaw.grant"
MAX_TOKEN_LENGTH: Final = 512

_VAULT_ID_RE = re.compile(r"0x[0-9a-f]{40}")
# RFC 6750 §2.1 b64token.
_B64TOKEN_RE = re.compile(r"[A-Za-z0-9\-._~+/]+=*")


def mcp_resource_url(settings: Settings) -> str:
    """The RFC 8707 resource identifier of the MCP endpoint (spec §4.1)."""
    return settings.public_url + MCP_PATH


def resource_metadata_url(settings: Settings) -> str:
    """Where the RFC 9728 protected-resource document is served (ENC-5 serves it)."""
    return settings.public_url + PROTECTED_RESOURCE_METADATA_PATH


@dataclass(frozen=True, slots=True)
class VaultGrant:
    """What a valid access token authorises: one vault, one OAuth client, some scopes.

    ``grant_id`` names the connection the token belongs to. It stays the same
    when the host refreshes its tokens.
    """

    vault_id: str = field(repr=False)
    client_id: str
    scopes: frozenset[str]
    expires_at: int
    grant_id: str = field(repr=False)

    def __post_init__(self) -> None:
        if not isinstance(self.vault_id, str) or not _VAULT_ID_RE.fullmatch(self.vault_id):
            raise ValueError("VaultGrant.vault_id must be 0x + 40 lowercase hex")
        if not isinstance(self.client_id, str) or not self.client_id:
            raise ValueError("VaultGrant.client_id must be a non-empty string")
        if not isinstance(self.scopes, frozenset) or not self.scopes <= frozenset(MCP_SCOPES):
            raise ValueError("VaultGrant.scopes must be a frozenset of MCP_SCOPES")
        if isinstance(self.expires_at, bool) or not isinstance(self.expires_at, int):
            raise ValueError("VaultGrant.expires_at must be Unix seconds (int)")
        if not isinstance(self.grant_id, str) or not 1 <= len(self.grant_id) <= 128:
            raise ValueError("VaultGrant.grant_id must be a non-empty string of at most 128 chars")


@runtime_checkable
class TokenResolver(Protocol):
    """Access token → ``VaultGrant``. ENC-5 implements it over the ``tokens`` table.

    Return ``None`` for any token that must not be honoured (unknown,
    revoked, expired, rotated away, a refresh token, issued for another
    resource). Never log, store or raise with ``token`` in the message.
    The endpoint also refuses a grant whose ``expires_at`` is not after the
    current time, so a resolver that forgets expiry still fails closed.
    Any exception means "cannot tell now", and the host gets a ``503``.
    """

    async def resolve(self, token: str) -> VaultGrant | None: ...


class DenyAllTokenResolver:
    """The resolver until ENC-5 lands: every token is rejected."""

    async def resolve(self, token: str) -> VaultGrant | None:
        return None


def _bearer_token(values: list[bytes]) -> str | None:
    """The token from exactly one well-formed ``Authorization: Bearer`` header, else ``None``."""
    if len(values) != 1:
        return None
    try:
        header = values[0].decode("ascii")
    except UnicodeDecodeError:
        return None
    scheme, _, rest = header.strip(" \t").partition(" ")
    token = rest.lstrip(" ")  # RFC 6750 §2.1: one or more spaces
    if scheme.lower() != "bearer" or len(token) > MAX_TOKEN_LENGTH or not _B64TOKEN_RE.fullmatch(token):
        return None
    return token


class BearerAuthMiddleware:
    """ASGI middleware in front of the MCP transport; see the module docstring."""

    def __init__(
        self, app: ASGIApp, *, resolver: TokenResolver, clock: Clock, resource_metadata_url: str
    ) -> None:
        self.app = app
        self._resolver = resolver
        self._clock = clock
        self._challenge = f'Bearer resource_metadata="{resource_metadata_url}"'
        self._invalid_token = f'Bearer error="invalid_token", resource_metadata="{resource_metadata_url}"'

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        values = [value for name, value in scope["headers"] if name == b"authorization"]
        if not values:
            await self._reject(send, self._challenge, "unauthorized", "missing")
            return
        token = _bearer_token(values)
        if token is None:
            await self._reject(send, self._invalid_token, "invalid_token", "malformed")
            return
        try:
            grant = await self._resolver.resolve(token)
            if grant is not None and not isinstance(grant, VaultGrant):
                raise TypeError("TokenResolver.resolve must return a VaultGrant or None")
        except Exception:
            logger.exception("mcp.auth.unavailable")
            await send_unavailable(send)
            return
        if grant is None:
            await self._reject(send, self._invalid_token, "invalid_token", "unknown")
            return
        if grant.expires_at <= self._clock.now():
            await self._reject(send, self._invalid_token, "invalid_token", "expired")
            return
        scope[GRANT_SCOPE_KEY] = grant

        async def send_private(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "no-store"
            await send(message)

        await self.app(scope, receive, send_private)

    async def _reject(self, send: Send, challenge: str, error: str, reason: str) -> None:
        logger.info("mcp.auth.rejected", extra={"reason": reason})
        await _send_json(
            send,
            401,
            [(b"www-authenticate", challenge.encode("ascii"))],
            {"error": error, "error_description": "A valid bearer access token is required."},
        )


async def send_unavailable(send: Send) -> None:
    await _send_json(
        send,
        503,
        [(b"retry-after", b"5")],
        {"error": "temporarily_unavailable", "error_description": "Try again in a few seconds."},
    )


async def _send_json(
    send: Send, status: int, headers: list[tuple[bytes, bytes]], body: dict[str, str]
) -> None:
    fixed = [(b"content-type", b"application/json"), (b"cache-control", b"no-store")]
    await send({"type": "http.response.start", "status": status, "headers": [*fixed, *headers]})
    await send({"type": "http.response.body", "body": json.dumps(body).encode("ascii")})
