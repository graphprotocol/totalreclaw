"""
TotalReclaw Relay Client.

Async HTTP client for the TotalReclaw relay service.

Event-loop binding
------------------
``httpx.AsyncClient`` binds to the event loop that was running when it was
constructed (via anyio / httpcore primitives). Sharing one instance across
two different loops raises ``RuntimeError: Event loop is closed`` the
moment any I/O is attempted on the "wrong" loop — see
``python/src/totalreclaw/agent/loop_runner.py`` for the root-cause writeup.

The Python client has at least two loop contexts in production:

* The process-wide :class:`_SyncLoopRunner` loop, used by sync Hermes hook
  callbacks (e.g. ``pre_llm_call`` auto-recall).
* Hermes's own async runtime loop, used when it invokes async tool handlers
  like ``totalreclaw_status``.

Historically v2.0.1 cached a single ``httpx.AsyncClient`` on the RelayClient
and returned it from ``_get_http`` regardless of which loop was calling.
That tripped "Event loop is closed" as soon as the second loop tried to
use the client (QA-V1CLEAN-VPS-20260418).

The fix below keeps the convenience of a cached client but keys the cache
by the currently-running event loop, so each loop gets its own, correctly
loop-bound client. Entries of closed loops are dropped.
"""
from __future__ import annotations
import asyncio
import contextlib
import contextvars
import logging
import re
import math
import os
import threading
import time
import weakref
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, ClassVar, Optional

import httpx

from . import read_backoff
from .relay_login import RelayLogin, SignInClosed
from .unreachable import ask, stop_if_silent
from .tls_info import log_tls_notice_once

logger = logging.getLogger(__name__)

# 2.3.12-rc.1 (F flip) — environment-binding rule: BOTH stable and RC
# wheels default to PRODUCTION. The publish-time rewrite that previously
# differentiated stable vs. RC defaults is removed. Staging access is
# opt-in via TOTALRECLAW_SERVER_URL=https://api-staging.totalreclaw.xyz
# at runtime. A pre-publish CI guard (scripts/check-url-binding.cjs,
# profile ``python-client``) fails the build unless this line binds
# production, and on any quoted staging URL in the wheel.
#
# This is THE canonical default-URL site for the Python package. Every
# other module that resolves a default URL imports
# ``_HARDCODED_DEFAULT_URL`` (or calls ``_default_relay_url()``) from here.
# Adding a second hardcoded URL elsewhere will silently desync the wheel.
_HARDCODED_DEFAULT_URL = "https://api.totalreclaw.xyz"


def _default_relay_url() -> str:
    """Resolve the default relay URL at call time.

    Respects ``TOTALRECLAW_SERVER_URL`` so tests and dev sessions can pin to
    a non-default URL without editing code. Evaluated at every call (not at
    import) so env changes after import take effect.

    The fallback returned when the env var is unset is the value baked into
    ``_HARDCODED_DEFAULT_URL`` — production for both stable and RC builds
    (post-F-flip, 2.3.12-rc.1). Staging access is opt-in via the env var.
    """
    return os.environ.get("TOTALRECLAW_SERVER_URL") or _HARDCODED_DEFAULT_URL


def _detect_client_id() -> str:
    if os.environ.get("HERMES_HOME"):
        return "python-client:hermes-agent"
    return "python-client"


def _client_version() -> str:
    """Installed package version, for the observability suffix on the client
    header. Imported lazily to avoid a circular import
    (``totalreclaw.__init__`` imports client code that imports this module).
    Falls back to ``"unknown"`` if the version can't be resolved."""
    try:
        from totalreclaw import __version__

        return __version__ or "unknown"
    except Exception:
        return "unknown"


#: Index-scheme header sent on every subgraph and bundler request (internal#573).
#: The relay refuses trapdoor queries and UserOps without it.
INDEX_SCHEME_HEADER = "X-TotalReclaw-Index-Scheme"
INDEX_SCHEME_VALUE = "1"


def _client_header_value(client_id: str) -> str:
    """Build the ``X-TotalReclaw-Client`` value: ``<client_id>/<version>``
    (e.g. ``python-client/2.4.5``). The relay buckets analytics on the part
    before the first ``/``, so appending the version is observability-only and
    does not fragment client-type aggregation."""
    return f"{client_id}/{_client_version()}"


# ---------------------------------------------------------------------------
# Read-denial surfacing (#662) — typed errors for POST /v1/subgraph, plus the
# client-wide read pause on RelayClient. See
# docs/specs/totalreclaw/read-error-surfacing.md for the full design.
#
# All four classes subclass httpx.HTTPStatusError so existing
# ``except httpx.HTTPStatusError`` / ``.response.status_code`` call sites
# (e.g. ``crystals/recrystallize.py::_is_quota_exhausted_error``) keep
# working unchanged.
# ---------------------------------------------------------------------------


def _truncate_message(message: Optional[str]) -> Optional[str]:
    if not isinstance(message, str):
        return None
    return message[:200]


class SubgraphQueryError(RuntimeError):
    """A subgraph query came back HTTP 2xx but its body is not usable.

    GraphQL reports indexer errors as HTTP 200 with ``{"errors": [...]}``
    and a missing or null ``data``. ``RelayClient.query_subgraph`` returns
    that body untouched, so a ``.get("data", {})`` chain would read it as
    "no results". ``parse_subgraph_data`` raises this instead (internal#559).

    The message is categorical (error count only), matching the DEP-5
    precedent. The first error message, truncated, goes to the DEBUG log.
    Query variables and the body are never logged.
    """


_SUBGRAPH_ERROR_MSG_MAX = 200


def parse_subgraph_data(body: Any) -> dict[str, Any]:
    """Return ``body["data"]`` or raise ``SubgraphQueryError``.

    Raises when ``errors`` is non-empty (even if partial ``data`` is
    present: a partial page must not pass as complete) or when ``data`` is
    missing, null or not an object.
    """
    if not isinstance(body, dict):
        raise SubgraphQueryError(
            f"subgraph response is not an object (body type {type(body).__name__})"
        )
    errors = body.get("errors")
    if errors:
        first = errors[0] if isinstance(errors, list) else errors
        msg = first.get("message") if isinstance(first, dict) else first
        count = len(errors) if isinstance(errors, list) else 1
        logger.debug(
            "subgraph error body, first message: %s", str(msg)[:_SUBGRAPH_ERROR_MSG_MAX]
        )
        raise SubgraphQueryError(f"subgraph query returned errors ({count} item(s))")
    data = body.get("data")
    if not isinstance(data, dict):
        raise SubgraphQueryError("subgraph response has no data")
    return data


