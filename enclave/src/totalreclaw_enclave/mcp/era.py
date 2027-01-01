"""The one 2026-07-28 header rule mcp 2.2 does not enforce, as a thin ASGI guard.

mcp 2.2 picks a request's era from the ``MCP-Protocol-Version`` header alone
(``StreamableHTTPSessionManager._handle_request``; upstream tag L49):
with a 2026-07-28 value the SDK validates the envelope and the ``Mcp-Method`` /
``Mcp-Name`` headers (``-32020``); with no header at all it serves the body on
the 2025 path, even when the body carries the 2026-07-28 envelope. The
2026-07-28 Streamable HTTP transport requires the header on every request,
and ``docs/specs/totalreclaw/mcp-dual-era.md`` §6 item 3 says missing or
mismatched → HTTP 400 + JSON-RPC ``-32020``. This guard implements exactly
that missing case and passes every other request through untouched.

A request is "modern" when its JSON body is an object with an ``id`` whose
``params._meta`` carries ``io.modelcontextprotocol/protocolVersion``.
Notifications and unparsable bodies are passed through (the SDK answers them).
An empty header counts as missing; a repeated one is refused. The body is read
here only when the header is absent; the caller must bound
its size first (``RequestBodyLimitMiddleware``).
"""

from __future__ import annotations

import json
from typing import Any

from mcp_types import HEADER_MISMATCH, PROTOCOL_VERSION_META_KEY
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_VERSION_HEADER = b"mcp-protocol-version"
MISSING_HEADER_MESSAGE = "mcp-protocol-version header is required on 2026-07-28 requests"
REPEATED_HEADER_MESSAGE = "mcp-protocol-version header must occur once"


def _modern_request_id(body: bytes) -> tuple[bool, Any]:
    """``(True, id)`` if ``body`` is a 2026-07-28 request, else ``(False, None)``."""
    try:
        decoded = json.loads(body)
    except (ValueError, RecursionError):
        return False, None
    if not isinstance(decoded, dict) or "id" not in decoded:
        return False, None
    params = decoded.get("params")
    meta = params.get("_meta") if isinstance(params, dict) else None
    if not isinstance(meta, dict) or PROTOCOL_VERSION_META_KEY not in meta:
        return False, None
    request_id = decoded["id"]
    if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
        request_id = None
    return True, request_id


async def _refuse(send: Send, request_id: Any, message: str) -> None:
    error = {"code": HEADER_MISMATCH, "message": message}
    payload = {"jsonrpc": "2.0", "id": request_id, "error": error}
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    headers = [(b"content-type", b"application/json")]
    await send({"type": "http.response.start", "status": 400, "headers": headers})
    await send({"type": "http.response.body", "body": encoded})


class ModernHeaderGuard:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        versions = [value.strip() for name, value in scope["headers"] if name == _VERSION_HEADER]
        if scope["method"] != "POST" or (len(versions) == 1 and versions[0]):
            await self.app(scope, receive, send)
            return
        if len(versions) > 1:
            await _refuse(send, None, REPEATED_HEADER_MESSAGE)
            return
        chunks: list[bytes] = []
        while True:
            message = await receive()
            if message["type"] != "http.request":
                return  # client disconnected before sending the body
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        body = b"".join(chunks)
        is_modern, request_id = _modern_request_id(body)
        if is_modern:
            await _refuse(send, request_id, MISSING_HEADER_MESSAGE)
            return
        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)
