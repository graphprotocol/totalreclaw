from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from tests.support import T0, VAULT_A, VAULT_B
from totalreclaw_enclave.db.migrations import (
    MIGRATIONS,
    SCHEMA_MIGRATIONS_DDL,
    Migration,
    MigrationError,
    apply_migrations,
)

# Every table, column for column: (name, declared type, NOT NULL, PK position).
EXPECTED_SCHEMA: dict[str, list[tuple[str, str, int, int]]] = {
    "vaults": [
        ("vault_id", "TEXT", 1, 1),
        ("sealed_bundle", "BLOB", 1, 0),
        ("signing_kind", "TEXT", 1, 0),
        ("created_at", "INTEGER", 1, 0),
        ("last_seen_at", "INTEGER", 1, 0),
        ("stopped_at", "INTEGER", 0, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "oauth_clients": [
        ("client_id", "TEXT", 1, 1),
        ("kind", "TEXT", 1, 0),
        ("redirect_uris", "TEXT", 1, 0),
        ("metadata", "TEXT", 1, 0),
        ("created_at", "INTEGER", 1, 0),
        ("last_used_at", "INTEGER", 1, 0),
    ],
    "connect_sessions": [
        ("id", "TEXT", 1, 1),
        ("client_id", "TEXT", 1, 0),
        ("redirect_uri", "TEXT", 1, 0),
        ("state", "TEXT", 0, 0),
        ("code_challenge", "TEXT", 1, 0),
        ("resource", "TEXT", 1, 0),
        ("scopes", "TEXT", 1, 0),
        ("browser_binding_hash", "TEXT", 1, 0),
        ("continue_token_hash", "TEXT", 0, 0),
        ("eph_pub", "BLOB", 0, 0),
        ("sealed_eph_priv", "BLOB", 0, 0),
        ("nonce", "BLOB", 0, 0),
        ("status", "TEXT", 1, 0),
        ("vault_id", "TEXT", 0, 0),
        ("created_at", "INTEGER", 1, 0),
        ("expires_at", "INTEGER", 1, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "auth_codes": [
        ("code_hash", "TEXT", 1, 1),
        ("session_id", "TEXT", 1, 0),
        ("vault_id", "TEXT", 1, 0),
        ("client_id", "TEXT", 1, 0),
        ("redirect_uri", "TEXT", 1, 0),
        ("code_challenge", "TEXT", 1, 0),
        ("resource", "TEXT", 1, 0),
        ("scopes", "TEXT", 1, 0),
        ("expires_at", "INTEGER", 1, 0),
        ("used", "INTEGER", 1, 0),
        ("grant_id", "TEXT", 0, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "grants": [
        ("grant_id", "TEXT", 1, 1),
        ("vault_id", "TEXT", 1, 0),
        ("client_id", "TEXT", 1, 0),
        ("scopes", "TEXT", 1, 0),
        ("resource", "TEXT", 1, 0),
        ("started_at", "INTEGER", 1, 0),
        ("refresh_hash", "TEXT", 1, 0),
        ("previous_hash", "TEXT", 0, 0),
        ("refreshed_at", "INTEGER", 1, 0),
        ("hour_started_at", "INTEGER", 1, 0),
        ("hour_count", "INTEGER", 1, 0),
        ("expires_at", "INTEGER", 1, 0),
        ("ended_at", "INTEGER", 0, 0),
        ("row_mac", "BLOB", 1, 0),
        ("repeat_count", "INTEGER", 1, 0),
        ("repeat_streak", "INTEGER", 1, 0),
    ],
    "tokens": [
        ("token_hash", "TEXT", 1, 1),
        ("grant_id", "TEXT", 1, 0),
        ("scopes", "TEXT", 1, 0),
        ("created_at", "INTEGER", 1, 0),
        ("expires_at", "INTEGER", 1, 0),
        ("revoked_at", "INTEGER", 0, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "invitations": [
        ("code_hash", "TEXT", 1, 1),
        ("expires_at", "INTEGER", 1, 0),
        ("session_id", "TEXT", 0, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "invited_accounts": [
        ("account_hash", "TEXT", 1, 1),
        ("invited_at", "INTEGER", 1, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "connect_session_keys": [
        ("session_id", "TEXT", 1, 1),
        ("sealed_key", "BLOB", 1, 0),
    ],
    "connection_keys": [
        ("session_id", "TEXT", 1, 1),
        ("vault_id", "TEXT", 1, 0),
        ("grant_id", "TEXT", 0, 0),
        ("key_address", "TEXT", 1, 0),
        ("sealed_bundle", "BLOB", 1, 0),
        ("created_at", "INTEGER", 1, 0),
        ("row_mac", "BLOB", 1, 0),
    ],
    "state_marks": [
        ("number", "INTEGER", 0, 1),
        ("mark", "TEXT", 1, 0),
        ("ts", "INTEGER", 1, 0),
    ],
    "conversations": [
        ("vault_id", "TEXT", 1, 1),
        ("conversation_id", "TEXT", 1, 2),
        ("sealed_slot", "BLOB", 1, 0),
        ("last_activity", "INTEGER", 1, 0),
        ("updated_at", "INTEGER", 1, 0),
    ],
    "ingest_queue": [
        ("ingest_id", "TEXT", 1, 1),
        ("vault_id", "TEXT", 1, 0),
        ("conversation_id", "TEXT", 1, 0),
        ("sealed_payload", "BLOB", 1, 0),
        ("status", "TEXT", 1, 0),
        ("attempts", "INTEGER", 1, 0),
        ("next_attempt_at", "INTEGER", 1, 0),
        ("created_at", "INTEGER", 1, 0),
    ],
    "inference_verifications": [
        ("provider", "TEXT", 1, 1),
        ("model", "TEXT", 1, 2),
        ("report_hash", "TEXT", 1, 3),
        ("signing_key", "TEXT", 1, 0),
        ("verified_at", "INTEGER", 1, 0),
        ("expires_at", "INTEGER", 1, 0),
        ("policy_version", "TEXT", 1, 0),
    ],
    "usage_local": [
        ("vault_id", "TEXT", 1, 1),
        ("month", "TEXT", 1, 2),
        ("ingests", "INTEGER", 1, 0),
        ("inference_tokens", "INTEGER", 1, 0),
    ],
    "enclave_root": [
        ("only", "INTEGER", 1, 1),
        ("root_id", "TEXT", 1, 0),
    ],
    "audit_log": [
        ("ts", "INTEGER", 1, 0),
        ("vault_hash", "TEXT", 0, 0),
        ("event", "TEXT", 1, 0),
        ("details", "TEXT", 1, 0),
    ],
}


def _connect(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(path, isolation_level=None)
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _schema_sql(conn: sqlite3.Connection) -> list[tuple[str, str]]:
    return list(conn.execute("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name"))


def _insert_vault(conn: sqlite3.Connection, vault_id: str) -> None:
    conn.execute(
        "INSERT INTO vaults VALUES (?, ?, 'session-key', ?, ?, NULL, zeroblob(32))",
        (vault_id, b"\x00opaque", T0, T0),
    )


def test_initial_schema_is_exactly_this(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    assert apply_migrations(conn, now=T0) == [1, 2, 3, 4, 5, 6, 7]
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert tables == set(EXPECTED_SCHEMA) | {"schema_migrations"}
    for table, expected in EXPECTED_SCHEMA.items():
        actual = [(r[1], r[2], r[3], r[5]) for r in conn.execute(f"PRAGMA table_info({table})")]
        assert actual == expected, table


def test_every_table_is_strict(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0)
    for table in EXPECTED_SCHEMA:
        strict = [r for r in conn.execute("PRAGMA table_list") if r[1] == table][0][5]
        assert strict == 1, table


def test_reapplying_is_a_no_op(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0)
    before = _schema_sql(conn)
    assert apply_migrations(conn, now=T0 + 60) == []
    assert _schema_sql(conn) == before
    assert list(conn.execute("SELECT version, name, applied_at FROM schema_migrations")) == [
        (1, "initial_schema", T0),
        (2, "refresh_repeats", T0),
        (3, "invitations", T0),
        (4, "invited_accounts", T0),
        (5, "session_keys", T0),
        (6, "connection_keys", T0),
        (7, "state_marks", T0),
    ]


def test_crash_after_ddl_before_bookkeeping_recovers(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    for statement in MIGRATIONS[0].statements:  # DDL ran, version row never written
        conn.execute(statement)
    assert apply_migrations(conn, now=T0) == [1, 2, 3, 4, 5, 6, 7]


def test_newer_database_is_refused(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0)
    conn.execute("INSERT INTO schema_migrations (version, name, applied_at) VALUES (8, 'future', ?)", (T0,))
    with pytest.raises(MigrationError, match="newer than this build"):
        apply_migrations(conn, now=T0)


def test_versions_must_be_contiguous(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    gap = (MIGRATIONS[0], Migration(3, "gap", ("SELECT 1",)))
    with pytest.raises(MigrationError, match="contiguous"):
        apply_migrations(conn, now=T0, migrations=gap)


def test_failed_migration_rolls_back(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0)
    broken = (*MIGRATIONS, Migration(8, "broken", ("CREATE TABLE extra (x INTEGER) STRICT", "NOT SQL")))
    with pytest.raises(sqlite3.OperationalError):
        apply_migrations(conn, now=T0, migrations=broken)
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert "extra" not in tables
    assert [r[0] for r in conn.execute("SELECT version FROM schema_migrations")] == [1, 2, 3, 4, 5, 6, 7]


def test_unpair_cascades_from_vaults(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0)
    for vault in (VAULT_A, VAULT_B):
        _insert_vault(conn, vault)
        conn.execute("INSERT INTO conversations VALUES (?, 'c1', x'00', ?, ?)", (vault, T0, T0))
        conn.execute(
            "INSERT INTO ingest_queue VALUES (?, ?, 'c1', x'00', 'queued', 0, ?, ?)",
            (f"ing-{vault[-4:]}", vault, T0, T0),
        )
        conn.execute(
            "INSERT INTO grants VALUES (?, ?, 'grok', 'memory.read', 'r', ?, ?, NULL, ?, ?, 0, ?, NULL,"
            " zeroblob(32), 0, 0)",
            (vault, vault, T0, "0" * 64, T0, T0, T0 + 3600),
        )
        conn.execute(
            "INSERT INTO tokens VALUES (?, ?, 'memory.read', ?, ?, NULL, zeroblob(32))",
            (vault[2:].ljust(64, "0")[:64], vault, T0, T0 + 3600),
        )
        conn.execute(
            "INSERT INTO auth_codes VALUES (?, 's1', ?, 'grok', 'u', 'cc', 'r', 'memory.read', ?, 0, NULL,"
            " zeroblob(32))",
            (vault[2:].ljust(64, "1")[:64], vault, T0 + 60),
        )
        conn.execute("INSERT INTO usage_local VALUES (?, '2026-09', 1, 0)", (vault,))
        conn.execute(
            "INSERT INTO connect_sessions (id, client_id, redirect_uri, code_challenge, resource, scopes,"
            " browser_binding_hash, status, vault_id, created_at, expires_at, row_mac)"
            " VALUES (?, 'grok', 'u', 'cc', 'r', 'memory.read', ?, 'completed', ?, ?, ?, zeroblob(32))",
            (f"cs-{vault[-4:]}", "0" * 64, vault, T0, T0 + 600),
        )
    conn.execute("INSERT INTO audit_log (ts, vault_hash, event) VALUES (?, 'abcdef0123456789', 'x.y')", (T0,))

    conn.execute("DELETE FROM vaults WHERE vault_id = ?", (VAULT_A,))

    for table in ("conversations", "ingest_queue", "grants", "auth_codes", "usage_local", "connect_sessions"):
        remaining = [r[0] for r in conn.execute(f"SELECT vault_id FROM {table}")]
        assert remaining == [VAULT_B], table
    assert [r[0] for r in conn.execute("SELECT grant_id FROM tokens")] == [VAULT_B]
    assert conn.execute("SELECT count(*) FROM audit_log").fetchone()[0] == 1


@pytest.mark.parametrize(
    "sql, params",
    [
        # vault_id must be a lowercase 0x address
        (
            "INSERT INTO vaults VALUES (?, x'00', 'session-key', 0, 0, NULL, zeroblob(32))",
            ("0x" + "A1" * 20,),
        ),
        ("INSERT INTO vaults VALUES (?, x'00', 'session-key', 0, 0, NULL, zeroblob(32))", ("0x1234",)),
        # signing_kind is closed
        ("INSERT INTO vaults VALUES (?, x'00', 'mnemonic', 0, 0, NULL, zeroblob(32))", (VAULT_A,)),
        # STRICT: text in an INTEGER column
        ("INSERT INTO vaults VALUES (?, x'00', 'session-key', 'now', 0, NULL, zeroblob(32))", (VAULT_A,)),
        # oauth client kind is closed
        ("INSERT INTO oauth_clients VALUES ('c', 'static', '[]', '{}', 0, 0)", ()),
        # token hashes are 64 hex chars
        (
            "INSERT INTO tokens VALUES ('short', 'g', 's', 0, 0, NULL, zeroblob(32))",
            (),
        ),
        # a signature has 32 bytes
        (
            "INSERT INTO tokens VALUES (?, 'g', 's', 0, 0, NULL, x'00')",
            ("0" * 64,),
        ),
        # usage month is YYYY-MM
        ("INSERT INTO usage_local VALUES ('v', '2026-9', 0, 0)", ()),
    ],
)
def test_constraints_reject_malformed_rows(tmp_path: Path, sql: str, params: tuple[object, ...]) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0)
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(sql, params)


def test_schema_migrations_ddl_is_idempotent(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    conn.execute(SCHEMA_MIGRATIONS_DDL)
    conn.execute(SCHEMA_MIGRATIONS_DDL)


def test_connections_made_before_repeats_were_counted_end(tmp_path: Path) -> None:
    conn = _connect(tmp_path / "s.sqlite3")
    apply_migrations(conn, now=T0, migrations=MIGRATIONS[:1])
    _insert_vault(conn, VAULT_A)
    conn.execute(
        "INSERT INTO grants VALUES ('g', ?, 'grok', 'memory.read', 'r', ?, ?, NULL, ?, NULL, ?, 0, ?, NULL,"
        " zeroblob(32))",
        (VAULT_A, T0, "0" * 64, T0, T0, T0 + 3600),
    )
    assert apply_migrations(conn, now=T0) == [2, 3, 4, 5, 6, 7]
    assert conn.execute("SELECT count(*) FROM grants").fetchone()[0] == 0
