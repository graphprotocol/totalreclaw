"""Access and refresh tokens (RFC 6749 §4.1.3 and §6; RFC 7009; RFC 8707).

* **Connection (grant)**: one signed row per authorization code (``grants.py``).
  It names the vault, the client and the two newest refresh tokens, and ends with
  one write. It ends at the latest ``grant_max_age_s`` after it started; a refresh
  does not extend that.
* **Access token**: 1 h; belongs to one connection. Looked up by
  ``resolver.StoreTokenResolver``.
* **Refresh token**: every use replaces it with the next one, which lives 90
  days from now. The next tokens are calculated from the presented one
  (``credentials.next_tokens``).
* **Repeat**: a host that did not get the answer sends the same refresh token
  again. Within ``REFRESH_REPEAT_S`` of the first refresh it gets the same tokens,
  up to ``MAX_REPEATS`` times and then ``429``, if it is the same client and the
  next refresh token was not used yet. Repeats in ``REPEATED_OFTEN`` refreshes
  in a row are recorded once.
* **Reuse**: any other refresh token of the connection ends it. So do a refresh
  token from another client, an authorization code that is presented a second
  time, and the revocation of the refresh token.
* **The last connection**: when it ends, and no sign-in is open, the keys of the
  vault are deleted at once and its running calls are cut off (``_run``). The
  regular clean-up does the same for connections that ran out.
* **Limits**: ``MAX_REFRESHES_PER_HOUR`` for each connection (``429``, the
  connection stays) and ``MAX_CONNECTIONS_PER_VAULT``.

All rows are signed (``rows.py``). Every check, the audit row and the "last used"
mark of the client are in one ``Database.run`` transaction: if one cannot be
written, nothing has happened and the old token still works. A refusal that has
an effect (a code marked used, a connection ended) returns from the transaction
and is raised after the commit.
"""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Final, Literal

from totalreclaw_enclave import connection_keys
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
from totalreclaw_enclave.oauth.grants import GRANTS, TOKENS, grant_problem, remove_vault
from totalreclaw_enclave.oauth.policy import (
    ACCESS_TOKEN_TTL_S,
    MAX_CONNECTIONS_PER_VAULT,
    MAX_REFRESHES_PER_HOUR,
    MAX_REPEATS,
    REFRESH_REPEAT_S,
    REFRESH_TOKEN_IDLE_TTL_S,
    REPEATED_OFTEN,
    format_scopes,
)
from totalreclaw_enclave.rows import Row, SignedRows

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Sealer

logger = logging.getLogger(__name__)

CODES: Final = "auth_codes"
GrantErrorCode = Literal["invalid_grant", "invalid_target", "invalid_scope", "temporarily_unavailable"]
# The row of an ended or expired connection is deleted this long after.
GRANT_ROW_RETENTION_S: Final = 86400
_HOUR_S: Final = 3600

_DESCRIPTIONS: Final[dict[str, str]] = {
    "invalid_grant": "The authorization grant is invalid, expired, revoked or was issued to another client.",
    "invalid_target": "resource must be this server's MCP endpoint.",
    "invalid_scope": "The requested scope exceeds the scope originally granted.",
    "temporarily_unavailable": "Too many refreshes of this connection. Try again later.",
}


