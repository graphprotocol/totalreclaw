"""The MCP SDK server behind ``/mcp``: identity, instructions, capabilities, handlers.

One low-level ``mcp.server.lowlevel.Server`` answers both protocol eras
(``docs/specs/totalreclaw/mcp-dual-era.md`` §6 items 6-9):

* identity ``{name: "totalreclaw-enclave", version: totalreclaw_enclave.__version__}``
  and ``instructions`` (``prompts.INSTRUCTIONS``) in ``initialize``
  and ``server/discover`` alike;
* capabilities are the constant ``CAPABILITIES`` (``tools`` only, no list
  changes) in both eras. The SDK derives them from the registered handlers
  and would flip ``listChanged`` on for 2026-07-28 once
  ``subscriptions/listen`` is served, so ``EnclaveServer`` pins them;
* ``subscriptions/listen`` is acknowledged with an empty filter (the enclave
  publishes no events) and the stream is closed at once;
* the SDK's default OpenTelemetry middleware is removed: its spans record
  exception messages, and nothing may carry plaintext out of the process.
"""

from __future__ import annotations

from typing import Any, Final

import mcp_types as types
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel.server import NotificationOptions, Server
from mcp.shared.exceptions import MCPError
from mcp.shared.subscriptions import SUBSCRIPTION_ID_META_KEY
from mcp_types import INVALID_REQUEST
from starlette.requests import Request

from totalreclaw_enclave import __version__
from totalreclaw_enclave.mcp.auth import GRANT_SCOPE_KEY, VaultGrant
from totalreclaw_enclave.mcp.instructions import INSTRUCTIONS
from totalreclaw_enclave.mcp.registry import ToolRegistry

SERVER_NAME: Final = "totalreclaw-enclave"
CAPABILITIES: Final = types.ServerCapabilities(tools=types.ToolsCapability(list_changed=False))


class EnclaveServer(Server[Any]):
    def get_capabilities(
        self,
        notification_options: NotificationOptions | None = None,
        experimental_capabilities: dict[str, dict[str, Any]] | None = None,
        extensions: dict[str, dict[str, Any]] | None = None,
        *,
        protocol_version: str | None = None,
    ) -> types.ServerCapabilities:
        return CAPABILITIES.model_copy(deep=True)


def request_grant(ctx: ServerRequestContext[Any, Any]) -> VaultGrant:
    """The grant ``BearerAuthMiddleware`` stored for this HTTP request; fails closed without one."""
    request = ctx.request
    grant = request.scope.get(GRANT_SCOPE_KEY) if isinstance(request, Request) else None
    if not isinstance(grant, VaultGrant):
        raise MCPError(INVALID_REQUEST, "Unauthenticated request")
    return grant


async def acknowledge_empty_listen(
    ctx: ServerRequestContext[Any, Any], params: types.SubscriptionsListenRequestParams
) -> types.SubscriptionsListenResult:
    request_grant(ctx)
    if ctx.request_id is None:
        raise MCPError(INVALID_REQUEST, "subscriptions/listen requires a request id")
    meta = {SUBSCRIPTION_ID_META_KEY: ctx.request_id}
    await ctx.session.send_notification(
        types.SubscriptionsAcknowledgedNotification(
            params=types.SubscriptionsAcknowledgedNotificationParams(
                notifications=types.SubscriptionFilter(), _meta=meta
            )
        ),
        related_request_id=ctx.request_id,
    )
    return types.SubscriptionsListenResult(_meta=meta)


def build_mcp_server(registry: ToolRegistry) -> EnclaveServer:
    async def list_tools(
        ctx: ServerRequestContext[Any, Any], params: types.PaginatedRequestParams | None
    ) -> types.ListToolsResult:
        request_grant(ctx)
        return types.ListToolsResult(tools=registry.tools())

    async def call_tool(
        ctx: ServerRequestContext[Any, Any], params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        return await registry.call(params.name, params.arguments or {}, request_grant(ctx))

    server = EnclaveServer(
        SERVER_NAME,
        version=__version__,
        instructions=INSTRUCTIONS,
        on_list_tools=list_tools,
        on_call_tool=call_tool,
        on_subscriptions_listen=acknowledge_empty_listen,
    )
    server.middleware.clear()
    return server
