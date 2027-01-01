"""Connect sessions and authorization codes.

``connect_sessions.status`` moves through:

* ``pending``: ``create`` (``/oauth/authorize``) writes the client, exact
  redirect URI, ``state``, S256 challenge, resource, scopes and the
  browser-binding hash. The session expires 10 minutes after creation.
* ``completed``: ``complete`` sets ``vault_id`` and ``continue_token_hash`` and drops the one-time key. The
  connect flow calls it in the transaction that stores the vault.
* ``code_issued``: ``redeem_continue`` (``/oauth/authorize/continue``) matched
  both proofs. The continue token is spent and one authorization code is issued.
* ``refused``: ``redeem_continue`` got a request for a ``completed`` session that
  failed either proof. The session is burned; the user starts again.

An authorization code is stored as SHA-256 hex with everything the token
exchange checks, lives 60 s and is single use. ``sweep`` deletes expired
sessions, and codes one hour after they expire (until then a replayed code is
recognised and ends what it started; see ``tokens.py``).

Both tables are signed (``rows.py``). At most ``MAX_OPEN_SESSIONS`` sessions are
kept; when that many are open, the oldest pending ones go. Anybody can start a
session, so a start is logged and not audited.
"""

from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass, field
from typing import Final

from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import Clock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.oauth.binding import (
    CONTINUE_TOKEN_RE,
    new_browser_binding,
    new_continue_token,
    verify_continue,
)
from totalreclaw_enclave.oauth.clients import OAuthClient, touch_client
from totalreclaw_enclave.oauth.credentials import (
    SESSION_ID_RE,
    new_authorization_code,
    new_session_id,
    sha256_hex,
)
from totalreclaw_enclave.oauth.http import append_query
from totalreclaw_enclave.oauth.policy import (
    AUTH_CODE_TTL_S,
    CONNECT_SESSION_TTL_S,
    MAX_OPEN_SESSIONS,
    format_scopes,
)
from totalreclaw_enclave.rows import SignedRows

logger = logging.getLogger(__name__)

SESSIONS: Final = "connect_sessions"
CODES: Final = "auth_codes"
SESSION_PENDING: Final = "pending"
SESSION_COMPLETED: Final = "completed"
SESSION_CODE_ISSUED: Final = "code_issued"
SESSION_REFUSED: Final = "refused"
# A used or expired code is kept this long after it expires, so a replay is recognised.
AUTH_CODE_RETENTION_S: Final = 3600


@dataclass(frozen=True, slots=True)
class NewSession:
    session_id: str
    browser_binding: str = field(repr=False)
    expires_at: int


@dataclass(frozen=True, slots=True)
class ContinueResult:
    """``redirect_url`` (to the client, with ``code`` and ``state``) is set only when ``reason == "ok"``.

    ``reason`` is a log-safe slug: ``ok``, ``unknown``, ``expired``,
    ``not_completed`` or ``proof_mismatch``.
    """

    reason: str
    redirect_url: str | None = field(default=None, repr=False)
    vault_id: str | None = field(default=None, repr=False)


