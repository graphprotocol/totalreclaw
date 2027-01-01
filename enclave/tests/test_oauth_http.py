from __future__ import annotations

import sqlite3

import pytest
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.testclient import TestClient

from totalreclaw_enclave.db import DatabaseClosedError
from totalreclaw_enclave.oauth.http import (
    MAX_FORM_BYTES,
    MAX_PARAMS,
    OAUTH_RESPONSE_HEADERS,
    append_query,
    loads_json_strict,
    oauth_error,
    oauth_route,
    parse_params,
    read_body,
    read_form,
)
from totalreclaw_enclave.oauth.policy import (
    ALL_SCOPES,
    GROK_REDIRECT_URIS,
    assert_one_host,
    format_scopes,
    parse_scope,
    redirect_uri_allowed,
)
from totalreclaw_enclave.sealing import SealingNotReady


def _app() -> Starlette:
    async def form(request: Request) -> Response:
        params = await read_form(request)
        if params is None:
            return oauth_error("invalid_request", "Malformed request.")
        return JSONResponse(params, headers={"Cache-Control": "max-age=60", "X-Other": "kept"})

    async def boom(_request: Request) -> Response:
        return oauth_error("server_error", "Internal error.", status=500)

    return Starlette(
        routes=[oauth_route("/form", form, methods=["POST"]), oauth_route("/boom", boom, methods=["GET"])]
    )


def test_every_response_carries_the_oauth_headers() -> None:
    with TestClient(_app()) as client:
        for response in (
            client.post("/form", data={"a": "1"}),
            client.get("/boom"),
            client.post("/form", content=b"x", headers={"Content-Type": "text/plain"}),
        ):
            for name, value in OAUTH_RESPONSE_HEADERS:
                assert response.headers.get_list(name.decode()) == [value.decode()]
        ok = client.post("/form", data={"a": "1"})
        assert ok.json() == {"a": "1"}
        assert ok.headers["x-other"] == "kept"
        assert ok.headers["referrer-policy"] == "no-referrer"


def test_oauth_error_body_is_rfc6749_json() -> None:
    response = oauth_error("invalid_grant", "Nope.", status=400)
    assert response.status_code == 400
    assert response.body == b'{"error":"invalid_grant","error_description":"Nope."}'


def test_read_form_requires_the_form_media_type_and_caps_the_body() -> None:
    with TestClient(_app()) as client:
        assert client.post("/form", json={"a": "1"}).status_code == 400
        ok = client.post(
            "/form",
            content=b"a=1",
            headers={"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"},
        )
        assert ok.json() == {"a": "1"}
        big = b"a=" + b"x" * MAX_FORM_BYTES
        form = {"Content-Type": "application/x-www-form-urlencoded"}
        assert client.post("/form", content=big, headers=form).status_code == 400
        chunked = client.post("/form", content=iter([b"a=", b"x" * MAX_FORM_BYTES]), headers=form)
        assert chunked.status_code == 400
        assert client.post("/form", content="a=é".encode(), headers=form).status_code == 400


@pytest.mark.parametrize(
    "raw",
    [
        "a=1&a=2",  # repeated parameter (RFC 6749 §3.1)
        "a",  # pair without '='
        "a=%ff",  # not UTF-8 after decoding
        "&".join(f"p{i}=v" for i in range(MAX_PARAMS + 1)),
    ],
)
def test_parse_params_refuses_malformed_input(raw: str) -> None:
    assert parse_params(raw) is None


def test_parse_params_decodes_and_keeps_blank_values() -> None:
    assert parse_params("state=a%20b&scope=&x=%2F") == {"state": "a b", "scope": "", "x": "/"}
    assert parse_params("") == {}


def test_append_query_keeps_an_existing_query_and_encodes_values() -> None:
    assert append_query("https://h.test/cb", {"code": "c", "state": "a b&c"}) == (
        "https://h.test/cb?code=c&state=a+b%26c"
    )
    assert append_query("https://h.test/cb?x=1", {"code": "c"}) == "https://h.test/cb?x=1&code=c"
    assert append_query("https://grok.com/connectors-oauth-exchange-code/", {"code": "c"}) == (
        "https://grok.com/connectors-oauth-exchange-code/?code=c"
    )


