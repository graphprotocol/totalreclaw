"""A new vault needs a single-use code of the operator (docs/specs/totalreclaw/hosted-connect.md)."""

from __future__ import annotations

import dataclasses
import json
import re
from collections.abc import Iterator
from typing import Any

import pytest
import totalreclaw_core
from starlette.testclient import TestClient

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, envelope, session_of
from tests.oauth_support import authorize_params, build_oauth_app, pkce_pair
from tests.support import staging_env
from tests.test_connections import HOST, PHRASE_OPERATOR, key_of
from totalreclaw_enclave import operator_cli
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.invitations import INVITATION_TTL_S, MAX_INVITATION_TRIES
from totalreclaw_enclave.oauth.policy import CONNECT_SESSION_TTL_S
from totalreclaw_enclave.settings import Settings, load_settings


@pytest.fixture
def settings(dev_settings: Settings) -> Settings:
    operator = totalreclaw_core.derive_eoa_address(PHRASE_OPERATOR).lower()
    return dataclasses.replace(
        dev_settings, allow_owner_eoa=True, operator_address=operator, require_invitation=True, max_vaults=2
    )


@pytest.fixture
def client(settings: Settings, clock: FixedClock) -> Iterator[TestClient]:
    app = build_oauth_app(settings, clock)
    with TestClient(app, base_url=settings.public_url, follow_redirects=False) as http:
        yield http


def make_code(client: TestClient, phrase: str = PHRASE_OPERATOR) -> dict[str, Any]:
    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        answer = client.post(path, json=body)
        answer.raise_for_status()
        return dict(answer.json())

    return operator_cli.invite(f"https://{HOST}", key_of(phrase), post)


def new_session(client: TestClient) -> tuple[str, str]:
    _, challenge = pkce_pair()
    link = client.get("/oauth/authorize", params=authorize_params("grok", challenge)).headers["location"]
    session_id = session_of(link)
    offer = client.get(f"/connect/{session_id}/attestation").json()
    return session_id, offer["eph_pub"]


def invite(client: TestClient, session: tuple[str, str], code: Any) -> Any:
    return client.post(f"/connect/{session[0]}/invitation", json={"invitation": code})


def complete(client: TestClient, session: tuple[str, str], phrase: str = PHRASE_A) -> Any:
    session_id, eph_pub = session
    body = envelope(session_id, eph_pub, json.dumps(bundle_of(phrase)).encode())
    return client.post(f"/connect/{session_id}/complete", json=body)


def connect(client: TestClient, code: str | None = None, phrase: str = PHRASE_A) -> Any:
    session = new_session(client)
    if code is not None:
        assert invite(client, session, code).status_code == 204
    return complete(client, session, phrase)


def said(answer: Any) -> tuple[int, str | None]:
    return answer.status_code, answer.json().get("error") if answer.content else None


NOT_VALID = (403, "invitation_not_valid")


def test_a_new_vault_needs_a_code_and_a_code_counts_once(client: TestClient) -> None:
    made = make_code(client)
    assert re.fullmatch(r"([0-9A-HJKMNP-TV-Z]{4}-){3}[0-9A-HJKMNP-TV-Z]{4}", made["code"])
    session = new_session(client)
    assert said(complete(client, session)) == (403, "invitation_needed")
    typed = " " + made["code"].lower().replace("-", " ")
    assert invite(client, session, typed).status_code == 204
    assert complete(client, session).status_code == 200
    assert said(invite(client, new_session(client), made["code"])) == NOT_VALID


def test_a_held_code_counts_for_its_sign_in_only(client: TestClient, clock: FixedClock) -> None:
    code = make_code(client)["code"]
    first, second = new_session(client), new_session(client)
    assert invite(client, first, code).status_code == 204
    assert invite(client, first, code).status_code == 204
    assert said(invite(client, second, code)) == NOT_VALID
    assert said(complete(client, second, PHRASE_B)) == (403, "invitation_needed")
    # the first sign-in ends without a connection: the code is free again
    clock.advance(CONNECT_SESSION_TTL_S)
    assert connect(client, code, PHRASE_B).status_code == 200


def test_a_sign_in_holds_one_code(client: TestClient) -> None:
    old, new = make_code(client)["code"], make_code(client)["code"]
    session = new_session(client)
    assert invite(client, session, old).status_code == 204
    assert invite(client, session, new).status_code == 204
    assert connect(client, old, PHRASE_B).status_code == 200
    assert complete(client, session).status_code == 200


