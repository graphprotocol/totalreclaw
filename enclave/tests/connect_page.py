"""A stand-in for the connect page of the vault app, for tests and local runs.

It does what the page does after its checks: read the offer, encrypt the keys to
it, send them, and take the browser back to the service. The vaults come from
public BIP-39 test vectors.
"""

from __future__ import annotations

import hashlib
import json
from base64 import urlsafe_b64decode
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import totalreclaw_core
from totalreclaw.pair.crypto import (
    aead_encrypt_with_session_key,
    derive_aead_key_from_ecdh,
    generate_gateway_keypair,
)

PHRASE_A = " ".join(["abandon"] * 11 + ["about"])
PHRASE_B = "legal winner thank year wave sausage worth useful legal winner thank yellow"
PHRASE_C = " ".join(["zoo"] * 11 + ["wrong"])


def bundle_of(phrase: str, *, chain_id: int = 100) -> dict[str, Any]:
    owner = totalreclaw_core.derive_eoa_address(phrase)
    account = totalreclaw_core.smart_account_address(owner)
    bundle: dict[str, Any] = json.loads(
        totalreclaw_core.derive_bundle_from_mnemonic(phrase, chain_id, "spa-connect", account)
    )
    return bundle


def session_of(link: str) -> str:
    """The session id in ``<page>/connect#cs=…&host=…``."""
    return parse_qs(urlsplit(link).fragment)["cs"][0]


def check_offer(session_id: str, offer: dict[str, str], *, prefix: bytes | None) -> None:
    """The one check that makes sense without a real machine: the quote names this session's key.
    ``prefix`` is what stands before it in a stand-in quote, ``None`` for the quote of a fake machine."""

    def raw(name: str) -> bytes:
        return urlsafe_b64decode(offer[name] + "=")

    named = offer["assistant"]
    bound = hashlib.sha256(b"tr-connect-v2" + session_id.encode() + raw("eph_pub") + named.encode()).digest()
    quote, named_by_it = bytes.fromhex(offer["quote"]), bound + raw("nonce")
    assert named_by_it in quote if prefix is None else quote == prefix + named_by_it


def envelope(session_id: str, eph_pub: str, plaintext: bytes) -> dict[str, Any]:
    pair = generate_gateway_keypair()
    key = derive_aead_key_from_ecdh(sk_local_b64=pair.sk_b64, pk_remote_b64=eph_pub, sid=session_id)
    nonce, ciphertext = aead_encrypt_with_session_key(key.k_enc, session_id, plaintext)
    return {
        "v": 2,
        "client_pubkey": pair.pk_b64,
        "nonce": nonce,
        "ciphertext": ciphertext,
        "payload_type": "derived-bundle-v1",
    }


def send_keys(http: httpx.Client, link: str, bundle: dict[str, Any], *, prefix: bytes | None) -> str:
    """Returns the path that the browser opens next."""
    session_id = session_of(link)
    offer = http.get(f"/connect/{session_id}/attestation").raise_for_status().json()
    check_offer(session_id, offer, prefix=prefix)
    body = envelope(session_id, offer["eph_pub"], json.dumps(bundle).encode())
    done = http.post(f"/connect/{session_id}/complete", json=body).raise_for_status().json()
    assert len(urlsafe_b64decode(done["continue_token"] + "=")) == 32 and done["v"] == 1
    return f"/oauth/authorize/continue?cs={session_id}&ct={done['continue_token']}"
