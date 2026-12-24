"""pair.remote_client — gateway-side WebSocket client for the relay-brokered
pair flow (rc.10).

Design blueprint:
  docs/plans/2026-04-23-rc.10-relay-brokered-pair.md (internal repo).

Flow (this file implements the gateway half):

  1. Generate an ephemeral x25519 keypair (``pair.crypto.generate_gateway_keypair``).
  2. Open a short-lived WebSocket to ``wss://<relay>/pair/session/open``.
  3. Send ``{type: "open", gateway_pubkey, pin, client_id}``.
  4. Receive ``{type: "opened", token, short_url, expires_at}`` — use these
     to build the user-facing pair URL (token + ``#pk=<gateway_pubkey>``).
  5. Block on the WebSocket until the relay pushes
     ``{type: "forward", client_pubkey, nonce, ciphertext}``.
  6. Decrypt locally via ``pair.crypto.decrypt_pairing_payload`` using the
     gateway's private key. If decrypt succeeds + phrase is valid, call the
     ``complete_pairing`` handler (writes credentials.json).
  7. Send ``{type: "ack"}`` back — plus ``wallet_address`` (the paired
     Smart Account, public) when known, so the relay can show the account's
     plan on the pair page (totalreclaw-relay#79). Close the WebSocket.

Phrase-safety invariants preserved:
  - Relay sees only ciphertext; it cannot derive the symmetric key without
    the gateway's private key.
  - The gateway pubkey transits the relay as a label in the open frame so
    the relay can display the session, but is ALSO bound into the URL
    fragment the user opens — the fragment never hits the relay.
  - Phrase NEVER enters any logs. PIN is never logged.
  - No ``TOTALRECLAW_PAIR_RELAY_URL`` credentials are required — auth is
    the single-use PIN + 5-minute TTL + gateway ECDH private key.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

from cryptography.exceptions import InvalidTag

from ..phrase_account import entered_phrase, phrase_status
from ..tls_info import log_tls_notice_once
from .crypto import decrypt_pairing_payload, generate_gateway_keypair, GatewayKeypair


logger = logging.getLogger(__name__)


def _consume_task_exception(task: "asyncio.Future") -> None:
    """Mark a background task's exception as retrieved.

    The wallet resolver may fail before we cancel it; without this, asyncio
    logs "Task exception was never retrieved" when the task is collected.
    """
    if not task.cancelled():
        task.exception()


# Default relay endpoint. Production by default — both stable AND RC
# Python clients install + pair against ``api.totalreclaw.xyz`` unless the
# user opts into staging via env. This mirrors the documented contract in
# ``docs/guides/hermes-setup.md`` (default = prod; staging = QA-only opt-in
# via ``TOTALRECLAW_SERVER_URL``). ``TOTALRECLAW_PAIR_RELAY_URL`` and
# ``TOTALRECLAW_RELAY_URL`` can also move the pairing URL (see
# ``_resolve_relay_url``), but they do not move reads and writes.
#
# History: prior to 2.3.6rc5 this constant was hardcoded to the staging
# relay, which silently routed real-user pair sessions through staging
# even when no env vars were set. Auto-QA 2026-05-11 (F1 finding) flagged
# the drift between the guide's documented default and the package
# behaviour. 2.3.6rc5 aligns them.
DEFAULT_RELAY_URL = "wss://api.totalreclaw.xyz"


#: Upper bound on how long the ack waits for the Smart Account address
#: (``resolve_wallet_address`` runs in parallel with ``complete_pairing``, so
#: this only bites when the RPC is slower than registration + the write).
WALLET_RESOLVE_TIMEOUT_S = 3.0

_WALLET_RE = re.compile(r"0x[0-9a-fA-F]{40}")
_NACK_CODE_RE = re.compile(r"[a-z0-9_]{1,64}")


def _clean_wallet(value: Any) -> Optional[str]:
    """Lowercased ``0x`` + 40-hex address, or ``None``."""
    if isinstance(value, str) and _WALLET_RE.fullmatch(value):
        return value.lower()
    return None


def _completion_active(result: Any) -> bool:
    return isinstance(result, dict) and result.get("state") == "active"


def _nack_code(result: Any) -> str:
    """The nack ``error`` for a non-active completion. Only short snake_case
    codes pass through: handlers put ``str(exception)`` in ``error``, which
    must not leave the machine."""
    error = result.get("error") if isinstance(result, dict) else None
    if isinstance(error, str) and _NACK_CODE_RE.fullmatch(error):
        return error
    return "completion_failed"


async def _nack_and_close(ws: Any, code: str) -> None:
    try:
        await ws.send(json.dumps({"type": "nack", "error": code}))
    except Exception:
        pass
    finally:
        try:
            await ws.close()
        except Exception:
            pass


async def _await_wallet(task: "Optional[asyncio.Task]", deadline: float) -> Optional[str]:
    """Best-effort: the task's address if it lands before ``deadline``."""
    if task is None:
        return None
    remaining = deadline - asyncio.get_running_loop().time()
    try:
        return _clean_wallet(await asyncio.wait_for(task, timeout=max(0.0, remaining)))
    except Exception:  # timeout, cancellation, resolver error — all "unknown"
        return None


