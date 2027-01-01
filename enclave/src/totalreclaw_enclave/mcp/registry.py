"""Deterministic tool registry (spec §4.2: fixed order, names <= 64 chars, < 5,000 tokens).

``ToolRegistry(specs)`` freezes an ordered tuple of ``ToolSpec`` values at
construction; ``tools/list`` always returns them in that order, identically
in both protocol eras. ENC-4 registers no tools; ENC-7 passes its specs in
spec §4.2 table order through ``endpoint.mcp_subsystem(tools=...)``.

``call`` is the single ``tools/call`` path: unknown name → JSON-RPC
``-32602``; missing scope, schema-invalid arguments, a ``ToolError`` or any
other exception → a ``CallToolResult`` with ``isError: true`` (so the model
can correct itself). Error texts never echo argument values; unexpected
exceptions are logged by type only (``logs.RedactionFilter`` drops their
messages) and answered with a constant.
"""

from __future__ import annotations

import copy
import json
import logging
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Final

import mcp_types as types
from jsonschema import Draft202012Validator
from jsonschema.exceptions import best_match
from mcp.shared.exceptions import MCPError
from mcp_types import INVALID_PARAMS

from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.mcp.auth import MCP_SCOPES, VaultGrant

logger = logging.getLogger(__name__)

TOOL_NAME_RE: Final = re.compile(r"[a-z][a-z0-9_]{0,63}")
# Spec §4.2 caps the whole tool list at 5,000 tokens; 4 characters per token
# is the budget's working approximation (ENC-7 may add a tokenizer check).
TOOL_DEFINITIONS_CHAR_BUDGET: Final = 20_000
INTERNAL_ERROR_TEXT: Final = "Internal error. Try again later."


class ToolError(SafeMessageError):
    """A tool failure whose message is shown to the caller and may be logged.

    Only for developer-written constant text: never put user content, memory
    text, tokens or identifiers in the message.
    """


@dataclass(frozen=True, slots=True)
class ToolCall:
    name: str
    arguments: Mapping[str, Any]
    grant: VaultGrant


ToolHandler = Callable[[ToolCall], Awaitable[types.CallToolResult]]


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    input_schema: Mapping[str, Any]
    required_scope: str
    handler: ToolHandler
    annotations: types.ToolAnnotations | None = None
    output_schema: Mapping[str, Any] | None = None


def error_result(text: str) -> types.CallToolResult:
    return types.CallToolResult(content=[types.TextContent(type="text", text=text)], is_error=True)


def _declared_names(schema: Any) -> set[str]:
    """Every property name that the schema itself spells out."""
    if isinstance(schema, Mapping):
        properties = schema.get("properties")
        own = set(properties) if isinstance(properties, Mapping) else set()
        return own.union(*(_declared_names(value) for value in schema.values()))
    if isinstance(schema, Sequence) and not isinstance(schema, str):
        return set().union(*(_declared_names(item) for item in schema))
    return set()


def _describe(error: Any, declared: set[str]) -> str:
    """A validation failure as ``<json path>: <rule>``, without a value or key of the caller."""
    path = "$"
    for step in error.absolute_path:
        path += f"[{step}]" if isinstance(step, int) else f".{step}" if step in declared else "[*]"
    if error.validator == "required" and isinstance(error.instance, dict):
        missing = [name for name in error.validator_value if name not in error.instance]
        return f"{path}: missing required property {missing[0]!r}"
    return f"{path}: violates {error.validator!r}"


class ToolRegistry:
    def __init__(self, specs: Sequence[ToolSpec]) -> None:
        by_name: dict[str, ToolSpec] = {}
        validators: dict[str, Draft202012Validator] = {}
        tools: list[types.Tool] = []
        self._declared = {spec.name: _declared_names(spec.input_schema) for spec in specs}
        for spec in specs:
            if not TOOL_NAME_RE.fullmatch(spec.name):
                raise ValueError(f"tool name {spec.name!r} must match " + TOOL_NAME_RE.pattern)
            if spec.name in by_name:
                raise ValueError(f"tool {spec.name!r} registered twice")
            if spec.required_scope not in MCP_SCOPES:
                raise ValueError(f"tool {spec.name!r}: required_scope must be one of {MCP_SCOPES}")
            if spec.input_schema.get("type") != "object":
                raise ValueError(f"tool {spec.name!r}: input_schema must have type 'object'")
            Draft202012Validator.check_schema(dict(spec.input_schema))
            if spec.output_schema is not None:
                Draft202012Validator.check_schema(dict(spec.output_schema))
            by_name[spec.name] = spec
            validators[spec.name] = Draft202012Validator(copy.deepcopy(dict(spec.input_schema)))
            tools.append(
                types.Tool(
                    name=spec.name,
                    description=spec.description,
                    input_schema=copy.deepcopy(dict(spec.input_schema)),
                    output_schema=copy.deepcopy(dict(spec.output_schema)) if spec.output_schema else None,
                    annotations=spec.annotations,
                )
            )
        self._by_name = MappingProxyType(by_name)
        self._validators = MappingProxyType(validators)
        self._tools = tuple(tools)
        size = len(self.definitions_json())
        if size > TOOL_DEFINITIONS_CHAR_BUDGET:
            raise ValueError(f"tool definitions are {size} chars; budget is {TOOL_DEFINITIONS_CHAR_BUDGET}")

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(tool.name for tool in self._tools)

    def tools(self) -> list[types.Tool]:
        """The ``tools/list`` payload, in registration order (fresh copies)."""
        return [tool.model_copy(deep=True) for tool in self._tools]

    def definitions_json(self) -> str:
        """Canonical JSON of the tool list; what ``TOOL_DEFINITIONS_CHAR_BUDGET`` counts."""
        dumped = [tool.model_dump(by_alias=True, exclude_none=True, mode="json") for tool in self._tools]
        return json.dumps(dumped, ensure_ascii=False, indent=2, sort_keys=True) + "\n"

    async def call(self, name: str, arguments: Mapping[str, Any], grant: VaultGrant) -> types.CallToolResult:
        spec = self._by_name.get(name)
        if spec is None:
            raise MCPError(INVALID_PARAMS, "Unknown tool")
        if spec.required_scope not in grant.scopes:
            return error_result(f"insufficient_scope: {name} requires the {spec.required_scope} scope")
        error = best_match(self._validators[name].iter_errors(dict(arguments)))
        if error is not None:
            return error_result("Invalid arguments: " + _describe(error, self._declared[name]))
        try:
            return await spec.handler(
                ToolCall(name=name, arguments=MappingProxyType(dict(arguments)), grant=grant)
            )
        except ToolError as exc:
            return error_result(str(exc))
        except Exception:
            logger.exception("mcp.tool.failed", extra={"tool": name})
            return error_result(INTERNAL_ERROR_TEXT)
