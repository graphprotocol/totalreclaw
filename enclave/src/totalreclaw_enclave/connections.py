"""The connections of a vault: the owner sees and ends them, the operator can stop a vault.

Contract: ``docs/specs/totalreclaw/hosted-connect.md``, "Connected assistants"
and "The operator".

The owner signs a nonce of this server with the owner key and gets a token of five
minutes that lists the connections of that vault and ends them. It opens nothing
else. The operator signs each order on its own, action and vault included, with the
key of ``ENCLAVE_OPERATOR_ADDRESS``, and gets no keys and no memories by it. The
orders are: stop a vault, lift the stop, and make an invitation code.

Nothing is stored for a new nonce or a token: each carries a code that only this
process can make, so a flood of requests fills nothing and a restart voids all.
Once a nonce was used for a vault, every older one is void for it.
"""

from __future__ import annotations

import hashlib
import hmac
import itertools
import json
import logging
import re
import secrets
import sqlite3
from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, Any, Final
from urllib.parse import urlsplit

import totalreclaw_core
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import BaseRoute

from totalreclaw_enclave import connection_keys, invitations
from totalreclaw_enclave.connect import Refused, SignatureChecks, answers, page_route
from totalreclaw_enclave.oauth.grants import GRANTS, live_grants, remove_vault
from totalreclaw_enclave.oauth.http import (
    JSON_MEDIA_TYPE,
    loads_json_strict,
    media_type,
    oauth_route,
    read_body,
)
from totalreclaw_enclave.oauth.policy import assistant_of
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings

CHALLENGE_TTL_S: Final = 300
SESSION_TTL_S: Final = 300
OPERATOR_PATH: Final = "/operator"
OPERATOR_CHALLENGE_PATH: Final = "/operator/challenge"
OPERATOR_ACTIONS: Final = frozenset({"stop", "resume", "uninvite", "erase"})
INVITATION_PATH: Final = "/operator/invitation"
MAX_BODY_BYTES: Final = 2 * 1024
_ACCOUNT: Final = re.compile(r"0x[0-9a-fA-F]{40}")
logger = logging.getLogger(__name__)

_SIGNATURE: Final = re.compile(r"0x[0-9a-fA-F]{130}")
NONCE: Final = re.compile(r"[A-Za-z0-9_-]{62}")  # 46 bytes
_TOKEN: Final = re.compile(r"Bearer ([A-Za-z0-9_-]{62})", re.IGNORECASE)
_TOKEN_CODE_BYTES: Final = 20
# Owners' checks that may wait, above it 503. The operator's checks have their own thread
# and no such number, so what strangers send never turns an order away.
MAX_CHECKS_WAITING: Final = 16
MAX_USED_KEPT: Final = 10_000


def owner_text(server: str, owner: str, nonce: str) -> str:
    return f"totalreclaw-connections-v1\nserver: {server}\nowner: {owner}\nnonce: {nonce}"


def order_text(server: str, action: str, account: str, nonce: str) -> str:
    return f"totalreclaw-operator-v1\nserver: {server}\naction: {action}\naccount: {account}\nnonce: {nonce}"


def invitation_order(server: str, nonce: str) -> str:
    return f"totalreclaw-operator-v1\nserver: {server}\naction: invite\nnonce: {nonce}"


