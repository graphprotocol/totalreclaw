"""HTTP helpers for the OAuth endpoints.

* ``oauth_route`` wraps an endpoint so that every response, errors included,
  carries ``OAUTH_RESPONSE_HEADERS``: ``Cache-Control: no-store`` and
  ``Pragma: no-cache`` (RFC 6749 §5.1), ``Referrer-Policy: no-referrer`` (the continue
  token must never leak through ``Referer``) and
  ``X-Content-Type-Options: nosniff``. The
  connect flow builds ``/oauth/authorize/continue`` with it too.
* Bodies are read with a byte cap; parameters are parsed strictly. A
  parameter that appears twice makes the whole request invalid (RFC 6749 §3.1,
  §3.2: "MUST NOT be included more than once").
* Error bodies are RFC 6749 §5.2 JSON with constant descriptions: no request
  value is ever echoed.
* ``loads_json_strict`` parses request and fetched JSON with no duplicate keys
  and no NaN/Infinity, so two parsers can never disagree about a value.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
from collections.abc import Awaitable, Callable, Iterable, Mapping
from typing import Any, Final
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route, request_response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from totalreclaw_enclave.db import DatabaseClosedError
from totalreclaw_enclave.sealing import SealingError

logger = logging.getLogger(__name__)

MAX_FORM_BYTES: Final = 8 * 1024
MAX_JSON_BYTES: Final = 16 * 1024
MAX_PARAMS: Final = 32
_DIGITS: Final = re.compile(r"[0-9]{1,18}")
FORM_MEDIA_TYPE: Final = "application/x-www-form-urlencoded"
JSON_MEDIA_TYPE: Final = "application/json"

OAUTH_RESPONSE_HEADERS: Final[tuple[tuple[bytes, bytes], ...]] = (
    (b"cache-control", b"no-store"),
    (b"pragma", b"no-cache"),
    (b"referrer-policy", b"no-referrer"),
    (b"x-content-type-options", b"nosniff"),
)
_OVERRIDDEN: Final = frozenset(name for name, _ in OAUTH_RESPONSE_HEADERS)

# No root or no database: 503, because nothing is wrong with the request.
UNAVAILABLE: Final = (SealingError, DatabaseClosedError, sqlite3.OperationalError)

Endpoint = Callable[[Request], Awaitable[Response]]


class OAuthHeadersMiddleware:
    """Sets ``OAUTH_RESPONSE_HEADERS`` on every response, replacing same-named headers."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                kept = [(k, v) for k, v in message.get("headers", []) if k.lower() not in _OVERRIDDEN]
                message = {**message, "headers": [*kept, *OAUTH_RESPONSE_HEADERS]}
            await send(message)

        await self.app(scope, receive, send_wrapper)


def oauth_route(path: str, endpoint: Endpoint, *, methods: Iterable[str]) -> Route:
    """A Starlette ``Route`` whose every response carries ``OAUTH_RESPONSE_HEADERS``.

    Without the enclave root or the database no row can be checked or written: that
    is ``503``, because nothing is wrong with the request.
    """

    async def guarded(request: Request) -> Response:
        try:
            return await endpoint(request)
        except UNAVAILABLE:
            logger.exception("oauth.unavailable")
            return oauth_error(
                "temporarily_unavailable",
                "Try again in a few seconds.",
                status=503,
                headers={"Retry-After": "5"},
            )

    return Route(path, OAuthHeadersMiddleware(request_response(guarded)), methods=list(methods))


def oauth_error(
    error: str,
    description: str,
    *,
    status: int = 400,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    """RFC 6749 §5.2 error body. ``description`` must be a constant."""
    return JSONResponse(
        {"error": error, "error_description": description}, status_code=status, headers=dict(headers or {})
    )


def media_type(request: Request) -> str:
    """The lowercase media type of ``Content-Type``, without parameters ("" if absent)."""
    return request.headers.get("content-type", "").split(";", 1)[0].strip().lower()


async def read_body(request: Request, max_bytes: int) -> bytes | None:
    """The request body, or ``None`` if it is (or claims to be) larger than ``max_bytes``."""
    declared = request.headers.get("content-length")
    if declared is not None and not (_DIGITS.fullmatch(declared) and int(declared) <= max_bytes):
        return None
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > max_bytes:
            return None
    return bytes(body)


def parse_params(raw: str) -> dict[str, str] | None:
    """``application/x-www-form-urlencoded`` pairs → dict, or ``None`` if malformed.

    Malformed = a pair without ``=``, invalid UTF-8 after percent-decoding,
    more than ``MAX_PARAMS`` pairs, or any name that appears twice.
    """
    try:
        pairs = parse_qsl(
            raw,
            keep_blank_values=True,
            strict_parsing=True,
            encoding="utf-8",
            errors="strict",
            max_num_fields=MAX_PARAMS,
        )
    except (ValueError, UnicodeDecodeError):
        return None
    params: dict[str, str] = {}
    for name, value in pairs:
        if name in params:
            return None
        params[name] = value
    return params


async def read_form(request: Request) -> dict[str, str] | None:
    """A form-encoded body (``Content-Type`` checked, ``MAX_FORM_BYTES`` cap), or ``None``."""
    if media_type(request) != FORM_MEDIA_TYPE:
        return None
    body = await read_body(request, MAX_FORM_BYTES)
    if body is None:
        return None
    try:
        text = body.decode("ascii")
    except UnicodeDecodeError:
        return None
    return parse_params(text) if text else {}


def _object_without_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _reject_constant(_name: str) -> Any:
    raise ValueError("non-finite number")


def loads_json_strict(raw: bytes) -> Any:
    """UTF-8 JSON with no duplicate object keys and no NaN/Infinity. Raises ``ValueError``."""
    return json.loads(
        raw.decode("utf-8"), object_pairs_hook=_object_without_duplicates, parse_constant=_reject_constant
    )


def append_query(url: str, params: Mapping[str, str]) -> str:
    """``url`` with ``params`` appended to its query (existing query kept, fragment dropped)."""
    parts = urlsplit(url)
    extra = urlencode(list(params.items()))
    query = f"{parts.query}&{extra}" if parts.query else extra
    return urlunsplit((parts.scheme, parts.netloc, parts.path, query, ""))
