"""Numbered, idempotent schema migrations for the sealed-state database.

Rules for every later leaf:

* Never edit a released migration. Add ``Migration(N + 1, ...)`` at the end of
  ``MIGRATIONS``; versions are contiguous from 1.
* Every statement is idempotent on its own (``IF NOT EXISTS``), so a crash
  between a statement and the ``schema_migrations`` insert is safe to re-run.
* ``ALTER TABLE ... ADD COLUMN`` is not idempotent in SQLite: guard it with a
  ``PRAGMA table_info`` check inside a Python migration step (``Migration.steps``).

Migration 1 creates every table of spec §3.1, with the columns that the code
needs. It has never run outside tests, so until the first deployment it is
changed in place.
Sensitive columns (``sealed_*``) hold opaque BLOBs; sealing arrives in ENC-3.
Timestamps are INTEGER Unix seconds (UTC).
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field

from totalreclaw_enclave.errors import SafeMessageError


class MigrationError(SafeMessageError):
    pass


@dataclass(frozen=True, slots=True)
class Migration:
    version: int
    name: str
    statements: tuple[str, ...]
    # Optional Python steps, run after ``statements`` in the same transaction.
    steps: tuple[Callable[[sqlite3.Connection], None], ...] = field(default=())


SCHEMA_MIGRATIONS_DDL = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    applied_at INTEGER NOT NULL
) STRICT
"""

