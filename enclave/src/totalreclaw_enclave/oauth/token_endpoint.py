"""``POST /oauth/token`` (RFC 6749 §4.1.3, §6; RFC 7636; RFC 8707).

Public clients only: the request must carry ``client_id`` and no client
credentials (an ``Authorization`` header or a non-empty ``client_secret`` is
``401 invalid_client``). The body is ``application/x-www-form-urlencoded``,
at most 8 KiB, with no repeated parameter. ``resource``, when sent, must be
``<ENCLAVE_PUBLIC_URL>/mcp`` (``invalid_target``).

* ``authorization_code``: ``code``, ``redirect_uri`` (exactly as authorized)
  and ``code_verifier`` (S256) are required. See ``tokens.TokenService``.
* ``refresh_token``: ``refresh_token`` required; an optional ``scope`` may
  only narrow the granted scopes. The refresh token rotates.

The endpoint does no network I/O. Audit rows are written by ``TokenService`` in
the same transaction as the tokens. There is no limit per address: a host sends
the requests of all its users from a few addresses.
"""

from __future__ import annotations

import logging
from typing import Final

from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from totalreclaw_enclave.mcp.auth import mcp_resource_url
from totalreclaw_enclave.oauth.clients import MAX_CLIENT_ID_LENGTH
from totalreclaw_enclave.oauth.http import Endpoint, oauth_error, read_form
from totalreclaw_enclave.oauth.policy import IGNORED_SCOPES, parse_scope
from totalreclaw_enclave.oauth.tokens import IssuedTokens, TokenGrantError, TokenService
from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

GRANT_TYPES: Final = frozenset({"authorization_code", "refresh_token"})


def public_client_violation(request: Request, form: dict[str, str]) -> Response | None:
    """``401 invalid_client`` if the request carries client credentials (public clients only)."""
    if request.headers.get("authorization") is not None or form.get("client_secret"):
        return oauth_error(
            "invalid_client",
            "This server has public clients only: send client_id and no client credentials.",
            status=401,
        )
    return None


class _MissingParameter(Exception):
    def __init__(self, error: str, description: str) -> None:
        super().__init__(description)
        self.error = error
        self.description = description


async def _grant(
    tokens: TokenService, grant_type: str, client_id: str, resource: str | None, form: dict[str, str]
) -> IssuedTokens:
    if grant_type == "authorization_code":
        code, redirect_uri, verifier = form.get("code"), form.get("redirect_uri"), form.get("code_verifier")
        if not code or not redirect_uri or not verifier:
            raise _MissingParameter("invalid_request", "code, redirect_uri and code_verifier are required.")
        return await tokens.exchange_code(
            code=code,
            client_id=client_id,
            redirect_uri=redirect_uri,
            code_verifier=verifier,
            resource=resource,
        )
    refresh_token = form.get("refresh_token")
    if not refresh_token:
        raise _MissingParameter("invalid_request", "refresh_token is required.")
    raw_scope = form.get("scope")
    scopes = None
    if raw_scope and raw_scope not in IGNORED_SCOPES:
        scopes = parse_scope(raw_scope)
        if scopes is None:
            raise _MissingParameter("invalid_scope", "The requested scope is not supported.")
    return await tokens.refresh(
        refresh_token=refresh_token, client_id=client_id, scopes=scopes, resource=resource
    )


def token_endpoint(settings: Settings, tokens: TokenService) -> Endpoint:
    resource_url = mcp_resource_url(settings)

    async def token(request: Request) -> Response:
        form = await read_form(request)
        if form is None:
            return oauth_error(
                "invalid_request",
                "The body must be application/x-www-form-urlencoded, at most 8 KiB, with no repeated parameter.",
            )
        violation = public_client_violation(request, form)
        if violation is not None:
            return violation
        client_id = form.get("client_id", "")
        if not 0 < len(client_id) <= MAX_CLIENT_ID_LENGTH:
            return oauth_error("invalid_request", "client_id is required.")
        grant_type = form.get("grant_type", "")
        if grant_type not in GRANT_TYPES:
            return oauth_error(
                "unsupported_grant_type", "grant_type must be authorization_code or refresh_token."
            )
        resource = form.get("resource")
        if resource is not None and resource != resource_url:
            return oauth_error("invalid_target", "resource must be this server's MCP endpoint.")
        try:
            issued = await _grant(tokens, grant_type, client_id, resource, form)
        except TokenGrantError as exc:
            logger.info("oauth.token.refused", extra={"grant": grant_type, "reason": exc.reason})
            if exc.retry_after is not None:
                wait = {"Retry-After": str(exc.retry_after)}
                return oauth_error(exc.error, exc.description, status=429, headers=wait)
            return oauth_error(exc.error, exc.description)
        except _MissingParameter as exc:
            return oauth_error(exc.error, exc.description)
        logger.info("oauth.token.issued", extra={"grant": grant_type})
        return JSONResponse(issued.response_body())

    return token