def log_rate_limited(
    site: str, level_msg: str, *args: Any, interval: float = 60.0
) -> None:
    """WARNING at most once per ``interval`` seconds per ``site``, else DEBUG."""
    now = time.monotonic()
    last = _LAST_WARN.get(site)
    if last is None or now - last >= interval:
        _LAST_WARN[site] = now
        logger.warning(level_msg, *args)
    else:
        logger.debug(level_msg, *args)


_LAST_WARN: dict[str, float] = {}


class RelayReadError(httpx.HTTPStatusError):
    """Non-2xx from ``POST /v1/subgraph``."""

    def __init__(
        self,
        response: httpx.Response,
        *,
        error_code: Optional[str] = None,
        relay_message: Optional[str] = None,
    ):
        self.status_code: int = response.status_code
        self.error_code: Optional[str] = error_code
        self.relay_message: Optional[str] = _truncate_message(relay_message)
        super().__init__(
            self._format_message(), request=response.request, response=response
        )

    def _format_message(self) -> str:
        detail = self.relay_message or self.error_code or "unknown error"
        return f"TotalReclaw relay read failed (HTTP {self.status_code}): {detail}"


class RelayReadBlocked(RelayReadError):
    """Reads are blocked for a window. Triggers the client-wide read pause."""

    kind: ClassVar[str] = "read_blocked"

    def __init__(
        self,
        response: httpx.Response,
        *,
        error_code: Optional[str] = None,
        relay_message: Optional[str] = None,
        retry_after_s: Optional[float] = None,
    ):
        self.retry_after_s: Optional[float] = retry_after_s
        super().__init__(response, error_code=error_code, relay_message=relay_message)


class RelayReadQuotaExceeded(RelayReadBlocked):
    kind: ClassVar[str] = "read_quota"

    def __init__(
        self,
        response: httpx.Response,
        *,
        error_code: Optional[str] = None,
        relay_message: Optional[str] = None,
        retry_after_s: Optional[float] = None,
        upgrade_url: Optional[str] = None,
        tier: Optional[str] = None,
        limit: Optional[int] = None,
        used: Optional[int] = None,
        resets_at: Optional[datetime] = None,
        legacy: bool = False,
    ):
        self.upgrade_url = upgrade_url
        self.tier = tier
        self.limit = limit
        self.used = used
        self.resets_at = resets_at
        self.legacy = legacy
        super().__init__(
            response,
            error_code=error_code,
            relay_message=relay_message,
            retry_after_s=retry_after_s,
        )

    def _format_message(self) -> str:
        return "TotalReclaw memory reads are paused: monthly read limit reached."


class RelayRateLimited(RelayReadBlocked):
    kind: ClassVar[str] = "rate_limited"

    def __init__(
        self,
        response: httpx.Response,
        *,
        error_code: Optional[str] = None,
        relay_message: Optional[str] = None,
        retry_after_s: Optional[float] = None,
        limit_scope: Optional[str] = None,
    ):
        self.limit_scope = limit_scope
        super().__init__(
            response,
            error_code=error_code,
            relay_message=relay_message,
            retry_after_s=retry_after_s,
        )

    def _format_message(self) -> str:
        if self.retry_after_s is not None:
            minutes = max(1, round(self.retry_after_s / 60))
            return (
                "TotalReclaw memory reads are paused: too many requests "
                f"(retry in ~{minutes} min)."
            )
        return "TotalReclaw memory reads are paused: too many requests."


#: The relay answers HTTP 426 to a client it no longer accepts.
CLIENT_TOO_OLD_TEXT = (
    "This version of TotalReclaw is too old. Update it to use your memory. "
    "Nothing new is saved until you update. Send: Update TotalReclaw. See "
    "https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md"
)


class RelayClientTooOld(RelayReadBlocked):
    """HTTP 426 from ``/v1/subgraph`` or ``/v1/bundler``. A ``RelayReadBlocked``
    so that no caller takes it for an empty vault."""

    kind: ClassVar[str] = "client_too_old"

    def _format_message(self) -> str:
        return self.user_text

    @property
    def user_text(self) -> str:
        if self.error_code == "legacy_auth_disabled":
            return SIGN_IN_TOO_OLD_TEXT
        return CLIENT_TOO_OLD_TEXT


SIGN_IN_TOO_OLD_TEXT = (
    "This version of TotalReclaw is too old for our service. Please update it."
)

#: A refused client asks again after this long.
TOO_OLD_RETRY_SECONDS = 3600.0

#: ``(relay url, route)`` -> ``[ask again at (monotonic), one caller is asking]``.
#: Per route: reads can pass while writes are refused.
_refused: dict[tuple[str, str], list] = {}
_refused_lock = threading.Lock()


def is_client_too_old(resp: httpx.Response) -> bool:
    """HTTP 426 with ``error_code`` ``client_unsupported``, or a 401 that says
    the relay takes no recovery key any more. No other 426 or 401."""
    if resp.status_code == 401:
        return _error_code(resp) == "legacy_auth_disabled"
    return resp.status_code == 426 and _error_code(resp) == "client_unsupported"


def _error_code(resp: httpx.Response) -> Any:
    try:
        body = resp.json()
    except ValueError:
        return None
    return body.get("error_code") if isinstance(body, dict) else None


def _too_old(url: str, route: str) -> "RelayClientTooOld":
    """The refusal for a request that is not sent."""
    path = f"{url}/v1/{route}"
    return RelayClientTooOld(
        httpx.Response(426, request=httpx.Request("POST", path)),
        error_code="client_unsupported",
    )


def enter_route(url: str, route: str, *, probe: bool = True) -> bool:
    """Raise when *route* refused this client and it is not yet time to ask
    again, or another caller is asking. ``True`` when this caller is the one
    that asks; it must call :func:`leave_route`."""
    with _refused_lock:
        state = _refused.get((url, route))
        if state is None:
            return False
        if time.monotonic() >= state[0] and not state[1]:
            state[1] = probe
            return probe
    raise _too_old(url, route)


def leave_route(url: str, route: str) -> None:
    with _refused_lock:
        state = _refused.get((url, route))
        if state is not None:
            state[1] = False


#: Counts refusals, so that an answer to an older request does not end a
#: later one. Take :func:`refusals_so_far` before sending.
_refusals = 0


def refusals_so_far() -> int:
    return _refusals


def _next_refusal() -> int:
    global _refusals
    _refusals += 1
    return _refusals


def note_refused(url: str, route: str) -> None:
    with _refused_lock:
        _refused[(url, route)] = [time.monotonic() + TOO_OLD_RETRY_SECONDS, False, _next_refusal()]


