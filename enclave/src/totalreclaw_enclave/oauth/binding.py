"""The connect-link forwarding defence (spec §4.1 ``/oauth/authorize/continue``, §8).

An attacker can start ``/oauth/authorize`` from their own host account and
send a victim the ``#cs=`` link; the victim would then pass attestation and
provision their vault into the attacker's authorization. The defence needs two
proofs at ``/oauth/authorize/continue``:

* the **browser-binding cookie** ``__Host-tr-connect`` (128-bit random;
  ``HttpOnly; Secure; SameSite=Lax; Path=/``), set by ``/oauth/authorize`` in
  the browser that started the flow. ``connect_sessions.browser_binding_hash``
  stores its SHA-256.
* the one-time **continue token** (32 random bytes, unpadded base64url),
  returned once by ENC-12's ``/connect/{id}/complete`` to the browser that
  completed the flow. ``connect_sessions.continue_token_hash`` stores its
  SHA-256.

A forwarded link fails because the attacker holds only the cookie and the
victim only the token. ``verify_continue`` evaluates BOTH constant-time
comparisons every time, so its timing does not reveal which proof failed.

Who calls what:

* ENC-5 ``/oauth/authorize``: ``new_browser_binding`` + ``browser_binding_cookie``.
* ENC-12 ``/connect/{id}/complete``: ``new_continue_token`` (store the hash,
  return the token once).
* ENC-12 ``/oauth/authorize/continue``: ``browser_binding_from_headers`` (the
  ASGI ``scope["headers"]``) and ``sessions.redeem_continue``, which calls
  ``verify_continue`` and issues the authorization code; on success it may
  send ``expired_browser_binding_cookie()``.
"""

from __future__ import annotations

import re
import secrets
from collections.abc import Iterable
from typing import Final

from totalreclaw_enclave.oauth.credentials import hash_matches, sha256_hex

BROWSER_BINDING_COOKIE: Final = "__Host-tr-connect"
BROWSER_BINDING_RE: Final = re.compile(r"[A-Za-z0-9_-]{22}")
# DEP-1a parseContinueToken: canonical unpadded base64url of exactly 32 bytes.
CONTINUE_TOKEN_RE: Final = re.compile(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]")


def new_browser_binding() -> tuple[str, str]:
    """``(cookie value, SHA-256 hex)``: 128 random bits."""
    value = secrets.token_urlsafe(16)
    return value, sha256_hex(value)


def new_continue_token() -> tuple[str, str]:
    """``(token, SHA-256 hex)``: 32 random bytes, unpadded base64url (43 characters)."""
    token = secrets.token_urlsafe(32)
    return token, sha256_hex(token)


def browser_binding_cookie(value: str, *, max_age: int) -> str:
    """The ``Set-Cookie`` value for ``/oauth/authorize``."""
    if not BROWSER_BINDING_RE.fullmatch(value):
        raise ValueError("browser-binding value must be 22 base64url characters")
    return f"{BROWSER_BINDING_COOKIE}={value}; Max-Age={max_age}; Path=/; Secure; HttpOnly; SameSite=Lax"


def expired_browser_binding_cookie() -> str:
    """A ``Set-Cookie`` value that deletes the binding cookie."""
    return f"{BROWSER_BINDING_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax"


def browser_binding_from_headers(headers: Iterable[tuple[bytes, bytes]]) -> str | None:
    """The binding cookie from raw ASGI headers, if it occurs exactly once and is well-formed."""
    found: list[str] = []
    for name, raw in headers:
        if name.lower() != b"cookie":
            continue
        for part in raw.decode("latin-1").split(";"):
            key, sep, value = part.strip().partition("=")
            if sep and key.strip() == BROWSER_BINDING_COOKIE:
                found.append(value.strip())
    if len(found) != 1 or not BROWSER_BINDING_RE.fullmatch(found[0]):
        return None
    return found[0]


def verify_continue(
    *,
    cookie_value: str | None,
    binding_hash: str | None,
    continue_token: str | None,
    continue_token_hash: str | None,
) -> bool:
    """Both proofs match their stored hashes. Both comparisons always run."""
    cookie_ok = hash_matches(cookie_value, binding_hash)
    token_ok = hash_matches(continue_token, continue_token_hash)
    return cookie_ok and token_ok