class TokenGrantError(SafeMessageError):
    """A refused grant. ``error`` is the RFC 6749 §5.2 code; ``reason`` a log-safe slug.

    ``grant_ended`` is set when this refusal ended a connection. With
    ``retry_after`` (seconds) the answer is ``429`` and the connection stays.
    """

    def __init__(
        self, error: GrantErrorCode, reason: str, *, grant_ended: bool = False, retry_after: int | None = None
    ) -> None:
        super().__init__(_DESCRIPTIONS[error])
        self.error: GrantErrorCode = error
        self.description = _DESCRIPTIONS[error]
        self.reason = reason
        self.grant_ended = grant_ended
        self.retry_after = retry_after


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
        vault_removed: Callable[[str], None] = lambda _vault_id: None,
    ) -> None:
        self._db = db
        self._clock = clock
        self._rows = rows
        self._sealer = sealer
        self._audit = audit
        self._max_age_s = grant_max_age_s
        self._vault_removed = vault_removed
        self._ended: set[str] = set()  # vaults of connections that ended since the last look

    async def _run[T](self, fn: Callable[[sqlite3.Connection], T]) -> T:
        """Also deletes the keys of a vault whose last connection this ended."""
        outcome = await self._db.run(fn)
        while self._ended:
            vault_id = self._ended.pop()
            try:
                await self.sweep_vaults(vault_id)
            except Exception:  # the connection has ended; the regular clean-up tries again
                logger.warning("oauth.keys_not_deleted", exc_info=True)
        return outcome

    async def _issued(
        self, fn: Callable[[sqlite3.Connection], IssuedTokens | TokenGrantError]
    ) -> IssuedTokens:
        outcome = await self._run(fn)
        if isinstance(outcome, TokenGrantError):
            raise outcome
        return outcome

    def end_grant(self, conn: sqlite3.Connection, grant_id: str, reason: str) -> bool:
        """End the connection. ``False`` if there is no such connection, or it had ended."""
        grant = self._rows.read_one(conn, GRANTS, grant_id)
        if grant is None or grant["ended_at"] is not None:
            return False
        self._rows.update(conn, GRANTS, grant, ended_at=self._clock.now())
        connection_keys.remove(conn, grant_id)
        self._audit.write(conn, "oauth.grant.ended", vault_id=grant["vault_id"], details={"reason": reason})
        self._ended.add(grant["vault_id"])
        return True

    def _make_room(self, conn: sqlite3.Connection, vault_id: str, now: int) -> None:
        live = self._rows.read(
            conn, GRANTS, {"vault_id": vault_id}, "ended_at IS NULL AND expires_at > :now", {"now": now}
        )
        surplus = len(live) - MAX_CONNECTIONS_PER_VAULT + 1
        for grant in sorted(live, key=lambda row: row["refreshed_at"])[: max(0, surplus)]:
            self.end_grant(conn, grant["grant_id"], "too_many_connections")

    def _refresh_expires_at(self, started_at: int, now: int) -> int:
        return min(now + REFRESH_TOKEN_IDLE_TTL_S, started_at + self._max_age_s)

    def _issue(
        self, conn: sqlite3.Connection, grant: Row, tokens: tuple[str, str], *, event: str
    ) -> IssuedTokens:
        """Write the access token of ``grant`` and answer with both tokens."""
        now = self._clock.now()
        access, refresh = tokens
        expires_at = min(now + ACCESS_TOKEN_TTL_S, grant["started_at"] + self._max_age_s)
        self._rows.insert(
            conn,
            TOKENS,
            {
                "token_hash": sha256_hex(access),
                "grant_id": grant["grant_id"],
                "scopes": grant["scopes"],
                "created_at": now,
                "expires_at": expires_at,
            },
        )
        touch_client(conn, grant["client_id"], now)
        self._audit.write(conn, event, vault_id=grant["vault_id"])
        return IssuedTokens(access, refresh, expires_at - now, grant["scopes"])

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
            refresh_token = new_refresh_token(grant_id)
            grant = {
                "grant_id": grant_id,
                "vault_id": row["vault_id"],
                "client_id": row["client_id"],
                "scopes": row["scopes"],
                "resource": row["resource"],
                "started_at": now,
                "refresh_hash": sha256_hex(refresh_token),
                "refreshed_at": now,
                "hour_started_at": now,
                "hour_count": 0,
                "repeat_count": 0,
                "repeat_streak": 0,
                "expires_at": self._refresh_expires_at(now, now),
                "ended_at": None,
            }
            if grant_problem(conn, self._rows, grant, now, self._max_age_s) is not None:
                return TokenGrantError("invalid_grant", "vault_stopped")
            self._make_room(conn, row["vault_id"], now)
            self._rows.update(conn, CODES, row, grant_id=grant_id)
            self._rows.insert(conn, GRANTS, grant)
            connection_keys.claim(conn, self._rows, row["session_id"], grant_id)
            return self._issue(conn, grant, (new_access_token(), refresh_token), event="oauth.grant.started")

        return await self._issued(tx)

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

            grant = self._rows.read_one(conn, GRANTS, grant_id)
            if grant is None:
                return TokenGrantError("invalid_grant", "unknown_refresh")
            problem = grant_problem(conn, self._rows, grant, now, self._max_age_s)
            if problem is not None:
                return TokenGrantError("invalid_grant", problem)
            if grant["client_id"] != client_id:
                return end("client_mismatch")
            if token_hash not in (grant["refresh_hash"], grant["previous_hash"]):
                return end("refresh_reuse")
            if resource is not None and resource != grant["resource"]:
                return TokenGrantError("invalid_target", "resource_mismatch")
            following = next_tokens(self._sealer, refresh_token, grant_id)
            if token_hash != grant["refresh_hash"]:
                return self._repeat(conn, grant, following, scopes) or end("refresh_reuse")
            # The next tokens exist already: this row is an older one that is back.
            if conn.execute(
                "SELECT 1 FROM tokens WHERE token_hash = ?", (sha256_hex(following[0]),)
            ).fetchone():
                return end("refresh_reuse")
            granted = frozenset(grant["scopes"].split())
            wanted = granted if scopes is None else scopes
            if not wanted <= granted:
                return TokenGrantError("invalid_scope", "scope_widening")
            hour = {"hour_started_at": grant["hour_started_at"], "hour_count": grant["hour_count"] + 1}
            if now >= hour["hour_started_at"] + _HOUR_S:
                hour = {"hour_started_at": now, "hour_count": 1}
            if hour["hour_count"] > MAX_REFRESHES_PER_HOUR:
                return TokenGrantError(
                    "temporarily_unavailable",
                    "too_many_refreshes",
                    retry_after=hour["hour_started_at"] + _HOUR_S - now,
                )
            grant = self._rows.update(
                conn,
                GRANTS,
                grant,
                scopes=format_scopes(wanted),
                refresh_hash=sha256_hex(following[1]),
                previous_hash=token_hash,
                refreshed_at=now,
                repeat_count=0,
                repeat_streak=grant["repeat_streak"] if grant["repeat_count"] else 0,
                expires_at=self._refresh_expires_at(grant["started_at"], now),
                **hour,
            )
            return self._issue(conn, grant, following, event="oauth.refresh.ok")

        return await self._issued(tx)

    def _repeat(
        self, conn: sqlite3.Connection, grant: Row, following: tuple[str, str], scopes: frozenset[str] | None
    ) -> IssuedTokens | TokenGrantError | None:
        """The tokens that the previous refresh token already gave, once more; ``None``
        when this is no repeat."""
        now = self._clock.now()
        if now - grant["refreshed_at"] > REFRESH_REPEAT_S:
            return None
        if scopes is not None and format_scopes(scopes) != grant["scopes"]:
            return None
        access = self._rows.read_one(conn, TOKENS, sha256_hex(following[0]))
        if access is None or access["revoked_at"] is not None:
            return None
        if grant["repeat_count"] >= MAX_REPEATS:
            return TokenGrantError("temporarily_unavailable", "too_many_repeats", retry_after=1)
        streak = grant["repeat_streak"]
        if not grant["repeat_count"]:
            streak += 1
            self._audit.write(conn, "oauth.refresh.repeated", vault_id=grant["vault_id"])
            if streak == REPEATED_OFTEN:
                self._audit.write(conn, "oauth.refresh.repeated_often", vault_id=grant["vault_id"])
        self._rows.update(conn, GRANTS, grant, repeat_count=grant["repeat_count"] + 1, repeat_streak=streak)
        return IssuedTokens(*following, access["expires_at"] - now, grant["scopes"])

    async def revoke(self, *, token: str, client_id: str) -> Revocation | None:
        """RFC 7009. A refresh token ends its connection; an access token only itself.

        Unknown tokens, and tokens of another client, change nothing (``None``).
        """
        token_hash, grant_id = sha256_hex(token), refresh_grant_id(token)
        if grant_id is None and not ACCESS_TOKEN_RE.fullmatch(token):
            return None

        def tx(conn: sqlite3.Connection) -> Revocation | None:
            access = self._rows.read_one(conn, TOKENS, token_hash) if grant_id is None else None
            if grant_id is None and access is None:
                return None
            grant = self._rows.read_one(conn, GRANTS, access["grant_id"] if access else grant_id)
            if grant is None or grant["client_id"] != client_id:
                return None
            if access is not None:
                if access["revoked_at"] is None:
                    self._rows.update(conn, TOKENS, access, revoked_at=self._clock.now())
                return Revocation(kind="access")
            if token_hash not in (grant["refresh_hash"], grant["previous_hash"]):
                return None
            self.end_grant(conn, grant["grant_id"], "revoked_by_host")
            return Revocation(kind="refresh")

        return await self._run(tx)

    async def sweep_vaults(self, vault_id: str | None = None) -> int:
        """Delete the keys of every vault, or of this one, that no connection and no open
        sign-in uses, and end its running calls. Returns the count."""
        unused = (
            "sealed_bundle <> x''"
            " AND vault_id NOT IN (SELECT vault_id FROM grants WHERE ended_at IS NULL"
            " AND expires_at > :now AND started_at + :max_age > :now)"
            " AND vault_id NOT IN (SELECT vault_id FROM auth_codes WHERE used = 0 AND expires_at > :now)"
            " AND vault_id NOT IN (SELECT vault_id FROM connect_sessions"
            " WHERE vault_id IS NOT NULL AND status = 'completed' AND expires_at > :now)"
        )
        params = {"now": self._clock.now(), "max_age": self._max_age_s}

        only = {} if vault_id is None else {"vault_id": vault_id}

        def tx(conn: sqlite3.Connection) -> list[str]:
            found = [str(row["vault_id"]) for row in self._rows.read(conn, "vaults", only, unused, params)]
            for one in found:
                remove_vault(conn, self._rows, one)
            if found:
                self._audit.write(conn, "vault.keys.deleted", details={"count": len(found)})
            return found

        removed = await self._db.run(tx)
        for one in removed:
            self._vault_removed(one)
        return len(removed)

    async def sweep(self) -> int:
        """Delete expired access tokens, and connections that ended more than a day ago."""
        now = self._clock.now()

        def tx(conn: sqlite3.Connection) -> int:
            tokens = conn.execute("DELETE FROM tokens WHERE expires_at <= ?", (now,)).rowcount
            cutoff = now - GRANT_ROW_RETENTION_S
            grants = conn.execute(
                "DELETE FROM grants WHERE expires_at <= ? OR ended_at <= ?", (cutoff, cutoff)
            ).rowcount
            return int(tokens + grants + connection_keys.sweep(conn, now))

        return await self._db.run(tx)
