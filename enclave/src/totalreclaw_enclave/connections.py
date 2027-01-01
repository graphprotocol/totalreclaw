"""The connections of a vault: the owner sees and ends them, the operator can stop a vault.

Contract: ``docs/specs/totalreclaw/hosted-connect.md``, "Connected assistants"
and "The operator".

The owner signs a nonce of this server with the owner key and gets a token of five
minutes that lists the connections of that vault and ends them. It opens nothing
else. The operator signs each order on its own, with the key of
``ENCLAVE_OPERATOR_ADDRESS``, and gets no keys and no memories by it. The orders
are: stop a vault, lift the stop, and make an invitation code.

Nothing is stored for a nonce or a token: each carries a code that only this
process can make, so a flood of requests fills nothing and a restart voids all.
Once a nonce was used for a vault, every older one is void for it.
"""

from __future__ import annotations

import hashlib
import hmac
import itertools
import json
import re
import secrets
import sqlite3
from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, Any, Final
from urllib.parse import urlsplit

import totalreclaw_core
from eth_account import Account
from eth_account.messages import encode_defunct
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import BaseRoute

from totalreclaw_enclave import invitations
from totalreclaw_enclave.connect import Refused, answers, page_route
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
OPERATOR_ACTIONS: Final = frozenset({"stop", "resume"})
INVITATION_PATH: Final = "/operator/invitation"
INVITATION_CHALLENGE_PATH: Final = "/operator/invitation/challenge"
MAX_BODY_BYTES: Final = 2 * 1024
_ACCOUNT: Final = re.compile(r"0x[0-9a-fA-F]{40}")
_SIGNATURE: Final = re.compile(r"0x[0-9a-fA-F]{130}")
_NONCE: Final = re.compile(r"[A-Za-z0-9_-]{62}")  # 46 bytes
_NONCE_HEX: Final = re.compile(r"0x[0-9a-f]{92}")
_TOKEN: Final = re.compile(r"Bearer ([A-Za-z0-9_-]{62})", re.IGNORECASE)
_TOKEN_CODE_BYTES: Final = 20


def signer_of(server: str, owner: str, nonce: str, signature: str) -> str | None:
    """Who signed the four lines of the contract (EIP-191), or ``None``."""
    text = f"totalreclaw-connections-v1\nserver: {server}\nowner: {owner}\nnonce: {nonce}"
    try:
        return str(Account.recover_message(encode_defunct(text=text), signature=signature)).lower()
    except Exception:  # the library has no common error for a signature that fits no key
        return None


def invitation_order(server: str, nonce: str) -> str:
    """The lines the operator signs (EIP-191) for one invitation code."""
    return f"totalreclaw-invitation-v1\nserver: {server}\nnonce: {nonce}"


