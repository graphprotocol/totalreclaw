"""The OAuth subsystem: routes and lifespan.

``oauth_subsystem()`` returns a fresh ``Subsystem`` per app, like
``mcp_subsystem``: its routes factory builds one ``OAuthServer`` and its lifespan
uses that same server. A second app needs a second ``oauth_subsystem()`` call.

Routes: the RFC 9728 / RFC 8414 documents, ``POST /oauth/register``,
``GET /oauth/authorize``, ``POST /oauth/token`` and ``POST /oauth/revoke``. The
connect flow adds ``/oauth/authorize/continue`` in its own subsystem, built with
``http.oauth_route`` and ``sessions.redeem_continue``.
The lifespan seeds the known clients and runs ``sweep_once`` every
``SWEEP_INTERVAL_S``; a failed sweep is logged by exception type and retried at
the next interval.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final

from starlette.routing import BaseRoute

from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.oauth.authorize import authorize_endpoint
from totalreclaw_enclave.oauth.clients import ClientRegistry
from totalreclaw_enclave.oauth.http import oauth_route
from totalreclaw_enclave.oauth.metadata import (
    AUTHORIZE_PATH,
    REGISTER_PATH,
    REVOKE_PATH,
    TOKEN_PATH,
    issuer,
    metadata_routes,
)
from totalreclaw_enclave.oauth.register import register_endpoint
from totalreclaw_enclave.oauth.revoke import revoke_endpoint
from totalreclaw_enclave.oauth.sessions import ConnectSessions
from totalreclaw_enclave.oauth.token_endpoint import token_endpoint
from totalreclaw_enclave.oauth.tokens import TokenService
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

SUBSYSTEM_NAME: Final = "oauth"
SWEEP_INTERVAL_S: Final = 600


@dataclass(frozen=True, slots=True)
class OAuthServer:
    """Everything the OAuth routes of one app share."""

    clients: ClientRegistry
    sessions: ConnectSessions
    tokens: TokenService
    audit: AuditLogger


def build_oauth_server(deps: Deps) -> OAuthServer:
    sealer = deps.require_sealer()
    rows = SignedRows(sealer, deps.audit)
    return OAuthServer(
        clients=ClientRegistry(deps.db, deps.clock),
        sessions=ConnectSessions(deps.db, deps.clock, rows, deps.audit, issuer=issuer(deps.settings)),
        tokens=TokenService(
            deps.db,
            deps.clock,
            rows,
            sealer,
            deps.audit,
            grant_max_age_s=deps.settings.grant_max_age_days * 86400,
            vault_removed=deps.vault_removed,
        ),
        audit=deps.audit,
    )


async def sweep_once(server: OAuthServer) -> dict[str, int]:
    """Delete what has expired. Returns log-safe counts."""
    return {
        "clients": await server.clients.sweep(),
        "sessions": await server.sessions.sweep(),
        "grants": await server.tokens.sweep(),
        "vaults": await server.tokens.sweep_vaults(),
        "audit": await server.audit.prune(),
    }


async def _sweep_forever(server: OAuthServer) -> None:
    while True:
        await asyncio.sleep(SWEEP_INTERVAL_S)
        try:
            logger.info("oauth.sweep", extra=await sweep_once(server))
        except Exception:
            logger.warning("oauth.sweep.failed", exc_info=True)


def oauth_subsystem() -> Subsystem:
    built: list[OAuthServer] = []

    def routes(settings: Settings, deps: Deps) -> list[BaseRoute]:
        if built:
            raise RuntimeError("an oauth_subsystem() value serves one app; call oauth_subsystem() per app")
        server = build_oauth_server(deps)
        built.append(server)
        return [
            *metadata_routes(settings),
            oauth_route(REGISTER_PATH, register_endpoint(server.clients), methods=["POST"]),
            oauth_route(
                AUTHORIZE_PATH,
                authorize_endpoint(settings, server.clients, server.sessions),
                methods=["GET"],
            ),
            oauth_route(TOKEN_PATH, token_endpoint(settings, server.tokens), methods=["POST"]),
            oauth_route(REVOKE_PATH, revoke_endpoint(server.tokens), methods=["POST"]),
        ]

    @asynccontextmanager
    async def lifespan(_settings: Settings, _deps: Deps) -> AsyncIterator[None]:
        if not built:
            raise RuntimeError("oauth_subsystem: routes() must run before lifespan()")
        await built[0].clients.seed_preregistered()
        sweeper = asyncio.create_task(_sweep_forever(built[0]))
        try:
            yield
        finally:
            sweeper.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await sweeper

    return Subsystem(name=SUBSYSTEM_NAME, routes=routes, lifespan=lifespan)
