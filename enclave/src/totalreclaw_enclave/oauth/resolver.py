"""``StoreTokenResolver``: the ``TokenResolver`` of ``mcp/auth.py`` over the ``tokens`` table.

A bearer token resolves to a ``VaultGrant`` only if it is a well-formed access
token (``trat_`` + 43 characters) whose SHA-256 names an ``access`` row that this
server wrote, that is not revoked and not expired, and that is bound to this
server's MCP resource (RFC 8707). There is no positive cache: a revocation takes
effect on the next request. Without the enclave root the lookup raises, and the
endpoint answers ``503``.

A malformed token never reaches the database. A well-formed token that failed is
remembered by its hash for a while and fails again without a lookup. That is
safe because a failed token can never become valid: a row is written before its
token is handed out, and revocation, expiry and the resource are permanent.
Nobody is refused because of the failures of others.
"""

from __future__ import annotations

from collections import OrderedDict
from typing import Final

from totalreclaw_enclave.clock import Clock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.mcp.auth import VaultGrant
from totalreclaw_enclave.oauth.credentials import ACCESS_TOKEN_RE, sha256_hex
from totalreclaw_enclave.rows import SignedRows

NEGATIVE_CACHE_SIZE: Final = 10_000
NEGATIVE_CACHE_TTL_S: Final = 300


class StoreTokenResolver:
    def __init__(
        self,
        db: Database,
        clock: Clock,
        rows: SignedRows,
        *,
        resource: str,
        negative_cache_size: int = NEGATIVE_CACHE_SIZE,
        negative_cache_ttl_s: int = NEGATIVE_CACHE_TTL_S,
    ) -> None:
        self._db = db
        self._clock = clock
        self._rows = rows
        self._resource = resource
        self._cache_size = negative_cache_size
        self._cache_ttl_s = negative_cache_ttl_s
        self._failed: OrderedDict[str, int] = OrderedDict()  # token hash -> cached until

    async def resolve(self, token: str) -> VaultGrant | None:
        if not ACCESS_TOKEN_RE.fullmatch(token):
            return None
        token_hash = sha256_hex(token)
        now = self._clock.now()
        until = self._failed.get(token_hash)
        if until is not None:
            if until > now:
                return None
            del self._failed[token_hash]
        row = await self._db.run(lambda conn: self._rows.read_one(conn, "tokens", token_hash))
        if (
            row is None
            or row["kind"] != "access"
            or row["revoked_at"] is not None
            or row["expires_at"] <= now
            or row["resource"] != self._resource
        ):
            self._remember_failure(token_hash, now)
            return None
        return VaultGrant(
            vault_id=row["vault_id"],
            client_id=row["client_id"],
            scopes=frozenset(row["scopes"].split()),
            expires_at=row["expires_at"],
            grant_id=row["grant_id"],
        )

    def _remember_failure(self, token_hash: str, now: int) -> None:
        self._failed[token_hash] = now + self._cache_ttl_s
        self._failed.move_to_end(token_hash)
        while len(self._failed) > self._cache_size:
            self._failed.popitem(last=False)