def _wallet_of_key(bundle) -> Optional[str]:
    """The Smart Account of the bundle's signing key, or ``None``."""
    try:
        from eth_account import Account

        from totalreclaw.client import smart_account_of_owner

        if bundle.signing.kind != "owner-eoa":
            return None
        return smart_account_of_owner(Account.from_key(bundle.signing.private_key).address)
    except Exception:  # noqa: BLE001 — the plain ack then
        return None


async def resolve_paired_smart_account(phrase: str) -> Optional[str]:
    """Default ``resolve_wallet_address`` for call sites: the CREATE2 Smart
    Account for ``phrase`` via the factory ``eth_call``, or ``None`` on any
    failure (never the EOA fallback ``client._derive_smart_account_address``
    uses)."""
    from totalreclaw.client import derive_smart_account_address_strict

    return await derive_smart_account_address_strict(phrase)


def _decode_utf8(payload: bytes) -> Optional[str]:
    """``None`` if ``payload`` is not UTF-8. The caller raises its own error."""
    try:
        return payload.decode("utf-8")
    except UnicodeDecodeError:
        return None


async def _refuse_bad_utf8(ws: Any) -> None:
    """Nack, close and raise a fixed error."""
    try:
        await ws.send(json.dumps({"type": "nack", "error": "bad_utf8"}))
    finally:
        try:
            await ws.close()
        except Exception:
            pass
    raise ValueError("pair.relay: the payload is not valid UTF-8")


@dataclass
class RemotePairSession:
    """Handle returned by :func:`open_remote_pair_session`. Carries the
    user-facing URL + PIN + keypair + a live WebSocket handle."""

    url: str = field(repr=False)
    pin: str = field(repr=False)
    token: str = field(repr=False)
    expires_at: str
    keypair: GatewayKeypair = field(repr=False)
    _ws: Any  # websockets.WebSocketClientProtocol — typed Any to avoid hard import
    #: Replace-mode session: the page makes the user confirm that this pairing
    #: replaces the account already on this agent, and the upload is refused
    #: unless the relay forwards that confirmation.
    replace: bool = False


class ReplaceNotSupportedError(RuntimeError):
    """The relay did not acknowledge a replace-mode session (an older relay
    whose page cannot ask the user to confirm a replacement)."""


def _default_pin() -> str:
    """Uniform 6-digit PIN."""
    return f"{secrets.randbelow(1_000_000):06d}"


def _default_client_id() -> str:
    """Fresh per-session client id — opaque to the relay."""
    return f"gw-{secrets.token_hex(8)}"