class Connections:
    def __init__(self, settings: Settings, deps: Deps) -> None:
        self._deps = deps
        self._rows = SignedRows(deps.require_sealer(), deps.audit)
        self._host = urlsplit(settings.public_url).netloc
        self._operator = settings.operator_address
        self._max_age_s = settings.grant_max_age_days * 86400
        self._key = secrets.token_bytes(32)
        self._numbers = itertools.count(1)
        # For what -> vault -> (number of the newest nonce used, when this can be forgotten), oldest first.
        self._used: dict[str, dict[str, tuple[int, int]]] = {"owner": {}, "operator": {}}
        self._owner_checks = SignatureChecks()
        self._operator_checks = SignatureChecks()

    def _code(self, *parts: str | int) -> bytes:
        return hmac.new(self._key, "|".join(map(str, parts)).encode("ascii"), hashlib.sha256).digest()

    def challenge(self, purpose: str) -> dict[str, Any]:
        number, expiry = next(self._numbers), self._deps.clock.now() + CHALLENGE_TTL_S
        made = number.to_bytes(8, "big") + expiry.to_bytes(6, "big")
        return {"v": 1, "nonce": _b64url(made + self._code("nonce", purpose, number, expiry))}

    def _number_of(self, purpose: str, text: str) -> int | None:
        """Number of a nonce that this process made for this, and that has not run out."""
        nonce = _from_b64url(text)
        number, expiry = int.from_bytes(nonce[:8], "big"), int.from_bytes(nonce[8:14], "big")
        genuine = hmac.compare_digest(nonce[14:], self._code("nonce", purpose, number, expiry))
        return number if genuine and expiry > self._deps.clock.now() else None

    def _take(self, purpose: str, account: str, number: int) -> bool:
        """Note the nonce as used. ``False`` if it, or a newer one, was used before."""
        now, used = self._deps.clock.now(), self._used[purpose]
        if number <= used.get(account, (0, 0))[0]:
            return False
        used.pop(account, None)
        used[account] = (number, now + CHALLENGE_TTL_S)
        for oldest in list(itertools.takewhile(lambda name: used[name][1] <= now, used)):
            del used[oldest]
        if len(used) > MAX_USED_KEPT:
            del used[next(iter(used))]
        return True

    async def _owner_of(self, text: str, signature: str) -> str | None:
        """Raises ``Refused`` (503) when too many wait."""
        return await self._owner_checks.signer(text, signature, most=MAX_CHECKS_WAITING)

    async def _by_operator(self, text: str, signature: str) -> bool:
        if self._operator is None:
            return False
        return await self._operator_checks.signer(text, signature) == self._operator

    # -- the owner ---------------------------------------------------------------------------

    async def session(self, owner: str, nonce: str, signature: str) -> dict[str, Any]:
        """Raises ``Refused`` (401) unless the key of ``owner`` signed a fresh nonce for this server."""
        number = self._number_of("owner", nonce)
        if number is None or await self._owner_of(owner_text(self._host, owner, nonce), signature) != owner:
            raise Refused(401, "not_signed_by_the_owner")
        account = str(totalreclaw_core.smart_account_address(owner)).lower()
        # Anybody can sign for a vault that is not here; the token then shows nothing.
        if not self._take("owner", account, number):
            raise Refused(401, "nonce_used")
        end = self._deps.clock.now() + SESSION_TTL_S
        code = self._code("token", account, end)[:_TOKEN_CODE_BYTES]
        token = _b64url(bytes.fromhex(account[2:]) + end.to_bytes(6, "big") + code)
        return {"v": 1, "token": token, "expires_in": SESSION_TTL_S}

    def account_of(self, authorization: str) -> str:
        """The vault that a token is for. Raises ``Refused`` (401)."""
        given = _TOKEN.fullmatch(authorization)
        raw = _from_b64url(given[1]) if given is not None else b""
        account, end = "0x" + raw[:20].hex(), int.from_bytes(raw[20:26], "big")
        code = self._code("token", account, end)[:_TOKEN_CODE_BYTES]
        if not hmac.compare_digest(raw[26:], code) or end <= self._deps.clock.now():
            raise Refused(401, "sign_in_again")
        return account

    async def list(self, account: str) -> dict[str, Any]:
        def tx(conn: sqlite3.Connection) -> dict[str, Any]:
            live = live_grants(conn, self._rows, account, self._deps.clock.now(), self._max_age_s)
            # The oldest row comes first from the table; that decides between two of one second.
            newest_first = sorted(reversed(live), key=lambda row: row["started_at"], reverse=True)
            return {
                "connections": [
                    {
                        "id": grant["grant_id"],
                        "assistant": _assistant_of(conn, grant["client_id"]),
                        "connected_at": grant["started_at"],
                        "last_used_at": grant["refreshed_at"],
                        **_key_of(conn, grant["grant_id"]),
                    }
                    for grant in newest_first
                ]
            }

        return await self._deps.db.run(tx)

    async def end(self, account: str, grant_id: str) -> None:
        """End one connection; with the last one the keys go. Raises ``Refused`` (404) if it is gone."""

        def tx(conn: sqlite3.Connection) -> int | None:
            now = self._deps.clock.now()
            live = live_grants(conn, self._rows, account, now, self._max_age_s)
            grant = next((one for one in live if one["grant_id"] == grant_id), None)
            if grant is None:
                return None
            self._rows.update(conn, GRANTS, grant, ended_at=now)
            connection_keys.remove(conn, grant_id)
            self._deps.audit.write(conn, "oauth.grant.ended", vault_id=account, details={"reason": "owner"})
            if len(live) == 1:
                remove_vault(conn, self._rows, account)
                self._deps.audit.write(conn, "vault.keys.deleted", vault_id=account, details={"count": 1})
            return len(live) - 1

        left = await self._deps.db.run(tx)
        if left is None:
            raise Refused(404, "no_connection")
        if left == 0:
            self._deps.vault_removed(account)

    # -- the operator ------------------------------------------------------------------------

    async def operate(self, action: str, account: str, nonce: str, signature: str) -> dict[str, Any]:
        """Raises ``Refused`` (403) unless the operator signed this action, this vault and a fresh nonce."""
        number = self._number_of("operator", nonce)
        if number is None:
            raise Refused(403, "ask_again")
        text = order_text(self._host, action, account, nonce)
        if not await self._by_operator(text, signature):
            raise Refused(403, "not_signed_by_the_operator")
        if not self._take("operator", account, number):
            raise Refused(403, "ask_again")
        if action == "resume":
            return await self._deps.db.run(lambda conn: self._resume(conn, account), first=True)
        if action == "uninvite":
            return await self._deps.db.run(lambda conn: self._uninvite(conn, account), first=True)
        ending = self._erase if action == "erase" else self._stop
        done = await self._deps.db.run(lambda conn: ending(conn, account), first=True)
        self._deps.vault_removed(account)  # first: the clean-up waits for all the database work
        if action == "erase":
            try:
                await self._deps.db.empty_journal()  # the deleted rows are still in it
            except Exception:
                logger.warning("operator.erase.journal_not_emptied", exc_info=True)
                done["journal_emptied"] = False
        return done

    async def invite(self, nonce: str, signature: str) -> dict[str, Any]:
        """One new invitation code. Raises ``Refused``."""
        number = self._number_of("operator", nonce)
        if number is None:
            raise Refused(403, "ask_again")
        if not await self._by_operator(invitation_order(self._host, nonce), signature):
            raise Refused(403, "not_signed_by_the_operator")
        if not self._take("operator", "invite", number):
            raise Refused(403, "ask_again")

        def tx(conn: sqlite3.Connection) -> dict[str, Any]:
            code, expires_at = invitations.make(conn, self._rows, self._deps.clock.now())
            self._deps.audit.write(conn, "vault.invitation.made")
            return {"code": code, "expires_at": expires_at}

        return await self._deps.db.run(tx, first=True)

    def _stop(self, conn: sqlite3.Connection, account: str) -> dict[str, Any]:
        now = self._deps.clock.now()
        ended = len(live_grants(conn, self._rows, account, now, self._max_age_s))
        row = self._rows.read_one(conn, "vaults", account)
        if row is None or row["stopped_at"] is None:
            conn.execute("DELETE FROM vaults WHERE vault_id = ?", (account,))  # the other tables follow
            stop = {"vault_id": account, "sealed_bundle": b"", "signing_kind": "session-key"}
            stop |= {"created_at": now, "last_seen_at": now, "stopped_at": now}
            self._rows.insert(conn, "vaults", stop)
        self._deps.audit.write(conn, "vault.stopped", vault_id=account, details={"count": ended})
        return {"stopped": True, "ended": ended}

    def _erase(self, conn: sqlite3.Connection, account: str) -> dict[str, Any]:
        """Everything kept for one account, on its user's request; also a stop. The
        files go at the next clean-up. The audit rows run out by themselves.
        Says what was there; ``404`` if nothing was, so that a wrong address is
        never told that all is gone."""
        invited_as = self._deps.audit.vault_hash(account)
        vault = conn.execute(
            "SELECT sealed_bundle, stopped_at FROM vaults WHERE vault_id = ?", (account,)
        ).fetchone()
        invited = conn.execute(
            "SELECT 1 FROM invited_accounts WHERE account_hash = ?", (invited_as,)
        ).fetchone()
        if vault is None and invited is None:
            raise Refused(404, "unknown_account")
        [connections] = conn.execute("SELECT count(*) FROM grants WHERE vault_id = ?", (account,)).fetchone()
        found = {
            "keys": vault is not None and bool(vault[0]),
            "connections": int(connections),
            "invited": invited is not None,
            "stopped": vault is not None and vault[1] is not None,
        }
        conn.execute("DELETE FROM vaults WHERE vault_id = ?", (account,))  # the other tables follow
        if conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (account,)).fetchone() is not None:
            raise RuntimeError("the account is still there")
        invitations.forget(conn, invited_as)
        self._deps.audit.write(conn, "vault.erased", vault_id=account)
        return {"erased": True, "found": found}

    def _uninvite(self, conn: sqlite3.Connection, account: str) -> dict[str, Any]:
        """The account needs a new code next time. Connections stay; ``stop`` ends them."""
        invitations.forget(conn, self._deps.audit.vault_hash(account))
        self._deps.audit.write(conn, "vault.invitation.removed", vault_id=account)
        return {"invited": False}

    def _resume(self, conn: sqlite3.Connection, account: str) -> dict[str, Any]:
        """Also for a row that this server did not write: it could have been a stop."""
        stored = conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (account,)).fetchone()
        row = self._rows.read_one(conn, "vaults", account)
        if stored is not None and (row is None or row["stopped_at"] is not None):
            conn.execute("DELETE FROM vaults WHERE vault_id = ?", (account,))
        self._deps.audit.write(conn, "vault.resumed", vault_id=account)
        return {"stopped": False}