def note_accepted(url: str, route: str, sent_at: Optional[int] = None) -> None:
    with _refused_lock:
        state = _refused.get((url, route))
        if state is not None and (sent_at is None or state[2] <= sent_at):
            del _refused[(url, route)]


def route_refused(url: str, route: str) -> bool:
    """*route* refused this client less than an hour ago."""
    with _refused_lock:
        state = _refused.get((url, route))
        return state is not None and time.monotonic() < state[0]


def reset_refusals() -> None:
    with _refused_lock:
        _refused.clear()


#: Only the answer to one of these says whether writes are accepted again.
_WRITE_METHODS = ("pm_sponsorUserOperation", "pm_getPaymasterData", "eth_sendUserOperation")


@contextlib.contextmanager
def bundler_route(url: str, method: str):
    """Around one ``/v1/bundler`` request. Yields the check of its response."""
    probing = False
    if method in _WRITE_METHODS or method == "pimlico_getUserOperationGasPrice":
        probing = enter_route(url, "bundler", probe=method in _WRITE_METHODS)

    sent_at = refusals_so_far()

    def note(resp: httpx.Response) -> None:
        if is_client_too_old(resp):
            note_refused(url, "bundler")
        raise_for_bundler_status(resp)
        if method in _WRITE_METHODS:
            note_accepted(url, "bundler", sent_at)

    try:
        yield note
    finally:
        if probing:
            leave_route(url, "bundler")


#: The relay rejects a payload with these codes and sends nothing.
_PAYLOAD_REFUSALS = {
    "payload_too_large": "it is too large",
    "payload_undecodable": "the service could not read it",
}


class RelayPayloadRefused(RuntimeError):
    """One write is bad (HTTP 400). Nothing was sent. Not "too old"."""

    nothing_sent = True

    def __init__(self, code: str = "payload_too_large"):
        self.error_code = code
        self.why = _PAYLOAD_REFUSALS.get(code, "the service refused it")
        super().__init__(f"This memory was not saved: {self.why}. Nothing was sent.")


#: A UserOp with more calldata than this is refused by the relay.
MAX_CALLDATA_BYTES = 128 * 1024


def _parse_resets_at(raw: Any) -> Optional[datetime]:
    if not isinstance(raw, str) or not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _refusal_word(data: dict) -> str:
    """What a model may read of a refusal: a code of the usual form, never the
    service's own text."""
    code = data.get("error_code")
    if isinstance(code, str) and re.fullmatch("[A-Za-z0-9_]{1,64}", code):
        return code
    return "no checkout page came back"


def _retry_after_seconds(resp: httpx.Response, body: Optional[dict]) -> Optional[float]:
    """Body ``retry_after`` (a number) first, then the ``Retry-After`` header
    (delta-seconds or an HTTP-date). Negative or unparseable -> ``None``.

    Mirrors ``agent/llm_client.py::_parse_retry_after`` — not imported from
    there, because ``relay.py`` must not import ``agent/``.
    """
    if isinstance(body, dict):
        raw = body.get("retry_after")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw >= 0:
            return float(raw)

    raw_header = resp.headers.get("retry-after")
    if not raw_header:
        return None
    raw_header = raw_header.strip()
    if not raw_header:
        return None

    try:
        secs = float(raw_header)
        return secs if secs >= 0 else None
    except ValueError:
        pass

    try:
        from email.utils import parsedate_to_datetime

        target = parsedate_to_datetime(raw_header)
        if target.tzinfo is None:
            target = target.replace(tzinfo=timezone.utc)
        delta = (target - datetime.now(timezone.utc)).total_seconds()
        return delta if delta >= 0 else None
    except (TypeError, ValueError):
        return None


def _body_str(body: Optional[dict], key: str) -> Optional[str]:
    """*body[key]* if it's a ``str``, else ``None``. A relay running an
    older/newer contract (or a compromised upstream) can send a field of
    the wrong type — never let that propagate past classification as a
    surprise type on a typed-error attribute."""
    if not body:
        return None
    val = body.get(key)
    return val if isinstance(val, str) else None


def _body_int(body: Optional[dict], key: str) -> Optional[int]:
    """*body[key]* if it's an ``int`` (excluding ``bool``, a ``bool`` subclass
    of ``int``), else ``None``."""
    if not body:
        return None
    val = body.get(key)
    if isinstance(val, bool):
        return None
    return val if isinstance(val, int) else None


def _classify_subgraph_error(resp: httpx.Response) -> RelayReadError:
    """Classify a non-2xx ``/v1/subgraph`` response.

    Matches on ``error_code`` first, then ``error``, by **string equality**
    (never substring — ``read_quota_exceeded`` contains the substring
    ``quota_exceeded``). Tolerates a non-JSON body (e.g. a Cloudflare HTML
    error page). First match wins:

      1. ``code == "read_quota_exceeded"`` (any status) -> quota, new contract
      2. ``status == 403 and code == "quota_exceeded"`` -> quota, legacy contract
      3. ``status == 429`` -> rate limited (legacy text body or
         ``error_code == "rate_limited"``)
      4. otherwise -> plain ``RelayReadError``
    """
    try:
        body: Any = resp.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        body = None

    code: Optional[str] = None
    message: Optional[str] = None
    if body is not None:
        raw_code = body.get("error_code") or body.get("error")
        if isinstance(raw_code, str):
            code = raw_code
        raw_message = body.get("message")
        if isinstance(raw_message, str):
            message = raw_message

    status = resp.status_code
    retry_after_s = _retry_after_seconds(resp, body)

    if is_client_too_old(resp):
        return RelayClientTooOld(resp, error_code=code)

    if code == "read_quota_exceeded":
        return RelayReadQuotaExceeded(
            resp,
            error_code=code,
            relay_message=message,
            retry_after_s=retry_after_s,
            upgrade_url=_body_str(body, "upgrade_url"),
            tier=_body_str(body, "tier"),
            limit=_body_int(body, "limit"),
            used=_body_int(body, "used"),
            resets_at=_parse_resets_at(body.get("resets_at")) if body else None,
            legacy=False,
        )
    if status == 403 and code == "quota_exceeded":
        return RelayReadQuotaExceeded(
            resp,
            error_code=code,
            relay_message=message,
            retry_after_s=retry_after_s,
            upgrade_url=_body_str(body, "upgrade_url"),
            legacy=True,
        )
    if status == 429:
        return RelayRateLimited(
            resp,
            error_code=code,
            relay_message=message,
            retry_after_s=retry_after_s,
            limit_scope=_body_str(body, "limit_scope"),
        )
    return RelayReadError(resp, error_code=code, relay_message=message)


