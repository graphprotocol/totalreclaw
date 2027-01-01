"""``POST /mcp`` as an enclave subsystem (spec §4.1; dual-era contract §6 of
``docs/specs/totalreclaw/mcp-dual-era.md``).

Request path, outermost first:

1. Starlette ``Route(MCP_PATH, methods=["POST"])`` — ``GET``/``DELETE`` → ``405``
   (no standalone SSE stream, no sessions to delete).
2. ``_host_check`` — ``421`` for another ``Host``, ``403`` for another ``Origin``.
3. ``BearerAuthMiddleware`` — ``401`` + ``WWW-Authenticate`` before anything
   else is read, for every JSON-RPC method including ``initialize`` and
   ``server/discover``.
4. ``CallLimit`` — ``503`` above a number of open requests (``limits.py``).
5. ``RequestBodyLimitMiddleware`` (SDK) — ``413`` above ``MCP_MAX_REQUEST_BYTES``.
6. ``ModernHeaderGuard`` — ``400``/``-32020`` for a 2026-07-28 request without
   ``MCP-Protocol-Version`` (the one rule mcp 2.2 lacks; see ``era.py``).
7. The SDK's ``StreamableHTTPSessionManager`` in stateless JSON mode — the
   era by header, the 2026-07-28 header/envelope checks (``-32020``,
   ``-32022``, ``-32602``, ``404``/``-32601``), Host/Origin validation
   (DNS-rebinding protection pinned to ``settings.public_url``), and never an
   ``Mcp-Session-Id``.

``mcp_subsystem(tools=...)`` returns a fresh ``Subsystem`` per app: its
``routes`` factory builds the endpoint and its ``lifespan`` runs that
endpoint's session manager, so one value serves exactly one app.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from contextlib import AbstractAsyncContextManager
from typing import TYPE_CHECKING, Final
from urllib.parse import urlsplit

from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from mcp.server.transport_security import (
    RequestBodyLimitMiddleware,
    TransportSecurityMiddleware,
    TransportSecuritySettings,
)
from starlette.requests import Request
from starlette.routing import BaseRoute, Route
from starlette.types import ASGIApp, Receive, Scope, Send

from totalreclaw_enclave.mcp.auth import (
    MCP_PATH,
    BearerAuthMiddleware,
    DenyAllTokenResolver,
    TokenResolver,
    resource_metadata_url,
)
from totalreclaw_enclave.mcp.era import ModernHeaderGuard
from totalreclaw_enclave.mcp.limits import CallLimit
from totalreclaw_enclave.mcp.registry import ToolRegistry, ToolSpec
from totalreclaw_enclave.mcp.server import EnclaveServer, build_mcp_server
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

MCP_MAX_REQUEST_BYTES: Final = 1_048_576
SUBSYSTEM_NAME: Final = "mcp"

ToolsFactory = Callable[["Settings", "Deps"], Sequence[ToolSpec]]


def no_tools(_settings: Settings, _deps: Deps) -> tuple[ToolSpec, ...]:
    """An endpoint without tools. The service passes those of ``memory/tools.py``."""
    return ()


def transport_security(settings: Settings) -> TransportSecuritySettings:
    """DNS-rebinding protection: only the public host, and only same-origin browsers."""
    parts = urlsplit(settings.public_url)
    hosts = [parts.netloc]
    if parts.port is None:  # a client may name the default port
        hosts.append(f"{parts.netloc}:{443 if parts.scheme == 'https' else 80}")
    return TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=hosts,
        allowed_origins=[settings.public_url],
    )


def _host_check(app: ASGIApp, security: TransportSecuritySettings) -> ASGIApp:
    """The SDK's Host and Origin check, before anything else looks at the request."""
    check = TransportSecurityMiddleware(security)

    async def checked(scope: Scope, receive: Receive, send: Send) -> None:
        refused = await check.validate_request(Request(scope))
        await (refused or app)(scope, receive, send)

    return checked


class McpEndpoint:
    """The ASGI app routed at ``/mcp``, plus the session manager its lifespan runs."""

    def __init__(self, settings: Settings, deps: Deps, tools: Sequence[ToolSpec]) -> None:
        resolver: TokenResolver | None = deps.token_resolver
        if resolver is None:
            logger.warning("mcp.auth.no_token_resolver")
            resolver = DenyAllTokenResolver()
        self.registry = ToolRegistry(tools)
        self.server: EnclaveServer = build_mcp_server(self.registry)
        self.session_manager = StreamableHTTPSessionManager(
            app=self.server,
            stateless=True,
            json_response=True,
            security_settings=transport_security(settings),
            max_request_body_size=MCP_MAX_REQUEST_BYTES,
        )
        guarded = RequestBodyLimitMiddleware(
            ModernHeaderGuard(self.session_manager.handle_request), MCP_MAX_REQUEST_BYTES
        )
        authenticated = BearerAuthMiddleware(
            CallLimit(guarded),
            resolver=resolver,
            clock=deps.clock,
            resource_metadata_url=resource_metadata_url(settings),
        )
        self._app = _host_check(authenticated, transport_security(settings))

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        await self._app(scope, receive, send)


def mcp_subsystem(tools: ToolsFactory = no_tools) -> Subsystem:
    built: list[McpEndpoint] = []

    def routes(settings: Settings, deps: Deps) -> list[BaseRoute]:
        if built:
            raise RuntimeError("an mcp_subsystem() value serves one app; call mcp_subsystem() per app")
        built.append(McpEndpoint(settings, deps, tools(settings, deps)))
        return [Route(MCP_PATH, built[0], methods=["POST"])]

    def lifespan(_settings: Settings, _deps: Deps) -> AbstractAsyncContextManager[None]:
        if not built:
            raise RuntimeError("mcp_subsystem: routes() must run before lifespan()")
        return built[0].session_manager.run()

    return Subsystem(name=SUBSYSTEM_NAME, routes=routes, lifespan=lifespan)
