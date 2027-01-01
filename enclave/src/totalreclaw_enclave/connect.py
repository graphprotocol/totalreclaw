"""What the connect page of the vault app calls, and the way back to the host.

Contract: ``docs/specs/totalreclaw/hosted-connect.md``.

* ``GET /connect/{cs}/attestation``: a quote over the one-time key of this
  session. The key is made at the first call and stays the same after it.
* ``GET /connect/{cs}/collateral``: what the page needs to check the quote.
* ``POST /connect/{cs}/complete``: the vault's keys as a ``derived-bundle-v1``,
  encrypted to the one-time key (``totalreclaw-pair-v2``). Stores them sealed and
  returns the continue token.
* ``GET /oauth/authorize/continue``: sends the browser back to the host with the
  code (``sessions.redeem_continue``).

The vault a bundle belongs to is calculated from its signing key. The account
that the bundle names must be the same one.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import secrets
import sqlite3
from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

import totalreclaw_core
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse, RedirectResponse, Response
from starlette.routing import BaseRoute, Route
from totalreclaw.pair.crypto import decrypt_pairing_payload, generate_gateway_keypair

from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import Clock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.deps import NotConfiguredError
from totalreclaw_enclave.oauth.binding import browser_binding_from_headers, expired_browser_binding_cookie
from totalreclaw_enclave.oauth.credentials import SESSION_ID_RE
from totalreclaw_enclave.oauth.http import (
    JSON_MEDIA_TYPE,
    Endpoint,
    loads_json_strict,
    media_type,
    oauth_route,
    parse_params,
    read_body,
)
from totalreclaw_enclave.oauth.metadata import AUTHORIZE_CONTINUE_PATH, issuer
from totalreclaw_enclave.oauth.sessions import SESSION_PENDING, SESSIONS, ConnectSessions
from totalreclaw_enclave.rows import Row, SignedRows
from totalreclaw_enclave.sealing import aad_for
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.attestation import Attestor
    from totalreclaw_enclave.deps import Deps, Sealer
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

REPORT_DATA_DOMAIN: Final = b"tr-connect-v1"
PAYLOAD_TYPE: Final = "derived-bundle-v1"
MAX_COMPLETE_BYTES: Final = 16 * 1024
# A quote takes the machine some time; more requests wait.
MAX_QUOTES_AT_ONCE: Final = 4
_B64URL_32: Final = re.compile(r"[A-Za-z0-9_-]{43}")
_B64URL_12: Final = re.compile(r"[A-Za-z0-9_-]{16}")
_B64URL: Final = re.compile(r"[A-Za-z0-9_-]+")
START_AGAIN: Final = "This connection could not be completed. Start again in your assistant.\n"


class Refused(Exception):
    """An answer other than success. ``reason`` is a log-safe slug and the body of the answer."""

    def __init__(self, status: int, reason: str) -> None:
        super().__init__(reason)
        self.status = status
        self.reason = reason


@dataclass(frozen=True, slots=True)
class Offer:
    eph_pub: bytes
    nonce: bytes


@dataclass(frozen=True, slots=True)
class VaultKeys:
    """A checked bundle: its account, and the JSON that is sealed."""

    vault_id: str = field(repr=False)
    signing_kind: str
    bundle: bytes = field(repr=False)


def _b64url(raw: bytes) -> str:
    return urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def report_data(session_id: str, offer: Offer) -> bytes:
    """The 64 bytes that the quote covers."""
    bound = hashlib.sha256(REPORT_DATA_DOMAIN + session_id.encode("ascii") + offer.eph_pub).digest()
    return bound + offer.nonce


def check_bundle(plaintext: bytes, *, chain_id: int, allow_owner_eoa: bool) -> VaultKeys:
    """Raises ``Refused``. The message never says what was in the bundle.

    Core refuses a field that the format does not have, so nothing else is stored.
    """
    try:
        bundle = totalreclaw_core.parse_bundle_v1(plaintext.decode("utf-8"))
        kind, signing = bundle["signing"]["kind"], bundle["signing"]
        named, chain = bundle["account"]["smart_account"], bundle["account"]["chain_id"]
        if kind != "owner-eoa" or not allow_owner_eoa:
            raise Refused(422, "signing_kind_not_accepted")
        vault_id = totalreclaw_core.smart_account_address(signing["address"]).lower()
    except Refused:
        raise
    except Exception:
        raise Refused(422, "bundle_not_valid") from None
    if chain != chain_id or named.lower() != vault_id:
        raise Refused(422, "account_not_accepted")
    return VaultKeys(vault_id, kind, plaintext)


def bundle_aad(vault_id: str) -> bytes:
    return aad_for("vaults", "sealed_bundle", vault_id)


class ConnectFlow:
    def __init__(
        self,
        db: Database,
        clock: Clock,
        rows: SignedRows,
        sealer: Sealer,
        sessions: ConnectSessions,
        audit: AuditLogger,
        *,
        chain_id: int,
        allow_owner_eoa: bool,
    ) -> None:
        self._db = db
        self._clock = clock
        self._rows = rows
        self._sealer = sealer
        self._sessions = sessions
        self._audit = audit
        self._chain_id = chain_id
        self._allow_owner_eoa = allow_owner_eoa

    def _open_session(self, conn: sqlite3.Connection, session_id: str) -> Row:
        row = self._rows.read_one(conn, SESSIONS, session_id) if SESSION_ID_RE.fullmatch(session_id) else None
        if row is None or row["expires_at"] <= self._clock.now():
            raise Refused(404, "no_such_session")
        return row

    async def offer(self, session_id: str) -> Offer:
        """The one-time public key and nonce of an open session; made at the first call."""

        def tx(conn: sqlite3.Connection) -> Offer:
            row = self._open_session(conn, session_id)
            if row["status"] != SESSION_PENDING:
                raise Refused(410, "session_used")
            if row["eph_pub"] is not None:
                return Offer(row["eph_pub"], row["nonce"])
            pair = generate_gateway_keypair()
            offer = Offer(_from_b64url(pair.pk_b64), secrets.token_bytes(32))
            sealed = self._sealer.seal_for_instance(pair.sk_b64.encode("ascii"), aad=_key_aad(session_id))
            self._rows.update(
                conn, SESSIONS, row, eph_pub=offer.eph_pub, nonce=offer.nonce, sealed_eph_priv=sealed
            )
            return offer

        return await self._db.run(tx)

    async def complete(self, session_id: str, envelope: dict[str, str]) -> str:
        """Store the keys and return the continue token. Raises ``Refused``."""

        def pending_key(conn: sqlite3.Connection) -> bytes:
            row = self._open_session(conn, session_id)
            if row["status"] != SESSION_PENDING:
                raise Refused(409, "already_connected")
            if row["sealed_eph_priv"] is None:
                raise Refused(400, "no_attestation_yet")
            return bytes(row["sealed_eph_priv"])

        sealed = await self._db.run(pending_key)
        key = self._sealer.open_for_instance(sealed, aad=_key_aad(session_id))
        try:
            plaintext = decrypt_pairing_payload(
                key.decode("ascii"),
                envelope["client_pubkey"],
                session_id,
                envelope["nonce"],
                envelope["ciphertext"],
            )
        except Exception:
            raise Refused(400, "not_readable") from None
        keys = check_bundle(plaintext, chain_id=self._chain_id, allow_owner_eoa=self._allow_owner_eoa)
        bundle = self._sealer.seal_for_vault(keys.vault_id, keys.bundle, aad=bundle_aad(keys.vault_id))
        now = self._clock.now()

        def tx(conn: sqlite3.Connection) -> str:
            self._store(conn, keys, bundle, now)
            token = self._sessions.complete(conn, session_id, keys.vault_id)
            if token is None:  # another request was first, or the time is over
                raise Refused(409, "already_connected")
            self._audit.write(conn, "vault.keys.stored", vault_id=keys.vault_id)
            return token

        return await self._db.run(tx)

    def _store(self, conn: sqlite3.Connection, keys: VaultKeys, sealed: bytes, now: int) -> None:
        known = self._rows.read_one(conn, "vaults", keys.vault_id)
        if known is not None:
            if known["stopped_at"] is not None:
                raise Refused(403, "vault_stopped")
            self._rows.update(
                conn, "vaults", known, sealed_bundle=sealed, signing_kind=keys.signing_kind, last_seen_at=now
            )
            return
        if conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (keys.vault_id,)).fetchone():
            # A row that this server did not write. Nobody can tell whether it was a stop.
            raise Refused(403, "vault_stopped")
        self._rows.insert(
            conn,
            "vaults",
            {
                "vault_id": keys.vault_id,
                "sealed_bundle": sealed,
                "signing_kind": keys.signing_kind,
                "created_at": now,
                "last_seen_at": now,
            },
        )


def _from_b64url(text: str) -> bytes:
    return urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _key_aad(session_id: str) -> bytes:
    return aad_for(SESSIONS, "sealed_eph_priv", session_id)


def parse_envelope(raw: bytes) -> dict[str, str]:
    """The body of ``/complete``, with exactly the fields of the contract."""
    try:
        body: Any = loads_json_strict(raw)
    except (ValueError, RecursionError):
        raise Refused(400, "not_readable") from None
    shapes = {"client_pubkey": _B64URL_32, "nonce": _B64URL_12, "ciphertext": _B64URL}
    if (
        not isinstance(body, dict)
        or body.keys() != {"v", "payload_type", *shapes}
        or body["v"] != 2
        or body["payload_type"] != PAYLOAD_TYPE
        or not all(
            isinstance(body[name], str) and rule.fullmatch(body[name]) for name, rule in shapes.items()
        )
    ):
        raise Refused(400, "not_readable")
    return {name: body[name] for name in shapes}


def _answers(endpoint: Callable[[Request], Any]) -> Endpoint:
    async def answered(request: Request) -> Response:
        try:
            result: Response = await endpoint(request)
            return result
        except Refused as exc:
            logger.info("connect.refused", extra={"reason": exc.reason})
            return JSONResponse({"error": exc.reason}, status_code=exc.status)

    return answered


def _page_route(path: str, endpoint: Callable[[Request], Any], methods: Iterable[str], origin: str) -> Route:
    """A route that scripts of the connect page, and of no other origin, may read."""
    inner = oauth_route(path, _answers(endpoint), methods=methods).app
    app = CORSMiddleware(
        inner,
        allow_origins=[origin],
        allow_methods=list(methods),
        allow_headers=["content-type"],
        max_age=600,
    )
    return Route(path, app, methods=[*methods, "OPTIONS"])


def _routes(
    settings: Settings, flow: ConnectFlow, sessions: ConnectSessions, attestor: Attestor
) -> list[Route]:
    quotes = asyncio.Semaphore(MAX_QUOTES_AT_ONCE)

    async def attestation(request: Request) -> Response:
        session_id = request.path_params["cs"]
        offer = await flow.offer(session_id)
        async with quotes:
            quote = await attestor.quote(report_data(session_id, offer))
        return JSONResponse(
            {
                "quote": quote.quote.hex(),
                "event_log": quote.event_log,
                "compose_hash": settings.compose_hash,
                "os_image_hash": settings.os_image_hash,
                "eph_pub": _b64url(offer.eph_pub),
                "nonce": _b64url(offer.nonce),
            }
        )

    async def collateral(request: Request) -> Response:
        await flow.offer(request.path_params["cs"])
        async with quotes:
            found = await attestor.collateral()
        if found is None:
            raise Refused(503, "no_collateral")
        return JSONResponse(dict(found))

    async def complete(request: Request) -> Response:
        if media_type(request) != JSON_MEDIA_TYPE:
            raise Refused(415, "not_readable")
        raw = await read_body(request, MAX_COMPLETE_BYTES)
        if raw is None:
            raise Refused(413, "too_large")
        token = await flow.complete(request.path_params["cs"], parse_envelope(raw))
        logger.info("connect.completed")
        return JSONResponse({"v": 1, "continue_token": token})

    async def go_back(request: Request) -> Response:
        params = parse_params(request.url.query) or {}
        result = await sessions.redeem_continue(
            session_id=params.get("cs", ""),
            browser_binding=browser_binding_from_headers(request.scope["headers"]),
            continue_token=params.get("ct"),
        )
        logger.info("connect.continue", extra={"reason": result.reason})
        if result.redirect_url is None:
            return PlainTextResponse(START_AGAIN, status_code=400)
        response = RedirectResponse(result.redirect_url, status_code=302)
        response.headers["Set-Cookie"] = expired_browser_binding_cookie()
        return response

    page = settings.spa_origin
    return [
        _page_route("/connect/{cs}/attestation", attestation, ["GET"], page),
        _page_route("/connect/{cs}/collateral", collateral, ["GET"], page),
        _page_route("/connect/{cs}/complete", complete, ["POST"], page),
        oauth_route(AUTHORIZE_CONTINUE_PATH, go_back, methods=["GET"]),
    ]


def connect_flow(deps: Deps) -> tuple[ConnectFlow, ConnectSessions]:
    sealer = deps.require_sealer()
    rows = SignedRows(sealer, deps.audit)
    sessions = ConnectSessions(deps.db, deps.clock, rows, deps.audit, issuer=issuer(deps.settings))
    flow = ConnectFlow(
        deps.db,
        deps.clock,
        rows,
        sealer,
        sessions,
        deps.audit,
        chain_id=deps.settings.chain_id,
        allow_owner_eoa=deps.settings.allow_owner_eoa,
    )
    return flow, sessions


def connect_subsystem(attestor: Attestor) -> Subsystem:
    def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
        if attestor.kind != "tdx" and settings.env != "dev":
            raise NotConfiguredError("only the quote of the machine is accepted unless ENCLAVE_ENV=dev")
        return _routes(settings, *connect_flow(deps), attestor)

    return Subsystem(name="connect", routes=routes)
