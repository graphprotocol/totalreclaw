"""OAuth clients: RFC 7591 registration and the preregistered client.

Two kinds share ``oauth_clients``:

* ``dcr``: ``POST /oauth/register``. ``validate_registration`` accepts only
  public clients (``token_endpoint_auth_method: none``; omitted means ``none``
  here, per RFC 7591 §3.2.1 "MAY replace") and ``response_types: ["code"]``. Of
  the ``redirect_uris`` only those on the host allowlist are registered; none
  left is an error. Grant types are always ``authorization_code`` +
  ``refresh_token``. A client unused for 90 days is gone (``get`` refuses it at
  once; ``sweep`` deletes it).
* ``preregistered``: ``grok`` with Grok's two callbacks, written at startup by
  ``seed_preregistered``; never expires.

A ``client_id`` is looked up as an exact string and nothing is fetched: a URL is
an unknown client. At most ``MAX_UNCONNECTED_CLIENTS`` registered clients without
a live connection are kept; the oldest go first, in small steps.

A registration is logged, not audited: anybody can cause it, and the audit log
has no cap. The rows are not signed. ``OAuthClient.redirect_uris`` is checked against the
allowlist at every read, so a changed row gains nothing.
"""

from __future__ import annotations

import json
import logging
import secrets
import sqlite3
from dataclasses import dataclass
from typing import Any, Final, Literal

from totalreclaw_enclave.clock import Clock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.errors import SafeMessageError
from totalreclaw_enclave.oauth.policy import (
    ALL_SCOPES,
    DCR_CLIENT_IDLE_TTL_S,
    MAX_UNCONNECTED_CLIENTS,
    PREREGISTERED_CLIENTS,
    format_scopes,
    parse_scope,
    redirect_uri_allowed,
)

logger = logging.getLogger(__name__)

ClientKind = Literal["dcr", "preregistered"]
RegistrationErrorCode = Literal["invalid_redirect_uri", "invalid_client_metadata"]

DCR_CLIENT_ID_PREFIX: Final = "dcr_"
DCR_GRANT_TYPES: Final[tuple[str, ...]] = ("authorization_code", "refresh_token")
APPLICATION_TYPES: Final = frozenset({"web", "native"})
MAX_REDIRECT_URIS: Final = 8
MAX_CLIENT_ID_LENGTH: Final = 512
_OPTIONAL_TEXT_FIELDS: Final[tuple[tuple[str, int], ...]] = (
    ("client_name", 128),
    ("software_id", 64),
    ("software_version", 64),
)


@dataclass(frozen=True, slots=True)
class OAuthClient:
    client_id: str
    kind: ClientKind
    redirect_uris: tuple[str, ...]
    scopes: frozenset[str]
    client_name: str | None = None


class RegistrationRejected(SafeMessageError):
    """An RFC 7591 §3.2.2 error. ``description`` is a constant; no request value is echoed."""

    def __init__(self, error: RegistrationErrorCode, description: str) -> None:
        super().__init__(description)
        self.error: RegistrationErrorCode = error
        self.description = description


@dataclass(frozen=True, slots=True)
class ClientRegistration:
    """A validated DCR request (what will be stored and echoed)."""

    redirect_uris: tuple[str, ...]
    application_type: str
    scopes: frozenset[str]
    client_name: str | None = None
    client_uri: str | None = None
    software_id: str | None = None
    software_version: str | None = None


def _metadata_rejected(description: str) -> RegistrationRejected:
    return RegistrationRejected("invalid_client_metadata", description)


def _optional_text(body: dict[str, Any], name: str, max_length: int) -> str | None:
    value = body.get(name)
    if value is None:
        return None
    if not isinstance(value, str) or not 0 < len(value) <= max_length or not value.isprintable():
        raise _metadata_rejected(f"{name} must be a printable string of at most {max_length} characters.")
    return value


