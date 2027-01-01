"""The key of each connection (``ENCLAVE_SESSION_KEYS``).

The owner adds one key per sign-in to the account, and removes keys one by one.
So each connection keeps its own bundle, sealed like the one of its vault, and a
vault is written with the newest key whose connection is live. A key that the
chain refuses is marked and left out.
"""

from __future__ import annotations

import sqlite3
from typing import Final

from totalreclaw_enclave.oauth.grants import GRANTS, grant_problem
from totalreclaw_enclave.rows import SignedRows

# A sign-in that never became a connection: its key goes after this time.
UNCLAIMED_S: Final = 3600


def add(
    conn: sqlite3.Connection,
    *,
    session_id: str,
    vault_id: str,
    key_address: str,
    sealed_bundle: bytes,
    now: int,
) -> None:
    conn.execute(
        "INSERT INTO connection_keys (session_id, vault_id, key_address, sealed_bundle, created_at)"
        " VALUES (?, ?, ?, ?, ?)",
        (session_id, vault_id, key_address, sealed_bundle, now),
    )


def claim(conn: sqlite3.Connection, session_id: str, grant_id: str) -> None:
    """The sign-in became this connection."""
    conn.execute("UPDATE connection_keys SET grant_id = ? WHERE session_id = ?", (grant_id, session_id))


def _live(
    conn: sqlite3.Connection, rows: SignedRows, vault_id: str, now: int, max_age_s: int
) -> list[tuple[str, bytes]]:
    """(address, sealed bundle) of the usable keys of a vault, newest first."""
    found = []
    stored = conn.execute(
        "SELECT grant_id, key_address, sealed_bundle FROM connection_keys"
        " WHERE vault_id = ? AND ended = 0 AND grant_id IS NOT NULL ORDER BY created_at DESC, rowid DESC",
        (vault_id,),
    ).fetchall()
    for grant_id, address, sealed in stored:
        grant = rows.read_one(conn, GRANTS, grant_id)
        if grant is not None and grant_problem(conn, rows, grant, now, max_age_s) is None:
            found.append((str(address), bytes(sealed)))
    return found


def in_use(
    conn: sqlite3.Connection, rows: SignedRows, vault_id: str, now: int, max_age_s: int
) -> bytes | None:
    """The sealed bundle to write with, or ``None``: then the one of the vault."""
    live = _live(conn, rows, vault_id, now, max_age_s)
    return live[0][1] if live else None


def mark_ended(
    conn: sqlite3.Connection, rows: SignedRows, vault_id: str, key_address: str, now: int, max_age_s: int
) -> bool:
    """The chain refuses this key. Whether another one is left to write with."""
    conn.execute(
        "UPDATE connection_keys SET ended = 1 WHERE vault_id = ? AND key_address = ?",
        (vault_id, key_address.lower()),
    )
    return bool(_live(conn, rows, vault_id, now, max_age_s))


def address_of(conn: sqlite3.Connection, grant_id: str) -> str | None:
    row = conn.execute("SELECT key_address FROM connection_keys WHERE grant_id = ?", (grant_id,)).fetchone()
    return None if row is None else str(row[0])


def remove(conn: sqlite3.Connection, grant_id: str) -> None:
    conn.execute("DELETE FROM connection_keys WHERE grant_id = ?", (grant_id,))


def sweep(conn: sqlite3.Connection, now: int) -> int:
    return conn.execute(
        "DELETE FROM connection_keys WHERE grant_id IS NULL AND created_at <= ?", (now - UNCLAIMED_S,)
    ).rowcount
