"""RFC 9728 protected-resource and RFC 8414 authorization-server metadata.

The enclave is both the authorization server and the one protected resource
(``POST /mcp``). The protected-resource document is served at the path the
``/mcp`` challenge names (``/.well-known/oauth-protected-resource``)
and at the RFC 9728 §3.1 path-inserted form for the ``/mcp`` resource
(``/.well-known/oauth-protected-resource/mcp``), which clients that ignore
``WWW-Authenticate`` try first. Both are the same document.
"""

from __future__ import annotations

from typing import Any, Final

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import BaseRoute, Route

from totalreclaw_enclave.mcp.auth import (
    MCP_PATH,
    MCP_SCOPES,
    PROTECTED_RESOURCE_METADATA_PATH,
    mcp_resource_url,
)
from totalreclaw_enclave.settings import Settings

AUTHORIZATION_SERVER_METADATA_PATH: Final = "/.well-known/oauth-authorization-server"
PROTECTED_RESOURCE_METADATA_MCP_PATH: Final = PROTECTED_RESOURCE_METADATA_PATH + MCP_PATH
AUTHORIZE_PATH: Final = "/oauth/authorize"
AUTHORIZE_CONTINUE_PATH: Final = "/oauth/authorize/continue"  # served by ENC-12
TOKEN_PATH: Final = "/oauth/token"
REGISTER_PATH: Final = "/oauth/register"
REVOKE_PATH: Final = "/oauth/revoke"


def issuer(settings: Settings) -> str:
    """The RFC 8414 issuer identifier: ``ENCLAVE_PUBLIC_URL`` (no path, no trailing slash)."""
    return settings.public_url


def protected_resource_metadata(settings: Settings) -> dict[str, Any]:
    return {
        "resource": mcp_resource_url(settings),
        "authorization_servers": [issuer(settings)],
        "scopes_supported": list(MCP_SCOPES),
        "bearer_methods_supported": ["header"],
    }


def authorization_server_metadata(settings: Settings) -> dict[str, Any]:
    base = issuer(settings)
    return {
        "issuer": base,
        "authorization_endpoint": base + AUTHORIZE_PATH,
        "token_endpoint": base + TOKEN_PATH,
        "registration_endpoint": base + REGISTER_PATH,
        "revocation_endpoint": base + REVOKE_PATH,
        "scopes_supported": list(MCP_SCOPES),
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        # RFC 9207: a host that knows several servers sees which one answered.
        "authorization_response_iss_parameter_supported": True,
    }


def metadata_routes(settings: Settings) -> list[BaseRoute]:
    resource_doc = protected_resource_metadata(settings)
    server_doc = authorization_server_metadata(settings)

    async def protected_resource(_request: Request) -> JSONResponse:
        return JSONResponse(resource_doc, headers={"Cache-Control": "no-cache"})

    async def authorization_server(_request: Request) -> JSONResponse:
        return JSONResponse(server_doc, headers={"Cache-Control": "no-cache"})

    return [
        Route(PROTECTED_RESOURCE_METADATA_PATH, protected_resource, methods=["GET"]),
        Route(PROTECTED_RESOURCE_METADATA_MCP_PATH, protected_resource, methods=["GET"]),
        Route(AUTHORIZATION_SERVER_METADATA_PATH, authorization_server, methods=["GET"]),
    ]
