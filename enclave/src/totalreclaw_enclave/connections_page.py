"""What Settings in the vault app calls: the proof of the machine, and the owner's sealed requests.

Contract: ``docs/specs/totalreclaw/hosted-connect.md``, "Connected assistants".

The vault app first checks a quote over a key that this process made, and over a
nonce of the app. It sends the signature and the token only sealed to that key,
and believes only a sealed reply. Nobody is signed in on these routes: the front
door limits them by address, as it does the connect page's.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any, Final

from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import BaseRoute
from totalreclaw.pair.crypto import (
    decrypt_pairing_payload,
    encrypt_pairing_payload,
    generate_gateway_keypair,
)

from totalreclaw_enclave.connect import (
    Proofs,
    Refused,
    machine_collateral,
    machine_proof,
    page_route,
)
from totalreclaw_enclave.connections import (
    _ACCOUNT,
    _SIGNATURE,
    NONCE,
    Connections,
    _body,
    _fields,
    _from_b64url,
    _is_version,
    _text,
)
from totalreclaw_enclave.oauth.http import loads_json_strict
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.attestation import Attestor
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings

SETTINGS_PROOF_DOMAIN: Final = b"tr-settings-v1"
# What is sealed to the key of the proof, and the reply to it, each with its own key.
REQUEST_SID: Final = "totalreclaw-settings-request-v1"
REPLY_SID: Final = "totalreclaw-settings-reply-v1"
_PROOF_NONCE: Final = re.compile(r"[A-Za-z0-9_-]{43}")  # 32 bytes
_CLIENT_KEY: Final = re.compile(r"[A-Za-z0-9_-]{43}")
_GCM_NONCE: Final = re.compile(r"[A-Za-z0-9_-]{16}")
_CIPHERTEXT: Final = re.compile(r"[A-Za-z0-9_-]{22,2000}")
_GRANT_ID: Final = re.compile(r"[A-Za-z0-9_-]{1,64}")
_ANY_TEXT: Final = re.compile(r".{0,200}", re.DOTALL)
logger = logging.getLogger(__name__)


def settings_report_data(eph_pub: bytes, nonce: bytes) -> bytes:
    return hashlib.sha256(SETTINGS_PROOF_DOMAIN + eph_pub).digest() + nonce


async def _asked(connections: Connections, raw: bytes) -> tuple[int, dict[str, Any]]:
    """What one opened message asks for. Raises ``Refused``."""
    try:
        body: Any = loads_json_strict(raw)
    except (ValueError, RecursionError):
        body = None
    action = body.get("action") if isinstance(body, dict) else None
    every = {"v": _is_version, "action": lambda value: value == action}
    token = _text(_ANY_TEXT)
    if action == "session":
        given = _fields(
            raw,
            every | {"owner": _text(_ACCOUNT), "nonce": _text(NONCE), "signature": _text(_SIGNATURE)},
        )
        answer = await connections.session(given["owner"].lower(), given["nonce"], given["signature"])
        return 200, {"token": answer["token"], "expires_in": answer["expires_in"]}
    if action == "list":
        given = _fields(raw, every | {"token": token})
        return 200, await connections.list(connections.account_of(given["token"]))
    if action == "end":
        given = _fields(raw, every | {"token": token, "id": _text(_GRANT_ID)})
        await connections.end(connections.account_of(given["token"]), given["id"])
        return 204, {}
    raise Refused(400, "not_readable")


def connections_page_subsystem(attestor: Attestor) -> Subsystem:
    def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
        connections = Connections(settings, deps)
        # Its own: as many quotes at once and waiting as for the connect page, and no place of that page.
        proofs = Proofs(deps.clock)
        # Made here and never stored: a restart makes a new one.
        pair = generate_gateway_keypair()
        eph_pub = _from_b64url(pair.pk_b64)

        async def challenge(request: Request) -> Response:
            await _body(request)
            return JSONResponse(connections.challenge("owner"))

        async def proof(request: Request) -> Response:
            nonce = request.query_params.get("nonce", "")
            if _PROOF_NONCE.fullmatch(nonce) is None:
                raise Refused(400, "not_readable")
            data = settings_report_data(eph_pub, _from_b64url(nonce))
            measured = await machine_proof(proofs, attestor, settings, data)
            return JSONResponse({**measured, "eph_pub": pair.pk_b64, "nonce": nonce})

        async def collateral(request: Request) -> Response:
            return JSONResponse(await machine_collateral(proofs, attestor))

        async def sealed(request: Request) -> Response:
            envelope = await _body(
                request,
                client_pubkey=_text(_CLIENT_KEY),
                nonce=_text(_GCM_NONCE),
                ciphertext=_text(_CIPHERTEXT),
            )
            try:
                raw = decrypt_pairing_payload(
                    pair.sk_b64,
                    envelope["client_pubkey"],
                    REQUEST_SID,
                    envelope["nonce"],
                    envelope["ciphertext"],
                )
            except Exception:
                raise Refused(409, "proof_again") from None
            # A refusal is sealed too, so that nobody in between can say what happened.
            try:
                status, answer = await _asked(connections, raw)
            except Refused as exc:
                logger.info("connect.refused", extra={"reason": exc.reason})
                status, answer = exc.status, {"error": exc.reason}
            reply = json.dumps({"status": status, **answer}).encode()
            nonce, ciphertext = encrypt_pairing_payload(
                pair.sk_b64, envelope["client_pubkey"], REPLY_SID, reply
            )
            return JSONResponse({"nonce": nonce, "ciphertext": ciphertext})

        page = settings.spa_origin
        return [
            page_route("/connections/challenge", challenge, ["POST"], page),
            page_route("/connections/proof", proof, ["GET"], page),
            page_route("/connections/collateral", collateral, ["GET"], page),
            page_route("/connections/sealed", sealed, ["POST"], page),
        ]

    return Subsystem(name="connections-page", routes=routes)