def test_a_connected_vault_needs_no_code_and_uses_none(client: TestClient) -> None:
    assert connect(client, make_code(client)["code"]).status_code == 200
    spare = make_code(client)["code"]
    assert connect(client).status_code == 200
    assert connect(client, spare).status_code == 200
    assert connect(client, spare, PHRASE_B).status_code == 200


def test_a_code_runs_out_but_not_under_the_sign_in_that_holds_it(
    client: TestClient, clock: FixedClock
) -> None:
    held, late = make_code(client), make_code(client)
    assert held["expires_at"] == clock.now() + INVITATION_TTL_S
    clock.advance(INVITATION_TTL_S - 1)
    session = new_session(client)
    assert invite(client, session, held["code"]).status_code == 204
    clock.advance(1)
    make_code(client)  # clears codes that ran out long ago
    assert said(invite(client, new_session(client), late["code"])) == NOT_VALID
    assert complete(client, session).status_code == 200


def test_a_held_code_takes_a_place(client: TestClient) -> None:
    codes = [make_code(client)["code"] for _ in range(3)]
    sessions = [new_session(client) for _ in range(3)]
    assert invite(client, sessions[0], codes[0]).status_code == 204
    assert invite(client, sessions[1], codes[1]).status_code == 204
    assert said(invite(client, sessions[2], codes[2])) == (503, "full")
    assert invite(client, sessions[1], codes[1]).status_code == 204


def test_the_tries_of_one_session_are_limited(client: TestClient) -> None:
    good = make_code(client)["code"]
    session = new_session(client)
    for _ in range(MAX_INVITATION_TRIES):
        assert said(invite(client, session, "AAAA-AAAA-AAAA-AAAA")) == NOT_VALID
    assert said(invite(client, session, good)) == (429, "too_many_tries")
    assert connect(client, good).status_code == 200


def test_a_row_that_the_server_did_not_write_is_no_code(client: TestClient) -> None:
    made = make_code(client)
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    client.portal.call(db.execute, "UPDATE invitations SET expires_at = expires_at + 1")  # type: ignore[union-attr]
    assert said(invite(client, new_session(client), made["code"])) == NOT_VALID


def test_the_code_is_stored_only_as_a_hash(client: TestClient) -> None:
    code = make_code(client)["code"]
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    rows = client.portal.call(db.fetchall, "SELECT * FROM invitations")  # type: ignore[union-attr]
    stored = " ".join(str(value) for row in rows for value in tuple(row))
    assert len(rows) == 1
    assert code not in stored and code.replace("-", "") not in stored
    events = client.portal.call(db.fetchall, "SELECT event, details FROM audit_log")  # type: ignore[union-attr]
    assert "vault.invitation.made" in [row["event"] for row in events]
    assert code not in " ".join(row["details"] for row in events)


@pytest.mark.parametrize("value", [1, None, "", "x" * 65, "ABCD_EFGH", ["a"]])
def test_an_odd_code_is_refused(client: TestClient, value: Any) -> None:
    assert invite(client, new_session(client), value).status_code == 400


def test_the_code_call_needs_an_open_sign_in(client: TestClient) -> None:
    code = make_code(client)["code"]
    assert said(invite(client, ("cs_" + "A" * 43, ""), code)) == (404, "no_such_session")
    session = new_session(client)
    assert invite(client, session, code).status_code == 204
    assert complete(client, session).status_code == 200
    assert said(invite(client, session, code)) == (409, "already_connected")


def test_only_the_operator_makes_codes_and_each_order_counts_once(client: TestClient) -> None:
    with pytest.raises(Exception, match="403"):
        make_code(client, PHRASE_A)
    sent: list[tuple[str, dict[str, Any]]] = []

    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        sent.append((path, body))
        return dict(client.post(path, json=body).json())

    operator_cli.invite(f"https://{HOST}", key_of(PHRASE_OPERATOR), post)
    assert client.post(sent[-1][0], json=sent[-1][1]).status_code == 403


@pytest.mark.parametrize(("env", "default"), [("dev", False), ("staging", True)])
def test_a_deployed_service_asks_for_codes_unless_told_not_to(tmp_path: Any, env: str, default: bool) -> None:
    values = staging_env(tmp_path) if env == "staging" else {"ENCLAVE_ENV": "dev"}
    assert load_settings(values).require_invitation is default
    flipped = {**values, "ENCLAVE_REQUIRE_INVITATION": "0" if default else "1"}
    assert load_settings(flipped).require_invitation is not default