def _http_to_ws(url: str) -> str:
    """Convert ``https://`` → ``wss://`` and ``http://`` → ``ws://``.

    The server-URL env vars (``TOTALRECLAW_SERVER_URL``, and the
    pairing-only ``TOTALRECLAW_RELAY_URL``) take ``https://`` URLs
    (matching the relay's HTTP entrypoint), but
    ``open_remote_pair_session`` needs a WebSocket-shape URL to dial.
    Strip + replace the scheme so users don't have to remember which
    env var takes which prefix.
    """
    if url.startswith("https://"):
        return "wss://" + url[len("https://") :]
    if url.startswith("http://"):
        return "ws://" + url[len("http://") :]
    return url  # already wss:// / ws:// or unprefixed


def _resolve_relay_url() -> str:
    """Resolve the pair relay URL using a 4-tier env cascade.

    Cascade (highest priority first):

    1. ``TOTALRECLAW_PAIR_RELAY_URL`` — pair-specific override. Used by
       integration tests + self-hosters pointing the pair flow at a
       relay distinct from the main TR server.
    2. ``TOTALRECLAW_SERVER_URL`` — the canonical server URL env the
       rest of the Python client reads (``relay.py``, ``onboarding.py``,
       ``hermes/hooks.py``, ``hermes/pair_tool.py``). Honoured here so
       pair behaviour matches the rest of the client. Auto-converted
       from ``https://``/``http://`` to ``wss://``/``ws://``.
    3. ``TOTALRECLAW_RELAY_URL`` — pairing-only fallback. It is NOT an
       alias for ``TOTALRECLAW_SERVER_URL``: ``relay.py`` (reads and
       writes) never reads it, so a deployment that sets only this
       variable pairs against that relay but stores and recalls on the
       production default. Kept for deployments that already set it.
       Auto-scheme-converted.
    4. ``DEFAULT_RELAY_URL`` — production (``wss://api.totalreclaw.xyz``).

    Why the cascade exists (2.3.6rc5): the F1 finding in auto-QA on
    2026-05-11 was that this function silently fell through to staging
    even when the user / guide expected prod. The cascade honours the
    pairing overrides and ``TOTALRECLAW_SERVER_URL``, in priority order,
    before falling back to the prod default.
    """
    v = os.environ.get("TOTALRECLAW_PAIR_RELAY_URL")
    if v:
        return v.rstrip("/")
    v = os.environ.get("TOTALRECLAW_SERVER_URL")
    if v:
        return _http_to_ws(v.rstrip("/"))
    v = os.environ.get("TOTALRECLAW_RELAY_URL")
    if v:
        return _http_to_ws(v.rstrip("/"))
    return DEFAULT_RELAY_URL.rstrip("/")


def _build_user_url(relay_base: str, token: str, pk_b64: str) -> str:
    """Assemble the user-facing pair URL.

    Converts ``wss://`` -> ``https://`` and ``ws://`` -> ``http://`` for the
    URL the user opens in a browser. The gateway pubkey lives in the URL
    fragment so it never hits relay logs.
    """
    http_base = relay_base
    if http_base.startswith("wss://"):
        http_base = "https://" + http_base[len("wss://") :]
    elif http_base.startswith("ws://"):
        http_base = "http://" + http_base[len("ws://") :]
    return f"{http_base}/pair/p/{token}#pk={pk_b64}"


