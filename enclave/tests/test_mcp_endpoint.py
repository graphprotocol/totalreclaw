"""POST /mcp over the wire, both protocol eras (spec §4.1 /mcp row, §6 "MCP:
dual-era handshake"; contract: docs/specs/totalreclaw/mcp-dual-era.md §6).

Spike Q1's three behaviours are pinned here: 2026-07-28 header enforcement
(-32020), 401 + WWW-Authenticate on an unauthenticated initialize AND
server/discover, and no Mcp-Session-Id ever issued or required.
"""

from __future__ import annotations

import asyncio
import base64
import dataclasses
import io
import json
import os
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import mcp_types as types
import pytest
from starlette.routing import Route
from starlette.testclient import TestClient

from tests.mcp_support import (
    ACCEPT,
    GRANT_A,
    LEGACY,
    MODERN,
    MODERN_META,
    READ_ONLY_TOKEN,
    FakeTokenResolver,
    auth,
    build_mcp_app,
    initialize_body,
    legacy_body,
    legacy_headers,
    modern_body,
    modern_headers,
)
from tests.oauth_support import SEALER
from tests.support import FAKE_TOKEN, MEMORY_TEXT, VAULT_A, VAULT_B, staging_env
from totalreclaw_enclave import __version__
from totalreclaw_enclave.attestation import DevAttestor
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.deps import build_deps
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.mcp.auth import GRANT_SCOPE_KEY
from totalreclaw_enclave.mcp.endpoint import (
    MCP_MAX_REQUEST_BYTES,
    McpEndpoint,
    mcp_subsystem,
    transport_security,
)
from totalreclaw_enclave.mcp.instructions import INSTRUCTIONS
from totalreclaw_enclave.mcp.limits import CallLimit
from totalreclaw_enclave.mcp.registry import ToolCall, ToolRegistry, ToolSpec
from totalreclaw_enclave.mcp.server import build_mcp_server
from totalreclaw_enclave.memory.subsystem import memory_subsystems
from totalreclaw_enclave.sealing import DevRootProvider
from totalreclaw_enclave.service import service_app
from totalreclaw_enclave.settings import Settings, load_settings
from totalreclaw_enclave.web import create_app
from totalreclaw_enclave.wellknown import SUBSYSTEM as WELLKNOWN

RESOURCE_METADATA = 'resource_metadata="http://127.0.0.1:8080/.well-known/oauth-protected-resource"'
CAPABILITIES = {"tools": {"listChanged": False}}
SERVER_INFO = {"name": "totalreclaw-enclave", "version": __version__}
GOLDEN = Path(__file__).parent / "fixtures" / "tools-list.golden.json"


@pytest.fixture
def resolver() -> FakeTokenResolver:
    return FakeTokenResolver()


@pytest.fixture
def client(dev_settings: Settings, clock: FixedClock, resolver: FakeTokenResolver) -> Iterator[TestClient]:
    app = build_mcp_app(dev_settings, clock, resolver=resolver)
    with TestClient(app, base_url=dev_settings.public_url) as test_client:
        yield test_client


def rpc(response: Any) -> dict[str, Any]:
    assert response.headers["content-type"].startswith("application/json")
    return response.json()


# --- authentication (spike Q1 behaviour 2) --------------------------------------------


def test_unauthenticated_initialize_gets_401_with_resource_metadata(client: TestClient) -> None:
    response = client.post("/mcp", json=initialize_body(), headers={"Accept": ACCEPT})
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer " + RESOURCE_METADATA
    assert response.headers["cache-control"] == "no-store"
    assert "mcp-session-id" not in response.headers


def test_unauthenticated_server_discover_gets_401_with_resource_metadata(client: TestClient) -> None:
    headers = modern_headers("server/discover")
    del headers["Authorization"]
    response = client.post("/mcp", json=modern_body("server/discover"), headers=headers)
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer " + RESOURCE_METADATA