class Connections:
    def __init__(self, settings: Settings, deps: Deps) -> None:
        self._deps = deps
        self._rows = SignedRows(deps.require_sealer(), deps.audit)
        self._host = urlsplit(settings.public_url).netloc
        self._chain_id = settings.chain_id
        self._operator = settings.operator_address
        self._max_age_s = settings.grant_max_age_days * 86400
        self._key = secrets.token_bytes(32)
        self._numbers = itertools.count(1)
        # (for what, vault) -> (number of the newest nonce used, when this can be forgotten)
        self._used: dict[tuple[str, str], tuple[int, int]] = {}

    def _code(self, *parts: str | int) -> bytes:
        return hmac.new(self._key, "|".join(map(str, parts)).encode("ascii"), hashlib.sha256).digest()

    def _new_nonce(self, purpose: str) -> tuple[bytes, int]:
        number, expiry = next(self._numbers), self._deps.clock.now() + CHALLENGE_TTL_S
        made = number.to_bytes(8, "big") + expiry.to_bytes(6, "big")
        return made + self._code("nonce", purpose, number, expiry), expiry

    def _number_of(self, purpose: str, nonce: bytes) -> tuple[int, int] | None:
        """Number and end of a nonce that this process made for this, and that has not run out."""
        number, expiry = int.from_bytes(nonce[:8], "big"), int.from_bytes(nonce[8:14], "big")
        genuine = hmac.compare_digest(nonce[14:], self._code("nonce", purpose, number, expiry))
        return (number, expiry) if genuine and expiry > self._deps.clock.now() else None

    def _take(self, use: str, account: str, number: int) -> bool:
        """Note the nonce as used. ``False`` if it, or a newer one, was used before."""
        now = self._deps.clock.now()
        if number <= self._used.get((use, account), (0, 0))[0]:
            return False
        self._used = {name: entry for name, entry in self._used.items() if entry[1] > now}
        self._used[use, account] = (number, now + CHALLENGE_TTL_S)
        return True

    # -- the owner ---------------------------------------------------------------------------

    def challenge(self) -> dict[str, Any]:
        return {"v": 1, "nonce": _b64url(self._new_nonce("owner")[0])}

    async def session(self, owner: str, nonce: str, signature: str) -> dict[str, Any]:
        """Raises ``Refused`` (401) unless the key of ``owner`` signed a fresh nonce for this server."""
        known = self._number_of("owner", _from_b64url(nonce))
        if known is None or signer_of(self._host, owner, nonce, signature) != owner:
            raise Refused(401, "not_signed_by_the_owner")
        account = str(totalreclaw_core.smart_account_address(owner)).lower()
        found = await self._deps.db.fetchone("SELECT 1 FROM vaults WHERE vault_id = ?", (account,))
        # Anybody can sign for a vault that is not here; that is not noted, and its token shows nothing.
        if found is not None and not self._take("owner", account, known[0]):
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
            return {
                "connections": [
                    {
                        "id": grant["grant_id"],
                        "assistant": _assistant_of(conn, grant["client_id"]),
                        "connected_at": grant["started_at"],
                        "last_used_at": grant["refreshed_at"],
                    }
                    for grant in sorted(live, key=lambda row: row["started_at"], reverse=True)
                ]
            }

        return await self._deps.db.run(tx)

    async def end(self, account: str, grant_id: str) -> None:
        """End one connection; with the last one the keys go. Raises ``Refused`` (404) if it is gone."""

        def tx(conn: sqlite3.Connection) -> bool:
            now = self._deps.clock.now()
            live = live_grants(conn, self._rows, account, now, self._max_age_s)
            grant = next((one for one in live if one["grant_id"] == grant_id), None)
            if grant is None:
                return False
            self._rows.update(conn, GRANTS, grant, ended_at=now)
            self._deps.audit.write(conn, "oauth.grant.ended", vault_id=account, details={"reason": "owner"})
            if len(live) == 1:
                remove_vault(conn, self._rows, account)
            return True

        if not await self._deps.db.run(tx):
            raise Refused(404, "no_connection")

    # -- the operator ------------------------------------------------------------------------

    def _order(self, account: str, nonce: str, expiry: int) -> dict[str, Any]:
        """A sign-in challenge of the client library with this server as its domain."""
        return {
            "domain": self._host,
            "chainId": self._chain_id,
            "smartAccount": account,
            "nonce": nonce,
            "expiry": expiry,
        }

    def operator_challenge(self, action: str, account: str) -> dict[str, Any]:
        """The same answer whether the vault is known here or not."""
        nonce, expiry = self._new_nonce(f"{action}|{account}")
        return self._order(account, "0x" + nonce.hex(), expiry)

    async def operate(
        self, action: str, account: str, nonce: str, expiry: int, signature: str
    ) -> dict[str, Any]:
        known = self._number_of(f"{action}|{account}", bytes.fromhex(nonce[2:]))
        if known is None or known[1] != expiry:
            raise Refused(403, "ask_again")
        order = json.dumps(self._order(account, nonce, expiry))
        try:
            signer = totalreclaw_core.recover_login_signer(order, bytes.fromhex(signature[2:])).lower()
        except ValueError:
            signer = None
        if signer is None or signer != self._operator:
            raise Refused(403, "not_signed_by_the_operator")
        if not self._take("operator", account, known[0]):
            raise Refused(403, "ask_again")
        return await self._deps.db.run(
            lambda conn: self._stop(conn, account) if action == "stop" else self._resume(conn, account)
        )

    def invitation_challenge(self) -> dict[str, Any]:
        return {"nonce": _b64url(self._new_nonce("invitation")[0])}

    async def invite(self, nonce: str, signature: str) -> dict[str, Any]:
        """One new invitation code. Raises ``Refused``."""
        known = self._number_of("invitation", _from_b64url(nonce))
        if known is None:
            raise Refused(403, "ask_again")
        text = encode_defunct(text=invitation_order(self._host, nonce))
        try:
            signer = str(Account.recover_message(text, signature=signature)).lower()
        except Exception:  # the library has no common error for a signature that fits no key
            signer = None
        if signer is None or signer != self._operator:
            raise Refused(403, "not_signed_by_the_operator")
        if not self._take("invitation", "", known[0]):
            raise Refused(403, "ask_again")

        def tx(conn: sqlite3.Connection) -> dict[str, Any]:
            code, expires_at = invitations.make(conn, self._rows, self._deps.clock.now())
            self._deps.audit.write(conn, "vault.invitation.made")
            return {"code": code, "expires_at": expires_at}

        return await self._deps.db.run(tx)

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

    def _resume(self, conn: sqlite3.Connection, account: str) -> dict[str, Any]:
        """Also for a row that this server did not write: it could have been a stop."""
        stored = conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (account,)).fetchone()
        row = self._rows.read_one(conn, "vaults", account)
        if stored is not None and (row is None or row["stopped_at"] is not None):
            conn.execute("DELETE FROM vaults WHERE vault_id = ?", (account,))
            self._deps.audit.write(conn, "vault.resumed", vault_id=account)
        return {"stopped": False}


