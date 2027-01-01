"""No plaintext from /mcp traffic reaches a log line, even at DEBUG (PRD-03 §6 invariant).

The bodies, arguments, JSON-RPC ids, header values, tokens and failures below
carry the tests.support sentinels through every /mcp path this leaf owns (auth,
the era guard, the SDK transport in both eras including its Host/Origin checks,
the registry's error paths); the captured log output must contain none of them.
"""

from __future__ import annotations

import io

from starlette.testclient import TestClient

from tests.mcp_support import (
    ACCEPT,
    MODERN_META,
    build_mcp_app,
    initialize_body,
    legacy_body,
    legacy_headers,
    modern_body,
    modern_headers,
)
from tests.support import FAKE_PHRASE, FAKE_TOKEN, MEMORY_TEXT, SENTINELS
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.settings import Settings


def test_mcp_traffic_leaves_no_plaintext_in_logs(
    dev_settings: Settings, clock: FixedClock, restore_logging: None
) -> None:
    stream = io.StringIO()
    configure_logging("DEBUG", stream=stream)
    app = build_mcp_app(dev_settings, clock)
    echo = {"name": "echo_probe", "arguments": {"text": MEMORY_TEXT}}
    with TestClient(app, base_url=dev_settings.public_url) as client:
        responses = [
            client.post("/mcp", json=initialize_body(), headers=legacy_headers(version=None)),
            client.post("/mcp", json=legacy_body("tools/call", echo), headers=legacy_headers()),
            client.post(
                "/mcp",
                json=modern_body("tools/call", echo),
                headers=modern_headers("tools/call", "echo_probe"),
            ),
            client.post(
                "/mcp",
                json=legacy_body(
                    "tools/call", {"name": "echo_probe", "arguments": {"text": 1, MEMORY_TEXT: 2}}
                ),
                headers=legacy_headers(),
            ),
            client.post(
                "/mcp",
                json=legacy_body("tools/call", {"name": "boom_probe", "arguments": {"text": MEMORY_TEXT}}),
                headers=legacy_headers(),
            ),
            client.post(
                "/mcp",
                json=modern_body("tools/call", {"name": "boom_probe", "arguments": {"text": MEMORY_TEXT}}),
                headers=modern_headers("tools/call", "boom_probe"),
            ),
            client.post(
                "/mcp",
                content=b'{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"text": "'
                + MEMORY_TEXT.encode()
                + b'"',
                headers={**legacy_headers(), "Content-Type": "application/json"},
            ),
            client.post(
                "/mcp",
                json={"jsonrpc": "2.0", "id": 3, "method": MEMORY_TEXT, "params": {"_meta": MODERN_META}},
                headers={**modern_headers("tools/list"), "Mcp-Method": "tools/list"},
            ),
            client.post(
                "/mcp",
                json=modern_body("tools/call", {"name": "echo_probe", "arguments": {"text": MEMORY_TEXT}}),
                headers={**modern_headers("tools/call"), "Mcp-Name": MEMORY_TEXT},
            ),
            client.post(
                "/mcp", json=initialize_body(), headers={"Accept": ACCEPT, "Authorization": FAKE_PHRASE}
            ),
            client.post(
                "/mcp",
                json=initialize_body(),
                headers={"Accept": ACCEPT, "Authorization": "Bearer " + FAKE_TOKEN + "x"},
            ),
            client.post(
                "/mcp",
                json=initialize_body(),
                headers={**legacy_headers(version=None), "Origin": "https://locker.test"},
            ),
            client.post(
                "/mcp",
                json=initialize_body(),
                headers={**legacy_headers(version=None), "Host": "locker.test"},
            ),
            client.post(
                "/mcp", json=legacy_body("tools/call", echo, request_id=MEMORY_TEXT), headers=legacy_headers()
            ),
            client.post(
                "/mcp",
                json=modern_body("tools/call", echo, request_id=MEMORY_TEXT),
                headers=modern_headers("tools/call", "echo_probe"),
            ),
        ]
    assert MEMORY_TEXT in responses[1].text  # the plaintext did travel, to its own caller only
    assert [r.status_code for r in responses] == [
        200,
        200,
        200,
        200,
        200,
        200,
        400,
        400,
        400,
        401,
        401,
        403,
        421,
        200,
        200,
    ]
    output = stream.getvalue()
    assert "mcp.tool.failed" in output
    assert "mcp.auth.rejected" in output
    for sentinel in SENTINELS:
        assert sentinel not in output, sentinel