async def open_remote_pair_session(
    *,
    relay_base_url: Optional[str] = None,
    pin: Optional[str] = None,
    client_id: Optional[str] = None,
    mode: Optional[str] = None,
    replace: bool = False,
) -> RemotePairSession:
    """Open a pair session on the relay. Returns handle with URL + PIN.

    ``mode`` — optional UI hint forwarded to the relay. One of:
      - ``"generate"`` — pair page shows only the "generate new phrase" panel.
      - ``"import"``   — pair page shows only the "paste existing phrase" panel.
      - ``"either"``   — pair page shows both with a tab switcher (user picks).
      - ``None``       — omit from the open frame; relay defaults to ``either``.

    ``replace`` — open the session in replace mode: the relay's page warns
    that this pairing replaces the account already on this agent and only
    submits once the user ticks a confirmation box. Raises
    :class:`ReplaceNotSupportedError` when the relay's ``opened`` reply does
    not echo ``replace: true`` (it predates replace mode, so its page would
    not ask the user).

    The caller is expected to:
      - Relay ``session.url`` + ``session.pin`` to the user via chat.
      - Then call :func:`await_phrase_upload` on the returned handle to
        block until the user completes the browser flow (or the TTL lapses).
    """
    import websockets

    base = (relay_base_url or _resolve_relay_url()).rstrip("/")
    ws_url = f"{base}/pair/session/open"
    actual_pin = pin or _default_pin()
    actual_client_id = client_id or _default_client_id()
    keypair = generate_gateway_keypair()

    log_tls_notice_once()  # #925: no RelayClient exists yet during pairing
    ws = await websockets.connect(ws_url, open_timeout=10, close_timeout=5)
    try:
        open_frame: dict[str, Any] = {
            "type": "open",
            "gateway_pubkey": keypair.pk_b64,
            "pin": actual_pin,
            "client_id": actual_client_id,
        }
        if mode in ("generate", "import", "either"):
            open_frame["mode"] = mode
        if replace:
            open_frame["replace"] = True
        await ws.send(json.dumps(open_frame))
        raw = await asyncio.wait_for(ws.recv(), timeout=10)
        msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
    except Exception:
        try:
            await ws.close()
        except Exception:
            pass
        raise

    if msg.get("type") == "error":
        err = str(msg.get("error") or "relay_error")
        try:
            await ws.close()
        except Exception:
            pass
        raise RuntimeError(f"pair.relay: session/open failed: {err}")

    if msg.get("type") != "opened":
        try:
            await ws.close()
        except Exception:
            pass
        raise RuntimeError(
            f"pair.relay: unexpected response type '{msg.get('type')}'"
        )

    if replace and msg.get("replace") is not True:
        try:
            await ws.close()
        except Exception:
            pass
        raise ReplaceNotSupportedError(
            "pair.relay: this relay does not support confirmed account "
            "replacement yet"
        )

    token = str(msg["token"])
    expires_at = str(msg["expires_at"])
    user_url = _build_user_url(base, token, keypair.pk_b64)

    logger.info(
        "pair.remote_client: session opened token=%s… client_id=%s",
        token[:8],
        actual_client_id,
    )

    return RemotePairSession(
        url=user_url,
        pin=actual_pin,
        token=token,
        expires_at=expires_at,
        keypair=keypair,
        _ws=ws,
        replace=replace,
    )


# Complete-pairing handler signature (mirrors the local-server form).
CompleteHandler = Callable[[str], Awaitable[dict]]

# Option E Phase 2 / #581 (P2-10 — the cred-12 leaf). Bundle-completion
# handler signature — receives an already core-validated
# ``totalreclaw.bundle.DerivedBundle`` rather than a phrase string.
CompleteBundleHandler = Callable[[Any], Awaitable[dict]]

#: Payload types this function understands. Anything else on the wire is a
#: forward-compatible value from a newer relay/SPA this build doesn't know
#: about yet — rejected loudly (never silently treated as legacy-mnemonic;
#: see derived-bundle-v1.md §4.7's "unknown version -> loud error" pattern,
#: which applies equally to an unknown *payload_type* discriminant).
_KNOWN_PAYLOAD_TYPES = frozenset({"legacy-mnemonic", "derived-bundle-v1"})


