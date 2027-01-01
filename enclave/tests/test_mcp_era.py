"""The thin era guard: a 2026-07-28 request without MCP-Protocol-Version is -32020
(contract §6 item 3), while every legacy or mixed-era request passes through to
the SDK with its body intact."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from starlette.testclient import TestClient

from tests.mcp_support import (
    MODERN_META,
    build_mcp_app,
    legacy_body,
    legacy_headers,
    modern_body,
    modern_headers,
)
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.settings import Settings


@pytest.fixture
def client(dev_settings: Settings, clock: FixedClock) -> Iterator[TestClient]:
    with TestClient(build_mcp_app(dev_settings, clock), base_url=dev_settings.public_url) as test_client:
        yield test_client


def rpc(response: Any) -> dict[str, Any]:
    assert response.headers["content-type"].startswith("application/json")
    return response.json()


@pytest.mark.parametrize("method", ["server/discover", "tools/list", "tools/call"])
def test_modern_request_without_the_version_header_is_32020(client: TestClient, method: str) -> None:
    params = {"name": "echo_probe", "arguments": {"text": "hi"}} if method == "tools/call" else None
    headers = modern_headers(method, name="echo_probe" if method == "tools/call" else None)
    del headers["MCP-Protocol-Version"]
    response = client.post("/mcp", json=modern_body(method, params, request_id="r-1"), headers=headers)
    assert response.status_code == 400
    assert rpc(response) == {
        "jsonrpc": "2.0",
        "id": "r-1",
        "error": {
            "code": -32020,
            "message": "mcp-protocol-version header is required on 2026-07-28 requests",
        },
    }


def test_modern_notification_without_the_version_header_is_accepted(client: TestClient) -> None:
    body = {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"_meta": MODERN_META}}
    response = client.post("/mcp", json=body, headers=legacy_headers(version=None))
    assert response.status_code == 202


def test_legacy_request_without_the_header_passes_with_its_body(client: TestClient) -> None:
    response = client.post("/mcp", json=legacy_body("tools/list"), headers=legacy_headers(version=None))
    assert [tool["name"] for tool in rpc(response)["result"]["tools"]] == ["echo_probe", "boom_probe"]


def test_unparsable_body_without_the_header_reaches_the_sdk(client: TestClient) -> None:
    headers = {**legacy_headers(version=None), "Content-Type": "application/json"}
    response = client.post("/mcp", content=b'{"jsonrpc": "2.0", "id": 1,', headers=headers)
    assert response.status_code == 400
    assert rpc(response)["error"]["code"] == -32700


def test_legacy_header_with_modern_meta_is_served_as_legacy(client: TestClient) -> None:
    """Mixed-era hosts (anthropics/claude-code#97189 shape): the header decides."""
    response = client.post(
        "/mcp", json=legacy_body("tools/list", {"_meta": dict(MODERN_META)}), headers=legacy_headers()
    )
    result = rpc(response)["result"]
    assert "resultType" not in result
    assert [tool["name"] for tool in result["tools"]] == ["echo_probe", "boom_probe"]