def validate_registration(body: object) -> ClientRegistration:
    """Validate an RFC 7591 registration request. Raises ``RegistrationRejected``."""
    if not isinstance(body, dict):
        raise _metadata_rejected("The registration request must be a JSON object.")
    uris = body.get("redirect_uris")
    if not isinstance(uris, list) or not uris or len(uris) > MAX_REDIRECT_URIS:
        raise RegistrationRejected(
            "invalid_redirect_uri", f"redirect_uris must list 1 to {MAX_REDIRECT_URIS} URIs."
        )
    if not all(isinstance(uri, str) for uri in uris):
        raise RegistrationRejected("invalid_redirect_uri", "redirect_uris must be strings.")
    uris = [uri for uri in uris if redirect_uri_allowed(uri)]
    if not uris:
        raise RegistrationRejected(
            "invalid_redirect_uri", "No redirect URI exactly matches a supported host callback."
        )
    if body.get("token_endpoint_auth_method", "none") != "none":
        raise _metadata_rejected(
            "Only public clients are supported: token_endpoint_auth_method must be none."
        )
    application_type = body.get("application_type", "web")
    if application_type not in APPLICATION_TYPES:
        raise _metadata_rejected("application_type must be web or native.")
    if body.get("response_types", ["code"]) != ["code"]:
        raise _metadata_rejected('response_types must be ["code"].')
    grant_types = body.get("grant_types", ["authorization_code"])
    if (
        not isinstance(grant_types, list)
        or "authorization_code" not in grant_types
        or not all(g in DCR_GRANT_TYPES for g in grant_types)
    ):
        raise _metadata_rejected("grant_types may contain only authorization_code and refresh_token.")
    raw_scope = body.get("scope")
    if raw_scope is not None and not isinstance(raw_scope, str):
        raise _metadata_rejected("scope must be a string.")
    scopes = parse_scope(raw_scope)
    if scopes is None:
        raise _metadata_rejected("scope may contain only memory.read, memory.write and account.read.")
    client_uri = _optional_text(body, "client_uri", 512)
    if client_uri is not None and not client_uri.startswith("https://"):
        raise _metadata_rejected("client_uri must be an https URL.")
    texts = {name: _optional_text(body, name, limit) for name, limit in _OPTIONAL_TEXT_FIELDS}
    return ClientRegistration(
        redirect_uris=tuple(dict.fromkeys(uris)),
        application_type=application_type,
        scopes=scopes,
        client_uri=client_uri,
        **texts,
    )


def registration_response(client_id: str, issued_at: int, reg: ClientRegistration) -> dict[str, Any]:
    """RFC 7591 §3.2.1 body: the registered metadata, with no client secret."""
    body: dict[str, Any] = {
        "client_id": client_id,
        "client_id_issued_at": issued_at,
        "redirect_uris": list(reg.redirect_uris),
        "token_endpoint_auth_method": "none",
        "grant_types": list(DCR_GRANT_TYPES),
        "response_types": ["code"],
        "application_type": reg.application_type,
        "scope": format_scopes(reg.scopes),
    }
    for name in ("client_name", "client_uri", "software_id", "software_version"):
        value = getattr(reg, name)
        if value is not None:
            body[name] = value
    return body


def _client_from_row(client_id: str, row: sqlite3.Row) -> OAuthClient | None:
    try:
        uris = json.loads(row["redirect_uris"])
        metadata = json.loads(row["metadata"])
    except (ValueError, RecursionError):
        return None
    if not isinstance(uris, list) or not isinstance(metadata, dict):
        return None
    allowed = tuple(uri for uri in uris if isinstance(uri, str) and redirect_uri_allowed(uri))
    if not allowed:
        return None
    raw_scope = metadata.get("scope")
    scopes = parse_scope(raw_scope if isinstance(raw_scope, str) else None) or ALL_SCOPES
    name = metadata.get("client_name")
    return OAuthClient(
        client_id=client_id,
        kind=row["kind"],
        redirect_uris=allowed,
        scopes=scopes,
        client_name=name if isinstance(name, str) else None,
    )


# No live connection and no open sign-in: a client that nobody uses.
_UNCONNECTED: Final = (
    "kind = 'dcr' AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.client_id = oauth_clients.client_id"
    " AND g.ended_at IS NULL AND g.expires_at > :now)"
    " AND NOT EXISTS (SELECT 1 FROM connect_sessions s WHERE s.client_id = oauth_clients.client_id"
    " AND s.expires_at > :now)"
)


def touch_client(conn: sqlite3.Connection, client_id: str, now: int) -> None:
    """Record use (sign-in start, token grant): restarts the idle clock."""
    conn.execute("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?", (now, client_id))


