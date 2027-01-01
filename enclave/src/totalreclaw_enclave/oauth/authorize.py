"""``GET /oauth/authorize`` (RFC 6749 §4.1.1, RFC 7636, RFC 8707).

Order of checks (RFC 6749 §4.1.2.1: never redirect before the client and the
redirect URI are known to be valid):

1. Parameters parsed strictly (a repeated parameter is malformed) → ``400`` JSON.
2. ``client_id`` is a registered client or the known client ``grok``, and
   ``redirect_uri`` is present and exactly one of the client's registered URIs
   (and in the host allowlist) → else ``400`` JSON, no redirect.
3. From here errors go back to the client's ``redirect_uri`` with ``error``,
   ``error_description`` and ``state``: ``response_type=code``; PKCE with
   ``code_challenge_method=S256`` and a 43-character challenge;
   ``resource`` absent or exactly ``<ENCLAVE_PUBLIC_URL>/mcp`` (``invalid_target``);
   ``scope`` within the client's scopes (``invalid_scope``); ``state`` at most
   1024 printable characters (echoed only when valid).
4. Success: a ``pending`` connect session, the browser-binding cookie
   ``__Host-tr-connect``, and ``302`` to
   ``<spa_origin>/connect#cs=<session id>&host=<enclave host>``
   (``Settings.spa_origin``, a fixed list per ``ENCLAVE_ENV``).

There is no limit per address; open sessions are capped (``sessions.py``).
"""

from __future__ import annotations

import logging
from typing import Final
from urllib.parse import urlsplit

from starlette.requests import Request
from starlette.responses import RedirectResponse, Response

from totalreclaw_enclave.mcp.auth import mcp_resource_url
from totalreclaw_enclave.oauth.binding import browser_binding_cookie
from totalreclaw_enclave.oauth.clients import ClientRegistry
from totalreclaw_enclave.oauth.credentials import CODE_CHALLENGE_RE
from totalreclaw_enclave.oauth.http import Endpoint, append_query, oauth_error, parse_params
from totalreclaw_enclave.oauth.metadata import issuer
from totalreclaw_enclave.oauth.policy import CONNECT_SESSION_TTL_S, parse_scope, redirect_uri_allowed
from totalreclaw_enclave.oauth.sessions import ConnectSessions
from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

STATE_MAX_LENGTH: Final = 1024
CONNECT_PATH: Final = "/connect"


def connect_link(settings: Settings, session_id: str) -> str:
    """Where the browser goes to unlock the vault: the connect page of the vault app."""
    host = urlsplit(settings.public_url).netloc
    return f"{settings.spa_origin}{CONNECT_PATH}#cs={session_id}&host={host}"


def _redirect_error(
    settings: Settings, redirect_uri: str, error: str, description: str, state: str | None
) -> Response:
    params = {"error": error, "error_description": description, "iss": issuer(settings)}
    if state is not None:
        params["state"] = state
    return RedirectResponse(append_query(redirect_uri, params), status_code=302)


def authorize_endpoint(
    settings: Settings,
    clients: ClientRegistry,
    sessions: ConnectSessions,
) -> Endpoint:
    resource_url = mcp_resource_url(settings)

    async def authorize(request: Request) -> Response:
        params = parse_params(request.url.query)
        if params is None:
            return oauth_error("invalid_request", "The request has malformed or repeated parameters.")
        client_id = params.get("client_id", "")
        client = await clients.get(client_id) if client_id else None
        if client is None:
            logger.info("oauth.authorize.rejected", extra={"reason": "unknown_client"})
            return oauth_error("invalid_request", "Unknown client. Register it at /oauth/register first.")
        redirect_uri = params.get("redirect_uri")
        if (
            redirect_uri is None
            or redirect_uri not in client.redirect_uris
            or not redirect_uri_allowed(redirect_uri)
        ):
            logger.info("oauth.authorize.rejected", extra={"reason": "redirect_uri"})
            return oauth_error(
                "invalid_request", "redirect_uri is missing or not registered for this client."
            )

        state = params.get("state")
        if state is not None and (len(state) > STATE_MAX_LENGTH or not state.isprintable()):
            return _redirect_error(
                settings, redirect_uri, "invalid_request", "state is too long or not printable.", None
            )

        def refuse(error: str, description: str) -> Response:
            logger.info("oauth.authorize.rejected", extra={"reason": error})
            return _redirect_error(settings, redirect_uri, error, description, state)

        if params.get("response_type") != "code":
            return refuse("unsupported_response_type", "response_type must be code.")
        challenge = params.get("code_challenge", "")
        if params.get("code_challenge_method") != "S256" or not CODE_CHALLENGE_RE.fullmatch(challenge):
            return refuse("invalid_request", "PKCE with code_challenge_method S256 is required.")
        resource = params.get("resource", resource_url)
        if resource != resource_url:
            return refuse("invalid_target", "resource must be this server's MCP endpoint.")
        scopes = parse_scope(params.get("scope"), client.scopes)
        if scopes is None:
            return refuse("invalid_scope", "The requested scope is not available to this client.")

        created = await sessions.create(
            client=client,
            redirect_uri=redirect_uri,
            state=state,
            code_challenge=challenge,
            resource=resource,
            scopes=scopes,
        )
        logger.info("oauth.authorize.session_created", extra={"client_kind": client.kind})
        response = RedirectResponse(connect_link(settings, created.session_id), status_code=302)
        response.headers["Set-Cookie"] = browser_binding_cookie(
            created.browser_binding, max_age=CONNECT_SESSION_TTL_S
        )
        return response

    return authorize
