"""The MCP Python SDK's own client (mcp 2.2) against /mcp: legacy handshake and
auto negotiation (server/discover probe) see the same server (contract §6)."""

from __future__ import annotations

from typing import Literal

import httpx2
import pytest
from mcp import Client
from mcp.client.streamable_http import streamable_http_client

from tests.mcp_support import LEGACY, MODERN, auth, build_mcp_app
from totalreclaw_enclave import __version__
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.mcp.instructions import INSTRUCTIONS
from totalreclaw_enclave.settings import Settings


@pytest.mark.parametrize(("mode", "negotiated"), [("legacy", LEGACY), ("auto", MODERN)])
async def test_reference_client_sees_the_same_server_in_both_eras(
    dev_settings: Settings, clock: FixedClock, mode: Literal["legacy", "auto"], negotiated: str
) -> None:
    app = build_mcp_app(dev_settings, clock)
    url = dev_settings.public_url + "/mcp"
    async with app.router.lifespan_context(app):
        transport = httpx2.ASGITransport(app=app)
        async with httpx2.AsyncClient(
            transport=transport, base_url=dev_settings.public_url, headers=auth()
        ) as http:
            async with Client(streamable_http_client(url, http_client=http), mode=mode) as client:
                assert client.protocol_version == negotiated
                assert client.server_info is not None
                assert (client.server_info.name, client.server_info.version) == (
                    "totalreclaw-enclave",
                    __version__,
                )
                assert client.instructions == INSTRUCTIONS
                tools = await client.list_tools()
                assert [tool.name for tool in tools.tools] == ["echo_probe", "boom_probe"]
                result = await client.call_tool("echo_probe", {"text": "hello"})
                assert result.is_error is False
                assert result.structured_content == {"text": "hello", "client_id": "dcr_test"}