@pytest.mark.parametrize(
    ("body", "headers"),
    [
        (initialize_body(), {}),
        (modern_body("server/discover"), {"MCP-Protocol-Version": MODERN, "Mcp-Method": "server/discover"}),
        ({"jsonrpc": "2.0", "method": "notifications/initialized"}, {}),
        ([initialize_body(), legacy_body("tools/list")], {}),
        (b"not json at all", {}),
        (
            modern_body("tools/call", {"name": "echo_probe", "arguments": {"text": "hi"}}),
            {"MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "echo_probe"},
        ),
        (
            modern_body("subscriptions/listen", {"notifications": {}}),
            {"MCP-Protocol-Version": MODERN, "Mcp-Method": "subscriptions/listen"},
        ),
    ],
    ids=[
        "initialize",
        "server-discover",
        "notification",
        "batch",
        "garbage",
        "tools-call",
        "subscriptions-listen",
    ],
)
def test_every_unauthenticated_request_gets_401_before_its_body_is_read(
    client: TestClient, resolver: FakeTokenResolver, body: Any, headers: dict[str, str]
) -> None:
    content = body if isinstance(body, bytes) else json.dumps(body).encode()
    response = client.post(
        "/mcp", content=content, headers={"Accept": ACCEPT, "Content-Type": "application/json", **headers}
    )
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer " + RESOURCE_METADATA
    assert "mcp-session-id" not in response.headers
    assert resolver.seen == []


def test_without_a_resolver_every_token_is_refused(dev_settings: Settings, restore_logging: None) -> None:
    stream = io.StringIO()
    configure_logging("INFO", stream=stream)
    app = create_app(dev_settings, subsystems=(WELLKNOWN, mcp_subsystem()))
    with TestClient(app, base_url=dev_settings.public_url) as client:
        response = client.post("/mcp", json=initialize_body(), headers=legacy_headers(version=None))
    assert response.status_code == 401
    assert "invalid_token" in response.headers["www-authenticate"]
    assert "mcp.auth.no_token_resolver" in stream.getvalue()


# --- legacy era (2025-11-25 initialize) ------------------------------------------------


def test_legacy_initialize_is_stateless_and_carries_identity(client: TestClient) -> None:
    response = client.post("/mcp", json=initialize_body(), headers=legacy_headers(version=None))
    assert response.status_code == 200
    assert "mcp-session-id" not in response.headers
    result = rpc(response)["result"]
    assert result["protocolVersion"] == LEGACY
    assert result["serverInfo"] == SERVER_INFO
    assert result["capabilities"] == CAPABILITIES
    assert result["instructions"] == INSTRUCTIONS


@pytest.mark.parametrize("version", ["2025-06-18", "2025-03-26"])
def test_legacy_initialize_answers_the_older_revision_requested(client: TestClient, version: str) -> None:
    response = client.post("/mcp", json=initialize_body(version), headers=legacy_headers(version=None))
    assert rpc(response)["result"]["protocolVersion"] == version


def test_a_client_session_id_is_ignored_and_none_is_issued(client: TestClient) -> None:
    headers = {**legacy_headers(), "Mcp-Session-Id": "0123456789abcdef"}
    response = client.post("/mcp", json=legacy_body("tools/list"), headers=headers)
    assert response.status_code == 200
    assert "mcp-session-id" not in response.headers
    assert [tool["name"] for tool in rpc(response)["result"]["tools"]] == ["echo_probe", "boom_probe"]


@pytest.mark.parametrize("authenticated", [True, False], ids=["with-token", "without-token"])
def test_get_and_delete_are_405_before_authentication(client: TestClient, authenticated: bool) -> None:
    """Contract §6 item 2: no standalone stream, no session to delete; 405 precedes 401."""
    headers = legacy_headers() if authenticated else {"Accept": ACCEPT}
    for method in ("GET", "DELETE"):
        response = client.request(method, "/mcp", headers=headers)
        assert response.status_code == 405
        assert response.headers["allow"] == "POST"
        assert "mcp-session-id" not in response.headers


def test_legacy_server_discover_is_method_not_found(client: TestClient) -> None:
    response = client.post("/mcp", json=legacy_body("server/discover"), headers=legacy_headers(version=None))
    assert rpc(response)["error"]["code"] == -32601


# --- modern era (2026-07-28 server/discover) -------------------------------------------


def test_modern_server_discover(client: TestClient) -> None:
    response = client.post(
        "/mcp", json=modern_body("server/discover"), headers=modern_headers("server/discover")
    )
    assert response.status_code == 200
    assert "mcp-session-id" not in response.headers
    result = rpc(response)["result"]
    assert result["supportedVersions"] == [MODERN]
    assert result["capabilities"] == CAPABILITIES
    assert result["instructions"] == INSTRUCTIONS
    assert result["resultType"] == "complete"
    assert (result["ttlMs"], result["cacheScope"]) == (0, "private")
    assert result["_meta"]["io.modelcontextprotocol/serverInfo"] == SERVER_INFO


def test_modern_request_with_a_session_id_is_served_and_none_is_issued(client: TestClient) -> None:
    headers = {**modern_headers("tools/list"), "Mcp-Session-Id": "0123456789abcdef"}
    response = client.post("/mcp", json=modern_body("tools/list"), headers=headers)
    assert response.status_code == 200
    assert "mcp-session-id" not in response.headers
    assert [tool["name"] for tool in rpc(response)["result"]["tools"]] == ["echo_probe", "boom_probe"]


@pytest.mark.parametrize(
    ("method", "params", "header_overrides"),
    [
        ("server/discover", None, {"Mcp-Method": "tools/list"}),
        ("server/discover", None, {"Mcp-Method": None}),
        ("tools/list", None, {"MCP-Protocol-Version": "2026-07-29"}),
        ("tools/call", {"name": "echo_probe", "arguments": {"text": "hi"}}, {"Mcp-Name": "boom_probe"}),
        ("tools/call", {"name": "echo_probe", "arguments": {"text": "hi"}}, {"Mcp-Name": None}),
    ],
    ids=["method-mismatch", "method-missing", "version-mismatch", "name-mismatch", "name-missing"],
)
def test_modern_header_mismatch_is_32020(
    client: TestClient, method: str, params: dict[str, Any] | None, header_overrides: dict[str, str | None]
) -> None:
    headers = modern_headers(method, name="echo_probe" if method == "tools/call" else None)
    for name, value in header_overrides.items():
        if value is None:
            del headers[name]
        else:
            headers[name] = value
    response = client.post("/mcp", json=modern_body(method, params), headers=headers)
    assert response.status_code == 400
    assert rpc(response)["error"]["code"] == -32020


def test_modern_unsupported_version_is_32022(client: TestClient) -> None:
    body = modern_body("server/discover")
    body["params"]["_meta"] = {**MODERN_META, "io.modelcontextprotocol/protocolVersion": "2099-01-01"}
    headers = {**modern_headers("server/discover"), "MCP-Protocol-Version": "2099-01-01"}
    response = client.post("/mcp", json=body, headers=headers)
    assert response.status_code == 400
    error = rpc(response)["error"]
    assert error["code"] == -32022
    assert error["data"] == {"supported": [MODERN], "requested": "2099-01-01"}


@pytest.mark.parametrize("method", ["foo/bar", "ping", "initialize"])
def test_modern_unknown_or_removed_method_is_404(client: TestClient, method: str) -> None:
    response = client.post("/mcp", json=modern_body(method), headers=modern_headers(method))
    assert response.status_code == 404
    assert rpc(response)["error"]["code"] == -32601


def test_modern_malformed_envelope_is_32602(client: TestClient) -> None:
    body = modern_body("tools/list")
    del body["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"]
    response = client.post("/mcp", json=body, headers=modern_headers("tools/list"))
    assert response.status_code == 400
    assert rpc(response)["error"]["code"] == -32602


def test_modern_mcp_name_accepts_the_base64_form(client: TestClient) -> None:
    encoded = "=?base64?" + base64.b64encode(b"echo_probe").decode("ascii") + "?="
    params = {"name": "echo_probe", "arguments": {"text": "hi"}}
    response = client.post(
        "/mcp", json=modern_body("tools/call", params), headers=modern_headers("tools/call", encoded)
    )
    assert rpc(response)["result"]["structuredContent"] == {"text": "hi", "client_id": "dcr_test"}


# --- identical behaviour in both eras ---------------------------------------------------


def test_tools_list_is_identical_in_both_eras(client: TestClient) -> None:
    legacy = rpc(client.post("/mcp", json=legacy_body("tools/list"), headers=legacy_headers()))["result"]
    modern = rpc(client.post("/mcp", json=modern_body("tools/list"), headers=modern_headers("tools/list")))[
        "result"
    ]
    assert legacy["tools"] == modern["tools"]
    assert [tool["name"] for tool in legacy["tools"]] == ["echo_probe", "boom_probe"]
    assert legacy["tools"][0]["annotations"] == {"readOnlyHint": True}
    assert (modern["ttlMs"], modern["cacheScope"], modern["resultType"]) == (0, "private", "complete")


def test_default_app_serves_the_golden_tool_list_in_both_eras(
    dev_settings: Settings, clock: FixedClock
) -> None:
    """The shipped tool set, pinned. After a change:
    UPDATE_GOLDEN=1 python -m pytest tests/test_mcp_endpoint.py -k golden"""
    deps = build_deps(dev_settings, clock=clock, token_resolver=FakeTokenResolver(), sealer=SEALER)
    app = create_app(dev_settings, deps, subsystems=(WELLKNOWN, *memory_subsystems()))
    with TestClient(app, base_url=dev_settings.public_url) as client:
        legacy = rpc(client.post("/mcp", json=legacy_body("tools/list"), headers=legacy_headers()))["result"]
        modern = rpc(
            client.post("/mcp", json=modern_body("tools/list"), headers=modern_headers("tools/list"))
        )
    assert modern["result"]["tools"] == legacy["tools"]
    if os.environ.get("UPDATE_GOLDEN") == "1":
        GOLDEN.write_text(json.dumps(legacy["tools"], indent=2, sort_keys=True) + "\n", encoding="utf-8")
    assert legacy["tools"] == json.loads(GOLDEN.read_text(encoding="utf-8"))
    assert (
        len(json.dumps(legacy["tools"], ensure_ascii=False)) < 20_000
    )  # every chat of every host pays for it
    assert not re.search("confirm_token|allow_sensitive", json.dumps(legacy["tools"]))


def test_tools_call_reaches_the_handler_with_the_grant_in_both_eras(client: TestClient) -> None:
    params = {"name": "echo_probe", "arguments": {"text": "hello"}}
    legacy = rpc(client.post("/mcp", json=legacy_body("tools/call", params), headers=legacy_headers()))
    modern = rpc(
        client.post(
            "/mcp", json=modern_body("tools/call", params), headers=modern_headers("tools/call", "echo_probe")
        )
    )
    for result in (legacy["result"], modern["result"]):
        assert result["isError"] is False
        assert result["structuredContent"] == {"text": "hello", "client_id": "dcr_test"}
    assert modern["result"]["resultType"] == "complete"
    assert modern["result"]["_meta"]["io.modelcontextprotocol/serverInfo"] == SERVER_INFO


def test_tool_scope_is_enforced_per_call(client: TestClient) -> None:
    params = {"name": "echo_probe", "arguments": {"text": "hello"}}
    response = client.post(
        "/mcp", json=legacy_body("tools/call", params), headers=legacy_headers(READ_ONLY_TOKEN)
    )
    result = rpc(response)["result"]
    assert result["isError"] is True
    assert result["content"][0]["text"] == "insufficient_scope: echo_probe requires the memory.read scope"


def test_listen_acknowledges_an_empty_filter_and_closes(client: TestClient) -> None:
    params = {"notifications": {"toolsListChanged": True}}
    response = client.post(
        "/mcp",
        json=modern_body("subscriptions/listen", params, request_id=11),
        headers=modern_headers("subscriptions/listen"),
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    frames = [
        json.loads(line[len("data: ") :]) for line in response.text.splitlines() if line.startswith("data: ")
    ]
    assert frames[0] == {
        "jsonrpc": "2.0",
        "method": "notifications/subscriptions/acknowledged",
        "params": {"notifications": {}, "_meta": {"io.modelcontextprotocol/subscriptionId": 11}},
    }
    assert frames[-1]["id"] == 11
    assert frames[-1]["result"]["_meta"]["io.modelcontextprotocol/subscriptionId"] == 11


# --- Review Focus: inputs real hosts send --------------------------------------------


@pytest.mark.parametrize("accept", ["*/*", "application/json"])
def test_json_only_and_wildcard_accept_are_served_in_both_eras(client: TestClient, accept: str) -> None:
    legacy = client.post("/mcp", json=initialize_body(), headers={**auth(), "Accept": accept})
    modern = client.post(
        "/mcp", json=modern_body("tools/list"), headers={**modern_headers("tools/list"), "Accept": accept}
    )
    assert (legacy.status_code, modern.status_code) == (200, 200)


@pytest.mark.parametrize("authenticated", [True, False], ids=["with-token", "without-token"])
def test_a_trailing_slash_is_not_found_and_never_redirected(
    dev_settings: Settings, clock: FixedClock, authenticated: bool
) -> None:
    """A redirect would be made from the Host header and would send the body again."""
    app = build_mcp_app(dev_settings, clock)
    headers = legacy_headers(version=None) if authenticated else {"Accept": ACCEPT}
    with TestClient(app, base_url=dev_settings.public_url, follow_redirects=False) as client:
        response = client.post("/mcp/", json=initialize_body(), headers={**headers, "Host": "evil.test"})
    assert response.status_code == 404
    assert "location" not in response.headers


def test_tools_call_argument_shapes(client: TestClient) -> None:
    missing = rpc(
        client.post("/mcp", json=legacy_body("tools/call", {"name": "echo_probe"}), headers=legacy_headers())
    )
    assert missing["result"]["isError"] is True
    assert missing["result"]["content"][0]["text"] == "Invalid arguments: $: missing required property 'text'"
    listed = client.post(
        "/mcp",
        json=legacy_body("tools/call", {"name": "echo_probe", "arguments": [MEMORY_TEXT]}),
        headers=legacy_headers(),
    )
    assert rpc(listed)["error"]["code"] == -32602
    assert MEMORY_TEXT not in listed.text
    unknown = client.post(
        "/mcp",
        json=modern_body("tools/call", {"name": "nope", "arguments": {}}),
        headers=modern_headers("tools/call", "nope"),
    )
    assert rpc(unknown)["error"] == {"code": -32602, "message": "Unknown tool"}


def test_sdk_telemetry_middleware_is_removed() -> None:
    assert build_mcp_server(ToolRegistry([])).middleware == []


# --- transport limits and app wiring -----------------------------------------------------


def test_oversized_body_is_413(client: TestClient) -> None:
    body = legacy_body(
        "tools/call", {"name": "echo_probe", "arguments": {"text": "x" * MCP_MAX_REQUEST_BYTES}}
    )
    response = client.post("/mcp", json=body, headers=legacy_headers())
    assert response.status_code == 413


def test_foreign_host_is_421_and_foreign_origin_is_403(client: TestClient) -> None:
    response = client.post(
        "/mcp", json=initialize_body(), headers={**legacy_headers(version=None), "Host": "evil.test"}
    )
    assert response.status_code == 421
    response = client.post(
        "/mcp",
        json=initialize_body(),
        headers={**legacy_headers(version=None), "Origin": "https://evil.test"},
    )
    assert response.status_code == 403
    same_origin = {**legacy_headers(version=None), "Origin": "http://127.0.0.1:8080"}
    assert client.post("/mcp", json=initialize_body(), headers=same_origin).status_code == 200


def test_host_and_origin_are_checked_first(client: TestClient, resolver: FakeTokenResolver) -> None:
    foreign = client.post(
        "/mcp", json=modern_body("tools/list"), headers={**auth(), "Origin": "https://evil.test"}
    )
    assert foreign.status_code == 403
    assert client.post("/mcp", json=initialize_body(), headers={"Host": "evil.test"}).status_code == 421
    assert resolver.seen == []


def test_the_default_port_may_be_named(tmp_path: Path) -> None:
    hosts = transport_security(load_settings(staging_env(tmp_path))).allowed_hosts
    assert hosts == ["enclave-staging.totalreclaw.xyz", "enclave-staging.totalreclaw.xyz:443"]
    assert transport_security(load_settings({"ENCLAVE_ENV": "dev"})).allowed_hosts == ["127.0.0.1:8080"]


@pytest.mark.parametrize(
    "header", [f"Bearer  {FAKE_TOKEN}", f"bearer {FAKE_TOKEN} ", f"BEARER   {FAKE_TOKEN}"]
)
def test_spaces_around_the_token_are_allowed(client: TestClient, header: str) -> None:
    headers = {**legacy_headers(version=None), "Authorization": header}
    assert client.post("/mcp", json=initialize_body(), headers=headers).status_code == 200


@pytest.mark.parametrize("values", [[""], [" "], [MODERN, MODERN], ["", MODERN]])
def test_an_empty_or_repeated_version_header_is_refused(client: TestClient, values: list[str]) -> None:
    headers = [(k, v) for k, v in modern_headers("tools/list").items() if k != "MCP-Protocol-Version"]
    headers += [("MCP-Protocol-Version", value) for value in values]
    response = client.post("/mcp", json=modern_body("tools/list"), headers=headers)
    assert response.status_code == 400 and response.json()["error"]["code"] == -32020


def test_answers_are_never_stored(client: TestClient) -> None:
    response = client.post("/mcp", json=legacy_body("tools/list"), headers=legacy_headers())
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"


def test_a_resolver_that_returns_no_grant_object_gives_503(dev_settings: Settings, clock: FixedClock) -> None:
    class Odd:
        async def resolve(self, _token: str) -> Any:
            return {"vault_id": "0x"}

    with TestClient(
        build_mcp_app(dev_settings, clock, resolver=Odd()), base_url=dev_settings.public_url
    ) as c:
        assert c.post("/mcp", json=initialize_body(), headers=auth()).status_code == 503


async def test_open_requests_are_limited_per_connection_per_vault_and_in_total() -> None:
    release = asyncio.Event()

    async def slow(_scope: Any, _receive: Any, send: Any) -> None:
        await release.wait()
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    limited = CallLimit(slow, per_grant=2, per_vault=3, total=4)

    async def call(grant_id: str, vault_id: str = VAULT_A) -> int:
        seen: list[int] = []

        async def send(message: Any) -> None:
            seen.extend([message["status"]] if message["type"] == "http.response.start" else [])

        grant = dataclasses.replace(GRANT_A, grant_id=grant_id, vault_id=vault_id)
        await limited({"type": "http", GRANT_SCOPE_KEY: grant}, None, send)  # type: ignore[arg-type]
        return seen[0]

    calls = [asyncio.create_task(call(grant)) for grant in ("a", "a", "a", "b", "c")]
    calls += [asyncio.create_task(call(grant, VAULT_B)) for grant in ("d", "d")]
    await asyncio.sleep(0)
    release.set()
    assert await asyncio.gather(*calls) == [200, 200, 503, 200, 503, 200, 503]
    assert await call("a") == 200


async def test_parallel_users_each_get_their_own_answer(dev_settings: Settings, clock: FixedClock) -> None:
    async def who(call: ToolCall) -> types.CallToolResult:
        await asyncio.sleep(call.arguments["wait"])
        return types.CallToolResult(content=[types.TextContent(type="text", text=call.grant.vault_id)])

    tool = ToolSpec("who_probe", "Test only.", {"type": "object"}, "memory.read", who)
    vaults = {f"trat_user_{n}": "0x" + f"{n:040x}" for n in range(1, 9)}
    grants = {token: dataclasses.replace(GRANT_A, vault_id=v, grant_id=token) for token, v in vaults.items()}
    app = build_mcp_app(dev_settings, clock, resolver=FakeTokenResolver(grants), tools=[tool])
    transport = httpx.ASGITransport(app=app)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url=dev_settings.public_url) as http,
    ):

        async def ask(n: int, token: str) -> tuple[str, str]:
            body = legacy_body("tools/call", {"name": "who_probe", "arguments": {"wait": (n * 7 % 5) / 200}})
            response = await http.post("/mcp", json=body, headers=legacy_headers(token))
            return response.json()["result"]["content"][0]["text"], vaults[token]

        answers = await asyncio.gather(*(ask(n, token) for n, token in enumerate([*vaults] * 5)))
    assert len(answers) == 40 and all(got == expected for got, expected in answers)