class ConnectSessions:
    def __init__(
        self,
        db: Database,
        clock: Clock,
        rows: SignedRows,
        audit: AuditLogger,
        *,
        issuer: str,
        max_open: int = MAX_OPEN_SESSIONS,
    ) -> None:
        self._db = db
        self._clock = clock
        self._rows = rows
        self._audit = audit
        self._issuer = issuer
        self._max_open = max_open

    async def create(
        self,
        *,
        client: OAuthClient,
        redirect_uri: str,
        state: str | None,
        code_challenge: str,
        resource: str,
        scopes: frozenset[str],
    ) -> NewSession:
        now = self._clock.now()
        session_id = new_session_id()
        binding, binding_hash = new_browser_binding()
        expires_at = now + CONNECT_SESSION_TTL_S

        def tx(conn: sqlite3.Connection) -> None:
            self._make_room(conn, now)
            self._rows.insert(
                conn,
                SESSIONS,
                {
                    "id": session_id,
                    "client_id": client.client_id,
                    "redirect_uri": redirect_uri,
                    "state": state,
                    "code_challenge": code_challenge,
                    "resource": resource,
                    "scopes": format_scopes(scopes),
                    "browser_binding_hash": binding_hash,
                    "status": SESSION_PENDING,
                    "created_at": now,
                    "expires_at": expires_at,
                },
            )
            touch_client(conn, client.client_id, now)

        await self._db.run(tx)
        return NewSession(session_id=session_id, browser_binding=binding, expires_at=expires_at)

    def _make_room(self, conn: sqlite3.Connection, now: int) -> None:
        count = conn.execute(f"SELECT count(*) FROM {SESSIONS}").fetchone()[0]
        if count < self._max_open:
            return
        count -= conn.execute(f"DELETE FROM {SESSIONS} WHERE expires_at <= ?", (now,)).rowcount
        if count < self._max_open:
            return
        # First the sessions whose connect page was never opened.
        surplus = count - self._max_open + max(1, self._max_open // 100)
        conn.execute(
            f"DELETE FROM {SESSIONS} WHERE id IN (SELECT id FROM {SESSIONS} WHERE status = ?"
            " ORDER BY eph_pub IS NOT NULL, expires_at, rowid LIMIT ?)",
            (SESSION_PENDING, surplus),
        )
        logger.warning("oauth.sessions.cap_reached", extra={"removed": surplus})

    def complete(self, conn: sqlite3.Connection, session_id: str, vault_id: str) -> str | None:
        """``pending`` → ``completed`` with the vault; returns the one-time continue token.

        ``None`` if the session is unknown, expired or not pending. Runs in the
        caller's transaction, after the vault row is written.
        """
        row = self._rows.read_one(conn, SESSIONS, session_id)
        if row is None or row["status"] != SESSION_PENDING or row["expires_at"] <= self._clock.now():
            return None
        token, token_hash = new_continue_token()
        self._rows.update(
            conn,
            SESSIONS,
            row,
            status=SESSION_COMPLETED,
            vault_id=vault_id,
            continue_token_hash=token_hash,
            sealed_eph_priv=None,
        )
        return token

    async def redeem_continue(
        self, *, session_id: str, browser_binding: str | None, continue_token: str | None
    ) -> ContinueResult:
        """Issue the authorization code if the session is completed and both proofs match."""
        if not SESSION_ID_RE.fullmatch(session_id):
            return ContinueResult("unknown")
        token = (
            continue_token
            if continue_token is not None and CONTINUE_TOKEN_RE.fullmatch(continue_token)
            else None
        )
        now = self._clock.now()

        def tx(conn: sqlite3.Connection) -> ContinueResult:
            row = self._rows.read_one(conn, SESSIONS, session_id)
            if row is None:
                return ContinueResult("unknown")
            if row["expires_at"] <= now:
                return ContinueResult("expired")
            if row["status"] != SESSION_COMPLETED or row["vault_id"] is None:
                return ContinueResult("not_completed")
            if not verify_continue(
                cookie_value=browser_binding,
                binding_hash=row["browser_binding_hash"],
                continue_token=token,
                continue_token_hash=row["continue_token_hash"],
            ):
                self._rows.update(conn, SESSIONS, row, status=SESSION_REFUSED, continue_token_hash=None)
                self._audit.write(conn, "oauth.session.refused", vault_id=row["vault_id"])
                return ContinueResult("proof_mismatch")
            code = new_authorization_code()
            self._rows.insert(
                conn,
                CODES,
                {
                    "code_hash": sha256_hex(code),
                    "session_id": session_id,
                    "vault_id": row["vault_id"],
                    "client_id": row["client_id"],
                    "redirect_uri": row["redirect_uri"],
                    "code_challenge": row["code_challenge"],
                    "resource": row["resource"],
                    "scopes": row["scopes"],
                    "expires_at": now + AUTH_CODE_TTL_S,
                    "used": 0,
                },
            )
            self._rows.update(conn, SESSIONS, row, status=SESSION_CODE_ISSUED, continue_token_hash=None)
            params = {"code": code, "iss": self._issuer}
            if row["state"] is not None:
                params["state"] = row["state"]
            return ContinueResult("ok", append_query(row["redirect_uri"], params), row["vault_id"])

        return await self._db.run(tx)

    async def sweep(self) -> int:
        """Delete expired sessions, and codes expired more than an hour ago. Returns the count."""
        now = self._clock.now()

        def tx(conn: sqlite3.Connection) -> tuple[int, int]:
            sessions = conn.execute(f"DELETE FROM {SESSIONS} WHERE expires_at <= ?", (now,)).rowcount
            codes = conn.execute(
                f"DELETE FROM {CODES} WHERE expires_at <= ?", (now - AUTH_CODE_RETENTION_S,)
            ).rowcount
            return sessions + codes, conn.execute(f"SELECT count(*) FROM {SESSIONS}").fetchone()[0]

        gone, left = await self._db.run(tx)
        if left * 5 >= self._max_open * 4:
            logger.warning("oauth.sessions.cap_near", extra={"count": left, "cap": self._max_open})
        return gone
