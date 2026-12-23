"""Pair-flow completion handler — writes credentials.json + configures
the Hermes plugin state from the decrypted browser-uploaded phrase.

Split out of ``pair_tool.py`` so the HTTP-server-side code stays free of
any Hermes runtime imports at module-load time. The phrase enters this
module ONCE, gets persisted via ``PluginState.configure``, and never
leaves.

Phrase-safety invariants enforced here:

- NEVER returns the phrase in the :class:`CompletePairingResult`. Only
  ``account_id`` (EOA address, safe) and ``state`` are passed back to the
  HTTP handler, which forwards them to the browser. The browser shows
  the "pairing complete" confirmation; the agent's chat transcript never
  sees the phrase.
- Best-effort zeroization of local variables holding the phrase after
  state configure.
- No logging of phrase content. Only the EOA address (already public)
  and a session-id-fragment prefix are logged.

Session-id attribute compatibility (rc.23 fix for QA finding F4):
this handler gets called from BOTH the local-mode HTTP path
(``..pair.session_store.PairSession`` — has ``.sid``) and the
relay-mode shared completion path (``..pair.remote_client
.RemotePairSession`` — has ``.token``). Pre-rc.23 the helper hard-coded
``session.sid``, which raised ``AttributeError`` on the relay shape.
The fix below uses :func:`_session_id_fragment` to read either
attribute defensively so a single completion handler can serve both
paths.
"""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .state import PluginState
    from ..pair.session_store import PairSession  # noqa: F401 — type-only

from ..pair.http_server import CompletePairingResult

logger = logging.getLogger(__name__)


def _session_id_fragment(session: Any) -> str:
    """Best-effort short identifier for log lines.

    Reads either ``.token`` (``RemotePairSession``) or ``.sid``
    (``PairSession``) — the local handler shape has ``.sid``, the relay
    handshake exposes ``.token``. Returns an 8-char prefix or ``"?"``
    if neither attribute is present / both are empty.

    NEVER raises — log lines must not torpedo a successful pairing.
    """
    candidate = getattr(session, "token", None) or getattr(session, "sid", None)
    if not isinstance(candidate, str) or not candidate:
        return "?"
    return candidate[:8]


def complete_pairing(
    phrase: str,
    session: Any,
    state: "PluginState",
) -> CompletePairingResult:
    """Apply a browser-decrypted phrase to the Hermes plugin state.

    Called from BOTH the local HTTP handler thread and the relay-mode
    completion path. ``state.configure`` is synchronous (writes
    credentials.json, derives the EOA address). The async Smart-Account
    derivation happens lazily on the first remember/recall call.

    ``session`` accepts either a ``PairSession`` (local mode, has
    ``.sid``) or a ``RemotePairSession`` (relay mode, has ``.token``).
    The id is used only for log-line correlation — callers don't need
    the same shape on both paths.
    """
    from .auto_migrate import (
        abort_credentials_replace,
        credentials_file_holds_account,
        finish_credentials_replace,
        preserve_credentials_before_replace,
        stored_text_for,
    )

    from ..credential_provider import credentials_lock

    from ..credential_provider import credentials_lock

    sid_frag = _session_id_fragment(session)
    try:
        phrase = stored_text_for(phrase)
        with credentials_lock():
            with credentials_lock():
                # This path has no replace mode (pair_tool refuses it), but a stored
                # account can appear after the session was opened. Keep it first.
                if credentials_file_holds_account():
                    kept = preserve_credentials_before_replace()
                    try:
                        state.configure(phrase, require_save=True)
                    except Exception:
                        abort_credentials_replace(kept)
                        raise
                    finish_credentials_replace(kept)
                else:
                    state.configure(phrase)
        client = state.get_client()
        eoa = client.eoa_address if client else None
        logger.info(
            "pair-tool: credentials configured for EOA %s (session %s…)",
            eoa or "unknown",
            sid_frag,
        )
        # Provider conformance (#351 §5.4): make TotalReclaw the native Hermes
        # memory provider the moment the user pairs. Installs the
        # MemoryProvider sidecar at the discoverable path and sets
        # ``memory.provider: totalreclaw``; Hermes' built-in memory stays on
        # beside it. Skipped when another provider is active (the setup guide
        # asks the user). Best-effort: a failure here must NEVER fail an
        # otherwise-successful pairing. Touches only config + sidecar files —
        # no key/phrase/crypto code (phrase-safety preserved).
        try:
            from .install_memory_provider import activate_after_pairing

            activation = activate_after_pairing()
            logger.info(
                "pair-tool: memory provider activation after pairing "
                "(activated=%s, skipped=%s)",
                activation.get("activated"),
                activation.get("skipped", ""),
            )
        except Exception as activate_err:  # pragma: no cover — best-effort
            logger.warning(
                "pair-tool: provider auto-activation skipped (non-fatal): %r",
                activate_err,
            )
        return CompletePairingResult(state="active", account_id=eoa)
    except Exception as err:  # pragma: no cover — defensive
        logger.error(
            "pair-tool: complete_pairing failed for session %s…: %s",
            sid_frag,
            type(err).__name__,
        )
        return CompletePairingResult(state="error", error=type(err).__name__)
    finally:
        # Best-effort phrase zeroization.
        phrase = ""  # noqa: F841
