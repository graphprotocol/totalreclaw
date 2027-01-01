"""The state of a connection, for the token endpoint and for ``POST /mcp``."""

from __future__ import annotations

import sqlite3
from typing import Final

from totalreclaw_enclave.rows import Row, SignedRows

GRANTS: Final = "grants"
TOKENS: Final = "tokens"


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