def test_the_endpoint_is_the_only_route_under_mcp(dev_settings: Settings) -> None:
    """Anything else mounted under /mcp would bypass BearerAuthMiddleware."""
    app = service_app(dev_settings, DevRootProvider(dev_settings), DevAttestor(dev_settings))
    under_mcp = [route for route in app.routes if getattr(route, "path", "").startswith("/mcp")]
    assert len(under_mcp) == 1
    route = under_mcp[0]
    assert isinstance(route, Route)
    assert (route.path, route.methods) == ("/mcp", {"POST"})
    assert isinstance(route.endpoint, McpEndpoint)


def test_an_mcp_subsystem_value_serves_one_app(dev_settings: Settings, clock: FixedClock) -> None:
    subsystem = mcp_subsystem()
    create_app(dev_settings, subsystems=(WELLKNOWN, subsystem))
    with pytest.raises(RuntimeError, match="serves one app"):
        create_app(dev_settings, subsystems=(WELLKNOWN, subsystem))


def test_default_subsystems_build_a_fresh_endpoint_per_app(dev_settings: Settings) -> None:
    for _ in range(2):
        app = service_app(dev_settings, DevRootProvider(dev_settings), DevAttestor(dev_settings))
        with TestClient(app, base_url=dev_settings.public_url) as client:
            assert client.post("/mcp", json=initialize_body(), headers=auth()).status_code == 401