async def await_phrase_upload(
    session: RemotePairSession,
    *,
    complete_pairing: CompleteHandler,
    complete_pairing_bundle: Optional[CompleteBundleHandler] = None,
    phrase_validator: Optional[Callable[[str], bool]] = None,
    timeout_s: float = 300.0,
    resolve_wallet_address: Optional[Callable[[str], Awaitable[Optional[str]]]] = None,
    wallet_timeout_s: float = WALLET_RESOLVE_TIMEOUT_S,
) -> dict:
    """Block until the relay pushes the encrypted payload, then decrypt and
    persist via ``complete_pairing`` / ``complete_pairing_bundle``.

    ``complete_pairing`` is async — it receives the decrypted phrase as a
    plain string and is expected to write credentials.json + return a dict
    like ``{"state": "active", "account_id": "0x..."}``. The return value
    is forwarded back to the caller. This is the ``payload_type ==
    "legacy-mnemonic"`` (or absent — the default today) path, unchanged.

    ``complete_pairing_bundle`` (Option E Phase 2 / #581, P2-10) is the
    ``payload_type == "derived-bundle-v1"`` sibling: it receives an
    already core-validated ``totalreclaw.bundle.DerivedBundle`` (this
    function calls ``totalreclaw.bundle.parse_bundle_v1`` on the decrypted
    plaintext before invoking it — malformed bundle JSON never reaches the
    handler) and returns the same result-dict shape. **Optional** — a
    caller that only handles phrases (every existing call site except
    ``pair/completion_sidecar.py``) omits it, and a bundle payload_type
    then nacks loudly with ``unsupported_payload_type`` rather than being
    silently mishandled as a phrase.

    ``phrase_validator`` checks the phrase (words, count, checksum). Defaults to core's
    status check, the same as the local HTTP server. Only applies to the
    ``legacy-mnemonic`` path.

    ``resolve_wallet_address`` (optional, totalreclaw-relay#79) maps the
    validated phrase to the paired Smart Account address. It is started in
    parallel with ``complete_pairing`` and awaited for at most
    ``wallet_timeout_s`` before the ack; the address rides on the ack as
    ``wallet_address`` only when the completion returned
    ``state == "active"``. It MUST return ``None`` rather than a fallback
    (never the EOA). Any failure or timeout just sends the plain ack. The
    bundle path needs no resolver: the address is computed from the bundle's signing key.

    **Note on today's relay:** as of Phase 2's P2-0 pre-flight, the relay
    does not yet forward a ``payload_type`` field on the pair envelope at
    all (`totalreclaw-relay`#pending — additive plumbing tracked
    separately, P2-11). Until that lands, ``msg.get("payload_type")`` is
    always absent in production and this function always takes the
    ``legacy-mnemonic`` branch — the ``derived-bundle-v1`` branch below is
    exercised by unit tests against a fixture ``msg``, not live traffic.
    """

    def _default_validate(p: str) -> bool:
        return phrase_status(p) == "valid"

    validate = phrase_validator or _default_validate
    ws = session._ws

    try:
        raw = await asyncio.wait_for(ws.recv(), timeout=timeout_s)
    except asyncio.TimeoutError:
        try:
            await ws.close()
        except Exception:
            pass
        raise RuntimeError("pair.relay: phrase upload timed out")
    except Exception as err:
        try:
            await ws.close()
        except Exception:
            pass
        raise RuntimeError(f"pair.relay: websocket error while awaiting forward: {err}")

    msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
    if msg.get("type") != "forward":
        try:
            await ws.send(json.dumps({"type": "nack", "error": "expected_forward"}))
        finally:
            try:
                await ws.close()
            except Exception:
                pass
        raise RuntimeError(f"pair.relay: unexpected frame '{msg.get('type')}'")

    # Replace-mode sessions only proceed on the user's confirmation from the
    # pairing page, forwarded by the relay. Checked before decrypting, so an
    # unconfirmed upload is never even opened.
    if session.replace and msg.get("replace_confirmed") is not True:
        try:
            await ws.send(json.dumps({"type": "nack", "error": "replace_not_confirmed"}))
        finally:
            try:
                await ws.close()
            except Exception:
                pass
        raise RuntimeError(
            "pair.relay: replacement was not confirmed on the pairing page"
        )

    client_pubkey = msg.get("client_pubkey")
    nonce = msg.get("nonce")
    ciphertext = msg.get("ciphertext")
    # Optional audit-only field. Carries "generate" | "import" so the
    # gateway can log WHICH UI path the browser used, without branching
    # on it — decrypt + completion are mode-agnostic. Anything else is
    # ignored (not rejected; the relay validates enum membership upstream).
    forward_mode = msg.get("mode")
    if forward_mode not in ("generate", "import"):
        forward_mode = None

    # Option E Phase 2 / #581 (P2-10). Absent -> "legacy-mnemonic" (today's
    # only shipped shape — derived-bundle-v1.md §5's table). An unrecognised
    # NON-absent value is a forward-compatible payload this build doesn't
    # understand yet — reject loudly rather than guess which branch to take.
    payload_type = msg.get("payload_type")
    if payload_type is None:
        payload_type = "legacy-mnemonic"
    if payload_type not in _KNOWN_PAYLOAD_TYPES:
        try:
            await ws.send(json.dumps({"type": "nack", "error": "unknown_payload_type"}))
        finally:
            try:
                await ws.close()
            except Exception:
                pass
        raise RuntimeError("pair.relay: unrecognised payload_type")

    if not isinstance(client_pubkey, str) or not isinstance(nonce, str) or not isinstance(
        ciphertext, str
    ):
        try:
            await ws.send(json.dumps({"type": "nack", "error": "bad_forward_body"}))
        finally:
            try:
                await ws.close()
            except Exception:
                pass
        raise RuntimeError("pair.relay: forward frame missing required fields")

    # Decrypt locally (ciphertext + shared secret derivation never leave this host).
    try:
        plaintext = decrypt_pairing_payload(
            sk_gateway_b64=session.keypair.sk_b64,
            pk_device_b64=client_pubkey,
            sid=session.token,
            nonce_b64=nonce,
            ciphertext_b64=ciphertext,
        )
    except (InvalidTag, ValueError) as err:
        logger.warning(
            "pair.remote_client: decrypt failed for token=%s…: %s",
            session.token[:8],
            type(err).__name__,
        )
        try:
            await ws.send(json.dumps({"type": "nack", "error": "decrypt_failed"}))
        finally:
            try:
                await ws.close()
            except Exception:
                pass
        raise

    bundle_wallet: Optional[str] = None
    wallet_task: "Optional[asyncio.Task]" = None
    wallet_deadline = 0.0

    if payload_type == "derived-bundle-v1":
        # Option E Phase 2 / #581 (P2-10). The inner plaintext IS the
        # bundle JSON itself (not a phrase) — see derived-bundle-v1.md §5.
        bundle_json = _decode_utf8(plaintext)
        plaintext = b"\x00" * len(plaintext)  # noqa: F841 — best-effort scrub
        if bundle_json is None:
            await _refuse_bad_utf8(ws)

        from totalreclaw.bundle import parse_bundle_v1

        try:
            bundle = parse_bundle_v1(bundle_json)
        except ValueError as err:
            # Never persist a bundle that did not validate — reject loudly,
            # nothing written anywhere. parse_bundle_v1 runs every §4.7
            # invariant (malformed hex, unknown signing.kind, an owner-eoa
            # bundle carrying a grant, address/private-key mismatch, ...).
            logger.warning(
                "pair.remote_client: bundle validation failed for token=%s…: %s",
                session.token[:8],
                type(err).__name__,
            )
            try:
                await ws.send(json.dumps({"type": "nack", "error": "invalid_bundle"}))
            finally:
                try:
                    await ws.close()
                except Exception:
                    pass
            raise
        finally:
            bundle_json = ""  # noqa: F841 — drop our reference

        if complete_pairing_bundle is None:
            # This caller only handles phrases — never silently mishandle a
            # bundle payload as one.
            try:
                await ws.send(json.dumps({"type": "nack", "error": "unsupported_payload_type"}))
            finally:
                try:
                    await ws.close()
                except Exception:
                    pass
            raise RuntimeError(
                "pair.relay: received payload_type=derived-bundle-v1 but this "
                "call site has no complete_pairing_bundle handler"
            )

        bundle_wallet = _wallet_of_key(bundle)  # computed, not read from the bundle
        try:
            result = await complete_pairing_bundle(bundle)
        except Exception as err:
            logger.error(
                "pair.remote_client: complete_pairing_bundle raised: %s", type(err).__name__
            )
            try:
                await ws.send(json.dumps({"type": "nack", "error": "completion_failed"}))
            finally:
                try:
                    await ws.close()
                except Exception:
                    pass
            raise
    else:
        decoded = _decode_utf8(plaintext)
        plaintext = b"\x00" * len(plaintext)  # noqa: F841 — best-effort scrub
        if decoded is None:
            await _refuse_bad_utf8(ws)
        phrase = entered_phrase(decoded)

        if not validate(phrase):
            try:
                await ws.send(json.dumps({"type": "nack", "error": "invalid_mnemonic"}))
            finally:
                try:
                    await ws.close()
                except Exception:
                    pass
            raise RuntimeError("pair.relay: phrase failed BIP-39 validation")

        # Start the (network-bound) address lookup now so it overlaps the
        # completion handler's own network work instead of adding to it.
        if resolve_wallet_address is not None:
            loop = asyncio.get_running_loop()
            wallet_deadline = loop.time() + wallet_timeout_s
            try:
                wallet_task = asyncio.ensure_future(resolve_wallet_address(phrase))
                wallet_task.add_done_callback(_consume_task_exception)
            except Exception:
                wallet_task = None

        try:
            result = await complete_pairing(phrase)
        except Exception as err:
            logger.error(
                "pair.remote_client: complete_pairing raised: %s", type(err).__name__
            )
            if wallet_task is not None:
                wallet_task.cancel()
            try:
                await ws.send(json.dumps({"type": "nack", "error": "completion_failed"}))
            finally:
                try:
                    await ws.close()
                except Exception:
                    pass
            raise
        finally:
            phrase = ""  # noqa: F841 — drop our reference

    if not _completion_active(result):
        # The handler returned (rather than raised) a failure, e.g. the
        # credentials write failed. Nack so the page shows the error instead
        # of "You're all set", as MCP's ``awaitPhraseUpload`` does.
        if wallet_task is not None:
            wallet_task.cancel()
        await _nack_and_close(ws, _nack_code(result))
        logger.warning(
            "pair.relay_nack_sent token=%s… mode=%s",
            session.token[:8],
            forward_mode or "unspecified",
        )
        return result

    # Ack the relay. With a wallet_address the relay can show the paired
    # account's plan on the pair page (200); without one the browser gets the
    # plain 204. The address is public (on-chain) — never phrase material.
    wallet = bundle_wallet or await _await_wallet(wallet_task, wallet_deadline)
    ack_frame: dict = {"type": "ack"}
    if wallet:
        ack_frame["wallet_address"] = wallet
    ack_sent = False
    try:
        await ws.send(json.dumps(ack_frame))
        ack_sent = True
        # Structured event — makes rc.13 gateway-side pair successes
        # grep-able in ``docker compose logs`` alongside the relay's
        # ``pair.respond_success`` event.
        logger.info(
            "pair.relay_ack_sent token=%s… mode=%s wallet=%s",
            session.token[:8],
            forward_mode or "unspecified",
            "yes" if wallet else "no",
        )
    except Exception as err:
        logger.warning(
            "pair.relay_ack_failed token=%s… err=%r",
            session.token[:8],
            err,
        )
    finally:
        try:
            await ws.close()
        except Exception:
            pass

    logger.info(
        "pair.remote_client: session completed token=%s… mode=%s ack=%s",
        session.token[:8],
        forward_mode or "unspecified",
        "ok" if ack_sent else "failed",
    )
    return result


async def pair_via_relay(
    *,
    complete_pairing: CompleteHandler,
    relay_base_url: Optional[str] = None,
    pin: Optional[str] = None,
) -> dict:
    """One-shot convenience: open session, return the handle to the caller
    via the ``initial_callback`` hook, then await the phrase upload and
    run the completion handler.

    Most callers will want to split this into two calls so the agent can
    tell the user the URL + PIN before blocking. See the tool handler in
    ``hermes/pair_tool.py`` for that pattern.
    """
    session = await open_remote_pair_session(
        relay_base_url=relay_base_url,
        pin=pin,
    )
    return await await_phrase_upload(session, complete_pairing=complete_pairing)