# ---------------------------------------------------------------------------
# Write-quota refusal (#747) — POST /v1/bundler.
#
# The relay answers an ``eth_sendUserOperation`` that would take the account
# over its monthly cap with ``403 {"error": "quota_exceeded", "message",
# "upgrade_url"}`` (totalreclaw-relay ``src/routes/proxy.ts``). It is a
# separate contract from the read denials above: it is NOT a
# ``RelayReadError`` and never touches the read pause. It still subclasses
# ``httpx.HTTPStatusError`` so every existing ``except HTTPStatusError`` /
# ``.response.status_code == 403`` check keeps matching.
# ---------------------------------------------------------------------------


class RelayWriteQuotaExceeded(httpx.HTTPStatusError):
    """The relay refused a write: the monthly write quota is used up.

    ``tier`` / ``used`` / ``limit`` / ``upgrade_limit`` / ``resets_at`` are
    ``None`` unless the relay sends them (today it does not) or a caller
    fills them from ``/v1/billing/status``
    (``agent.write_quota.fill_write_quota_details``).

    ``batch_results`` is set by :meth:`TotalReclaw.remember_batch` when the
    refusal interrupted a batch: one entry per input fact, in input order —
    the fact id if that fact was stored before the refusal, else ``None``.
    ``maybe_ops`` then names what was sent before it and is not confirmed, as in
    ``BatchStoreError``.
    """

    kind: ClassVar[str] = "write_quota"

    def __init__(
        self,
        response: httpx.Response,
        *,
        error_code: Optional[str] = None,
        relay_message: Optional[str] = None,
        upgrade_url: Optional[str] = None,
        tier: Optional[str] = None,
        limit: Optional[int] = None,
        used: Optional[int] = None,
        upgrade_limit: Optional[int] = None,
        resets_at: Optional[datetime] = None,
    ):
        self.status_code: int = response.status_code
        self.error_code: Optional[str] = error_code
        self.relay_message: Optional[str] = _truncate_message(relay_message)
        self.upgrade_url = upgrade_url
        self.tier = tier
        self.limit = limit
        self.used = used
        self.upgrade_limit = upgrade_limit
        self.resets_at = resets_at
        self.batch_results: Optional[list[Optional[str]]] = None
        self.maybe_ops: list[dict] = []
        detail = self.relay_message or "monthly write limit reached"
        # Keep "quota" + the status in the text: string-matching callers
        # (``crystals.recrystallize._is_quota_exhausted_error``, lifecycle's
        # legacy check) still recognise it after it has been stringified.
        super().__init__(
            f"TotalReclaw write refused (HTTP {self.status_code} quota_exceeded): {detail}",
            request=response.request,
            response=response,
        )


def _classify_bundler_error(resp: httpx.Response) -> Optional[RelayWriteQuotaExceeded]:
    """The typed write-quota error for a non-2xx ``/v1/bundler`` response, or
    ``None`` when it is anything else.

    Matches ``error_code`` first, then ``error``, by string equality, and only
    on a 403 (the relay's write-quota status). A non-JSON body, another 403
    (``call_target_not_allowed``) or a 5xx is not a quota refusal.
    """
    if resp.status_code != 403:
        return None
    try:
        body: Any = resp.json()
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    code = body.get("error_code") or body.get("error")
    if code != "quota_exceeded":
        return None
    return RelayWriteQuotaExceeded(
        resp,
        error_code=code,
        relay_message=_body_str(body, "message"),
        upgrade_url=_body_str(body, "upgrade_url"),
        tier=_body_str(body, "tier"),
        limit=_body_int(body, "limit"),
        used=_body_int(body, "used"),
        resets_at=_parse_resets_at(body.get("resets_at")),
    )


def raise_for_bundler_status(resp: httpx.Response) -> None:
    """``raise_for_status()`` for ``/v1/bundler`` responses.

    Identical to ``resp.raise_for_status()`` except that a write-quota refusal
    raises :class:`RelayWriteQuotaExceeded` instead of a bare
    ``httpx.HTTPStatusError``. Used by ``RelayClient.submit_userop`` and
    ``userop._relay_rpc`` (the path every UserOp submission takes).
    """
    if resp.is_success:
        return
    if is_client_too_old(resp):
        raise RelayClientTooOld(resp, error_code=_error_code(resp))
    if resp.status_code == 400 and _error_code(resp) in _PAYLOAD_REFUSALS:
        raise RelayPayloadRefused(_error_code(resp))
    err = _classify_bundler_error(resp)
    if err is not None:
        raise err
    resp.raise_for_status()


# Floor + ceiling + default for the read-pause re-probe cadence. The floor
# exists so a test/E2E env override can shorten the window without allowing
# a hot loop. The ceiling exists so a pathological override (``1e12``,
# ``inf``) can't make ``_set_read_block`` overflow ``datetime + timedelta``
# arithmetic (``datetime.max`` is year 9999) — clamp instead of crash.
_REPROBE_FLOOR_S = 5.0
_REPROBE_CEILING_S = 86400.0  # 24h
_REPROBE_DEFAULT_S = 900.0


def _reprobe_seconds() -> float:
    raw = os.environ.get("TOTALRECLAW_READ_PAUSE_REPROBE_SECONDS")
    if raw:
        try:
            val = float(raw)
        except ValueError:
            return _REPROBE_DEFAULT_S
        if math.isfinite(val):
            return _clamp(val, _REPROBE_FLOOR_S, _REPROBE_CEILING_S)
    return _REPROBE_DEFAULT_S


def read_pause_reprobe_seconds() -> float:
    """Public accessor for the re-probe cadence (env-configurable via
    ``TOTALRECLAW_READ_PAUSE_REPROBE_SECONDS``). Used by the user-facing
    read-pause notice text (``agent/read_block.py``) to tell the user how
    often TotalReclaw retries."""
    return _reprobe_seconds()


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


def _pause_seconds(err: RelayReadBlocked, reprobe_s: Optional[float] = None) -> float:
    """How long to pause reads for *err*. See §4.3 of the read-error-surfacing
    spec for the re-probe rationale (a fixed pause-until-``resets_at`` would
    stay stuck past a mid-episode cap raise, upgrade, or transient DB blip)."""
    if isinstance(err, RelayClientTooOld):
        return TOO_OLD_RETRY_SECONDS
    if isinstance(err, RelayRateLimited):
        base = err.retry_after_s if err.retry_after_s is not None else 300.0
        return _clamp(base, 30.0, 3600.0)
    if isinstance(err, RelayReadQuotaExceeded):
        reprobe = _reprobe_seconds() if reprobe_s is None else reprobe_s
        if err.resets_at is not None:
            remaining = (err.resets_at - datetime.now(timezone.utc)).total_seconds()
            if remaining > 0:
                return min(reprobe, remaining)
        return reprobe
    return _reprobe_seconds() if reprobe_s is None else reprobe_s