_V1_STATEMENTS: tuple[str, ...] = (
    # The tables with row_mac carry an authentication code over all other columns
    # (totalreclaw_enclave.rows). Write them through SignedRows only.
    # vaults: one sealed derived-bundle-v1 per vault. Chain and contract are not
    # columns: they come from the settings and the opened bundle.
    """
    CREATE TABLE IF NOT EXISTS vaults (
        vault_id      TEXT    NOT NULL PRIMARY KEY
                      CHECK (length(vault_id) = 42 AND substr(vault_id, 1, 2) = '0x'
                             AND vault_id = lower(vault_id)),
        sealed_bundle BLOB    NOT NULL,
        signing_kind  TEXT    NOT NULL CHECK (signing_kind IN ('session-key', 'owner-eoa')),
        created_at    INTEGER NOT NULL,
        last_seen_at  INTEGER NOT NULL,
        stopped_at    INTEGER,
        row_mac       BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
    # oauth_clients: public client metadata, never sealed.
    """
    CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id     TEXT    NOT NULL PRIMARY KEY,
        kind          TEXT    NOT NULL CHECK (kind IN ('dcr', 'preregistered')),
        redirect_uris TEXT    NOT NULL,
        metadata      TEXT    NOT NULL,
        created_at    INTEGER NOT NULL,
        last_used_at  INTEGER NOT NULL
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS oauth_clients_kind_idx ON oauth_clients (kind, last_used_at)",
    # connect_sessions: one per /oauth/authorize; eph key material sealed per instance.
    """
    CREATE TABLE IF NOT EXISTS connect_sessions (
        id                   TEXT    NOT NULL PRIMARY KEY,
        client_id            TEXT    NOT NULL,
        redirect_uri         TEXT    NOT NULL,
        state                TEXT,
        code_challenge       TEXT    NOT NULL,
        resource             TEXT    NOT NULL,
        scopes               TEXT    NOT NULL,
        browser_binding_hash TEXT    NOT NULL CHECK (length(browser_binding_hash) = 64),
        continue_token_hash  TEXT    CHECK (continue_token_hash IS NULL OR length(continue_token_hash) = 64),
        eph_pub              BLOB,
        sealed_eph_priv      BLOB,
        nonce                BLOB,
        status               TEXT    NOT NULL
                             CHECK (status IN ('pending', 'completed', 'code_issued', 'refused')),
        vault_id             TEXT    REFERENCES vaults (vault_id) ON DELETE CASCADE,
        created_at           INTEGER NOT NULL,
        expires_at           INTEGER NOT NULL,
        row_mac              BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS connect_sessions_expires_idx ON connect_sessions (expires_at)",
    "CREATE INDEX IF NOT EXISTS connect_sessions_client_idx ON connect_sessions (client_id)",
    # auth_codes: single use, 60 s; stored hashed, with everything the exchange checks.
    """
    CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash      TEXT    NOT NULL PRIMARY KEY CHECK (length(code_hash) = 64),
        session_id     TEXT    NOT NULL,
        vault_id       TEXT    NOT NULL REFERENCES vaults (vault_id) ON DELETE CASCADE,
        client_id      TEXT    NOT NULL,
        redirect_uri   TEXT    NOT NULL,
        code_challenge TEXT    NOT NULL,
        resource       TEXT    NOT NULL,
        scopes         TEXT    NOT NULL,
        expires_at     INTEGER NOT NULL,
        used           INTEGER NOT NULL CHECK (used IN (0, 1)),
        grant_id       TEXT,
        row_mac        BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS auth_codes_expires_idx ON auth_codes (expires_at)",
    # grants: one row per connection. It names the current and the previous refresh
    # token, so a connection ends with one write and no older refresh token is stored.
    """
    CREATE TABLE IF NOT EXISTS grants (
        grant_id        TEXT    NOT NULL PRIMARY KEY,
        vault_id        TEXT    NOT NULL REFERENCES vaults (vault_id) ON DELETE CASCADE,
        client_id       TEXT    NOT NULL,
        scopes          TEXT    NOT NULL,
        resource        TEXT    NOT NULL,
        started_at      INTEGER NOT NULL,
        refresh_hash    TEXT    NOT NULL CHECK (length(refresh_hash) = 64),
        previous_hash   TEXT,
        refreshed_at    INTEGER NOT NULL,
        repeated_at     INTEGER,
        hour_started_at INTEGER NOT NULL,
        hour_count      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL,
        ended_at        INTEGER,
        row_mac         BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS grants_vault_idx ON grants (vault_id)",
    "CREATE INDEX IF NOT EXISTS grants_client_idx ON grants (client_id)",
    "CREATE INDEX IF NOT EXISTS grants_expires_idx ON grants (expires_at)",
    # tokens: access tokens, 1 h; stored hashed.
    """
    CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT    NOT NULL PRIMARY KEY CHECK (length(token_hash) = 64),
        grant_id   TEXT    NOT NULL REFERENCES grants (grant_id) ON DELETE CASCADE,
        scopes     TEXT    NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        row_mac    BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS tokens_grant_idx ON tokens (grant_id)",
    "CREATE INDEX IF NOT EXISTS tokens_expires_idx ON tokens (expires_at)",
    # conversations — per-vault sealed conversation slot.
    """
    CREATE TABLE IF NOT EXISTS conversations (
        vault_id        TEXT    NOT NULL REFERENCES vaults (vault_id) ON DELETE CASCADE,
        conversation_id TEXT    NOT NULL,
        sealed_slot     BLOB    NOT NULL,
        last_activity   INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (vault_id, conversation_id)
    ) STRICT
    """,
    # ingest_queue — durable, per-vault sealed payloads.
    """
    CREATE TABLE IF NOT EXISTS ingest_queue (
        ingest_id       TEXT    NOT NULL PRIMARY KEY,
        vault_id        TEXT    NOT NULL REFERENCES vaults (vault_id) ON DELETE CASCADE,
        conversation_id TEXT    NOT NULL,
        sealed_payload  BLOB    NOT NULL,
        status          TEXT    NOT NULL,
        attempts        INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        created_at      INTEGER NOT NULL
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS ingest_queue_due_idx ON ingest_queue (status, next_attempt_at)",
    "CREATE INDEX IF NOT EXISTS ingest_queue_vault_idx ON ingest_queue (vault_id)",
    # inference_verifications — cache of verified attestation reports (<= 10 min).
    """
    CREATE TABLE IF NOT EXISTS inference_verifications (
        provider       TEXT    NOT NULL,
        model          TEXT    NOT NULL,
        report_hash    TEXT    NOT NULL,
        signing_key    TEXT    NOT NULL,
        verified_at    INTEGER NOT NULL,
        expires_at     INTEGER NOT NULL,
        policy_version TEXT    NOT NULL,
        PRIMARY KEY (provider, model, report_hash)
    ) STRICT
    """,
    # usage_local — soft counter; the relay meter is authoritative (spec §4.4).
    """
    CREATE TABLE IF NOT EXISTS usage_local (
        vault_id         TEXT    NOT NULL REFERENCES vaults (vault_id) ON DELETE CASCADE,
        month            TEXT    NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
        ingests          INTEGER NOT NULL DEFAULT 0,
        inference_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (vault_id, month)
    ) STRICT
    """,
    # enclave_root: the public id of the root that this database belongs to. One row.
    """
    CREATE TABLE IF NOT EXISTS enclave_root (
        only    INTEGER NOT NULL PRIMARY KEY CHECK (only = 1),
        root_id TEXT    NOT NULL CHECK (length(root_id) = 16)
    ) STRICT
    """,
    # audit_log — never plaintext, tokens or keys (writer: totalreclaw_enclave.audit).
    # No FK: audit rows outlive an unpaired vault; vault_hash is not the vault id.
    """
    CREATE TABLE IF NOT EXISTS audit_log (
        ts         INTEGER NOT NULL,
        vault_hash TEXT,
        event      TEXT    NOT NULL,
        details    TEXT    NOT NULL DEFAULT '{}'
    ) STRICT
    """,
    "CREATE INDEX IF NOT EXISTS audit_log_ts_idx ON audit_log (ts)",
)

# The repeats of a refresh are counted. The codes of the old rows do not cover
# the new columns, so the connections go; their hosts sign in again.
_V2_STATEMENTS: tuple[str, ...] = (
    "DELETE FROM tokens",
    "DELETE FROM grants",
    "ALTER TABLE grants DROP COLUMN repeated_at",
    "ALTER TABLE grants ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE grants ADD COLUMN repeat_streak INTEGER NOT NULL DEFAULT 0",
)

# invitations: single-use codes for a new vault, stored only as a hash.
_V3_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS invitations (
        code_hash  TEXT    NOT NULL PRIMARY KEY CHECK (length(code_hash) = 64),
        expires_at INTEGER NOT NULL,
        session_id TEXT,
        row_mac    BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
)

# invited_accounts: who a code has admitted, by a keyed hash of the account.
_V4_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS invited_accounts (
        account_hash TEXT    NOT NULL PRIMARY KEY CHECK (length(account_hash) = 16),
        invited_at   INTEGER NOT NULL,
        row_mac      BLOB    NOT NULL CHECK (length(row_mac) = 32)
    ) STRICT
    """,
)

