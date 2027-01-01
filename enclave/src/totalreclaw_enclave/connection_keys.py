"""The key of each connection (``ENCLAVE_SESSION_KEYS``).

The owner adds one key per sign-in to the account, and removes keys one by one.
So each connection has its own: the bundle with that key is in the row of the
connection and nowhere else, and goes with it. The vault's row of such a vault
holds the vault keys with a key that no account knows.
"""

from __future__ import annotations

import sqlite3
from typing import Final

from totalreclaw_enclave.rows import Row, SignedRows

TABLE: Final = "connection_keys"
# A sign-in that never became a connection: its key goes after this time.
UNCLAIMED_S: Final = 3600


def add(
    conn: sqlite3.Connection,
    rows: SignedRows,
    *,
    session_id: str,
    vault_id: str,
    key_address: str,
    sealed_bundle: bytes,
    now: int,
) -> None:
    row: Row = {
        "session_id": session_id,
        "vault_id": vault_id,
        "key_address": key_address,
        "sealed_bundle": sealed_bundle,
        "created_at": now,
    }
    rows.insert(conn, TABLE, row)


def claim(conn: sqlite3.Connection, rows: SignedRows, session_id: str, grant_id: str) -> None:
    """The sign-in became this connection."""
    row = rows.read_one(conn, TABLE, session_id)
    if row is not None:
        rows.update(conn, TABLE, row, grant_id=grant_id)


def of_grant(conn: sqlite3.Connection, rows: SignedRows, grant_id: str) -> Row | None:
    found = rows.read(conn, TABLE, {"grant_id": grant_id})
    return found[0] if found else None


def claimed(conn: sqlite3.Connection, rows: SignedRows, vault_id: str) -> list[Row]:
    """The keys of the connections of a vault, newest first."""
    found = rows.read(conn, TABLE, {"vault_id": vault_id}, "grant_id IS NOT NULL")
    return sorted(reversed(found), key=lambda row: row["created_at"], reverse=True)


def remove(conn: sqlite3.Connection, grant_id: str) -> None:
    conn.execute("DELETE FROM connection_keys WHERE grant_id = ?", (grant_id,))


def sweep(conn: sqlite3.Connection, now: int) -> int:
    return conn.execute(
        "DELETE FROM connection_keys WHERE grant_id IS NULL AND created_at <= ?", (now - UNCLAIMED_S,)
    ).rowcount