def _key_of(conn: sqlite3.Connection, grant_id: str) -> dict[str, str]:
    """The address of the connection's own key, if it has one: the owner removes it on the chain."""
    address = connection_keys.address_of(conn, grant_id)
    return {} if address is None else {"key": address}


def _b64url(raw: bytes) -> str:
    return urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _from_b64url(text: str) -> bytes:
    return urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _assistant_of(conn: sqlite3.Connection, client_id: str) -> str | None:
    row = conn.execute("SELECT redirect_uris FROM oauth_clients WHERE client_id = ?", (client_id,)).fetchone()
    try:
        stored = json.loads(row["redirect_uris"]) if row is not None else None
    except ValueError:
        return None
    if not isinstance(stored, list) or not all(isinstance(uri, str) for uri in stored):
        return None
    return assistant_of(stored)


async def _body(request: Request, **rules: Callable[[Any], bool]) -> dict[str, Any]:
    """A JSON object with exactly these fields, each as its rule says."""
    if media_type(request) != JSON_MEDIA_TYPE:
        raise Refused(415, "not_readable")
    raw = await read_body(request, MAX_BODY_BYTES)
    if raw is None:
        raise Refused(413, "too_large")
    try:
        body: Any = loads_json_strict(raw)
    except (ValueError, RecursionError):
        raise Refused(400, "not_readable") from None
    if (
        not isinstance(body, dict)
        or body.keys() != rules.keys()
        or not all(rule(body[name]) for name, rule in rules.items())
    ):
        raise Refused(400, "not_readable")
    return body


