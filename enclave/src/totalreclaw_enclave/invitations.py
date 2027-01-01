"""Single-use invitation codes: who has one may bring a new vault to this server.

The operator makes a code (``connections.py``). The connect page sends it first,
and this server holds it for that sign-in; the keys come last (``connect.py``). A
code admits one account, once, and runs out; a sign-in that ends before that frees
it. The account stays invited, by a keyed hash, until the operator removes it. Only
hashes are stored, in signed rows, so a row that this server did not write is
neither a code nor an invited account.
"""

from __future__ import annotations

import hashlib
import secrets
import sqlite3
from collections.abc import Callable
from typing import Final

from totalreclaw_enclave.oauth.policy import CONNECT_SESSION_TTL_S
from totalreclaw_enclave.rows import SignedRows

INVITATIONS: Final = "invitations"
INVITED: Final = "invited_accounts"
INVITATION_TTL_S: Final = 14 * 86400
# Wrong codes that one sign-in may try.
MAX_INVITATION_TRIES: Final = 5
# Without I, L, O and U: 16 of these are 80 bits.
_ALPHABET: Final = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def code_hash(typed: str) -> str:
    """Of a code as typed: case, spaces and hyphens do not matter."""
    plain = typed.replace("-", "").replace(" ", "").upper()
    return hashlib.sha256(plain.encode("ascii")).hexdigest()


def make(conn: sqlite3.Connection, rows: SignedRows, now: int) -> tuple[str, int]:
    """A new code and when it runs out."""
    plain = "".join(secrets.choice(_ALPHABET) for _ in range(16))
    code = "-".join(plain[start : start + 4] for start in range(0, 16, 4))
    expires_at = now + INVITATION_TTL_S
    # A code that a sign-in holds stays until that sign-in has ended.
    conn.execute("DELETE FROM invitations WHERE expires_at <= ?", (now - CONNECT_SESSION_TTL_S,))
    rows.insert(
        conn, INVITATIONS, {"code_hash": code_hash(code), "expires_at": expires_at, "session_id": None}
    )
    return code, expires_at


def held_by(conn: sqlite3.Connection, rows: SignedRows, session_id: str) -> str | None:
    """The hash of the code that this sign-in holds."""
    for found in conn.execute("SELECT code_hash FROM invitations WHERE session_id = ?", (session_id,)):
        row = rows.read_one(conn, INVITATIONS, found["code_hash"])
        if row is not None:
            return str(row["code_hash"])
    return None


def held_by_others(conn: sqlite3.Connection, session_id: str, is_open: Callable[[str], bool]) -> int:
    holders = conn.execute(
        "SELECT session_id FROM invitations WHERE session_id IS NOT NULL AND session_id <> ?", (session_id,)
    ).fetchall()
    return sum(is_open(row["session_id"]) for row in holders)


def reserve(
    conn: sqlite3.Connection,
    rows: SignedRows,
    typed: str,
    session_id: str,
    now: int,
    is_open: Callable[[str], bool],
) -> bool:
    """Hold ``typed`` for this sign-in. ``False`` if it is no code that counts now."""
    found = rows.read_one(conn, INVITATIONS, code_hash(typed))
    if found is None or found["expires_at"] <= now:
        return False
    holder = found["session_id"]
    if holder == session_id:
        return True
    if holder is not None and is_open(holder):
        return False
    held = held_by(conn, rows, session_id)
    if held is not None and (other := rows.read_one(conn, INVITATIONS, held)) is not None:
        rows.update(conn, INVITATIONS, other, session_id=None)
    rows.update(conn, INVITATIONS, found, session_id=session_id)
    return True


def is_invited(conn: sqlite3.Connection, rows: SignedRows, account_hash: str) -> bool:
    return rows.read_one(conn, INVITED, account_hash) is not None


def remember(conn: sqlite3.Connection, rows: SignedRows, account_hash: str, now: int) -> None:
    """Keep the account as invited. A row that this server did not write is written over."""
    conn.execute("DELETE FROM invited_accounts WHERE account_hash = ?", (account_hash,))
    rows.insert(conn, INVITED, {"account_hash": account_hash, "invited_at": now})


def forget(conn: sqlite3.Connection, account_hash: str) -> None:
    """Raises if the account is still there: the caller's transaction then says nothing."""
    conn.execute("DELETE FROM invited_accounts WHERE account_hash = ?", (account_hash,))
    left = conn.execute("SELECT 1 FROM invited_accounts WHERE account_hash = ?", (account_hash,))
    if left.fetchone() is not None:
        raise RuntimeError("the invitation was not removed")


def use_up(conn: sqlite3.Connection, used: str) -> None:
    """Raises if the code is gone: the caller's transaction then stores nothing."""
    if conn.execute("DELETE FROM invitations WHERE code_hash = ?", (used,)).rowcount != 1:
        raise RuntimeError("the invitation to use up is gone")