class ClientRegistry:
    def __init__(
        self,
        db: Database,
        clock: Clock,
        *,
        max_unconnected: int = MAX_UNCONNECTED_CLIENTS,
    ) -> None:
        self._db = db
        self._clock = clock
        self._max_unconnected = max_unconnected

    async def seed_preregistered(self) -> None:
        now = self._clock.now()
        for client_id, uris in PREREGISTERED_CLIENTS.items():
            await self._db.execute(
                "INSERT INTO oauth_clients (client_id, kind, redirect_uris, metadata, created_at, last_used_at)"
                " VALUES (?, 'preregistered', ?, '{}', ?, ?)"
                " ON CONFLICT (client_id) DO UPDATE SET kind = 'preregistered',"
                " redirect_uris = excluded.redirect_uris, metadata = '{}'",
                (client_id, json.dumps(list(uris)), now, now),
            )

    async def register(self, reg: ClientRegistration) -> dict[str, Any]:
        """Store a validated DCR client; return the RFC 7591 response body."""
        now = self._clock.now()
        client_id = DCR_CLIENT_ID_PREFIX + secrets.token_urlsafe(16)
        body = registration_response(client_id, now, reg)
        metadata = {k: v for k, v in body.items() if k not in ("client_id", "redirect_uris")}

        def tx(conn: sqlite3.Connection) -> None:
            self._make_room(conn, now)
            conn.execute(
                "INSERT INTO oauth_clients (client_id, kind, redirect_uris, metadata, created_at, last_used_at)"
                " VALUES (?, 'dcr', ?, ?, ?, ?)",
                (
                    client_id,
                    json.dumps(list(reg.redirect_uris)),
                    json.dumps(metadata, sort_keys=True),
                    now,
                    now,
                ),
            )

        await self._db.run(tx)
        return body

    def _make_room(self, conn: sqlite3.Connection, now: int) -> None:
        # The cheap count first: the exact one looks at the connections of every client.
        total = conn.execute("SELECT count(*) FROM oauth_clients WHERE kind = 'dcr'").fetchone()[0]
        if total < self._max_unconnected:
            return
        count = conn.execute(
            f"SELECT count(*) FROM oauth_clients WHERE {_UNCONNECTED}", {"now": now}
        ).fetchone()[0]
        if count < self._max_unconnected:
            return
        surplus = count - self._max_unconnected + max(1, self._max_unconnected // 100)
        conn.execute(
            "DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients"
            f" WHERE {_UNCONNECTED} ORDER BY last_used_at, rowid LIMIT :surplus)",
            {"now": now, "surplus": surplus},
        )
        logger.warning("oauth.clients.cap_reached", extra={"removed": surplus})

    async def get(self, client_id: str) -> OAuthClient | None:
        """The client, or ``None`` if it is unknown or unused for too long."""
        if not 0 < len(client_id) <= MAX_CLIENT_ID_LENGTH:
            return None
        row = await self._db.fetchone(
            "SELECT kind, redirect_uris, metadata, last_used_at FROM oauth_clients WHERE client_id = ?",
            (client_id,),
        )
        if row is None:
            return None
        if row["kind"] == "dcr" and row["last_used_at"] + DCR_CLIENT_IDLE_TTL_S <= self._clock.now():
            return None
        return _client_from_row(client_id, row)

    async def sweep(self) -> int:
        """Delete idle DCR clients. Returns the count. Warns when the cap is near."""
        now = self._clock.now()

        def tx(conn: sqlite3.Connection) -> tuple[int, int]:
            gone = conn.execute(
                "DELETE FROM oauth_clients WHERE kind = 'dcr' AND last_used_at <= ?",
                (now - DCR_CLIENT_IDLE_TTL_S,),
            ).rowcount
            left = conn.execute(
                f"SELECT count(*) FROM oauth_clients WHERE {_UNCONNECTED}", {"now": now}
            ).fetchone()
            return gone, left[0]

        gone, left = await self._db.run(tx)
        if left * 5 >= self._max_unconnected * 4:
            logger.warning("oauth.clients.cap_near", extra={"count": left, "cap": self._max_unconnected})
        return gone
