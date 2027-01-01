"""Sign-in to the managed relay: the one source of the ``Authorization`` header.

The client signs a challenge of the relay with its owner key and gets a session
token. The token is kept in memory only: never in a file, a log, an error text
or a status answer. A relay without sign-in (``404`` on the challenge), a relay
address that is not the one the relay signs for, and a core without the signer
all mean the recovery-key header, as before.

One :class:`RelayLogin` belongs to one ``RelayClient``, so to one account. It is
used from several threads and event loops: state is under a ``threading.Lock``,
and calls that find no token wait for one shared sign-in.
"""
from __future__ import annotations

import asyncio
import contextlib
import atexit
import concurrent.futures
import json
import logging
import random
import re
import threading
import time
from typing import Any, Awaitable, Callable, Optional, Union
from urllib.parse import urlsplit

import httpx
import totalreclaw_core

from .unreachable import REQUEST_TIMEOUT_S, MemoryServiceSilent, ask, in_tool_call

logger = logging.getLogger(__name__)

#: A 401 with one of these, or with no ``error_code``, ends the session.
SESSION_ENDED = ("token_expired", "token_revoked", "token_unknown")

#: A relay without sign-in is asked again after this long.
FALLBACK_RETRY_S = 3600.0
#: Longest pause between two failed sign-ins.
BACKOFF_CAP_S = 60.0
#: A token is renewed at this share of its life (plus or minus 5%).
REFRESH_AT = 0.9
#: The longest wait for the sign-in of another call, outside a tool call.
WAIT_OUTSIDE_CALL_S = 60.0
#: A shared sign-in older than this is taken to be lost (its loop is gone).
FLIGHT_LOST_S = 90.0
#: How long signing out may take.
LOGOUT_TIMEOUT_S = 1.0

# The sessions this process opened and has not closed: token -> relay URL.
_open: dict[str, str] = {}
_at_exit = False
_open_lock = threading.Lock()

_OTHER_RELAY = "domain is not the host of the configured relay"
_BAD_RELAY_URL = "the relay URL must be"


class SignInFailed(httpx.HTTPStatusError):
    """The relay refused a sign-in or a session, or its answer cannot be used.

    A ``HTTPStatusError``, so a 5xx counts as an unreachable service and a 429
    is waited for like any other. The text holds no token, key or signature."""

    def __init__(self, resp: httpx.Response, code: Optional[str], relay_url: str):
        self.error_code = code
        host = urlsplit(relay_url).netloc
        hint = ""
        if code in ("bad_signature", "smart_account_mismatch"):
            hint = (f" The key of this computer, the relay address ({host}) or this "
                    "version of TotalReclaw does not fit.")
            expected = _body(resp).get("expected")
            if isinstance(expected, str) and re.fullmatch("0x[0-9a-fA-F]{40}", expected):
                hint += f" The relay expects the account {expected}."
        elif code == "token_wrong_env":
            hint = f" The session is for another environment than the relay at {host}."
        # Read by a model: of the service's words only a code of this form.
        if code is not None and not re.fullmatch("[a-z0-9_]{1,64}", code):
            code = None
        super().__init__(
            f"TotalReclaw sign-in failed (HTTP {resp.status_code}"
            f"{' ' + code if code else ''}).{hint}",
            request=resp.request,
            response=resp,
        )


def _body(resp: Any) -> dict:
    try:
        body = resp.json()
    except Exception:  # noqa: BLE001 - a proxy page, or no body
        return {}
    return body if isinstance(body, dict) else {}


def error_code(resp: Any) -> Optional[str]:
    code = _body(resp).get("error_code")
    return code if isinstance(code, str) else None


class SignInClosed(RuntimeError):
    """The client that held this sign-in is closed."""


def can_sign() -> bool:
    """False with a core from before sign-in."""
    return callable(getattr(totalreclaw_core, "sign_login", None))