@pytest.mark.parametrize(
    "uri",
    [
        "https://grok.com/connectors-oauth-exchange-code",  # trailing slash is significant
        "https://grok.com/connectors/oauth/callback/",
        "https://GROK.com/connectors/oauth/callback",
        "https://grok.com:443/connectors/oauth/callback",
        "http://grok.com/connectors/oauth/callback",
        "https://grok.com/connectors/oauth/%63allback",
        "https://grok.com/connectors/oauth/callback?x=1",
        "https://grok.com/connectors/oauth/callback#f",
        "https://evil.test/connectors/oauth/callback",
    ],
)
def test_redirect_allowlist_is_exact_string_match(uri: str) -> None:
    assert not redirect_uri_allowed(uri)


def test_both_grok_callbacks_are_allowed() -> None:
    assert GROK_REDIRECT_URIS == (
        "https://grok.com/connectors/oauth/callback",
        "https://grok.com/connectors-oauth-exchange-code/",
    )
    assert all(redirect_uri_allowed(uri) for uri in GROK_REDIRECT_URIS)


@pytest.mark.parametrize(
    "raw, expected",
    [
        (None, ALL_SCOPES),
        ("", ALL_SCOPES),
        ("memory.read", frozenset({"memory.read"})),
        ("memory.write memory.read", frozenset({"memory.read", "memory.write"})),
        ("memory.read offline_access", frozenset({"memory.read"})),
        ("offline_access", ALL_SCOPES),
        ("memory.read admin", None),
        ("memory.read  memory.write", None),
        (" memory.read", None),
    ],
)
def test_parse_scope(raw: str | None, expected: frozenset[str] | None) -> None:
    assert parse_scope(raw) == expected


def test_parse_scope_respects_the_clients_allowed_set() -> None:
    allowed = frozenset({"memory.read"})
    assert parse_scope(None, allowed) == allowed
    assert parse_scope("memory.write", allowed) is None


def test_format_scopes_is_sorted() -> None:
    assert format_scopes(frozenset({"memory.write", "account.read"})) == "account.read memory.write"


def test_loads_json_strict() -> None:
    assert loads_json_strict(b'{"a": [1, "x"]}') == {"a": [1, "x"]}
    for raw in (b'{"a": 1, "a": 2}', b'{"a": NaN}', b"[Infinity]", b"\xff", b"{"):
        with pytest.raises(ValueError):
            loads_json_strict(raw)


async def test_a_content_length_of_other_digits_is_refused() -> None:
    scope = {"type": "http", "method": "POST", "headers": [(b"content-length", "\u00b2".encode("latin-1"))]}
    assert await read_body(Request(scope), 100) is None


def test_without_the_root_the_answer_is_503() -> None:
    async def locked(_request: Request) -> Response:
        raise SealingNotReady("the sealing root is not loaded")

    with TestClient(Starlette(routes=[oauth_route("/locked", locked, methods=["GET"])])) as client:
        response = client.get("/locked")
    assert (response.status_code, response.headers["retry-after"]) == (503, "5")
    assert response.json()["error"] == "temporarily_unavailable"


def test_a_second_host_is_refused() -> None:
    assert_one_host(GROK_REDIRECT_URIS)
    with pytest.raises(ValueError, match="second host"):
        assert_one_host((*GROK_REDIRECT_URIS, "https://host.example/callback"))


@pytest.mark.parametrize("problem", [DatabaseClosedError("closed"), sqlite3.OperationalError("locked")])
def test_without_the_database_the_answer_is_503(problem: Exception) -> None:
    async def busy(_request: Request) -> Response:
        raise problem

    with TestClient(Starlette(routes=[oauth_route("/busy", busy, methods=["GET"])])) as client:
        assert client.get("/busy").status_code == 503
