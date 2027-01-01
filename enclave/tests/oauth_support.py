"""Shared helpers for the OAuth tests (import as ``tests.oauth_support``).

``SEALER`` holds an invented root. Client ids, URLs and vaults here are
invented for the tests.
"""

from __future__ import annotations

import asyncio
import sqlite3
from typing import Any

from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import FixedClock, SystemClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.oauth.clients import ClientRegistry
from totalreclaw_enclave.oauth.policy import GROK_REDIRECT_URIS
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.sealing import EnclaveSealer

GROK_CB, GROK_EXCHANGE = GROK_REDIRECT_URIS
DEV_RESOURCE = "http://127.0.0.1:8080/mcp"
MAX_AGE_S = 365 * 86400


class FixedRoot:
    """A test root that, unlike the public dev root, is accepted in every environment."""

    kind = "ckd"

    async def get_root(self) -> bytearray:
        return bytearray(range(32))


SEALER = EnclaveSealer(FixedRoot())
asyncio.run(SEALER.load())


def signed_rows(db: Database, clock: FixedClock, **kw: Any) -> SignedRows:
    return SignedRows(SEALER, AuditLogger(db, clock), **kw)


def registry(db: Database, clock: FixedClock, **kw: Any) -> ClientRegistry:
    return ClientRegistry(db, clock, **kw)


async def events(db: Database) -> list[str]:
    return [row["event"] for row in await db.fetchall("SELECT event FROM audit_log ORDER BY rowid")]


def registration(**overrides: Any) -> dict[str, Any]:
    """A DCR request body; an override of ``None`` removes the field."""
    body: dict[str, Any] = {"redirect_uris": [GROK_CB], "application_type": "web"}
    body.update(overrides)
    return {k: v for k, v in body.items() if v is not None}


async def insert_vault(db: Database, vault_id: str, now: int) -> None:
    def tx(conn: sqlite3.Connection) -> None:
        if conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (vault_id,)).fetchone() is None:
            row = {"vault_id": vault_id, "sealed_bundle": b"x", "signing_kind": "owner-eoa"}
            SignedRows(SEALER, AuditLogger(db, SystemClock())).insert(
                conn, "vaults", {**row, "created_at": now, "last_seen_at": now}
            )

    await db.run(tx)