class RelayLogin:
    def __init__(
        self,
        relay_url: str,
        recovery_key_hex: Optional[str] = None,
        signing_key: Optional[bytes] = None,
        smart_account: Optional[str] = None,
        headers: Optional[Callable[[], dict]] = None,
        http: Optional[Callable[[], Awaitable[httpx.AsyncClient]]] = None,
        strict: bool = False,
    ):
        #: Never the recovery key: no sign-in is an error.
        self._strict = strict
        self._closed = False
        #: The token of this login that is in ``_open``.
        self._held: Optional[str] = None
        self.relay_url = relay_url.rstrip("/")
        self.recovery_key_hex = recovery_key_hex
        self._signing_key = signing_key
        self._smart_account = smart_account
        self._headers = headers or (lambda: {})
        self._http = http
        self._clock: Callable[[], float] = time.monotonic
        self._lock = threading.Lock()
        self._token: Optional[str] = None
        self._said_old_core = False
        self._refresh_at = 0.0
        self._expires_at = 0.0
        self._fallback_until = 0.0
        self._failure: Optional[Exception] = None
        self._failures = 0
        self._retry_at = 0.0
        # The sign-in under way: (future, start time).
        self._flight: Optional[tuple] = None

    @property
    def closed(self) -> bool:
        return self._closed

    def __repr__(self) -> str:
        return f"<RelayLogin {self.kind}>"

    @property
    def kind(self) -> str:
        """``session``, ``recovery key``, or ``not signed in yet``."""
        if not self._able():
            return "recovery key"
        with self._lock:
            if self._token:
                return "session"
            if self._clock() < self._fallback_until:
                return "recovery key"
        return "not signed in yet"

    def _able(self) -> bool:
        return bool(self._signing_key and self._smart_account) and can_sign()

    def _recovery_header(self) -> Optional[str]:
        return f"Bearer {self.recovery_key_hex}" if self.recovery_key_hex else None

    async def header(self) -> Optional[str]:
        """The value of ``Authorization``, signing in first when needed."""
        token = await self._current_token()
        return f"Bearer {token}" if token else self._recovery_header()

    async def signed_in(self) -> bool:
        """Sign in if this relay has sign-in. ``False``: the recovery key is used."""
        return await self._current_token() is not None

    def invalidate(self, token: str) -> None:
        """The relay no longer takes *token*. A newer one is kept."""
        with self._lock:
            if self._token == token:
                self._token = None
        with _open_lock:
            _open.pop(token, None)

    async def close(self) -> None:
        """Sign out. This login does not sign in again. A sign-in under way is
        waited for, and signs its token out."""
        with self._lock:
            self._closed = True
            self._token = None
            flight = self._flight
        if flight is not None and not flight[0].done():
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(
                    asyncio.shield(asyncio.wrap_future(flight[0])), REQUEST_TIMEOUT_S)
        # Taken only now: a cancelled close() can be repeated.
        with self._lock:
            held, self._held = self._held, None
        if held:
            with _open_lock:
                _open.pop(held, None)
            await asyncio.to_thread(_log_out, held, self.relay_url, LOGOUT_TIMEOUT_S)

    async def send(
        self,
        request: Callable[[dict], Awaitable[httpx.Response]],
        headers: dict,
        sending: Optional[Callable[[bool], Any]] = None,
    ) -> httpx.Response:
        """``request(headers)`` with the ``Authorization`` header.

        A 401 that ends the session gets one new sign-in and one repeat: the
        relay gives it before it does anything, so a write is safe to repeat.
        A sign-in that fails then is raised with ``refused_before_send``.
        ``sending(False)`` says that the relay turned the request away, and
        ``sending(True)`` that it goes out again."""
        fell_back_earlier = self._clock() < self._fallback_until
        token = await self._current_token()
        value = f"Bearer {token}" if token else self._recovery_header()
        resp = await request({**headers, "Authorization": value} if value else dict(headers))
        if getattr(resp, "status_code", None) != 401:
            return resp
        code = error_code(resp)
        if token is None:
            # The relay had no sign-in when it was asked, earlier, and now takes
            # nothing else: ask once more, without waiting for the hour.
            if code != "legacy_auth_disabled" or not fell_back_earlier or not self._able():
                return resp
            with self._lock:
                self._fallback_until = 0.0
            return await self._repeat(request, headers, sending, resp)
        if code == "token_wrong_env":
            self.invalidate(token)
            raise SignInFailed(resp, code, self.relay_url)
        if code is not None and code not in SESSION_ENDED:
            return resp
        self.invalidate(token)
        return await self._repeat(request, headers, sending, resp)

    async def _repeat(
        self,
        request: Callable[[dict], Awaitable[httpx.Response]],
        headers: dict,
        sending: Optional[Callable[[bool], Any]],
        refused: httpx.Response,
    ) -> httpx.Response:
        """The one repeat of a request the relay turned away. ``refused`` is
        returned when there is no sign-in to repeat it with."""
        wants_token = error_code(refused) == "legacy_auth_disabled"
        if sending is not None:
            sending(False)
        try:
            value = await self.header()
        except Exception as exc:
            exc.refused_before_send = True  # type: ignore[attr-defined]
            raise
        if wants_token and self._token is None:
            return refused
        if sending is not None:
            sending(True)  # may refuse: what it would send is forgotten by now
        return await request({**headers, "Authorization": value} if value else dict(headers))

    def _stop_if_closed(self) -> None:
        if self._closed:
            raise SignInClosed("TotalReclaw: this client is closed")

    async def _current_token(self) -> Optional[str]:
        self._stop_if_closed()
        if not self._able():
            if self._signing_key and self._smart_account and not self._said_old_core:
                self._said_old_core = True
                logger.info("TotalReclaw: this version has no sign-in; "
                            "the recovery key is used")
            return None
        while True:
            with self._lock:
                self._stop_if_closed()  # also for a caller that waited
                now = self._clock()
                token = self._token if now < self._expires_at else None
                if token and now < self._refresh_at:
                    return token
                if now < self._fallback_until:
                    return None
                if now < self._retry_at:
                    if token:
                        return token
                    raise self._again(self._failure)  # type: ignore[arg-type]
                flight = self._flight
                if flight is None or flight[0].done() or now - flight[1] > FLIGHT_LOST_S:
                    flight = self._flight = (concurrent.futures.Future(), now)
                    break
            if token:
                return token  # another call renews it
            await self._wait(flight[0])
        try:
            return await self._sign_in(token)
        except (asyncio.CancelledError, SignInClosed):
            raise
        except Exception as exc:
            self._stop_if_closed()  # never the token being renewed
            if not isinstance(exc, MemoryServiceSilent):  # nothing was asked
                self._note_failure(exc)
            if token:
                return token  # still good; the renewal is tried again later
            raise
        finally:
            if not flight[0].done():
                flight[0].set_result(None)

    async def _wait(self, flight: concurrent.futures.Future) -> None:
        limit = REQUEST_TIMEOUT_S if in_tool_call() else WAIT_OUTSIDE_CALL_S
        try:
            await asyncio.wait_for(asyncio.shield(asyncio.wrap_future(flight)), limit)
        except asyncio.TimeoutError:
            async def silent(**_kw: Any) -> None:
                raise httpx.ReadTimeout("no answer to the sign-in")

            await ask(silent)

    def _again(self, exc: Exception) -> Exception:
        """The same failure as a new object: a caller may mark what it gets
        (``nothing_sent``), which must not show on another caller's."""
        from .relay import RelayClientTooOld

        if isinstance(exc, SignInFailed):
            return SignInFailed(exc.response, exc.error_code, self.relay_url)
        if isinstance(exc, RelayClientTooOld):
            return RelayClientTooOld(exc.response, error_code=exc.error_code)
        if isinstance(exc, httpx.RequestError):
            return type(exc)(str(exc), request=exc._request)
        return exc.with_traceback(None)

    def _note_failure(self, exc: Exception) -> None:
        with self._lock:
            self._failures += 1
            pause = min(BACKOFF_CAP_S, 2.0 ** min(self._failures - 1, 10))
            pause *= random.uniform(0.8, 1.2)
            resp = getattr(exc, "response", None)
            if resp is not None and resp.status_code == 429:
                try:
                    named = resp.json().get("retry_after")
                except Exception:  # noqa: BLE001
                    named = None
                if isinstance(named, (int, float)) and 0 < named <= FALLBACK_RETRY_S:
                    pause = max(pause, float(named))
            from .relay import TOO_OLD_RETRY_SECONDS, RelayClientTooOld

            if isinstance(exc, RelayClientTooOld):
                pause = TOO_OLD_RETRY_SECONDS
            self._failure = self._again(exc)
            self._retry_at = self._clock() + pause
        logger.warning("TotalReclaw: sign-in failed: %s", type(exc).__name__ if not isinstance(exc, SignInFailed) else exc)

    async def _post(self, path: str, body: Optional[dict], headers: dict) -> httpx.Response:
        async def post(**kw: Any) -> httpx.Response:
            url = f"{self.relay_url}{path}"
            if self._http is not None:
                return await (await self._http()).post(url, headers=headers, json=body, **kw)
            async with httpx.AsyncClient(timeout=30.0) as http:
                return await http.post(url, headers=headers, json=body, **kw)

        return await ask(post)

    def _use_recovery_key(self, why: str) -> None:
        with self._lock:
            first = self._clock() >= self._fallback_until
            self._fallback_until = self._clock() + FALLBACK_RETRY_S
            self._token = None
            self._failures = 0
        if first:
            logger.info("TotalReclaw: %s; the recovery key is used", why)

    @staticmethod
    def _stop_if_too_old(resp: httpx.Response) -> None:
        from .relay import RelayClientTooOld, is_client_too_old

        if is_client_too_old(resp):
            raise RelayClientTooOld(resp, error_code=error_code(resp))

    async def _sign_in(self, current: Optional[str]) -> Optional[str]:
        """A new token, or ``None`` for the recovery key. *current* is the token
        being renewed early: the relay ends it when it gives the new one."""
        challenges_left = 2
        while True:
            headers = {"Content-Type": "application/json", **self._headers()}
            resp = await self._post("/v1/auth/challenge", None, headers)
            if resp.status_code == 404:
                if self._strict:
                    raise SignInFailed(resp, "no_sign_in", self.relay_url)
                self._use_recovery_key("this relay has no sign-in")
                return None
            self._stop_if_too_old(resp)
            if resp.status_code != 200:
                raise SignInFailed(resp, error_code(resp), self.relay_url)
            try:
                body = resp.json()
                nonce = body["nonce"]
                challenge = json.dumps({
                    "domain": body["domain"],
                    "chainId": body["chain_id"],
                    "smartAccount": self._smart_account,
                    "nonce": nonce,
                    "expiry": body["expiry"],
                })
                signature = bytes(totalreclaw_core.sign_login(challenge, self._signing_key, self.relay_url))
            except (KeyError, TypeError, ValueError, OverflowError) as exc:
                if _OTHER_RELAY in str(exc) or _BAD_RELAY_URL in str(exc):
                    if self._strict:
                        raise SignInFailed(resp, "other_relay_address", self.relay_url) from None
                    self._use_recovery_key("the relay signs in for another address than the configured one")
                    return None
                raise SignInFailed(resp, "unusable_challenge", self.relay_url) from None
            self._stop_if_closed()
            if current:
                headers["Authorization"] = f"Bearer {current}"
            resp = await self._post(
                "/v1/auth/login",
                {"v": 1, "nonce": nonce, "smart_account": self._smart_account,
                 "signature": "0x" + signature.hex()},
                headers,
            )
            if resp.status_code == 200:
                break
            self._stop_if_too_old(resp)
            code = error_code(resp)
            if code == "challenge_invalid":
                challenges_left -= 1
                if challenges_left:
                    continue
            raise SignInFailed(resp, code, self.relay_url)
        try:
            body = resp.json()
            token = body["access_token"]
            life = float(body["expires_in"])
            if not isinstance(token, str) or not token or not life > 0:
                raise ValueError
        except (KeyError, TypeError, ValueError, OverflowError):
            raise SignInFailed(resp, "unusable_answer", self.relay_url) from None
        now = self._clock()
        with self._lock:
            if self._closed:
                closed = True
            else:
                closed = False
                with _open_lock:
                    if self._held:
                        _open.pop(self._held, None)
                    _open[token] = self.relay_url
                    _sign_out_at_exit()
                self._held = token
            self._token = None if closed else token
            self._expires_at = now + life
            self._refresh_at = now + life * REFRESH_AT * random.uniform(0.95, 1.05)
            self._fallback_until = 0.0
            self._failure, self._failures, self._retry_at = None, 0, 0.0
        if closed:
            await asyncio.to_thread(_log_out, token, self.relay_url, LOGOUT_TIMEOUT_S)
            self._stop_if_closed()
        return token