_V5_STATEMENTS = (
    # The key made for one sign-in, sealed and bound to that sign-in.
    """
    CREATE TABLE connect_session_keys (
        session_id TEXT PRIMARY KEY REFERENCES connect_sessions (id) ON DELETE CASCADE,
        sealed_key BLOB NOT NULL
    ) STRICT
    """,
)

_V6_STATEMENTS = (
    # The key of each connection, as a bundle sealed like the one of the vault.
    """
    CREATE TABLE connection_keys (
        session_id    TEXT    NOT NULL PRIMARY KEY,
        vault_id      TEXT    NOT NULL REFERENCES vaults (vault_id) ON DELETE CASCADE,
        grant_id      TEXT    REFERENCES grants (grant_id) ON DELETE CASCADE,
        key_address   TEXT    NOT NULL,
        sealed_bundle BLOB    NOT NULL,
        created_at    INTEGER NOT NULL,
        row_mac       BLOB    NOT NULL
    ) STRICT
    """,
    "CREATE INDEX connection_keys_vault_idx ON connection_keys (vault_id)",
    "CREATE INDEX connection_keys_grant_idx ON connection_keys (grant_id)",
)

_V7_STATEMENTS = (
    # A number that only rises, each with a random mark: an older copy of the
    # database does not know the newest ones (``watch.py``).
    """
    CREATE TABLE state_marks (
        number INTEGER PRIMARY KEY,  -- the newest is never deleted, so none returns
        mark   TEXT    NOT NULL,
        ts     INTEGER NOT NULL
    ) STRICT
    """,
)

MIGRATIONS: tuple[Migration, ...] = (
    Migration(1, "initial_schema", _V1_STATEMENTS),
    Migration(2, "refresh_repeats", _V2_STATEMENTS),
    Migration(3, "invitations", _V3_STATEMENTS),
    Migration(4, "invited_accounts", _V4_STATEMENTS),
    Migration(5, "session_keys", _V5_STATEMENTS),
    Migration(6, "connection_keys", _V6_STATEMENTS),
    Migration(7, "state_marks", _V7_STATEMENTS),
)


def _check_sequence(migrations: Sequence[Migration]) -> None:
    expected = list(range(1, len(migrations) + 1))
    if [m.version for m in migrations] != expected:
        raise MigrationError("migration versions must be contiguous from 1")


def applied_versions(conn: sqlite3.Connection) -> list[int]:
    conn.execute(SCHEMA_MIGRATIONS_DDL)
    return [row[0] for row in conn.execute("SELECT version FROM schema_migrations ORDER BY version")]


def apply_migrations(
    conn: sqlite3.Connection, *, now: int, migrations: Sequence[Migration] = MIGRATIONS
) -> list[int]:
    """Apply every pending migration, each in its own transaction.

    ``conn`` must be in autocommit mode (``isolation_level=None``). Returns the
    versions applied by this call (``[]`` when the schema is current).
    Refuses a database whose schema is newer than this build.
    """
    _check_sequence(migrations)
    done = set(applied_versions(conn))
    if done and max(done) > len(migrations):
        raise MigrationError("database schema is newer than this build; refusing to start")
    applied: list[int] = []
    for migration in migrations:
        if migration.version in done:
            continue
        conn.execute("BEGIN IMMEDIATE")
        try:
            for statement in migration.statements:
                conn.execute(statement)
            for step in migration.steps:
                step(conn)
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
                (migration.version, migration.name, now),
            )
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        conn.execute("COMMIT")
        applied.append(migration.version)
    return applied