def _text(shape: re.Pattern[str]) -> Callable[[Any], bool]:
    return lambda value: isinstance(value, str) and shape.fullmatch(value) is not None


def _is_action(value: Any) -> bool:
    return isinstance(value, str) and value in OPERATOR_ACTIONS


def _is_version(value: Any) -> bool:
    return type(value) is int and value == 1


def connections_subsystem() -> Subsystem:
    def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
        connections = Connections(settings, deps)

        async def challenge(request: Request) -> Response:
            await _body(request)
            return JSONResponse(connections.challenge("owner"))

        async def session(request: Request) -> Response:
            body = await _body(
                request,
                v=_is_version,
                owner=_text(_ACCOUNT),
                nonce=_text(NONCE),
                signature=_text(_SIGNATURE),
            )
            return JSONResponse(
                await connections.session(body["owner"].lower(), body["nonce"], body["signature"])
            )

        def account_of(request: Request) -> str:
            return connections.account_of(request.headers.get("authorization", ""))

        async def listing(request: Request) -> Response:
            return JSONResponse(await connections.list(account_of(request)))

        async def end(request: Request) -> Response:
            await connections.end(account_of(request), request.path_params["id"])
            return Response(status_code=204)

        async def operator_challenge(request: Request) -> Response:
            await _body(request)
            return JSONResponse(connections.challenge("operator"))

        async def operate(request: Request) -> Response:
            body = await _body(
                request,
                v=_is_version,
                action=_is_action,
                account=_text(_ACCOUNT),
                nonce=_text(NONCE),
                signature=_text(_SIGNATURE),
            )
            return JSONResponse(
                await connections.operate(
                    body["action"], body["account"].lower(), body["nonce"], body["signature"]
                )
            )

        async def invite(request: Request) -> Response:
            body = await _body(request, v=_is_version, nonce=_text(NONCE), signature=_text(_SIGNATURE))
            return JSONResponse(await connections.invite(body["nonce"], body["signature"]))

        page = settings.spa_origin
        return [
            page_route("/connections/challenge", challenge, ["POST"], page),
            page_route("/connections/session", session, ["POST"], page),
            page_route("/connections", listing, ["GET"], page),
            page_route("/connections/{id}", end, ["DELETE"], page),
            oauth_route(OPERATOR_CHALLENGE_PATH, answers(operator_challenge), methods=["POST"]),
            oauth_route(OPERATOR_PATH, answers(operate), methods=["POST"]),
            oauth_route(INVITATION_PATH, answers(invite), methods=["POST"]),
        ]

    return Subsystem(name="connections", routes=routes)