def as_login(auth: Union[RelayLogin, str], relay_url: str) -> RelayLogin:
    """A string is a recovery key: a caller with no signing key."""
    return auth if isinstance(auth, RelayLogin) else RelayLogin(relay_url, auth)


def _sign_out_at_exit() -> None:
    """For every process that signs in: the gateway and the pairing sidecar
    too, not only the one-shot commands."""
    global _at_exit
    if not _at_exit:
        _at_exit = True
        atexit.register(logout_all)


def _log_out(token: str, url: str, timeout: float) -> None:
    try:
        httpx.post(
            f"{url}/v1/auth/logout",
            headers={"Authorization": f"Bearer {token}"},
            timeout=timeout,
        )
    except Exception:  # noqa: BLE001 - the token ends by itself
        pass


def logout_all(timeout: float = LOGOUT_TIMEOUT_S) -> None:
    """Close the sessions of this process, when it ends.
    Best effort, *timeout* seconds at most, never an error."""
    with _open_lock:
        sessions = list(_open.items())
        _open.clear()
    if not sessions:
        return

    def run() -> None:
        end = time.monotonic() + timeout
        for token, url in sessions:
            left = end - time.monotonic()
            if left <= 0:
                return
            _log_out(token, url, left)

    try:
        worker = threading.Thread(target=run, name="totalreclaw-logout", daemon=True)
        worker.start()
        worker.join(timeout)
    except RuntimeError:  # the interpreter takes no new thread any more
        pass
