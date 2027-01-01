from __future__ import annotations

import base64
import hashlib
import hmac

import pytest

from totalreclaw_enclave.oauth import binding
from totalreclaw_enclave.oauth.binding import (
    BROWSER_BINDING_COOKIE,
    CONTINUE_TOKEN_RE,
    browser_binding_cookie,
    browser_binding_from_headers,
    expired_browser_binding_cookie,
    new_browser_binding,
    new_continue_token,
    verify_continue,
)
from totalreclaw_enclave.oauth.credentials import (
    ACCESS_TOKEN_RE,
    AUTH_CODE_RE,
    REFRESH_TOKEN_RE,
    SESSION_ID_RE,
    hash_matches,
    new_access_token,
    new_authorization_code,
    new_grant_id,
    new_refresh_token,
    new_session_id,
    pkce_s256_challenge,
    pkce_s256_matches,
    refresh_grant_id,
    sha256_hex,
)

# RFC 7636 Appendix B test vector.
RFC7636_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
RFC7636_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"


def test_formats_and_entropy() -> None:
    for _ in range(50):
        assert ACCESS_TOKEN_RE.fullmatch(new_access_token())
        assert AUTH_CODE_RE.fullmatch(new_authorization_code())
        assert SESSION_ID_RE.fullmatch(new_session_id())
        family = new_grant_id()
        refresh = new_refresh_token(family)
        assert REFRESH_TOKEN_RE.fullmatch(refresh)
        assert refresh_grant_id(refresh) == family
    assert len({new_access_token() for _ in range(100)}) == 100


def test_refresh_grant_id_needs_a_well_formed_token() -> None:
    assert refresh_grant_id("trrt_short") is None
    assert refresh_grant_id(new_access_token()) is None
    with pytest.raises(ValueError):
        new_refresh_token("not-a-grant")


def test_hash_matches_is_sha256_hex_and_fails_closed() -> None:
    value = new_access_token()
    assert sha256_hex(value) == hashlib.sha256(value.encode()).hexdigest()
    assert hash_matches(value, sha256_hex(value))
    assert not hash_matches(value, sha256_hex(value + "x"))
    assert not hash_matches(None, sha256_hex(""))
    assert not hash_matches("", None)
    assert not hash_matches(None, None)


def test_pkce_s256_rfc7636_vector() -> None:
    assert pkce_s256_challenge(RFC7636_VERIFIER) == RFC7636_CHALLENGE
    assert pkce_s256_matches(RFC7636_VERIFIER, RFC7636_CHALLENGE)
    assert not pkce_s256_matches(RFC7636_VERIFIER, RFC7636_CHALLENGE[:-1] + "A")
    assert not pkce_s256_matches(RFC7636_VERIFIER + "x", RFC7636_CHALLENGE)


@pytest.mark.parametrize("verifier", ["a" * 42, "a" * 129, "a" * 42 + "!", "é" * 43])
def test_pkce_rejects_malformed_verifiers(verifier: str) -> None:
    assert not pkce_s256_matches(verifier, RFC7636_CHALLENGE)


# --- browser binding and continue token (ENC-12 consumes these) -------------------------------


def test_new_binding_and_continue_token_shapes() -> None:
    cookie, cookie_hash = new_browser_binding()
    assert len(cookie) == 22 and len(base64.urlsafe_b64decode(cookie + "==")) == 16
    assert cookie_hash == sha256_hex(cookie)
    token, token_hash = new_continue_token()
    assert CONTINUE_TOKEN_RE.fullmatch(token)
    assert len(base64.urlsafe_b64decode(token + "=")) == 32
    assert token_hash == sha256_hex(token)


def test_continue_token_pattern_accepts_only_canonical_32_byte_encodings() -> None:
    canonical = base64.urlsafe_b64encode(bytes(range(1, 33))).rstrip(b"=").decode()
    assert CONTINUE_TOKEN_RE.fullmatch(canonical)
    assert not CONTINUE_TOKEN_RE.fullmatch(canonical[:-1] + "B")  # non-zero padding bits
    assert not CONTINUE_TOKEN_RE.fullmatch(canonical + "=")
    assert not CONTINUE_TOKEN_RE.fullmatch(canonical[:-1])


def test_cookie_attributes_match_spec_4_1() -> None:
    cookie, _ = new_browser_binding()
    header = browser_binding_cookie(cookie, max_age=600)
    assert header == f"__Host-tr-connect={cookie}; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax"
    assert "Domain" not in header  # the __Host- prefix forbids it
    assert expired_browser_binding_cookie().startswith("__Host-tr-connect=; Max-Age=0; Path=/; Secure")
    with pytest.raises(ValueError):
        browser_binding_cookie("x; Domain=evil", max_age=600)


def test_binding_cookie_is_read_only_when_present_exactly_once() -> None:
    cookie, _ = new_browser_binding()
    other, _ = new_browser_binding()
    ok = [(b"cookie", f"theme=dark; {BROWSER_BINDING_COOKIE}={cookie}".encode())]
    assert browser_binding_from_headers(ok) == cookie
    assert (
        browser_binding_from_headers(
            [(b"cookie", b"theme=dark"), (b"Cookie", f"{BROWSER_BINDING_COOKIE}={cookie}".encode())]
        )
        == cookie
    )
    twice = [(b"cookie", f"{BROWSER_BINDING_COOKIE}={cookie}; {BROWSER_BINDING_COOKIE}={other}".encode())]
    assert browser_binding_from_headers(twice) is None
    split = [
        (b"cookie", f"{BROWSER_BINDING_COOKIE}={cookie}".encode()),
        (b"cookie", f"{BROWSER_BINDING_COOKIE}={other}".encode()),
    ]
    assert browser_binding_from_headers(split) is None
    assert browser_binding_from_headers([(b"cookie", f"{BROWSER_BINDING_COOKIE}=short".encode())]) is None
    assert browser_binding_from_headers([(b"cookie", f"tr-connect={cookie}".encode())]) is None
    assert browser_binding_from_headers([]) is None


def test_verify_continue_needs_both_proofs() -> None:
    cookie, cookie_hash = new_browser_binding()
    token, token_hash = new_continue_token()
    stored = {"binding_hash": cookie_hash, "continue_token_hash": token_hash}
    assert verify_continue(cookie_value=cookie, continue_token=token, **stored)
    assert not verify_continue(cookie_value=None, continue_token=token, **stored)  # the victim: token only
    assert not verify_continue(
        cookie_value=cookie, continue_token=None, **stored
    )  # the attacker: cookie only
    assert not verify_continue(cookie_value=cookie, continue_token=new_continue_token()[0], **stored)
    assert not verify_continue(
        cookie_value=cookie, continue_token=token, binding_hash=cookie_hash, continue_token_hash=None
    )


def test_verify_continue_always_runs_both_constant_time_comparisons(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[int] = []
    real = hmac.compare_digest

    def spy(a: bytes, b: bytes) -> bool:
        calls.append(1)
        return real(a, b)

    monkeypatch.setattr("totalreclaw_enclave.oauth.credentials.hmac.compare_digest", spy)
    _, cookie_hash = new_browser_binding()
    token, token_hash = new_continue_token()
    for cookie_value in (None, "wrong"):
        calls.clear()
        verify_continue(
            cookie_value=cookie_value,
            binding_hash=cookie_hash,
            continue_token=token,
            continue_token_hash=token_hash,
        )
        assert len(calls) == 2
    assert binding.BROWSER_BINDING_COOKIE == "__Host-tr-connect"
