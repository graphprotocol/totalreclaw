from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from starlette.testclient import TestClient

from tests.mcp_support import initialize_body, legacy_headers
from tests.oauth_support import SEALER, build_oauth_app
from tests.support import staging_env
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.deps import NotConfiguredError, build_deps
from totalreclaw_enclave.oauth.metadata import (
    AUTHORIZATION_SERVER_METADATA_PATH,
    PROTECTED_RESOURCE_METADATA_MCP_PATH,
)
from totalreclaw_enclave.oauth.routes import oauth_subsystem
from totalreclaw_enclave.settings import Settings, load_settings
from totalreclaw_enclave.web import create_app
from totalreclaw_enclave.wellknown import SUBSYSTEM as WELLKNOWN

STAGING = "https://enclave-staging.totalreclaw.xyz"


def test_protected_resource_document_matches_spec_4_1(tmp_path: Path, clock: FixedClock) -> None:
    settings = load_settings(staging_env(tmp_path))
    with TestClient(build_oauth_app(settings, clock)) as client:
        response = client.get("/.well-known/oauth-protected-resource")
        alias = client.get(PROTECTED_RESOURCE_METADATA_MCP_PATH)
    assert response.status_code == 200
    assert response.json() == {
        "resource": f"{STAGING}/mcp",
        "authorization_servers": [STAGING],
        "scopes_supported": ["memory.read", "memory.write", "account.read"],
        "bearer_methods_supported": ["header"],
    }
    assert response.headers["cache-control"] == "no-cache"
    assert alias.status_code == 200
    assert alias.json() == response.json()


def test_authorization_server_document_matches_spec_4_1(tmp_path: Path, clock: FixedClock) -> None:
    settings = load_settings(staging_env(tmp_path))
    with TestClient(build_oauth_app(settings, clock)) as client:
        response = client.get(AUTHORIZATION_SERVER_METADATA_PATH)
    assert response.status_code == 200
    assert response.json() == {
        "issuer": STAGING,
        "authorization_endpoint": f"{STAGING}/oauth/authorize",
        "token_endpoint": f"{STAGING}/oauth/token",
        "registration_endpoint": f"{STAGING}/oauth/register",
        "revocation_endpoint": f"{STAGING}/oauth/revoke",
        "scopes_supported": ["memory.read", "memory.write", "account.read"],
        "response_types_supported": ["code"],
        "response_modes_supported": ["query"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "authorization_response_iss_parameter_supported": True,
    }


@pytest.mark.parametrize(
    "path",
    [
        "/.well-known/oauth-protected-resource",
        PROTECTED_RESOURCE_METADATA_MCP_PATH,
        AUTHORIZATION_SERVER_METADATA_PATH,
    ],
)
def test_metadata_documents_are_get_only(dev_settings: Settings, clock: FixedClock, path: str) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        assert client.post(path).status_code == 405


def test_a_host_discovers_the_server_from_the_mcp_challenge(
    dev_settings: Settings, clock: FixedClock
) -> None:
    """401 on /mcp → resource_metadata URL → authorization_servers → RFC 8414 document."""
    with TestClient(build_oauth_app(dev_settings, clock), base_url=dev_settings.public_url) as client:
        challenge = client.post("/mcp", json=initialize_body(), headers=legacy_headers(version=None))
        assert challenge.status_code == 401
        match = re.search(r'resource_metadata="([^"]+)"', challenge.headers["www-authenticate"])
        assert match is not None
        resource_doc = client.get(urlsplit(match.group(1)).path).json()
        assert resource_doc["resource"] == dev_settings.public_url + "/mcp"
        [server] = resource_doc["authorization_servers"]
        server_doc = client.get(urlsplit(server).path.rstrip("/") + AUTHORIZATION_SERVER_METADATA_PATH).json()
    assert server_doc["issuer"] == server
    assert server_doc["registration_endpoint"] == server + "/oauth/register"


def test_an_oauth_subsystem_value_serves_one_app(dev_settings: Settings) -> None:
    subsystem = oauth_subsystem()
    deps = build_deps(dev_settings, sealer=SEALER)
    create_app(dev_settings, deps, subsystems=(WELLKNOWN, subsystem))
    with pytest.raises(RuntimeError, match="serves one app"):
        create_app(dev_settings, deps, subsystems=(WELLKNOWN, subsystem))


def test_the_sign_in_server_needs_a_sealer(dev_settings: Settings) -> None:
    with pytest.raises(NotConfiguredError):
        create_app(dev_settings, subsystems=(oauth_subsystem(),))
