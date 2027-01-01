"""Tool registry: deterministic order, validation, scope and error paths (spec §4.2)."""

from __future__ import annotations

import dataclasses
from typing import Any

import mcp_types as types
import pytest
from mcp.shared.exceptions import MCPError

from tests.mcp_support import BOOM_TOOL, ECHO_TOOL, GRANT_A
from tests.support import MEMORY_TEXT, T0, VAULT_A
from totalreclaw_enclave.mcp.auth import VaultGrant
from totalreclaw_enclave.mcp.registry import (
    INTERNAL_ERROR_TEXT,
    TOOL_DEFINITIONS_CHAR_BUDGET,
    ToolCall,
    ToolError,
    ToolRegistry,
    ToolSpec,
)


def spec(name: str = "probe_tool", **overrides: Any) -> ToolSpec:
    async def handler(_call: ToolCall) -> types.CallToolResult:
        return types.CallToolResult(content=[types.TextContent(type="text", text="ok")])

    fields: dict[str, Any] = {
        "name": name,
        "description": "Test-only.",
        "input_schema": {"type": "object"},
        "required_scope": "memory.read",
        "handler": handler,
    }
    fields.update(overrides)
    return ToolSpec(**fields)


def test_registration_order_is_the_tools_list_order() -> None:
    names = ["zeta_tool", "alpha_tool", "mid_tool"]
    registry = ToolRegistry([spec(name) for name in names])
    assert registry.names == tuple(names)
    assert [tool.name for tool in registry.tools()] == names


def test_tools_returns_copies() -> None:
    registry = ToolRegistry([ECHO_TOOL])
    registry.tools()[0].description = "mutated"
    assert registry.tools()[0].description == "Test-only: echoes text."


@pytest.mark.parametrize(
    ("specs", "message"),
    [
        ([spec("Bad-Name")], "must match"),
        ([spec("x" * 65)], "must match"),
        ([spec("dup_tool"), spec("dup_tool")], "registered twice"),
        ([spec(required_scope="admin")], "required_scope"),
        ([spec(input_schema={"type": "array"})], "type 'object'"),
    ],
    ids=["uppercase", "too-long", "duplicate", "unknown-scope", "non-object-schema"],
)
def test_invalid_specs_are_refused(specs: list[ToolSpec], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        ToolRegistry(specs)


def test_invalid_json_schema_is_refused() -> None:
    from jsonschema.exceptions import SchemaError

    with pytest.raises(SchemaError):
        ToolRegistry([spec(input_schema={"type": "object", "properties": {"a": {"type": "no-such-type"}}})])


def test_definitions_over_the_budget_are_refused() -> None:
    big = spec(description="d" * TOOL_DEFINITIONS_CHAR_BUDGET)
    with pytest.raises(ValueError, match="budget"):
        ToolRegistry([big])


async def test_unknown_tool_is_a_jsonrpc_invalid_params_error() -> None:
    with pytest.raises(MCPError) as caught:
        await ToolRegistry([ECHO_TOOL]).call("nope", {}, GRANT_A)
    assert caught.value.code == -32602
    assert caught.value.message == "Unknown tool"


async def test_missing_scope_is_a_tool_error() -> None:
    grant = VaultGrant(
        vault_id=VAULT_A,
        client_id="c",
        scopes=frozenset({"account.read"}),
        expires_at=T0 + 1,
        grant_id="grant_c",
    )
    result = await ToolRegistry([ECHO_TOOL]).call("echo_probe", {"text": "hi"}, grant)
    assert result.is_error is True
    assert result.content[0].text == "insufficient_scope: echo_probe requires the memory.read scope"


@pytest.mark.parametrize(
    ("arguments", "expected"),
    [
        ({}, "Invalid arguments: $: missing required property 'text'"),
        ({"text": ""}, "Invalid arguments: $.text: violates 'minLength'"),
        (
            {"text": MEMORY_TEXT, "extra": MEMORY_TEXT},
            "Invalid arguments: $: violates 'additionalProperties'",
        ),
        ({"text": 42}, "Invalid arguments: $.text: violates 'type'"),
    ],
    ids=["missing", "too-short", "extra-property", "wrong-type"],
)
async def test_invalid_arguments_are_a_tool_error_that_never_echoes_values(
    arguments: dict[str, Any], expected: str
) -> None:
    result = await ToolRegistry([ECHO_TOOL]).call("echo_probe", arguments, GRANT_A)
    assert result.is_error is True
    assert result.content[0].text == expected
    assert "penicillin" not in result.content[0].text


async def test_handler_gets_read_only_arguments_and_the_grant() -> None:
    seen: list[ToolCall] = []

    async def handler(call: ToolCall) -> types.CallToolResult:
        seen.append(call)
        with pytest.raises(TypeError):
            call.arguments["x"] = 1  # type: ignore[index]
        return types.CallToolResult(content=[types.TextContent(type="text", text="ok")])

    await ToolRegistry([spec(handler=handler)]).call("probe_tool", {"a": 1}, GRANT_A)
    assert seen[0].name == "probe_tool"
    assert dict(seen[0].arguments) == {"a": 1}
    assert seen[0].grant is GRANT_A


async def test_tool_error_message_is_returned() -> None:
    async def handler(_call: ToolCall) -> types.CallToolResult:
        raise ToolError("ingest_unavailable: the extraction queue is stalled")

    result = await ToolRegistry([spec(handler=handler)]).call("probe_tool", {}, GRANT_A)
    assert result.is_error is True
    assert result.content[0].text == "ingest_unavailable: the extraction queue is stalled"


async def test_unexpected_exception_becomes_a_constant_error() -> None:
    result = await ToolRegistry([BOOM_TOOL]).call("boom_probe", {"text": MEMORY_TEXT}, GRANT_A)
    assert result.is_error is True
    assert result.content[0].text == INTERNAL_ERROR_TEXT


async def test_a_key_of_the_caller_is_not_repeated() -> None:
    schema = {
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {"type": "object", "additionalProperties": {"type": "integer"}},
            }
        },
    }
    registry = ToolRegistry([dataclasses.replace(ECHO_TOOL, input_schema=schema)])
    result = await registry.call("echo_probe", {"items": [{}, {MEMORY_TEXT: "x"}]}, GRANT_A)
    assert result.content[0].text == "Invalid arguments: $.items[1][*]: violates 'type'"


def test_a_schema_cannot_be_changed_after_registration() -> None:
    schema = {"type": "object", "properties": {"text": {"type": "string"}}}
    registry = ToolRegistry([dataclasses.replace(ECHO_TOOL, input_schema=schema)])
    before = registry.definitions_json()
    schema["properties"]["text"]["type"] = "integer"  # type: ignore[index]
    assert registry.definitions_json() == before
