"""Credentials, their stored form, and PKCE (RFC 7636).

Every value is unpadded base64url:

========================  ======================================  =======
value                     form                                    random
========================  ======================================  =======
access token              ``trat_`` + 43 chars                    256 bit
refresh token             ``trrt_`` + grant id (22) + 43 chars    256 bit
authorization code        ``trac_`` + 43 chars                    256 bit
connect session id        22 chars (the ``cs`` capability)        128 bit
grant id                  22 chars                                128 bit
========================  ======================================  =======

The first tokens of a connection come from ``secrets``. Each later pair is
calculated from the refresh token that was presented, with a key of the enclave
root (``next_tokens``). So a host that repeats a refresh gets the same pair
again, and the server never has to keep a token.

The database stores only ``sha256_hex`` of a token or code. An unkeyed hash is
enough: every value carries at least 128 random bits.

A refresh token contains its grant id, so presenting ANY refresh token of a
connection, also one whose row is gone, names the connection that must end.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Sealer

ACCESS_TOKEN_PREFIX: Final = "trat_"
REFRESH_TOKEN_PREFIX: Final = "trrt_"
AUTH_CODE_PREFIX: Final = "trac_"

ACCESS_TOKEN_RE: Final = re.compile(r"trat_[A-Za-z0-9_-]{43}")
REFRESH_TOKEN_RE: Final = re.compile(r"trrt_([A-Za-z0-9_-]{22})[A-Za-z0-9_-]{43}")
AUTH_CODE_RE: Final = re.compile(r"trac_[A-Za-z0-9_-]{43}")
SESSION_ID_RE: Final = re.compile(r"[A-Za-z0-9_-]{22}")
GRANT_ID_RE: Final = re.compile(r"[A-Za-z0-9_-]{22}")
# RFC 7636 §4.2: an S256 challenge is BASE64URL(SHA256(verifier)) = 43 characters.
CODE_CHALLENGE_RE: Final = re.compile(r"[A-Za-z0-9_-]{43}")
# RFC 7636 §4.1: 43-128 unreserved characters.
CODE_VERIFIER_RE: Final = re.compile(r"[A-Za-z0-9._~-]{43,128}")


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def hash_matches(value: str | None, stored_hash: str | None) -> bool:
    """Constant-time ``sha256_hex(value) == stored_hash``; ``False`` if either is missing."""
    presented = sha256_hex(value if value is not None else "").encode("ascii")
    expected = (stored_hash or "").encode("ascii", "replace")
    equal = hmac.compare_digest(presented, expected)
    return equal and value is not None and stored_hash is not None


def new_access_token() -> str:
    return ACCESS_TOKEN_PREFIX + secrets.token_urlsafe(32)


def new_grant_id() -> str:
    return secrets.token_urlsafe(16)


def new_refresh_token(grant_id: str) -> str:
    if not GRANT_ID_RE.fullmatch(grant_id):
        raise ValueError("grant id must be 22 base64url characters")
    return REFRESH_TOKEN_PREFIX + grant_id + secrets.token_urlsafe(32)


def next_tokens(sealer: Sealer, refresh_token: str, grant_id: str) -> tuple[str, str]:
    """The access and refresh token that follow ``refresh_token``. Only the root can calculate them."""

    def calculated(kind: bytes) -> str:
        mac = sealer.token_mac(kind + b"\x00" + refresh_token.encode("ascii"))
        return base64.urlsafe_b64encode(mac).rstrip(b"=").decode("ascii")

    return (
        ACCESS_TOKEN_PREFIX + calculated(b"access"),
        REFRESH_TOKEN_PREFIX + grant_id + calculated(b"refresh"),
    )


def refresh_grant_id(token: str) -> str | None:
    """The grant id embedded in a well-formed refresh token, else ``None``."""
    match = REFRESH_TOKEN_RE.fullmatch(token)
    return match.group(1) if match else None


def new_authorization_code() -> str:
    return AUTH_CODE_PREFIX + secrets.token_urlsafe(32)


def new_session_id() -> str:
    return secrets.token_urlsafe(16)


def pkce_s256_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def pkce_s256_matches(verifier: str, challenge: str) -> bool:
    """RFC 7636 §4.6 with S256, compared in constant time."""
    if not CODE_VERIFIER_RE.fullmatch(verifier):
        return False
    return hmac.compare_digest(
        pkce_s256_challenge(verifier).encode("ascii"), challenge.encode("ascii", "replace")
    )