def _b64url(raw: bytes) -> str:
    return urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _from_b64url(text: str) -> bytes:
    return urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _assistant_of(conn: sqlite3.Connection, client_id: str) -> str | None:
    row = conn.execute("SELECT redirect_uris FROM oauth_clients WHERE client_id = ?", (client_id,)).fetchone()
    return assistant_of(json.loads(row["redirect_uris"])) if row is not None else None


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


def _is_time(value: Any) -> bool:
    return type(value) is int and 0 < value < 2**48


def _is_version(value: Any) -> bool:
    return type(value) is int and value == 1


def connections_subsystem() -> Subsystem:
    def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
        connections = Connections(settings, deps)

        async def challenge(request: Request) -> Response:
            await _body(request)
            return JSONResponse(connections.challenge())

        async def session(request: Request) -> Response:
            body = await _body(
                request,
                v=_is_version,
                owner=_text(_ACCOUNT),
                nonce=_text(_NONCE),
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
            body = await _body(request, action=_is_action, account=_text(_ACCOUNT))
            return JSONResponse(connections.operator_challenge(body["action"], body["account"].lower()))

        async def operate(request: Request) -> Response:
            body = await _body(
                request,
                action=_is_action,
                account=_text(_ACCOUNT),
                nonce=_text(_NONCE_HEX),
                expiry=_is_time,
                signature=_text(_SIGNATURE),
            )
            return JSONResponse(await connections.operate(**body | {"account": body["account"].lower()}))

        async def invitation_challenge(request: Request) -> Response:
            await _body(request)
            return JSONResponse(connections.invitation_challenge())

        async def invite(request: Request) -> Response:
            body = await _body(request, nonce=_text(_NONCE), signature=_text(_SIGNATURE))
            return JSONResponse(await connections.invite(**body))

        page = settings.spa_origin
        return [
            page_route("/connections/challenge", challenge, ["POST"], page),
            page_route("/connections/session", session, ["POST"], page),
            page_route("/connections", listing, ["GET"], page),
            page_route("/connections/{id}", end, ["DELETE"], page),
            oauth_route(OPERATOR_CHALLENGE_PATH, answers(operator_challenge), methods=["POST"]),
            oauth_route(OPERATOR_PATH, answers(operate), methods=["POST"]),
            oauth_route(INVITATION_CHALLENGE_PATH, answers(invitation_challenge), methods=["POST"]),
            oauth_route(INVITATION_PATH, answers(invite), methods=["POST"]),
        ]

    return Subsystem(name="connections", routes=routes)
