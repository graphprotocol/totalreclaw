"""A row that this server did not write, or that was changed, does not exist for it."""

from __future__ import annotations

from typing import Any

import pytest

from tests.oauth_support import FixedRoot, events, insert_vault, signed_rows
from tests.support import VAULT_A, VAULT_B
from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.rows import (
    SIGNED_COLUMNS,
    TOKEN_EPOCH,
    Row,
    RowNotWritten,
    SignedRows,
    row_message,
)
from totalreclaw_enclave.sealing import EnclaveSealer, SealingNotReady


async def read(db: Database, rows: SignedRows, vault_id: str = VAULT_A) -> Row | None:
    return await db.run(lambda conn: rows.read_one(conn, "vaults", vault_id))


async def test_every_column_is_signed_and_every_such_table_is_listed(db: Database) -> None:
    tables = [row["name"] for row in await db.fetchall("SELECT name FROM sqlite_master WHERE type = 'table'")]
    signed = {}
    for table in tables:
        columns = [row["name"] for row in await db.fetchall(f"PRAGMA table_info({table})")]
        if "row_mac" in columns:
            signed[table] = sorted(columns)
    assert signed == {table: sorted((*columns, "row_mac")) for table, columns in SIGNED_COLUMNS.items()}


def test_two_different_rows_never_give_the_same_bytes() -> None:
    row: dict[str, Any] = dict.fromkeys(SIGNED_COLUMNS["auth_codes"])
    variants = [
        row,
        {**row, "client_id": ""},
        {**row, "client_id": "1", "redirect_uri": "2"},
        {**row, "client_id": "12", "redirect_uri": ""},
        {**row, "used": 1},
        {**row, "used": "1"},
        {**row, "used": b"1"},
    ]
    assert len({row_message("auth_codes", variant) for variant in variants}) == len(variants)
    assert row_message("auth_codes", row) != row_message("auth_codes", row, epoch=TOKEN_EPOCH + 1)


async def test_a_written_row_reads_back_and_can_be_updated(db: Database, clock: FixedClock) -> None:
    await insert_vault(db, VAULT_A, clock.now())
    rows = signed_rows(db, clock)
    row = await read(db, rows)
    assert row is not None and (row["vault_id"], row["stopped_at"]) == (VAULT_A, None)
    await db.run(lambda conn: rows.update(conn, "vaults", row, stopped_at=5))
    changed = await read(db, rows)
    assert changed is not None and changed["stopped_at"] == 5
    assert await events(db) == []


async def test_a_write_that_changes_no_row_raises(db: Database, clock: FixedClock) -> None:
    await insert_vault(db, VAULT_A, clock.now())
    rows = signed_rows(db, clock)
    row = await read(db, rows)
    assert row is not None
    await db.run(
        lambda conn: conn.execute(
            "CREATE TRIGGER ignore_it BEFORE UPDATE ON vaults BEGIN SELECT RAISE(IGNORE); END"
        )
    )
    with pytest.raises(RowNotWritten):
        await db.run(lambda conn: rows.update(conn, "vaults", row, stopped_at=5))


@pytest.mark.parametrize(
    "change",
    [
        f"vault_id = '{VAULT_B}'",
        "sealed_bundle = x'00'",
        "signing_kind = 'session-key'",
        "stopped_at = 1",
        "last_seen_at = last_seen_at + 1",
        "row_mac = zeroblob(32)",
    ],
)
async def test_a_changed_row_is_unknown_and_reported_once(
    db: Database, clock: FixedClock, change: str
) -> None:
    await insert_vault(db, VAULT_A, clock.now())
    await db.execute(f"UPDATE vaults SET {change}")
    rows = signed_rows(db, clock)
    for _ in range(3):
        assert await read(db, rows) is None and await read(db, rows, VAULT_B) is None
    assert await events(db) == ["db.row.refused"]


async def test_a_code_from_another_row_is_refused(db: Database, clock: FixedClock) -> None:
    await insert_vault(db, VAULT_A, clock.now())
    await db.execute(
        "INSERT INTO vaults SELECT ?, sealed_bundle, signing_kind, created_at, last_seen_at, stopped_at, row_mac"
        " FROM vaults",
        (VAULT_B,),
    )
    rows = signed_rows(db, clock)
    assert await read(db, rows) is not None and await read(db, rows, VAULT_B) is None


async def test_a_raised_epoch_ends_everything_written_before(db: Database, clock: FixedClock) -> None:
    await insert_vault(db, VAULT_A, clock.now())
    assert await read(db, signed_rows(db, clock)) is not None
    assert await read(db, signed_rows(db, clock, epoch=TOKEN_EPOCH + 1)) is None


async def test_no_way_to_write_an_unknown_column(db: Database, clock: FixedClock) -> None:
    await insert_vault(db, VAULT_A, clock.now())
    rows = signed_rows(db, clock)
    row = await read(db, rows)
    assert row is not None
    with pytest.raises(ValueError, match="unknown column"):
        await db.run(lambda conn: rows.insert(conn, "vaults", {"note": "x"}))
    with pytest.raises(ValueError, match="unknown column"):
        await db.run(lambda conn: rows.update(conn, "vaults", row, vault_id=VAULT_B))


async def test_without_the_root_an_unknown_row_is_not_reported_as_missing(
    db: Database, clock: FixedClock
) -> None:
    rows = SignedRows(EnclaveSealer(FixedRoot()), AuditLogger(db, clock))
    with pytest.raises(SealingNotReady):
        await read(db, rows)


async def test_the_database_does_not_decide_which_row_answers(db: Database, clock: FixedClock) -> None:
    """A genuine row that the database gives for another key is not an answer."""
    await insert_vault(db, VAULT_A, clock.now())
    columns = ", ".join((*SIGNED_COLUMNS["vaults"][1:], "row_mac"))
    await db.execute("ALTER TABLE vaults RENAME TO kept")
    await db.execute(f"CREATE TABLE vaults (vault_id TEXT COLLATE NOCASE, {columns})")
    await db.execute("INSERT INTO vaults SELECT * FROM kept")
    rows, other = signed_rows(db, clock), VAULT_A.upper()
    assert await db.fetchone("SELECT 1 FROM vaults WHERE vault_id = ?", (other,)) is not None
    assert await read(db, rows) is not None and await read(db, rows, other) is None
