"""The state of a connection, for the token endpoint and for ``POST /mcp``."""

from __future__ import annotations

import sqlite3
from typing import Final

from totalreclaw_enclave import connection_keys
from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.rows import Row, RowNotWritten, SignedRows

GRANTS: Final = "grants"
TOKENS: Final = "tokens"
_OF_A_VAULT: Final = (
    "connect_sessions", "auth_codes", "connection_keys", GRANTS, "conversations", "ingest_queue",
    "usage_local",
)  # fmt: skip


def grant_problem(
    conn: sqlite3.Connection, rows: SignedRows, grant: Row, now: int, max_age_s: int
) -> str | None:
    """Why ``grant`` opens nothing now (a log-safe slug), or ``None`` when it is live."""
    if grant["ended_at"] is not None:
        return "connection_ended"
    # The second: the maximum age can have been lowered since.
    if min(grant["expires_at"], grant["started_at"] + max_age_s) <= now:
        return "refresh_expired"
    vault = rows.read_one(conn, "vaults", grant["vault_id"])
    if vault is None or vault["stopped_at"] is not None:
        return "vault_stopped"
    return None


def live_grants(
    conn: sqlite3.Connection, rows: SignedRows, vault_id: str, now: int, max_age_s: int
) -> list[Row]:
    """The connections of a vault that can be used now."""
    return [
        grant
        for grant in rows.read(conn, GRANTS, {"vault_id": vault_id}, "ended_at IS NULL")
        if grant_problem(conn, rows, grant, now, max_age_s) is None
    ]


# The vaults whose user is signing in now: their keys are not deleted yet.
SIGNING_IN: Final = (
    "SELECT vault_id FROM auth_codes WHERE used = 0 AND expires_at > :now"
    " UNION SELECT vault_id FROM connect_sessions"
    " WHERE vault_id IS NOT NULL AND status = 'completed' AND expires_at > :now"
)


def end_connection(
    conn: sqlite3.Connection,
    rows: SignedRows,
    audit: AuditLogger,
    vault_id: str,
    grant_id: str,
    reason: str,
    now: int,
    max_age_s: int,
    *,
    keep_for_sign_in: bool = False,
) -> bool | None:
    """End one connection of a vault; with the last one the keys go. Returns
    whether they went, ``None`` if there is no such live connection.
    ``keep_for_sign_in``: they stay while a sign-in of the vault is under way."""
    live = live_grants(conn, rows, vault_id, now, max_age_s)
    grant = next((one for one in live if one["grant_id"] == grant_id), None)
    if grant is None:
        return None
    rows.update(conn, GRANTS, grant, ended_at=now)
    connection_keys.remove(conn, grant_id)
    audit.write(conn, "oauth.grant.ended", vault_id=vault_id, details={"reason": reason})
    if len(live) > 1 or (keep_for_sign_in and _sign_in_open(conn, vault_id, now)):
        return False
    remove_vault(conn, rows, vault_id)
    audit.write(conn, "vault.keys.deleted", vault_id=vault_id, details={"count": 1})
    return True


def _sign_in_open(conn: sqlite3.Connection, vault_id: str, now: int) -> bool:
    found = conn.execute(
        f"SELECT :vault_id IN ({SIGNING_IN}) AS open", {"vault_id": vault_id, "now": now}
    ).fetchone()
    return bool(found["open"])


def remove_vault(conn: sqlite3.Connection, rows: SignedRows, vault_id: str) -> None:
    """Delete the keys of a vault, its connections, open sign-ins and everything else kept for it.

    The row of a stopped vault stays, without its keys: the stop must hold. So does
    a row that this server did not write: it could have been a stop.
    """
    row = rows.read_one(conn, "vaults", vault_id)
    if row is not None and row["stopped_at"] is None:
        gone = conn.execute("DELETE FROM vaults WHERE vault_id = ?", (vault_id,))  # the other tables follow
        if gone.rowcount != 1:
            raise RowNotWritten("the keys of a vault are still there")
        return
    for table in _OF_A_VAULT:
        conn.execute(f"DELETE FROM {table} WHERE vault_id = ?", (vault_id,))
    if row is not None:
        rows.update(conn, "vaults", row, sealed_bundle=b"")
    else:
        conn.execute("UPDATE vaults SET sealed_bundle = x'' WHERE vault_id = ?", (vault_id,))
