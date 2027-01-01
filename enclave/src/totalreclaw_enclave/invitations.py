"""Single-use invitation codes: who has one may bring a new vault to this server.

The operator makes a code (``connections.py``); the connect page sends it with the
keys (``connect.py``). A code counts once and runs out. Only its hash is stored,
in a signed row, so a row that this server did not write is no code.
"""

from __future__ import annotations

import hashlib
import secrets
import sqlite3
from typing import Final

from totalreclaw_enclave.rows import SignedRows

INVITATIONS: Final = "invitations"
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
    conn.execute("DELETE FROM invitations WHERE expires_at <= ?", (now,))
    rows.insert(conn, INVITATIONS, {"code_hash": code_hash(code), "expires_at": expires_at})
    return code, expires_at


def usable(conn: sqlite3.Connection, rows: SignedRows, typed: str, now: int) -> str | None:
    """The hash of ``typed`` if it is a code that counts now, else ``None``."""
    found = rows.read_one(conn, INVITATIONS, code_hash(typed))
    return found["code_hash"] if found is not None and found["expires_at"] > now else None


def use_up(conn: sqlite3.Connection, used: str) -> None:
    conn.execute("DELETE FROM invitations WHERE code_hash = ?", (used,))
