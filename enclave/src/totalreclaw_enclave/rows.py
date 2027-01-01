"""Signed database rows.

``vaults``, ``connect_sessions``, ``auth_codes``, ``grants`` and ``tokens`` decide
who may open a vault. Each row carries ``row_mac``, an authentication code over every other column
with a key that is derived from the enclave root. ``SignedRows`` is the only
writer of these tables, and every read goes through ``read``: a row that this
server did not write does not exist for it.

The code covers the table name, ``ROW_FORMAT``, ``TOKEN_EPOCH`` and each column
in the order of ``SIGNED_COLUMNS``, each with a type byte and its length, so two
different rows never give the same bytes.

Without the root every call raises (``sealing.SealingNotReady``). The endpoints
answer that with ``503``, never with ``401``: a host may drop a connection after
a ``401``.
"""

from __future__ import annotations

import hmac
import logging
import sqlite3
from collections import OrderedDict
from collections.abc import Mapping
from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Final

from totalreclaw_enclave.audit import AuditLogger

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Sealer

logger = logging.getLogger(__name__)

ROW_FORMAT: Final = 1
# A higher number makes every row written before invalid, for example after a
# restore from a backup. It is part of the measured image, not a setting.
TOKEN_EPOCH: Final = 1


def row_epoch(*, session_keys: bool) -> int:
    """One more with a key per connection: rows that were written without, also from
    an older copy of the database, then count as unknown."""
    return TOKEN_EPOCH + int(session_keys)


Value = str | int | bytes | None
Row = Mapping[str, Any]

SIGNED_COLUMNS: Final[Mapping[str, tuple[str, ...]]] = {
    "vaults": ("vault_id", "sealed_bundle", "signing_kind", "created_at", "last_seen_at", "stopped_at"),
    "connect_sessions": (
        "id",
        "client_id",
        "redirect_uri",
        "state",
        "code_challenge",
        "resource",
        "scopes",
        "browser_binding_hash",
        "continue_token_hash",
        "eph_pub",
        "sealed_eph_priv",
        "nonce",
        "status",
        "vault_id",
        "created_at",
        "expires_at",
    ),
    "auth_codes": (
        "code_hash",
        "session_id",
        "vault_id",
        "client_id",
        "redirect_uri",
        "code_challenge",
        "resource",
        "scopes",
        "expires_at",
        "used",
        "grant_id",
    ),
    "grants": (
        "grant_id",
        "vault_id",
        "client_id",
        "scopes",
        "resource",
        "started_at",
        "refresh_hash",
        "previous_hash",
        "refreshed_at",
        "hour_started_at",
        "hour_count",
        "expires_at",
        "ended_at",
        "repeat_count",
        "repeat_streak",
    ),
    "tokens": ("token_hash", "grant_id", "scopes", "created_at", "expires_at", "revoked_at"),
    "invitations": ("code_hash", "expires_at", "session_id"),
    "invited_accounts": ("account_hash", "invited_at"),
    "connection_keys": (
        "session_id",
        "vault_id",
        "grant_id",
        "key_address",
        "sealed_bundle",
        "created_at",
    ),
}
_KEY_COLUMN: Final = {
    "vaults": "vault_id",
    "connect_sessions": "id",
    "auth_codes": "code_hash",
    "grants": "grant_id",
    "tokens": "token_hash",
    "invitations": "code_hash",
    "invited_accounts": "account_hash",
    "connection_keys": "session_id",
}
# An altered row is reported once per process, not once per request.
_MAX_REPORTED: Final = 1_000


def _field(value: Value) -> bytes:
    if value is None:
        kind, data = b"n", b""
    elif isinstance(value, bytes):
        kind, data = b"b", value
    elif isinstance(value, int):
        kind, data = b"i", str(int(value)).encode("ascii")
    else:
        kind, data = b"s", value.encode("utf-8")
    return kind + len(data).to_bytes(4, "big") + data


