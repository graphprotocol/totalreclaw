"""Shared helpers for the /mcp tests (import as ``tests.mcp_support``).

Tokens here are synthetic: ``FAKE_TOKEN`` (tests.support) is the valid one,
the others are invented for these tests and match no real credential.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any

import mcp_types as types
from starlette.applications import Starlette

from tests.support import FAKE_TOKEN, T0, VAULT_A
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.deps import build_deps
from totalreclaw_enclave.mcp.auth import MCP_SCOPES, VaultGrant
from totalreclaw_enclave.mcp.endpoint import mcp_subsystem
from totalreclaw_enclave.mcp.registry import ToolCall, ToolSpec
from totalreclaw_enclave.settings import Settings
from totalreclaw_enclave.web import create_app
from totalreclaw_enclave.wellknown import SUBSYSTEM as WELLKNOWN

MODERN = "2026-07-28"
LEGACY = "2025-11-25"
ACCEPT = "application/json, text/event-stream"
READ_ONLY_TOKEN = "trat_ReadOnly_7Hq2Lx9Vc4Np"
EXPIRED_TOKEN = "trat_Expired_3Kd8Ws1Fj6Zm"
UNKNOWN_TOKEN = "trat_Unknown_5Rt0Yb2Gh8Qe"

GRANT_A = VaultGrant(
    vault_id=VAULT_A,
    client_id="dcr_test",
    scopes=frozenset(MCP_SCOPES),
    expires_at=T0 + 3600,
    grant_id="grant_a",
)
GRANTS: Mapping[str, VaultGrant] = {
    FAKE_TOKEN: GRANT_A,
    READ_ONLY_TOKEN: VaultGrant(
        vault_id=VAULT_A,
        client_id="dcr_test",
        scopes=frozenset({"account.read"}),
        expires_at=T0 + 3600,
        grant_id="grant_read_only",
    ),
    EXPIRED_TOKEN: VaultGrant(
        vault_id=VAULT_A,
        client_id="dcr_test",
        scopes=frozenset(MCP_SCOPES),
        expires_at=T0,
        grant_id="grant_expired",
    ),
}

MODERN_META: dict[str, Any] = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": {"name": "enc4-test", "version": "0"},
}


class FakeTokenResolver:
    def __init__(self, grants: Mapping[str, VaultGrant] = GRANTS) -> None:
        self.grants = dict(grants)
        self.seen: list[str] = []

    async def resolve(self, token: str) -> VaultGrant | None:
        self.seen.append(token)
        return self.grants.get(token)


def auth(token: str = FAKE_TOKEN) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _echo(call: ToolCall) -> types.CallToolResult:
    payload = {"text": call.arguments["text"], "client_id": call.grant.client_id}
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=json.dumps(payload))],
        structured_content=payload,
    )


async def _boom(call: ToolCall) -> types.CallToolResult:
    raise RuntimeError("boom: " + str(call.arguments.get("text")))


ECHO_TOOL = ToolSpec(
    name="echo_probe",
    description="Test-only: echoes text.",
    input_schema={
        "type": "object",
        "properties": {"text": {"type": "string", "minLength": 1, "maxLength": 200}},
        "required": ["text"],
        "additionalProperties": False,
    },
    required_scope="memory.read",
    handler=_echo,
    annotations=types.ToolAnnotations(read_only_hint=True),
)
BOOM_TOOL = ToolSpec(
    name="boom_probe",
    description="Test-only: always raises.",
    input_schema={"type": "object", "properties": {"text": {"type": "string"}}},
    required_scope="memory.write",
    handler=_boom,
)


def build_mcp_app(
    settings: Settings,
    clock: FixedClock,
    *,
    tools: Sequence[ToolSpec] = (ECHO_TOOL, BOOM_TOOL),
    resolver: FakeTokenResolver | None = None,
) -> Starlette:
    deps = build_deps(
        settings, clock=clock, token_resolver=resolver if resolver is not None else FakeTokenResolver()
    )
    return create_app(settings, deps, subsystems=(WELLKNOWN, mcp_subsystem(tools=lambda _s, _d: tools)))


def initialize_body(version: str = LEGACY, request_id: int = 1) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": "initialize",
        "params": {
            "protocolVersion": version,
            "capabilities": {},
            "clientInfo": {"name": "enc4-test", "version": "0"},
        },
    }


def legacy_body(
    method: str, params: dict[str, Any] | None = None, request_id: int | str = 2
) -> dict[str, Any]:
    body: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id, "method": method}
    if params is not None:
        body["params"] = params
    return body


def legacy_headers(token: str = FAKE_TOKEN, version: str | None = LEGACY) -> dict[str, str]:
    headers = {"Accept": ACCEPT, **auth(token)}
    if version is not None:
        headers["MCP-Protocol-Version"] = version
    return headers


def modern_body(
    method: str, params: dict[str, Any] | None = None, request_id: int | str = 7
) -> dict[str, Any]:
    """A 2026-07-28 request; ``_meta`` is a fresh copy so tests may mutate it."""
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "method": method,
        "params": {**(params or {}), "_meta": dict(MODERN_META)},
    }


def modern_headers(method: str, name: str | None = None, token: str = FAKE_TOKEN) -> dict[str, str]:
    headers = {"Accept": ACCEPT, "MCP-Protocol-Version": MODERN, "Mcp-Method": method, **auth(token)}
    if name is not None:
        headers["Mcp-Name"] = name
    return headers