@dataclass
class ReadBlockState:
    """A client-wide read-pause episode (see ``RelayClient.read_block``)."""

    error: RelayReadBlocked
    paused_until: float  # time.monotonic() deadline
    paused_until_utc: datetime  # for display — aware UTC
    since_utc: datetime  # start of the episode — aware UTC
    episode: int  # monotonically increasing per RelayClient


def ephemeral_read_block_state(err: RelayReadBlocked) -> ReadBlockState:
    """Build a throwaway :class:`ReadBlockState` for *err* without touching
    any ``RelayClient``.

    Defensive fallback for a caller that catches ``RelayReadBlocked`` but
    finds ``relay.read_block()`` already ``None`` (e.g. a very short pause
    window expired between the raise and the catch) — it still needs
    *something* to format a user-facing notice from. ``episode=-1`` marks
    it as not a real ``RelayClient``-tracked episode.
    """
    now_utc = datetime.now(timezone.utc)
    pause_s = _pause_seconds(err)
    return ReadBlockState(
        error=err,
        paused_until=time.monotonic() + pause_s,
        paused_until_utc=now_utc + timedelta(seconds=pause_s),
        since_utc=now_utc,
        episode=-1,
    )


@dataclass
class BillingFeatures:
    llm_dedup: bool = False
    custom_extract_interval: bool = False
    min_extract_interval: Optional[int] = None
    extraction_interval: Optional[int] = None
    max_facts_per_extraction: Optional[int] = None
    max_candidate_pool: Optional[int] = None
    recall_top_k: Optional[int] = None
    # Latest published stable Python-client version (e.g. "2.4.5"), when the
    # relay advertises one. None ⇒ the relay has not opted into update-notices
    # (or is an older build) ⇒ the client never nudges. See
    # ``totalreclaw.update_notice`` for the compare + rate-limit logic.
    latest_stable_python: Optional[str] = None


def _optional_int(value: object) -> Optional[int]:
    """Keep a relay value only when it is a real int (bools excluded)."""
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    return None


@dataclass
class BillingStatus:
    tier: str
    free_writes_used: int
    free_writes_limit: int
    expires_at: Optional[str] = None
    features: Optional[BillingFeatures] = None
    # Next monthly quota reset (ISO 8601, UTC), as the relay reports it.
    resets_at: Optional[str] = None
    # Pro cap, sent by the relay for Free wallets only, so agent-facing copy
    # never hardcodes it (spec: write-quota source of truth §3.3).
    upgrade_writes_limit: Optional[int] = None
    # Pro overshoot allowance (env-configured ops policy, exposed read-only).
    write_grace: Optional[int] = None


@dataclass
class CheckoutResponse:
    checkout_url: str
    # The relay's POST /v1/billing/checkout success payload is
    # ``{success, checkout_url}`` — it does NOT return a session id (the
    # Stripe Session id stays server-side). The client never uses it, so it
    # is optional; hard-reading ``data["session_id"]`` here is what raised
    # ``KeyError: 'session_id'`` and surfaced as "Failed to create checkout
    # session: 'session_id'" on every upgrade attempt.
    session_id: Optional[str] = None


# Per-context session-tag override (relay, tag); see RelayClient.session_override.
_SESSION_OVERRIDE: "contextvars.ContextVar[Optional[tuple]]" = contextvars.ContextVar(
    "totalreclaw_relay_session_override", default=None
)