def row_message(table: str, row: Row, *, epoch: int = TOKEN_EPOCH) -> bytes:
    """The bytes that ``row_mac`` covers."""
    head = [_field(table), _field(ROW_FORMAT), _field(epoch)]
    return b"".join(head + [_field(row[name]) for name in SIGNED_COLUMNS[table]])


class RowNotWritten(RuntimeError):
    """An update did not change exactly one row. The transaction is rolled back."""


class SignedRows:
    """Reads and writes signed rows inside a ``Database.run`` transaction."""

    def __init__(self, sealer: Sealer, audit: AuditLogger, *, epoch: int = TOKEN_EPOCH) -> None:
        self._sealer = sealer
        self._audit = audit
        self._epoch = epoch
        self._reported: OrderedDict[tuple[str, str], None] = OrderedDict()

    def _mac(self, table: str, row: Row) -> bytes:
        return self._sealer.row_mac(row_message(table, row, epoch=self._epoch))

    def insert(self, conn: sqlite3.Connection, table: str, row: Row) -> None:
        """Write a new row. Columns that are absent from ``row`` are NULL."""
        columns = SIGNED_COLUMNS[table]
        if not row.keys() <= set(columns):
            raise ValueError("unknown column")
        full = {name: row.get(name) for name in columns}
        names = ", ".join((*columns, "row_mac"))
        marks = ", ".join("?" * (len(columns) + 1))
        conn.execute(
            f"INSERT INTO {table} ({names}) VALUES ({marks})",
            (*full.values(), self._mac(table, full)),
        )

    def update(self, conn: sqlite3.Connection, table: str, row: Row, **changes: Value) -> Row:
        """Write ``changes`` to a row that ``read`` returned, and sign it again."""
        key = _KEY_COLUMN[table]
        if not changes.keys() <= set(SIGNED_COLUMNS[table]) - {key}:
            raise ValueError("unknown column")
        changed = {**row, **changes}
        sets = ", ".join(f"{name} = ?" for name in (*changes, "row_mac"))
        written = conn.execute(
            f"UPDATE {table} SET {sets} WHERE {key} = ?",
            (*changes.values(), self._mac(table, changed), row[key]),
        ).rowcount
        if written != 1:
            raise RowNotWritten(f"an update of {table} changed {written} rows")
        return changed

    def read(
        self,
        conn: sqlite3.Connection,
        table: str,
        match: Mapping[str, Value],
        also: str = "1",
        params: Mapping[str, Value] = MappingProxyType({}),
    ) -> list[Row]:
        """The rows that this server wrote and whose columns equal ``match``, oldest first.

        ``match`` is compared again after the code is checked: the database only
        finds rows, it does not decide which row answers the question. ``also``
        (a constant, with named ``params``) leaves rows out and decides nothing.
        """
        self._sealer.row_mac(b"")  # without the root "no such row" would be a guess
        names = ", ".join((*SIGNED_COLUMNS[table], "row_mac"))
        where = " AND ".join((*(f"{name} = :{name}" for name in match), f"({also})"))
        good: list[Row] = []
        for found in conn.execute(
            f"SELECT {names} FROM {table} WHERE {where} ORDER BY rowid", {**params, **match}
        ).fetchall():
            row = {name: found[name] for name in SIGNED_COLUMNS[table]}
            if hmac.compare_digest(self._mac(table, row), found["row_mac"]) and all(
                row[name] == value for name, value in match.items()
            ):
                good.append(row)
            else:
                self._report(conn, table, str(row[_KEY_COLUMN[table]]))
        return good

    def read_one(self, conn: sqlite3.Connection, table: str, key: str) -> Row | None:
        rows = self.read(conn, table, {_KEY_COLUMN[table]: key})
        return rows[0] if rows else None

    def _report(self, conn: sqlite3.Connection, table: str, key: str) -> None:
        if (table, key) in self._reported:
            return
        self._reported[(table, key)] = None
        while len(self._reported) > _MAX_REPORTED:
            self._reported.popitem(last=False)
        logger.error("db.row.refused", extra={"table": table})
        self._audit.write(conn, "db.row.refused", details={"table": table})
