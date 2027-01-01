"""Erase one account on its user's request, and how long the audit log keeps rows."""

from __future__ import annotations

from starlette.testclient import TestClient

from tests.connect_page import PHRASE_A, PHRASE_B
from tests.test_connections import account_of
from tests.test_invitations import (  # noqa: F401 - fixtures
    client,
    connect,
    invite,
    make_code,
    new_session,
    operate,
    said,
    settings,
    sql,
)
from totalreclaw_enclave.audit import KEEP_S
from totalreclaw_enclave.clock import FixedClock

TABLES = ("vaults", "grants", "tokens", "auth_codes", "connect_sessions", "invited_accounts")


def count(client: TestClient, table: str) -> int:  # noqa: F811
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    return client.portal.call(db.fetchall, f"SELECT count(*) AS n FROM {table}")[0]["n"]  # type: ignore[union-attr]


def test_erase_leaves_nothing_of_the_account(client: TestClient) -> None:  # noqa: F811
    assert connect(client, make_code(client)["code"]).status_code == 200
    removed: list[str] = []
    client.app.state.deps.on_vault_removed.append(removed.append)  # type: ignore[attr-defined]
    found = {"keys": True, "connections": 0, "invited": True, "stopped": False}
    assert operate(client, "erase", PHRASE_A) == {"erased": True, "found": found}
    db_path = client.app.state.deps.settings.db_path  # type: ignore[attr-defined]
    wal = db_path.with_name(db_path.name + "-wal")
    assert account_of(PHRASE_A).encode() not in wal.read_bytes()
    assert removed == [account_of(PHRASE_A)]
    assert count(client, "vaults") == 0 and count(client, "invited_accounts") == 0
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    left = client.portal.call(db.fetchall, "SELECT * FROM connect_sessions WHERE vault_id IS NOT NULL")  # type: ignore[union-attr]
    assert left == []
    assert said(connect(client)) == (403, "invitation_needed")


def test_erase_takes_one_account_only_and_also_a_stop(client: TestClient) -> None:  # noqa: F811
    for phrase in (PHRASE_A, PHRASE_B):
        assert connect(client, make_code(client)["code"], phrase).status_code == 200
    operate(client, "stop", PHRASE_A)
    assert operate(client, "erase", PHRASE_A)["found"]["stopped"] is True
    assert count(client, "vaults") == 1 and count(client, "invited_accounts") == 1
    assert invite(client, new_session(client), make_code(client)["code"]).status_code == 204
    events = client.portal.call(  # type: ignore[union-attr]
        client.app.state.deps.db.fetchall,
        "SELECT event, vault_hash FROM audit_log",  # type: ignore[attr-defined]
    )
    erased = [row for row in events if row["event"] == "vault.erased"]
    assert len(erased) == 1 and account_of(PHRASE_A)[2:] not in erased[0]["vault_hash"]


def test_audit_rows_run_out_after_180_days(client: TestClient, clock: FixedClock) -> None:  # noqa: F811
    make_code(client)
    deps = client.app.state.deps  # type: ignore[attr-defined]
    clock.advance(KEEP_S)
    assert client.portal.call(deps.audit.prune) == 0  # type: ignore[union-attr]
    make_code(client)
    clock.advance(1)
    assert client.portal.call(deps.audit.prune) >= 1  # type: ignore[union-attr]
    assert count(client, "audit_log") == 1


def test_an_account_that_is_not_known_is_not_called_erased(client: TestClient) -> None:  # noqa: F811
    assert connect(client, make_code(client)["code"]).status_code == 200
    assert operate(client, "erase", PHRASE_B) == {"error": "unknown_account"}
    assert count(client, "vaults") == 1
