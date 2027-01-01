"""Access and refresh tokens (RFC 6749 §4.1.3 and §6; RFC 7009; RFC 8707).

* **Connection (grant)**: everything issued from one authorization code shares a
  ``grant_id`` and ``grant_started_at``. It ends at the latest
  ``grant_max_age_s`` after it started; a refresh does not extend that.
* **Access token**: 1 h; bound to one vault, one client, a scope set and the
  MCP resource. Looked up by ``resolver.StoreTokenResolver``.
* **Refresh token**: every use replaces it with the next one, which lives 90
  days from now. The next tokens are calculated from the presented one
  (``credentials.next_tokens``).
* **Repeat**: a host that did not get the answer sends the same refresh token
  again. Within ``REFRESH_REPEAT_S`` it gets the same tokens once more, if it is
  the same client and the next refresh token was not used yet.
* **Reuse**: any other use of a replaced refresh token ends the connection. So do
  a refresh token whose row is gone, a refresh token from another client, an
  authorization code that is presented a second time, and the revocation of a
  refresh token.

All rows are signed (``rows.py``). Every check, the audit row and the "last used"
mark of the client are in one ``Database.run`` transaction: if one cannot be
written, nothing has happened and the old token still works. A refusal that has
an effect (a code marked used, a connection ended) returns from the transaction
and is raised after the commit.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final, Literal

from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import Clock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.oauth.clients import touch_client
from totalreclaw_enclave.oauth.credentials import (
    ACCESS_TOKEN_RE,
    AUTH_CODE_RE,
    new_access_token,
    new_grant_id,
    new_refresh_token,
    next_tokens,
    pkce_s256_matches,
    refresh_grant_id,
    sha256_hex,
)
from totalreclaw_enclave.oauth.policy import (
    ACCESS_TOKEN_TTL_S,
    REFRESH_REPEAT_S,
    REFRESH_TOKEN_IDLE_TTL_S,
    format_scopes,
)
from totalreclaw_enclave.rows import Row, SignedRows

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Sealer

TOKENS: Final = "tokens"
CODES: Final = "auth_codes"
GrantErrorCode = Literal["invalid_grant", "invalid_target", "invalid_scope"]
# Expired, replaced or revoked rows are deleted this long after.
TOKEN_ROW_RETENTION_S: Final = 86400

_DESCRIPTIONS: Final[dict[str, str]] = {
    "invalid_grant": "The authorization grant is invalid, expired, revoked or was issued to another client.",
    "invalid_target": "resource must be this server's MCP endpoint.",
    "invalid_scope": "The requested scope exceeds the scope originally granted.",
}


class TokenGrantError(SafeMessageError):
    """A refused grant. ``error`` is the RFC 6749 §5.2 code; ``reason`` a log-safe slug.

    ``grant_ended`` is set when this refusal ended a connection.
    """

    def __init__(self, error: GrantErrorCode, reason: str, *, grant_ended: bool = False) -> None:
        super().__init__(_DESCRIPTIONS[error])
        self.error: GrantErrorCode = error
        self.description = _DESCRIPTIONS[error]
        self.reason = reason
        self.grant_ended = grant_ended


@dataclass(frozen=True, slots=True)
class IssuedTokens:
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    expires_in: int
    scope: str

    def response_body(self) -> dict[str, object]:
        """RFC 6749 §5.1."""
        return {
            "access_token": self.access_token,
            "token_type": "Bearer",
            "expires_in": self.expires_in,
            "refresh_token": self.refresh_token,
            "scope": self.scope,
        }


@dataclass(frozen=True, slots=True)
class Revocation:
    kind: Literal["access", "refresh"]


@dataclass(frozen=True, slots=True)
class _Grant:
    grant_id: str
    started_at: int
    vault_id: str
    client_id: str
    resource: str


class TokenService:
    def __init__(
        self,
        db: Database,
        clock: Clock,
        rows: SignedRows,
        sealer: Sealer,
        audit: AuditLogger,
        *,
        grant_max_age_s: int,
    ) -> None:
        self._db = db
        self._clock = clock
        self._rows = rows
        self._sealer = sealer
        self._audit = audit
        self._max_age_s = grant_max_age_s

    async def _run(self, fn: Callable[[sqlite3.Connection], IssuedTokens | TokenGrantError]) -> IssuedTokens:
        outcome = await self._db.run(fn)
        if isinstance(outcome, TokenGrantError):
            raise outcome
        return outcome

    def end_grant(self, conn: sqlite3.Connection, grant_id: str, reason: str) -> bool:
        """Revoke every token of the connection. ``False`` if there is no such connection."""
        now = self._clock.now()
        rows = self._rows.read(conn, TOKENS, "grant_id = ?", (grant_id,))
        live = [row for row in rows if row["revoked_at"] is None]
        for row in live:
            self._rows.update(conn, TOKENS, row, revoked_at=now)
        if live:
            self._audit.write(
                conn, "oauth.grant.ended", vault_id=rows[0]["vault_id"], details={"reason": reason}
            )
        return bool(rows)

    def _issue(
        self,
        conn: sqlite3.Connection,
        grant: _Grant,
        tokens: tuple[str, str],
        *,
        scopes: str,
        rotated_from: str | None,
        event: str,
    ) -> IssuedTokens:
        now = self._clock.now()
        ends_at = grant.started_at + self._max_age_s
        access, refresh = tokens
        access_expires_at = min(now + ACCESS_TOKEN_TTL_S, ends_at)
        for token, kind, expires_at in (
            (access, "access", access_expires_at),
            (refresh, "refresh", min(now + REFRESH_TOKEN_IDLE_TTL_S, ends_at)),
        ):
            self._rows.insert(
                conn,
                TOKENS,
                {
                    "token_hash": sha256_hex(token),
                    "kind": kind,
                    "grant_id": grant.grant_id,
                    "grant_started_at": grant.started_at,
                    "vault_id": grant.vault_id,
                    "client_id": grant.client_id,
                    "scopes": scopes,
                    "resource": grant.resource,
                    "created_at": now,
                    "expires_at": expires_at,
                    "rotated_from": rotated_from,
                },
            )
        touch_client(conn, grant.client_id, now)
        self._audit.write(conn, event, vault_id=grant.vault_id)
        return IssuedTokens(access, refresh, access_expires_at - now, scopes)

    async def exchange_code(
        self, *, code: str, client_id: str, redirect_uri: str, code_verifier: str, resource: str | None
    ) -> IssuedTokens:
        """``grant_type=authorization_code``. Raises ``TokenGrantError``."""
        if not AUTH_CODE_RE.fullmatch(code):
            raise TokenGrantError("invalid_grant", "unknown_code")
        code_hash = sha256_hex(code)

        def tx(conn: sqlite3.Connection) -> IssuedTokens | TokenGrantError:
            now = self._clock.now()
            row = self._rows.read_one(conn, CODES, code_hash)
            if row is None:
                return TokenGrantError("invalid_grant", "unknown_code")
            if row["used"]:
                ended = row["grant_id"] is not None and self.end_grant(conn, row["grant_id"], "code_replay")
                return TokenGrantError("invalid_grant", "code_replay", grant_ended=ended)
            row = self._rows.update(conn, CODES, row, used=1)
            if row["expires_at"] <= now:
                return TokenGrantError("invalid_grant", "code_expired")
            if row["client_id"] != client_id:
                return TokenGrantError("invalid_grant", "client_mismatch")
            if row["redirect_uri"] != redirect_uri:
                return TokenGrantError("invalid_grant", "redirect_mismatch")
            if resource is not None and resource != row["resource"]:
                return TokenGrantError("invalid_target", "resource_mismatch")
            if not pkce_s256_matches(code_verifier, row["code_challenge"]):
                return TokenGrantError("invalid_grant", "pkce_mismatch")
            grant_id = new_grant_id()
            self._rows.update(conn, CODES, row, grant_id=grant_id)
            return self._issue(
                conn,
                _Grant(grant_id, now, row["vault_id"], row["client_id"], row["resource"]),
                (new_access_token(), new_refresh_token(grant_id)),
                scopes=row["scopes"],
                rotated_from=None,
                event="oauth.grant.started",
            )

        return await self._run(tx)

    async def refresh(
        self, *, refresh_token: str, client_id: str, scopes: frozenset[str] | None, resource: str | None
    ) -> IssuedTokens:
        """``grant_type=refresh_token`` with rotation. ``scopes=None`` keeps the granted scopes."""
        grant_id = refresh_grant_id(refresh_token)
        if grant_id is None:
            raise TokenGrantError("invalid_grant", "unknown_refresh")
        token_hash = sha256_hex(refresh_token)

        def tx(conn: sqlite3.Connection) -> IssuedTokens | TokenGrantError:
            now = self._clock.now()

            def end(reason: str) -> TokenGrantError:
                return TokenGrantError(
                    "invalid_grant", reason, grant_ended=self.end_grant(conn, grant_id, reason)
                )

            row = self._rows.read_one(conn, TOKENS, token_hash)
            if row is None or row["kind"] != "refresh" or row["grant_id"] != grant_id:
                refused = end("refresh_reuse")
                return refused if refused.grant_ended else TokenGrantError("invalid_grant", "unknown_refresh")
            if row["revoked_at"] is not None:
                return end("refresh_reuse")
            if row["client_id"] != client_id:
                return end("client_mismatch")
            # The second: the maximum age can have been lowered since.
            if min(row["expires_at"], row["grant_started_at"] + self._max_age_s) <= now:
                return TokenGrantError("invalid_grant", "refresh_expired")
            if resource is not None and resource != row["resource"]:
                return TokenGrantError("invalid_target", "resource_mismatch")
            following = next_tokens(self._sealer, refresh_token, grant_id)
            if row["rotated_at"] is not None:
                return self._repeat(conn, row, following, scopes) or end("refresh_reuse")
            granted = frozenset(row["scopes"].split())
            wanted = granted if scopes is None else scopes
            if not wanted <= granted:
                return TokenGrantError("invalid_scope", "scope_widening")
            self._rows.update(conn, TOKENS, row, rotated_at=now)
            return self._issue(
                conn,
                _Grant(grant_id, row["grant_started_at"], row["vault_id"], row["client_id"], row["resource"]),
                following,
                scopes=format_scopes(wanted),
                rotated_from=token_hash,
                event="oauth.refresh.ok",
            )

        return await self._run(tx)

    def _repeat(
        self, conn: sqlite3.Connection, row: Row, following: tuple[str, str], scopes: frozenset[str] | None
    ) -> IssuedTokens | None:
        """The tokens that this refresh token already gave, once more, or ``None``."""
        now = self._clock.now()
        if row["repeated_at"] is not None or now - row["rotated_at"] > REFRESH_REPEAT_S:
            return None
        access, refresh = (self._rows.read_one(conn, TOKENS, sha256_hex(token)) for token in following)
        if access is None or refresh is None:
            return None
        if access["revoked_at"] is not None or refresh["revoked_at"] is not None:
            return None
        if refresh["rotated_at"] is not None:
            return None
        if scopes is not None and format_scopes(scopes) != refresh["scopes"]:
            return None
        self._rows.update(conn, TOKENS, row, repeated_at=now)
        self._audit.write(conn, "oauth.refresh.repeated", vault_id=row["vault_id"])
        return IssuedTokens(*following, access["expires_at"] - now, refresh["scopes"])

    async def revoke(self, *, token: str, client_id: str) -> Revocation | None:
        """RFC 7009. A refresh token ends its connection; an access token only itself.

        Unknown tokens, and tokens of another client, change nothing (``None``).
        """
        if ACCESS_TOKEN_RE.fullmatch(token):
            kind: Literal["access", "refresh"] = "access"
        elif refresh_grant_id(token) is not None:
            kind = "refresh"
        else:
            return None
        token_hash = sha256_hex(token)

        def tx(conn: sqlite3.Connection) -> Revocation | None:
            row = self._rows.read_one(conn, TOKENS, token_hash)
            if row is None or row["kind"] != kind or row["client_id"] != client_id:
                return None
            if kind == "refresh":
                self.end_grant(conn, row["grant_id"], "revoked_by_host")
            elif row["revoked_at"] is None:
                self._rows.update(conn, TOKENS, row, revoked_at=self._clock.now())
            return Revocation(kind=kind)

        return await self._db.run(tx)

    async def sweep_vaults(self) -> int:
        """Delete the keys of every vault that no connection and no open sign-in uses. Returns the count.

        The row of a stopped vault stays, without its keys: the stop must hold.
        """
        now = self._clock.now()
        unused = (
            "vault_id NOT IN (SELECT vault_id FROM tokens WHERE revoked_at IS NULL AND expires_at > :now)"
            " AND vault_id NOT IN (SELECT vault_id FROM auth_codes WHERE used = 0 AND expires_at > :now)"
            " AND vault_id NOT IN (SELECT vault_id FROM connect_sessions"
            " WHERE vault_id IS NOT NULL AND status = 'completed' AND expires_at > :now)"
        )

        def tx(conn: sqlite3.Connection) -> int:
            gone = conn.execute(
                f"DELETE FROM vaults WHERE stopped_at IS NULL AND {unused}", {"now": now}
            ).rowcount
            kept = self._rows.read(
                conn, "vaults", f"stopped_at IS NOT NULL AND sealed_bundle <> x'' AND {unused}", {"now": now}
            )
            for row in kept:
                self._rows.update(conn, "vaults", row, sealed_bundle=b"")
            if gone or kept:
                self._audit.write(conn, "vault.keys.deleted", details={"count": gone + len(kept)})
            return int(gone) + len(kept)

        return await self._db.run(tx)

    async def sweep(self) -> int:
        """Delete tokens expired, replaced or revoked more than ``TOKEN_ROW_RETENTION_S`` ago."""
        cutoff = self._clock.now() - TOKEN_ROW_RETENTION_S
        return await self._db.execute(
            "DELETE FROM tokens WHERE expires_at <= ? OR revoked_at <= ? OR rotated_at <= ?",
            (cutoff, cutoff, cutoff),
        )
