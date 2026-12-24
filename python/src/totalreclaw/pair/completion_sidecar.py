"""F1 (rc.24) — detached sidecar that owns the relay-pair WebSocket
through completion, even when the parent process exits.

Option E Phase 2 / #581 (P2-10 — the cred-12 leaf)
----------------------------------------------------
Adds a ``payload_type == "derived-bundle-v1"`` completion branch alongside
the existing legacy-mnemonic path (:func:`_complete_pairing_bundle`,
wired into :func:`remote_client.await_phrase_upload` via its new
``complete_pairing_bundle`` parameter). The relay does not forward a
``payload_type`` field yet as of this writing (P2-0 pre-flight found no
such field in `totalreclaw-relay`'s pair envelope; plumbing it through is
tracked separately, P2-11) — so this branch is exercised by
``test_pair_completion_bundle.py`` against a **fixture** forward frame,
never live traffic, per the implementation spec's explicit instruction to
build and test this leaf against a fixture provisioning half rather than
a live SPA/relay round-trip.

Background — rc.23 ship-stopper #157 (BLOCKER)
----------------------------------------------
``hermes chat -q`` is a one-shot: each turn runs in a fresh Python
process that exits as soon as the agent reply is rendered. rc.13 ran
the entire pair WebSocket lifecycle on a daemon thread inside that
process. When the process exited, the thread (and its asyncio loop +
open WebSocket) died with it; the relay saw the WS close, tore the
session down, and returned 404/502 when the browser POSTed the
encrypted phrase.

Affected paths: ``hermes chat -q``, ``hermes chat --continue``, ACP
single-call, MCP single-call, programmatic Python harness.

rc.24 fix — the "always-via-sidecar" approach
---------------------------------------------
Instead of running the WS lifecycle on a daemon thread inside the
parent process, we ALWAYS spawn a fully-detached sidecar subprocess
that owns the WS through completion. The parent process:

  1. Generates an ephemeral gateway keypair (ECDH x25519).
  2. Spawns ``python -m totalreclaw.pair.completion_sidecar`` with
     ``start_new_session=True`` (POSIX ``setsid``) so the sidecar is
     reparented to ``init`` / launchd and survives parent exit.
  3. Passes pair-session parameters via env vars (NOT argv — argv is
     visible in ``ps``).
  4. Sets up a temp file ``~/.totalreclaw/.pair_handshake_<pid>.json``
     where the sidecar writes ``{token, pin, expires_at, url}`` after
     the relay returns ``opened``.
  5. Polls that file for up to ``handshake_timeout_s`` (default 15s)
     with a coarse busy-wait. As soon as the file appears, parses it,
     deletes it, and returns the metadata to the tool body.
  6. Tool body returns ``{url, pin, ...}`` to the agent. Process exits.
  7. Sidecar continues running detached, awaits the encrypted-phrase
     forward, decrypts locally with its in-process keypair, calls
     ``state.configure(phrase)`` (which writes
     ``~/.totalreclaw/credentials.json``), acks the relay, exits.

This is a stronger lifetime guarantee than the daemon-thread approach
because the sidecar is a separate OS process — POSIX ``setsid`` plus
double-fork (or ``start_new_session`` + ``preexec_fn``) detaches it
from the parent's process group, so the parent can exit cleanly while
the sidecar keeps the WebSocket open.

Phrase-safety preserved
-----------------------
- The recovery phrase is generated/typed in the BROWSER. The sidecar
  is the only ECDH endpoint that can decrypt it; the LLM context never
  sees the phrase or its key material.
- The keypair travels parent → sidecar via env vars (one ``fork``+
  ``execve`` boundary). The keys are 32-byte x25519 — opaque to the
  parent agent's LLM stream which has long since closed by then.
- The sidecar process disappears as soon as the phrase is persisted,
  so the in-memory window for the keypair is bounded by the user's
  browser-completion latency (typically <30s).
- The handshake file carries ``{token, pin, expires_at, url}`` only —
  NOT the keypair. The keypair lives in the sidecar's memory only.

Observability
-------------
The sidecar writes structured logs to
``~/.totalreclaw/.pair_sidecar.log`` (rotating after 200 KB) so that:

- Pair successes can be correlated with relay-side ``pair.respond_*``
  events even after the parent process is long gone.
- Decrypt failures, ack failures, and credential-write failures are
  diagnosable post-hoc (the user only sees a generic browser-side
  error otherwise).
- Phrase NEVER appears in this log file.

Usage
-----
This module is normally not imported directly. ``hermes/pair_tool.py``
calls :func:`spawn_completion_sidecar` which handles the fork. The
``__main__`` entry point is what the spawned subprocess invokes.

For tests, :func:`run_sidecar_inline` runs the sidecar logic inline in
the current process (no fork) — used by the F1 regression test to
verify the "parent process exits, sidecar still completes" promise.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import logging
import os
import secrets
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Optional


logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Filesystem layout for the handshake handoff + sidecar log.
#
# ``~/.totalreclaw`` is the same directory ``credentials.json`` lives in,
# already created with mode 0o700 by the pair flow. The handshake file
# is short-lived (parent reads + deletes within ~15s of sidecar start)
# and the sidecar log file persists for post-hoc debugging — neither
# carries phrase material.
# ---------------------------------------------------------------------------


def _totalreclaw_dir() -> Path:
    """The same dir credentials.json lives in. Create lazily 0700."""
    d = Path.home() / ".totalreclaw"
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    return d


def _handshake_path_for(handshake_id: str) -> Path:
    """Path of the temp handshake file the sidecar writes after ``opened``."""
    return _totalreclaw_dir() / f".pair_handshake_{handshake_id}.json"


def _sidecar_log_path() -> Path:
    """Path of the rolling sidecar log file. Capped at 200 KB on rotate."""
    return _totalreclaw_dir() / ".pair_sidecar.log"


_LOG_MAX_BYTES = 200 * 1024  # 200 KB


def _configure_sidecar_logging() -> None:
    """Configure the sidecar's logger to write to the rolling log file.

    Phrase-safety: the log handler operates at module level on
    ``totalreclaw.pair`` loggers; nothing in the codebase passes the
    decrypted phrase to ``logger.*``. We do NOT log raw envelopes or
    payload contents — only metadata (token prefix, mode, ack outcome).
    """
    log_path = _sidecar_log_path()
    # Cheap manual rotation: if the file exceeds the cap, rename to
    # ``.1`` (overwriting any earlier ``.1``). One generation is enough
    # for an end-user pair-flow audit trail.
    try:
        if log_path.exists() and log_path.stat().st_size > _LOG_MAX_BYTES:
            log_path.replace(log_path.with_suffix(log_path.suffix + ".1"))
    except OSError:
        pass

    # Logging is a best-effort audit trail. Building the file handler can
    # fail (missing/stale dir, a stale docker bind-mount inode after a
    # state wipe, permissions, read-only or full disk). That MUST NOT crash
    # the sidecar — its job is completing the pairing, not logging (#372).
    handler: logging.Handler
    try:
        # Defensive: ensure the parent exists even if _totalreclaw_dir()'s
        # mkdir was defeated by a stale mount.
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        handler = logging.FileHandler(log_path, mode="a", encoding="utf-8")
        handler.setFormatter(
            logging.Formatter(
                "%(asctime)s %(levelname)s %(name)s [pair-sidecar pid=%(process)d] %(message)s"
            )
        )
    except OSError:
        # Degrade to no-file logging; pairing continues normally.
        handler = logging.NullHandler()

    handler.setLevel(logging.INFO)
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    # Replace any existing handlers so the sidecar doesn't double-log
    # to stdout (which is closed via ``setsid`` anyway, but defensive).
    root.handlers = [handler]


# ---------------------------------------------------------------------------
# Env-var contract between parent and sidecar.
#
# The keypair fields are 32-byte x25519 keys, base64-encoded — they are
# NOT the recovery phrase. They are ephemeral session-only material:
# the sidecar uses them to ECDH-derive the AEAD key the browser
# encrypted the phrase against.
#
# Argv is intentionally NOT used — ``ps`` exposes argv to other users on
# multi-tenant hosts. Env vars are visible only to the same UID by
# default on Linux/macOS.
# ---------------------------------------------------------------------------


_ENV_RELAY_URL = "TR_PAIR_SIDECAR_RELAY_URL"
_ENV_HANDSHAKE_ID = "TR_PAIR_SIDECAR_HANDSHAKE_ID"
_ENV_MODE = "TR_PAIR_SIDECAR_MODE"
_ENV_SERVER_URL = "TR_PAIR_SIDECAR_SERVER_URL"
_ENV_OWNER_PROBE = "TR_PAIR_SIDECAR_OWNER_PROBE"
#: "1" -> open the relay session in replace mode (see
#: ``remote_client.open_remote_pair_session``).
_ENV_REPLACE = "TR_PAIR_SIDECAR_REPLACE"

#: ``_HandshakeRecord.error_kind`` when the relay cannot do replace mode.
_ERROR_KIND_REPLACE_NOT_SUPPORTED = "replace_not_supported"


# ---------------------------------------------------------------------------
# Handshake-file contract.
#
# After the sidecar receives ``opened`` from the relay, it writes this
# JSON shape to the handshake file. The parent polls for the file,
# parses, deletes, and returns the URL/PIN/expires_at to the tool body.
# ---------------------------------------------------------------------------


@dataclass
class _HandshakeRecord:
    """Tiny JSON record handed off via temp file. NO key material."""

    url: str
    pin: str
    expires_at: str
    token: str
    # Status: "opened" on success, "error" with ``error_message`` on relay
    # rejection (so the parent can surface a clean error to the agent
    # rather than time out).
    status: str
    error_message: str = ""
    #: Machine-readable error class, so the parent can re-raise a typed error.
    error_kind: str = ""


# ---------------------------------------------------------------------------
# Parent side: spawn the sidecar + wait for handshake.
# ---------------------------------------------------------------------------


def _python_executable() -> str:
    """Return the interpreter the sidecar should run under.

    Prefer ``sys.executable`` so the sidecar uses the SAME venv the
    parent does (the venv is what has ``totalreclaw`` + its deps
    installed). Fall back to ``python3`` only if ``sys.executable`` is
    somehow empty (frozen-binary corner cases).
    """
    return sys.executable or "python3"


def spawn_completion_sidecar(
    *,
    mode: Optional[str],
    relay_url: Optional[str] = None,
    server_url: Optional[str] = None,
    handshake_timeout_s: float = 15.0,
    replace: bool = False,
) -> _HandshakeRecord:
    """Fork a detached sidecar; block until it reports ``opened``.

    Returns
    -------
    _HandshakeRecord
        The pair-session metadata to surface back to the agent.

    Raises
    ------
    ReplaceNotSupportedError
        If ``replace`` was requested and the relay does not support it.
    RuntimeError
        If the sidecar does not return ``opened`` within
        ``handshake_timeout_s`` OR if the sidecar reports an error.
    """
    handshake_id = uuid.uuid4().hex
    handshake_path = _handshake_path_for(handshake_id)
    # Defensive: clear any stale file from a prior crashed sidecar.
    try:
        handshake_path.unlink()
    except FileNotFoundError:
        pass

    env = os.environ.copy()
    env[_ENV_HANDSHAKE_ID] = handshake_id
    if mode in ("generate", "import", "either"):
        env[_ENV_MODE] = mode
    if relay_url:
        env[_ENV_RELAY_URL] = relay_url
    if server_url:
        env[_ENV_SERVER_URL] = server_url
    if replace:
        env[_ENV_REPLACE] = "1"
    else:
        env.pop(_ENV_REPLACE, None)
    # Carry through TOTALRECLAW_SERVER_URL / TOTALRECLAW_PAIR_RELAY_URL
    # explicitly even if the caller passed nothing — the sidecar runs
    # detached and inherits the parent env, but ``subprocess.Popen``
    # already does that; this branch is a no-op as long as we don't
    # override.

    cmd = [
        _python_executable(),
        "-m",
        "totalreclaw.pair.completion_sidecar",
        "--run",
    ]

    # Detach the child:
    #   - close_fds defaults to True on POSIX in 3.7+, so no parent FDs
    #     leak into the child beyond stdin/stdout/stderr (which we
    #     redirect to /dev/null below).
    #   - start_new_session=True puts the child in its own session/PG
    #     so a SIGHUP on the parent's terminal doesn't propagate.
    #   - stdin/stdout/stderr go to /dev/null because the parent will
    #     exit; without redirect, writing to closed stdout would crash
    #     the sidecar at the first log call.
    devnull_in = subprocess.DEVNULL
    devnull_out = subprocess.DEVNULL
    popen_kwargs: dict[str, Any] = {
        "env": env,
        "stdin": devnull_in,
        "stdout": devnull_out,
        "stderr": devnull_out,
        "close_fds": True,
    }
    if os.name == "posix":
        popen_kwargs["start_new_session"] = True
    else:
        # Windows: detach via DETACHED_PROCESS + CREATE_NEW_PROCESS_GROUP.
        # Hermes's primary deployment surface is Linux/macOS containers;
        # this branch is best-effort.
        popen_kwargs["creationflags"] = 0x00000008 | 0x00000200  # type: ignore[assignment]

    logger.info(
        "pair.sidecar_spawn handshake=%s mode=%s relay=%s",
        handshake_id[:8],
        mode or "either",
        bool(relay_url),
    )
    try:
        subprocess.Popen(cmd, **popen_kwargs)  # noqa: S603 — argv is internal
    except OSError as err:
        raise RuntimeError(
            f"pair.sidecar: failed to spawn completion sidecar: {err}"
        ) from err

    # Poll the handshake file. Coarse busy-wait — typical latency from
    # spawn → relay-opened is well under 1s on a healthy network.
    deadline = time.monotonic() + handshake_timeout_s
    while time.monotonic() < deadline:
        try:
            raw = handshake_path.read_bytes()
        except FileNotFoundError:
            time.sleep(0.05)
            continue

        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            # Sidecar is mid-write — wait one more tick.
            time.sleep(0.05)
            continue

        # Best-effort cleanup once we've parsed it. The sidecar already
        # closed its handle to the file before writing complete.
        try:
            handshake_path.unlink()
        except OSError:
            pass

        try:
            record = _HandshakeRecord(**payload)
        except TypeError as err:
            raise RuntimeError(
                f"pair.sidecar: handshake payload malformed: {err!r}"
            ) from err

        if record.status == "error":
            if record.error_kind == _ERROR_KIND_REPLACE_NOT_SUPPORTED:
                from totalreclaw.pair.remote_client import ReplaceNotSupportedError

                raise ReplaceNotSupportedError(record.error_message)
            raise RuntimeError(
                f"pair.sidecar: relay open failed: {record.error_message}"
            )
        if record.status != "opened":
            raise RuntimeError(
                f"pair.sidecar: unexpected handshake status {record.status!r}"
            )
        return record

    # Timeout. The sidecar may still be alive — leave it running; it
    # will time out on its own at the relay's 5-minute TTL. We just
    # surface a clean error to the agent.
    raise RuntimeError(
        f"pair.sidecar: handshake did not complete within "
        f"{handshake_timeout_s:.0f}s — sidecar may have crashed; "
        f"check {_sidecar_log_path()}"
    )


# ---------------------------------------------------------------------------
# Sidecar side: open relay session, wait for forward, configure state.
# ---------------------------------------------------------------------------


async def _drive_full_pair_session(
    *,
    handshake_id: str,
    mode: Optional[str],
    relay_url: Optional[str],
    replace: bool = False,
) -> None:
    """The end-to-end pair flow that runs INSIDE the detached sidecar.

    Mirrors :func:`hermes.pair_tool._run_relay_pair_on_thread.
    _drive_full_session` but writes the handshake metadata to a file
    (instead of a thread queue) so the parent can read+exit independently.
    """
    # Local imports — keep the sidecar's startup cheap. These dependencies
    # only matter inside the sidecar.
    from totalreclaw.pair.remote_client import (
        ReplaceNotSupportedError,
        await_phrase_upload,
        open_remote_pair_session,
        resolve_paired_smart_account,
    )

    handshake_path = _handshake_path_for(handshake_id)

    def _atomic_write_handshake(record: _HandshakeRecord) -> None:
        """Write+rename so the parent never reads a half-written JSON.

        Uses a temp file in the same directory and ``os.replace`` for an
        atomic crossover. The parent's poller is tolerant of a missing
        file but NOT of a half-written one (json.JSONDecodeError races).
        """
        tmp_dir = handshake_path.parent
        tmp_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(tmp_dir),
            delete=False,
        ) as fh:
            json.dump(asdict(record), fh)
            tmp = Path(fh.name)
        try:
            tmp.chmod(0o600)
        except OSError:
            pass
        os.replace(tmp, handshake_path)

    # 1. Open the relay session.
    try:
        session = await open_remote_pair_session(
            relay_base_url=relay_url,
            mode=mode,
            replace=replace,
        )
    except BaseException as err:  # noqa: BLE001 — we want any failure shape
        logger.warning(
            "pair.sidecar: open_remote_pair_session failed: %r", err
        )
        # Tell the parent so it can surface a clean error to the agent.
        _atomic_write_handshake(
            _HandshakeRecord(
                url="",
                pin="",
                expires_at="",
                token="",
                status="error",
                error_message=str(err),
                error_kind=(
                    _ERROR_KIND_REPLACE_NOT_SUPPORTED
                    if isinstance(err, ReplaceNotSupportedError)
                    else ""
                ),
            )
        )
        return

    token_tag = session.token[:8] if session.token else "?"
    logger.info(
        "pair.sidecar: relay opened token=%s… mode=%s replace=%s",
        token_tag,
        mode or "either",
        replace,
    )

    # 2. Tell the parent the metadata. After this point the parent is
    #    free to exit; the sidecar stays alive.
    _atomic_write_handshake(
        _HandshakeRecord(
            url=session.url,
            pin=session.pin,
            expires_at=session.expires_at,
            token=session.token,
            status="opened",
        )
    )

    # The phrase-configured client from a completed pairing, kept so the
    # vault can be registered with the relay once the browser has its ack.
    paired_client = None

    # 3. Wait for the encrypted-phrase forward, decrypt, persist.
    # Both handlers run on a thread: on the event loop a busy credentials lock
    # is waited for only 0.1 s, and a start that holds it would fail the pairing.
    async def _complete_pairing(phrase: str) -> dict:
        return await asyncio.to_thread(_complete_pairing_sync, phrase)

    def _complete_pairing_sync(phrase: str) -> dict:
        nonlocal paired_client
        # Local import to avoid pulling agent + client modules into
        # spawn-time path.
        from totalreclaw.agent.state import AgentState
        from totalreclaw.credential_provider import (
            PAIRING_LOCK_WAIT_S,
            credentials_lock,
        )
        from totalreclaw.hermes.auto_migrate import (
            credentials_file_holds_account,
            stored_text_for,
        )

        phrase = stored_text_for(phrase)
        with credentials_lock(wait_s=PAIRING_LOCK_WAIT_S):
            kept = None
            # A replace session is here only after the user confirmed on the
            # pairing page (await_phrase_upload checks first). A stored account
            # that appeared later is kept too.
            replacing = replace or credentials_file_holds_account()
            if replacing:
                # Outside the try: if the outgoing credentials cannot be kept,
                # raise so the relay is nacked and nothing is overwritten.
                from totalreclaw.hermes.auto_migrate import (
                    preserve_credentials_before_replace,
                )

                kept = preserve_credentials_before_replace()

            state = AgentState()
            try:
                state.configure(phrase, require_save=True)
                if replacing:
                    from totalreclaw.hermes.auto_migrate import (
                        finish_credentials_replace,
                    )

                    finish_credentials_replace(kept)
                client = state.get_client()
                eoa = client.eoa_address if client else None
                logger.info(
                    "pair.sidecar: state.configure ok token=%s… eoa=%s",
                    token_tag,
                    eoa or "unknown",
                )
                paired_client = client
                return {"state": "active", "account_id": eoa}
            except Exception as err:
                if replacing:
                    from totalreclaw.hermes.auto_migrate import (
                        abort_credentials_replace,
                    )

                    abort_credentials_replace(kept)
                logger.error(
                    "pair.sidecar: state.configure failed token=%s… err=%s",
                    token_tag,
                    type(err).__name__,
                )
                return {"state": "error", "error": str(err)}

    # Option E Phase 2 / #581 (P2-10). Sibling of _complete_pairing above,
    # for payload_type == "derived-bundle-v1". Not registered here: per
    # derived-bundle-v1.md §4.5 a bundle arrives already registered by the
    # origin that built it. `bundle` has already been
    # through totalreclaw.bundle.parse_bundle_v1 (every §4.7 invariant
    # checked) by the time remote_client.await_phrase_upload calls this —
    # never persist a bundle that did not validate, and this handler only
    # ever sees ones that did.
    async def _complete_pairing_bundle(bundle) -> dict:
        return await asyncio.to_thread(_complete_pairing_bundle_sync, bundle)

    def _complete_pairing_bundle_sync(bundle) -> dict:
        # Local imports — same rationale as _complete_pairing above.
        from dataclasses import replace as with_fields

        from eth_account import Account

        from totalreclaw import credentials_wrap
        from totalreclaw.client import smart_account_of_owner
        from totalreclaw.agent.state import AgentState
        from totalreclaw.credential_provider import (
            PAIRING_LOCK_WAIT_S,
            credentials_lock,
            get_credential_provider,
        )
        from totalreclaw.hermes.auto_migrate import (
            bundle_secret_subtree_json,
            abort_credentials_replace,
            credentials_file_holds_account,
            finish_credentials_replace,
            preserve_credentials_before_replace,
            v2_credentials_dict,
        )

        with credentials_lock(wait_s=PAIRING_LOCK_WAIT_S):
            kept = None
            replacing = replace or credentials_file_holds_account()
            if replacing:
                # Same as the phrase path: keep the outgoing credentials first,
                # or fail the pairing without touching them.
                kept = preserve_credentials_before_replace()

            try:
                # Defensive check beyond parse_bundle_v1's own validation
                # (address/private-key match, signing.kind consistency, ...):
                # account.chain_id must match what THIS host expects — single-
                # chain Gnosis policy. parse_bundle_v1 deliberately does not
                # enforce this (a client MAY warn rather than fail per §4.7,
                # to keep self-hosted forks working) but pair completion is a
                # managed-mode-only flow, so this host can be strict.
                if bundle.account.chain_id != 100:
                    raise ValueError(
                        f"pair completion: unexpected chain_id "
                        f"{bundle.account.chain_id} (expected 100 — "
                        f"single-chain Gnosis policy)"
                    )

                if bundle.account.smart_account.strip().lower() == bundle.signing.address.strip().lower():
                    # internal#679: core accepts smart_account == EOA; the EOA has
                    # no code, so a bundle carrying it must never be persisted.
                    raise ValueError(
                        "pair completion: bundle account.smart_account equals the owner EOA"
                    )

                if bundle.signing.kind == "owner-eoa":
                    # The computed address is what goes to disk, not another
                    # one that the origin names.
                    owner = Account.from_key(bundle.signing.private_key).address
                    computed = smart_account_of_owner(owner)
                    if bundle.account.smart_account.strip().lower() != computed:
                        bundle = with_fields(
                            bundle, account=with_fields(bundle.account, smart_account=computed)
                        )

                secret_subtree = bundle_secret_subtree_json(bundle)
                wrapped_ok = credentials_wrap.wrap_bundle(
                    bundle.account.smart_account, secret_subtree
                )
                v2_creds = v2_credentials_dict(bundle, keychain_wrapped=wrapped_ok)

                provider = get_credential_provider()
                if provider.mode == "file":
                    saved = provider.save(v2_creds)
                    if not saved or provider.load() != v2_creds:
                        raise RuntimeError(
                            "pair completion: failed to write credentials.json"
                        )
                # external mode: read-only by design (the secret manager owns
                # the source of truth) — same no-additional-write contract
                # AgentState.configure() already has for the legacy path.
                if replacing:
                    finish_credentials_replace(kept)

                state = AgentState()
                state.configure_from_bundle(bundle)
                client = state.get_client()
                address = client.eoa_address if client else bundle.signing.address
                logger.info(
                    "pair.sidecar: state.configure_from_bundle ok token=%s… "
                    "address=%s keychain_wrapped=%s",
                    token_tag,
                    address,
                    wrapped_ok,
                )
                return {"state": "active", "account_id": address}
            except Exception as err:
                if replacing:
                    abort_credentials_replace(kept)
                # Exception-class-only logging (2026-08-03 fix, coordinator
                # review on #592) — never %r/exc_info here. This branch
                # handles a derived-bundle-v1 payload; a ValueError from
                # bundle parsing/validation, keychain wrap, or credential
                # persistence can echo fragments of the hex/JSON it was
                # handling, and %r would print the full exception message.
                logger.error(
                    "pair.sidecar: state.configure_from_bundle failed token=%s… err_type=%s",
                    token_tag,
                    type(err).__name__,
                )
                return {"state": "error", "error": str(err)}

    result = None
    try:
        result = await await_phrase_upload(
            session,
            complete_pairing=_complete_pairing,
            complete_pairing_bundle=_complete_pairing_bundle,
            # totalreclaw-relay#79: lets the pair page show the plan.
            resolve_wallet_address=resolve_paired_smart_account,
        )
        logger.info(
            "pair.sidecar: completion done token=%s… outcome=ok state=%s",
            token_tag,
            result.get("state") if isinstance(result, dict) else "unknown",
        )
    except Exception as err:
        # Exception-class-only logging (2026-08-03 fix) — this branch
        # catches failures from EITHER the legacy-mnemonic or the
        # derived-bundle-v1 path uniformly; the latter can carry a
        # bundle-JSON-derived error message.
        logger.warning(
            "pair.sidecar: completion done token=%s… outcome=error err_type=%s",
            token_tag,
            type(err).__name__,
        )

    # 4. Make TotalReclaw Hermes' memory provider (#614). This sidecar is
    #    only spawned by the Hermes pair tool, and the in-process path
    #    already did this; without it a relay pairing left
    #    ``memory.provider`` unset. Config + provider-file writes only, no
    #    key material; best-effort, the pairing has already succeeded.
    if isinstance(result, dict) and result.get("state") == "active":
        try:
            from totalreclaw.hermes.install_memory_provider import (
                activate_after_pairing,
            )

            activation = activate_after_pairing()
            logger.info(
                "pair.sidecar: memory provider activation token=%s… "
                "activated=%s skipped=%s",
                token_tag,
                activation.get("activated"),
                activation.get("skipped", ""),
            )
        except Exception as err:  # noqa: BLE001 — never fail a done pairing
            logger.warning(
                "pair.sidecar: memory provider activation failed token=%s… "
                "err_type=%s",
                token_tag,
                type(err).__name__,
            )

    # 5. Register the new vault with the relay while the phrase is still on
    #    this host. The next plugin load may swap the phrase for a derived
    #    bundle, which never registers (derived-bundle-v1.md §4.5), so a
    #    vault left unregistered here would 401 on every call. After the
    #    ack, so the browser is not kept waiting; auto_migrate registers
    #    again (idempotently) and refuses to migrate if this failed.
    if paired_client is not None:
        from totalreclaw.pair.registration import register_vault

        registered = await register_vault(paired_client)
        logger.info(
            "pair.sidecar: relay register token=%s… outcome=%s",
            token_tag,
            "ok" if registered else "failed",
        )
        try:
            await paired_client.close()
        except Exception:  # noqa: BLE001 — the sidecar is about to exit
            pass


def run_sidecar_inline(
    *,
    handshake_id: str,
    mode: Optional[str],
    relay_url: Optional[str],
    replace: bool = False,
) -> None:
    """Run the sidecar logic in-process (no fork). Used by tests.

    The CLI entry point (``__main__``) wraps this with logging
    configuration; the test path uses it directly so it can capture
    logs/state changes without crossing a process boundary.
    """
    asyncio.run(
        _drive_full_pair_session(
            handshake_id=handshake_id,
            mode=mode,
            relay_url=relay_url,
            replace=replace,
        )
    )


# ---------------------------------------------------------------------------
# Module entry point — invoked as ``python -m totalreclaw.pair.completion_sidecar``.
# ---------------------------------------------------------------------------


def _main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="totalreclaw.pair.completion_sidecar")
    parser.add_argument(
        "--run",
        action="store_true",
        help="Run the relay completion loop (default action when invoked).",
    )
    args = parser.parse_args(argv)
    if not args.run:
        # Invoked without --run: be quiet (this is a programmatic entry
        # point, not a user-facing CLI).
        return 0

    _configure_sidecar_logging()

    handshake_id = os.environ.get(_ENV_HANDSHAKE_ID, "")
    if not handshake_id:
        logger.error(
            "pair.sidecar: %s missing — bailing out (parent contract violation)",
            _ENV_HANDSHAKE_ID,
        )
        return 2

    mode = os.environ.get(_ENV_MODE) or None
    relay_url = os.environ.get(_ENV_RELAY_URL) or None
    replace = os.environ.get(_ENV_REPLACE) == "1"

    try:
        asyncio.run(
            _drive_full_pair_session(
                handshake_id=handshake_id,
                mode=mode,
                relay_url=relay_url,
                replace=replace,
            )
        )
    except KeyboardInterrupt:
        logger.info("pair.sidecar: SIGINT — aborting")
        return 130
    except Exception as err:
        logger.error("pair.sidecar: unhandled error: %s", type(err).__name__)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