class RelayClient:
    #: Set for each instance; named here so that a mock of the class has it.
    auth: "RelayLogin" = None  # type: ignore[assignment]
    #: See ``TotalReclaw.from_bundle``: no environment, no recovery key.
    _strict = False

    def __init__(
        self,
        relay_url: Optional[str] = None,
        auth_key_hex: Optional[str] = None,
        wallet_address: Optional[str] = None,
        is_test: bool = False,
        session_id: Optional[str] = None,
        signing_key: Optional[bytes] = None,
        strict: bool = False,
        recovery_key_only: bool = False,
    ):
        self._strict = strict
        # Resolve the default at construction (not import) so a runtime change
        # to ``TOTALRECLAW_SERVER_URL`` after this module is imported takes
        # effect. An import-time snapshot as a default param would silently pin
        # a stale URL.
        self._relay_url = (relay_url or _default_relay_url()).rstrip("/")
        if not strict:
            log_tls_notice_once()  # #925: one line on a classical-TLS host
        self._wallet_address = wallet_address
        self._client_id = "python-client" if strict else _detect_client_id()
        self._is_test = is_test or (
            not strict and os.environ.get("TOTALRECLAW_TEST", "").lower() == "true"
        )
        # Optional session tag forwarded to the relay as ``X-TotalReclaw-Session``
        # for Axiom log tracing. Resolves at construction in this priority:
        #
        #   1. Explicit ``session_id=`` constructor argument.
        #   2. ``TOTALRECLAW_SESSION_ID`` env var.
        #   3. None (header omitted).
        #
        # The v1 env cleanup accidentally removed this in v2.0.1 and broke
        # Axiom session-scoped log queries — QA-V1CLEAN-VPS-20260418 Bug #1.
        # Restored in v2.0.2.
        resolved_session = session_id
        if resolved_session is None and not strict:
            env_session = os.environ.get("TOTALRECLAW_SESSION_ID")
            resolved_session = env_session if env_session else None
        self._base_session_id: Optional[str] = resolved_session or None
        # One httpx.AsyncClient per event loop: a client shared across loops is
        # what caused "Event loop is closed" in v2.0.1 (module docstring). Keyed
        # by the loop itself, never by ``id(loop)``, which a new loop can reuse.
        self._http_per_loop: weakref.WeakKeyDictionary[
            asyncio.AbstractEventLoop, httpx.AsyncClient
        ] = weakref.WeakKeyDictionary()
        # A client assigned outside any loop (tests): every loop uses it.
        self._http_override: Optional[httpx.AsyncClient] = None
        # Client-wide read pause (#662) — see ``read_block`` / ``_set_read_block``.
        # In-memory only; not persisted across a daemon restart (Decision #2,
        # read-error-surfacing.md).
        self._read_block: Optional[ReadBlockState] = None
        self._read_block_episode_counter: int = 0
        # Guards the read-modify-write in ``_set_read_block`` only.
        self._read_block_lock = threading.Lock()
        #: Every request takes its ``Authorization`` header from here.
        self.auth = RelayLogin(
            self._relay_url,
            None if strict and not recovery_key_only else auth_key_hex,
            strict=strict and not recovery_key_only,
            signing_key=None if recovery_key_only else signing_key,
            smart_account=wallet_address,
            headers=self._login_headers,
            http=self._get_http,
        )

    @property
    def _auth_key_hex(self) -> Optional[str]:
        return self.auth.recovery_key_hex

    @_auth_key_hex.setter
    def _auth_key_hex(self, value: Optional[str]) -> None:
        self.auth.recovery_key_hex = value

    async def _get_http(self) -> httpx.AsyncClient:
        """Return an ``httpx.AsyncClient`` bound to the current event loop.

        A client is never carried to another loop.
        """
        if self._strict and self.auth.closed:
            raise SignInClosed("TotalReclaw: this client is closed")
        if self._http_override is not None and not self._http_override.is_closed:
            return self._http_override
        loop = asyncio.get_running_loop()
        client = self._http_per_loop.get(loop)
        if client is None or client.is_closed:
            # ``keyrefs`` is a snapshot, so another thread may add its own entry.
            for ref in self._http_per_loop.keyrefs():
                other = ref()
                if other is not None and other.is_closed():
                    self._http_per_loop.pop(other, None)
            client = self._http_per_loop[loop] = self._new_http(loop)
        return client

    @staticmethod
    def _new_http(loop: asyncio.AbstractEventLoop) -> httpx.AsyncClient:
        """Connections are kept open only on our own long-lived loop.

        A host may run a call on a throwaway thread whose loop it never closes
        (Hermes tool threads). An open connection there holds that loop, its
        files and this cache entry for good.
        """
        from .agent.loop_runner import is_runner_loop

        if is_runner_loop(loop):
            return httpx.AsyncClient(timeout=30.0)
        return httpx.AsyncClient(timeout=30.0, limits=httpx.Limits(max_keepalive_connections=0))

    # Some tests read and write ``self._http`` to put in their own transport.
    @property
    def _http(self) -> Optional[httpx.AsyncClient]:
        if self._http_override is not None:
            return self._http_override
        try:
            return self._http_per_loop.get(asyncio.get_running_loop())
        except RuntimeError:  # no running loop
            return None

    @_http.setter
    def _http(self, value: Optional[httpx.AsyncClient]) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            self._http_override = value
            return
        if value is None:
            self._http_per_loop.pop(loop, None)
        else:
            self._http_per_loop[loop] = value

    # ------------------------------------------------------------------
    # Public seam for the high-level client.
    #
    # ``TotalReclaw`` reads these through properties instead of reaching into
    # the private attributes.
    # ------------------------------------------------------------------
    @property
    def _session_id(self) -> Optional[str]:
        """The session tag sent as ``X-TotalReclaw-Session``: the per-call
        override of the current context (see :meth:`session_override`) when one
        is active for this relay, else the client-wide value."""
        ov = _SESSION_OVERRIDE.get()
        if ov is not None and ov[0] is self:
            return ov[1]
        return self._base_session_id

    @_session_id.setter
    def _session_id(self, value: Optional[str]) -> None:
        self._base_session_id = value

    @contextlib.contextmanager
    def session_override(self, session_id: Optional[str]):
        """Tag the relay calls made in this context with ``session_id`` without
        touching the client-wide value, so concurrent calls of other contexts
        (the live session) keep their own tag. The context propagates through
        ``run_sync`` into the coroutines it schedules."""
        token = _SESSION_OVERRIDE.set((self, session_id or None))
        try:
            yield
        finally:
            _SESSION_OVERRIDE.reset(token)

    @property
    def relay_url(self) -> str:
        """The resolved relay base URL (trailing slash stripped)."""
        return self._relay_url

    @property
    def client_id(self) -> str:
        """The ``X-TotalReclaw-Client`` identity for this client."""
        return self._client_id

    @property
    def session_id(self) -> Optional[str]:
        """The optional Axiom session tag, or ``None`` if unset."""
        return self._session_id

    @property
    def wallet_address(self) -> Optional[str]:
        """The Smart Account address the relay tags outgoing writes with."""
        return self._wallet_address

    # ------------------------------------------------------------------
    # Client-wide read pause (#662)
    #
    # Owned here (not on the higher-level ``TotalReclaw`` client) because a
    # ``RelayClient`` lives as long as the process's configured client —
    # shared by the sync-loop hooks and the Hermes async tools — making it
    # the right place for state that must be visible from every call site
    # that shares one relay connection.
    #
    # No lock on ``_read_block`` itself — NOT because this is single-threaded
    # (it isn't: Hermes sync hooks run on the ``loop_runner`` background
    # thread's event loop while async tools run on the host's own loop, so
    # ``self._read_block`` genuinely is read/written from more than one
    # thread). Every write to it is a single Python attribute assignment
    # (atomic under the GIL) of a fully-formed, immutable-in-practice
    # ``ReadBlockState``, and every race on it is benign:
    #   * A 2xx response on one thread clearing a block (``_clear_read_block``)
    #     that a denial on another thread just set: worst case is one extra
    #     HTTP call gets through during the overlap instead of being
    #     short-circuited — never a crash, never a stuck state. Set and clear
    #     both take ``_read_block_lock`` so they serialize: whichever runs
    #     last wins, and a clear can't be undone by a set that read ``prev``
    #     before it.
    #   * Two threads both finding the deadline passed and both probing
    #     concurrently (``read_block()`` returns ``None`` for both): worst
    #     case is one redundant HTTP call, and whichever response lands last
    #     wins (either both clear it, or both reuse/extend the same episode
    #     via ``_set_read_block``'s ``prev is not None`` branch).
    # ``_set_read_block`` IS a read-modify-write (it reads ``prev``, then
    # either reuses its episode or increments ``_read_block_episode_counter``
    # and assigns a new record). That sequence (and ``_clear_read_block``) runs under
    # ``_read_block_lock`` so two concurrent first denials cannot both mint
    # an episode (which would log the once-per-episode WARNING twice or
    # reuse an id). Readers (``read_block`` / ``read_block_episode`` /
    # ``read_block_record``) stay lock-free: they read the one attribute
    # once, so they never see a torn record.
    # ------------------------------------------------------------------
    def read_block(self) -> Optional[ReadBlockState]:
        """The active read-pause episode, or ``None`` once its deadline has
        passed.

        The underlying episode record is *kept* past the deadline (not
        cleared) so a re-probe that blocks again reuses the same episode id
        — only a successful response (``_clear_read_block``) starts a fresh
        episode. See ``_set_read_block``. Use :meth:`read_block_episode` to
        observe that underlying record independently of the deadline (e.g.
        to distinguish "the pause expired but we haven't yet probed
        successfully" from "a success genuinely cleared it").
        """
        blk = self._read_block
        if blk is None:
            return None
        if time.monotonic() >= blk.paused_until:
            return None
        return blk

    def read_block_episode(self) -> Optional[int]:
        """The episode id of the current read-pause record, or ``None``.

        Unlike :meth:`read_block`, this does NOT go ``None`` just because
        the pause deadline has passed — it only goes ``None`` when there has
        never been a block, or the last one was cleared by an actual
        successful response (``_clear_read_block``). This is the signal a
        caller must use to tell "still the same unresolved episode, just
        past its re-probe deadline" apart from "recovered" — using
        :meth:`read_block` for that check produces a **false-recovery
        loop**: it goes ``None`` on every deadline expiry even when the very
        next probe re-blocks, so a naive "``read_block`` is ``None`` -> tell
        the user it's working again" falsely announces recovery every
        re-probe window.
        """
        blk = self._read_block
        return blk.episode if blk is not None else None

    def read_block_record(self) -> Optional[ReadBlockState]:
        """The read-pause episode record, kept past its re-probe deadline.

        Same record :meth:`read_block_episode` reports the id of: ``None``
        only when there was never a block or a success cleared it. Use it
        when the denial details (kind, until, upgrade URL) are needed for an
        account that is still denied during the re-probe gap.
        """
        return self._read_block

    def _set_read_block(self, err: RelayReadBlocked) -> None:
        now_utc = datetime.now(timezone.utc)
        pause_s = _pause_seconds(err, _REPROBE_DEFAULT_S if self._strict else None)
        paused_until_utc = now_utc + timedelta(seconds=pause_s)
        with self._read_block_lock:
            with _refused_lock:
                self._read_block_seq = _next_refusal()
            prev = self._read_block
            if prev is not None:
                # Re-block within the same episode (the prior episode was
                # never cleared by a success).
                episode = prev.episode
                since_utc = prev.since_utc
            else:
                self._read_block_episode_counter += 1
                episode = self._read_block_episode_counter
                since_utc = now_utc
            self._read_block = ReadBlockState(
                error=err,
                paused_until=time.monotonic() + pause_s,
                paused_until_utc=paused_until_utc,
                since_utc=since_utc,
                episode=episode,
            )
        # Log after releasing the lock (handler I/O must not stall a
        # contending thread or an event loop).
        until_s = paused_until_utc.strftime("%Y-%m-%d %H:%M:%S")
        if prev is not None:
            # DEBUG to avoid errors.log spam on re-blocks.
            logger.debug(
                "TotalReclaw: relay reads re-blocked (%s) within episode %d, "
                "until %s UTC",
                err.kind,
                episode,
                until_s,
            )
        else:
            logger.warning(
                "TotalReclaw: relay reads paused (%s) until %s UTC; recall "
                "will show a notice",
                err.kind,
                until_s,
            )

    def _clear_read_block(self, sent_at: Optional[int] = None) -> None:
        """Called on any 2xx ``/v1/subgraph`` response, with
        :func:`refusals_so_far` from before it was sent: an older request does
        not end a later pause. The next block (if any) starts a new episode."""
        with self._read_block_lock:
            if sent_at is None or getattr(self, "_read_block_seq", 0) <= sent_at:
                self._read_block = None

    def _base_headers(self) -> dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "X-TotalReclaw-Client": _client_header_value(self._client_id),
            INDEX_SCHEME_HEADER: INDEX_SCHEME_VALUE,
        }
        if self._is_test:
            headers["X-TotalReclaw-Test"] = "true"
        # Forward QA-scoped session tag for Axiom log tracing (if set).
        # Matches the relay's expected header name and the semantic the
        # plugin used before the v1 env cleanup.
        if self._session_id:
            headers["X-TotalReclaw-Session"] = self._session_id
        return headers

    def _login_headers(self) -> dict[str, str]:
        headers = {"X-TotalReclaw-Client": _client_header_value(self._client_id)}
        if self._is_test:
            headers["X-TotalReclaw-Test"] = "true"
        if self._session_id:
            headers["X-TotalReclaw-Session"] = self._session_id
        return headers

    async def register(self, auth_key_hash: str, salt_hex: str) -> str:
        http = await self._get_http()
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            "X-TotalReclaw-Client": _client_header_value(self._client_id),
        }
        if self._is_test:
            headers["X-TotalReclaw-Test"] = "true"
        if self._session_id:
            headers["X-TotalReclaw-Session"] = self._session_id
        resp = await ask(lambda **kw: http.post(
            f"{self._relay_url}/v1/register",
            headers=headers,
            json={"auth_key_hash": auth_key_hash, "salt": salt_hex},
            **kw,
        ))
        resp.raise_for_status()
        return resp.json()["user_id"]

    async def query_subgraph(
        self, query: str, variables: dict[str, Any], chain: Optional[str] = None,
    ) -> dict[str, Any]:
        # Read-denial surfacing (#662) — an active pause means NO HTTP call.
        # Once one call is blocked, every ``query_subgraph`` call site gets a
        # zero-HTTP typed-error failure until the pause window expires: this
        # is what stops a recall's trapdoor-chunk fan-out (plus dedup /
        # contradiction / confirm-indexed) from re-hitting an already-denied
        # relay. See docs/specs/totalreclaw/read-error-surfacing.md §4.2-4.3.
        blk = self.read_block()
        if blk is not None:
            logger.debug(
                "subgraph read short-circuited (%s paused until %s UTC)",
                blk.error.kind,
                blk.paused_until_utc.strftime("%Y-%m-%d %H:%M:%S"),
            )
            # ``with_traceback(None)`` — this same exception instance can be
            # raised many times across an episode; reset the traceback each
            # time so it doesn't grow unbounded.
            raise blk.error.with_traceback(None)

        http = await self._get_http()
        params = {}
        if chain:
            params["chain"] = chain
        # The relay routes /v1/subgraph by looking up this wallet's tier,
        # reading the wallet from the ``X-Wallet-Address`` header and
        # *failing open to free* when it is absent. Both tiers are on Gnosis
        # since ops-1 (#283), but the routing is still per-tier, and the
        # wallet also keys per-wallet read accounting and rate limits. Back
        # when free routed to Base Sepolia, omitting the header sent Pro
        # reads to the wrong subgraph — the recall-returns-nothing bug
        # (#486). Mirror the write path (``submit_userop``) and always send
        # the wallet so reads track the same routing as writes.
        headers = self._base_headers()
        if self._wallet_address:
            headers["X-Wallet-Address"] = self._wallet_address
        stop_if_silent()  # not a failure to back off for
        probing = enter_route(self._relay_url, "subgraph")
        sent_at = refusals_so_far()
        try:
            resp = await self.auth.send(lambda h: ask(lambda **kw: http.post(
                f"{self._relay_url}/v1/subgraph",
                headers=h,
                json={"query": query, "variables": variables},
                params=params,
                **kw,
            ), "search"), headers)
        except RelayClientTooOld as exc:  # the sign-in was refused
            note_refused(self._relay_url, "subgraph")
            self._set_read_block(exc)
            raise
        except httpx.TransportError as exc:
            # Network error or timeout: the relay is unreachable. Background
            # steps back off (``read_backoff``); this call still fails as before.
            read_backoff.record_failure(type(exc).__name__)
            raise
        finally:
            if probing:
                leave_route(self._relay_url, "subgraph")
        if resp.is_success:
            note_accepted(self._relay_url, "subgraph", sent_at)
            self._clear_read_block(sent_at)
            body = resp.json()
            # Only a body with data is proof the subgraph answered: a 200 with
            # ``errors`` and no data must not clear a backoff (nor set one: the
            # client cannot tell a query error from an upstream failure here).
            if isinstance(body, dict) and body.get("data") is not None:
                read_backoff.reset()
            return body
        err = _classify_subgraph_error(resp)
        if isinstance(err, RelayClientTooOld):
            note_refused(self._relay_url, "subgraph")
        if isinstance(err, RelayReadBlocked):
            self._set_read_block(err)  # quota / 429: the read pause, not the backoff
        elif resp.status_code >= 500:
            read_backoff.record_failure(f"HTTP {resp.status_code}")
        raise err

    async def submit_userop(self, json_rpc_body: dict[str, Any]) -> dict[str, Any]:
        http = await self._get_http()
        headers = self._base_headers()
        if self._wallet_address:
            headers["X-Wallet-Address"] = self._wallet_address
        with bundler_route(self._relay_url, str(json_rpc_body.get("method"))) as note:
            resp = await self.auth.send(lambda h: http.post(
                f"{self._relay_url}/v1/bundler",
                headers=h,
                json=json_rpc_body,
            ), headers)
            note(resp)
        return resp.json()

    async def get_billing_status(self) -> BillingStatus:
        http = await self._get_http()
        params = {}
        if self._wallet_address:
            params["wallet_address"] = self._wallet_address
        resp = await self.auth.send(lambda h: ask(lambda **kw: http.get(
            f"{self._relay_url}/v1/billing/status",
            headers=h,
            params=params,
            **kw,
        )), self._base_headers())
        if is_client_too_old(resp):
            raise RelayClientTooOld(resp, error_code=_error_code(resp))
        resp.raise_for_status()
        data = resp.json()
        if not isinstance(data, dict) or "tier" not in data:
            raise SubgraphQueryError("billing answer has no account data")
        features = None
        if data.get("features"):
            f = data["features"]
            features = BillingFeatures(
                llm_dedup=f.get("llm_dedup", False),
                custom_extract_interval=f.get("custom_extract_interval", False),
                min_extract_interval=f.get("min_extract_interval"),
                extraction_interval=f.get("extraction_interval"),
                max_facts_per_extraction=f.get("max_facts_per_extraction"),
                max_candidate_pool=f.get("max_candidate_pool"),
                recall_top_k=f.get("recall_top_k"),
                latest_stable_python=f.get("latest_stable_python"),
            )
        return BillingStatus(
            tier=data["tier"],
            free_writes_used=data.get("free_writes_used", 0),
            free_writes_limit=data.get("free_writes_limit", 0),
            expires_at=data.get("expires_at"),
            features=features,
            resets_at=data.get("resets_at") if isinstance(data.get("resets_at"), str) else None,
            upgrade_writes_limit=_optional_int(data.get("upgrade_writes_limit")),
            write_grace=_optional_int(data.get("write_grace")),
        )

    async def create_checkout(self) -> CheckoutResponse:
        http = await self._get_http()
        resp = await self.auth.send(lambda h: ask(lambda **kw: http.post(
            f"{self._relay_url}/v1/billing/checkout",
            headers=h,
            json={"wallet_address": self._wallet_address, "tier": "pro"},
            **kw,
        )), self._base_headers())
        resp.raise_for_status()
        data = resp.json()
        # The relay returns HTTP 200 even on its own error path, with
        # ``{success: false, error_code, error_message}`` and NO
        # ``checkout_url`` (see relay src/routes/billing.ts). Detect that and
        # raise a readable error instead of a bare ``KeyError: 'checkout_url'``.
        checkout_url = data.get("checkout_url")
        if not checkout_url:
            raise RuntimeError(f"relay checkout failed: {_refusal_word(data)}")
        # ``session_id`` is optional — the relay does not send it.
        return CheckoutResponse(checkout_url=checkout_url, session_id=data.get("session_id"))

    async def create_topup(self, pack: str) -> CheckoutResponse:
        """Create a one-time top-up Checkout session (#392).

        ``pack`` is the facts count (``"1000"`` | ``"5000"`` | ``"10000"``).
        Mirrors :meth:`create_checkout` but hits ``/v1/billing/topup``
        (mode='payment'); the relay credits ``topup_writes_purchased`` via the
        Stripe webhook on completion.
        """
        http = await self._get_http()
        resp = await self.auth.send(lambda h: ask(lambda **kw: http.post(
            f"{self._relay_url}/v1/billing/topup",
            headers=h,
            json={"wallet_address": self._wallet_address, "pack": pack},
            **kw,
        )), self._base_headers())
        resp.raise_for_status()
        data = resp.json()
        checkout_url = data.get("checkout_url")
        if not checkout_url:
            raise RuntimeError(f"relay top-up failed: {_refusal_word(data)}")
        return CheckoutResponse(checkout_url=checkout_url, session_id=data.get("session_id"))

    async def close(self):
        """Close this loop's client, and one assigned outside any loop.

        ``aclose`` is loop-bound, so other loops' clients stay with their loops.
        """
        if self._strict:
            await self.auth.close()
        # Taken out before the await: a call made meanwhile gets a new client.
        own = self._http_per_loop.pop(asyncio.get_running_loop(), None)
        override, self._http_override = self._http_override, None
        for client in (own, override):
            if client is not None and not client.is_closed:
                try:
                    await client.aclose()
                except Exception:  # pragma: no cover — best-effort teardown
                    pass
