"""credential_provider — credential source abstraction (cred-3 stage 2).

Python mirror of `skill/plugin/credential-provider.ts` (cred-3 stage 1,
merged in graphprotocol/totalreclaw#271). Same shape: a small abstraction over
where Hermes reads / writes `credentials.json` from, so the daemon can be
run against either:

  1. ``file`` — read/write ``~/.totalreclaw/credentials.json`` directly
     (legacy behavior; default; what every existing call site does today).

  2. ``external`` — read from a secret manager via one of two transports:

     - **Inline JSON** (``TOTALRECLAW_EXTERNAL_CREDENTIALS_JSON``) — the raw
       credentials JSON injected as an env var at process start. Most
       ergonomic for managed platforms exposing secrets as env vars
       (Railway secrets, K8s ``envFrom``, Docker ``--env-file``).

     - **File mount** (``TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH``) — a path
       to a JSON file the secret manager mounts. Works with Docker Compose
       ``secrets:`` blocks, K8s secret ``volumeMount``\\s, and tmpfs paths
       populated by an ops wrapper that pulls the payload from a vault
       (AWS Secrets Manager, HashiCorp Vault, etc.) before Hermes start.

Stage 2 introduced the module + unit tests; **stage 3 (cred-3) wired the
read path.** ``agent/state.py`` ``_try_auto_configure`` and ``configure``
now route credential discovery and persistence through
``get_credential_provider()``, so the daemon boots against an env-var
(``TOTALRECLAW_EXTERNAL_CREDENTIALS_JSON``) or mounted-file
(``TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH``) secret manager. The remaining
write sites (``hermes/cli.py`` setup, ``hermes/pair_tool_completion.py``,
``pair/http_server.py`` completion) still use direct
``json.dumps`` / ``read_text`` against ``credentials.json``; they are not
yet on the provider abstraction and will be ported when those flows move.
The default ``file`` mode is byte-identical to the prior direct path.

Phrase-safety:
  - Credential payloads are never logged from this module.
  - File writes preserve mode ``0o600`` (best-effort on Windows / read-only
    filesystems, matching the existing ``hermes/cli.py`` pattern).
  - ``external`` mode is read-only by design — the secret manager owns
    the source of truth and writing back from Hermes would split it.
"""

from __future__ import annotations

import contextlib

import json
import logging
import os
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Optional, Protocol, Iterator

logger = logging.getLogger(__name__)

ProviderMode = Literal["file", "external"]


# ---------------------------------------------------------------------------
# CredentialsDict — the shape that lives in credentials.json
# ---------------------------------------------------------------------------

# We keep this as a plain ``dict[str, Any]`` (rather than ``TypedDict``)
# for two reasons:
#
# 1. The existing Python call sites in ``hermes/cli.py`` already do
#    ``json.dumps({"mnemonic": ..., "scope_address": ...})`` with a
#    free-form dict; introducing a strict TypedDict would force a
#    cascade of touch-ups across cli.py, pair_tool_completion.py,
#    onboarding.py, etc. That work belongs in cred-3 stage 3.
#
# 2. The v1 schema (legacy: ``{mnemonic}``) and v2 schema (post-spec:
#    ``{version, schema, session_signer, smart_account, ...}``) coexist
#    during the migration window. A plain dict accommodates both
#    without us reaching for a discriminated union.

CredentialsDict = dict[str, Any]


# ---------------------------------------------------------------------------
# Provider protocol
# ---------------------------------------------------------------------------


class CredentialProvider(Protocol):
    """Three-method protocol covering the credential lifecycle.

    Mirrors the TS interface — see ``skill/plugin/credential-provider.ts``
    in cred-3 stage 1 for the canonical contract.
    """

    @property
    def mode(self) -> ProviderMode:
        """``"file"`` or ``"external"`` — exposed so callers can branch
        on UI / warning behaviour (e.g. skip the first-run nudge in
        ``external`` mode because the mnemonic was authored elsewhere).
        """
        ...

    def load(self) -> Optional[CredentialsDict]:
        """Return parsed credentials, or ``None`` when the source has
        none usable.

        ``None`` covers every "no credentials available" path —
        file-not-found, empty payload, malformed JSON, env var unset.
        Never raises; the caller decides how to surface a missing
        credential (typically: log + fall through to a fresh-generate
        bootstrap, same shape as today's first-run detection).
        """
        ...

    def save(self, creds: CredentialsDict) -> bool:
        """Persist freshly-generated or updated credentials.

        Returns ``True`` on success, ``False`` on failure (the caller
        decides whether to retry or escalate). Read-only providers
        (``external``) always return ``False`` — the caller should log a
        warning that the write didn't propagate to the secret manager.
        """
        ...

    def clear(self) -> bool:
        """Delete the credentials (used by re-pairing flows).

        Returns ``True`` on success, ``False`` for read-only providers
        or filesystem errors.
        """
        ...


def unique_stamp() -> str:
    """A UTC stamp with a random suffix, for the name of a kept copy."""
    now = time.time()
    ms = int((now % 1) * 1000)
    return (
        time.strftime("%Y%m%dT%H%M%S", time.gmtime(now))
        + f"{ms:03d}Z-{secrets.token_hex(3)}"
    )


def copy_file_aside(path: Path, data: bytes, suffix: str) -> Path:
    """Write *data* to a new file ``<path>.<suffix>`` (mode 0600, exclusive).

    Never overwrites an existing file. Raises ``OSError`` if the copy cannot
    be made, and leaves no half-written copy behind.
    """
    dest = path.parent / f"{path.name}.{suffix}"
    fd = os.open(str(dest), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:  # takes ownership of fd
            os.fchmod(f.fileno(), 0o600)  # os.open's mode is umask-masked
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    except OSError:
        dest.unlink(missing_ok=True)
        raise
    return dest


@contextlib.contextmanager
def credentials_lock(
    path: Optional[Path] = None, *, wait_s: float = 0.0
) -> Iterator[None]:
    """One lock for everything that writes ``credentials.json``: pairing,
    setup, the local migration and a start that saves it again (#1065).

    Reentrant, across threads and processes. Raises
    :class:`~totalreclaw.local_files.LockBusy` when it cannot be taken; the
    caller then writes nothing. Without a *path* it does nothing outside
    ``file`` credential mode, where no file is written. With *wait_s* (pairing,
    which runs on a thread) a busy lock is tried again for that long.
    """
    from .local_files import LockBusy, file_lock

    if path is None:
        if get_credential_provider().mode != "file":
            yield
            return
        path = _resolve_credentials_path()
    # Resolved, so that two spellings of one folder share one lock.
    lock_path = path.parent.resolve() / f".{path.name}.lock"
    deadline = time.monotonic() + wait_s
    while True:
        lock = file_lock(lock_path)
        try:
            lock.__enter__()
            break
        except LockBusy as err:
            if time.monotonic() >= deadline:
                message = f"cannot take the lock {lock_path}: {err}"
                if wait_s:  # pairing reports only the error type
                    logger.warning("TotalReclaw: %s", message)
                raise LockBusy(message) from err
            time.sleep(0.05)
    try:
        yield
    finally:
        lock.__exit__(None, None, None)


#: How long a pairing waits for another writer (a start, a migration).
PAIRING_LOCK_WAIT_S = 10.0


class CredentialsNotKept(RuntimeError):
    """A credentials file that cannot be read could not be copied, so nothing
    was written over it."""


def keep_unreadable_credentials(path: Path) -> Optional[Path]:
    """Call before any write over *path*.

    A file that cannot be read as credentials (not UTF-8, or not a JSON
    object) can be the only copy of a phrase. Its bytes are copied to a new
    file beside it, and that path is returned. ``None`` when there is nothing
    to keep: no file, an empty one, or a readable one.

    Raises :class:`CredentialsNotKept` if the copy cannot be made. The caller
    must not write then. Nothing from the file is logged or raised.
    """
    kept: Optional[Path] = None
    try:
        if not path.is_file():
            return None
        data = path.read_bytes()
        if not data.strip() or _is_json_object(data):
            return None
        kept = copy_file_aside(path, data, f"unreadable-{unique_stamp()}")
    except OSError:
        pass
    if kept is None:
        message = (
            f"{path} cannot be read, and no copy of it could be made, so nothing "
            "was written. Move the file aside and try again."
        )
        logger.error(message)
        raise CredentialsNotKept(message)
    logger.warning(
        "%s cannot be read. Its contents were copied to %s before writing.", path, kept
    )
    return kept


def _is_json_object(data: bytes) -> bool:
    try:
        return isinstance(json.loads(data.decode("utf-8")), dict)
    except ValueError:  # not UTF-8, or not JSON
        return False


def atomic_write_text(path: Path, text: str, *, only_if: Optional[bytes] = None) -> bool:
    """Write *text* to *path* atomically with mode 0600.

    Raises ``OSError`` on failure; the previous file (if any) is never
    left half-written and the temp file is removed.

    With *only_if*, the file is replaced only when it still holds these bytes,
    compared directly before the replace; otherwise returns ``False``.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{secrets.token_hex(6)}.tmp"
    fd = os.open(str(tmp), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:  # takes ownership of fd
            # os.open's mode is umask-masked; force owner-only explicitly.
            os.fchmod(f.fileno(), 0o600)
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        if only_if is not None and (not path.is_file() or path.read_bytes() != only_if):
            tmp.unlink()
            return False
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise
    # Best-effort: persist the rename itself.
    try:
        dfd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass
    return True


# ---------------------------------------------------------------------------
# FileCredentialProvider — default; reads / writes credentials.json
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FileCredentialProvider:
    """Default provider — reads + writes ``credentials.json`` on disk.

    Behaviour matches the existing inline ``path.read_text()`` /
    ``path.write_text(json.dumps(...))`` pattern in ``hermes/cli.py``
    et al., so wiring a call site through this provider in ``file`` mode
    produces zero behaviour delta.
    """

    credentials_path: Path

    @property
    def mode(self) -> ProviderMode:
        return "file"

    def load(self) -> Optional[CredentialsDict]:
        try:
            if not self.credentials_path.exists():
                return None
        except OSError:
            return None

        try:
            raw = self.credentials_path.read_text()
        except (OSError, UnicodeDecodeError):
            return None

        if not raw.strip():
            return None

        try:
            parsed = json.loads(raw)
        except (ValueError, json.JSONDecodeError):
            return None

        if not isinstance(parsed, dict):
            return None

        return parsed

    def save(self, creds: CredentialsDict) -> bool:
        """Atomically replace ``credentials.json`` (mode 0600 from byte one).

        Temp file in the same directory (exclusive create), fsync, then
        ``os.replace``: at every instant the path holds either the complete
        old file or the complete new one. A symlinked path is replaced, not
        written through. On failure the old file is left untouched.

        A file that cannot be read is copied first
        (:func:`keep_unreadable_credentials`); if that fails this raises
        :class:`CredentialsNotKept` and writes nothing.
        """
        from .local_files import LockBusy

        try:
            with credentials_lock(self.credentials_path):
                keep_unreadable_credentials(self.credentials_path)
                atomic_write_text(self.credentials_path, json.dumps(creds, indent=2))
        except (OSError, LockBusy):
            logger.warning(
                "FileCredentialProvider.save: failed to write %s",
                self.credentials_path,
                exc_info=True,
            )
            return False
        return True

    def clear(self) -> bool:
        try:
            self.credentials_path.unlink(missing_ok=True)
            return True
        except OSError:
            logger.warning(
                "FileCredentialProvider.clear: failed to unlink %s",
                self.credentials_path,
                exc_info=True,
            )
            return False


# ---------------------------------------------------------------------------
# ExternalCredentialProvider — read-only secret-manager wrapper
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ExternalCredentialProvider:
    """Read-only secret-manager wrapper.

    Two transports — env-injected JSON (``inline_json``) wins if both are
    set. Both are read-only: ``save()`` and ``clear()`` always return
    ``False``. The secret manager owns the canonical state; writing back
    would create two competing sources of truth.
    """

    inline_json: Optional[str] = field(repr=False)
    file_path: Optional[Path]

    @property
    def mode(self) -> ProviderMode:
        return "external"

    def load(self) -> Optional[CredentialsDict]:
        raw = self._read_raw()
        if raw is None:
            return None

        try:
            parsed = json.loads(raw)
        except (ValueError, json.JSONDecodeError):
            # Parse error — return None so the bootstrap path can decide
            # how to surface (typically: log + fall through to fresh
            # bootstrap, same as a corrupt credentials.json on disk).
            # Deliberately do not echo the payload here on parse failure.
            logger.warning(
                "ExternalCredentialProvider.load: payload did not parse as JSON"
            )
            return None

        if not isinstance(parsed, dict):
            logger.warning(
                "ExternalCredentialProvider.load: payload was not a JSON object "
                "(type=%s)",
                type(parsed).__name__,
            )
            return None

        return parsed

    def save(self, _creds: CredentialsDict) -> bool:
        # Read-only.
        return False

    def clear(self) -> bool:
        # Read-only.
        return False

    def _read_raw(self) -> Optional[str]:
        if self.inline_json is not None:
            return self.inline_json

        if self.file_path is not None:
            try:
                if not self.file_path.exists():
                    return None
                return self.file_path.read_text()
            except (OSError, UnicodeDecodeError):
                return None

        return None


# ---------------------------------------------------------------------------
# Config + factory
# ---------------------------------------------------------------------------

# Env-var names — kept identical to the TS side (cred-3 stage 1) so
# operators configure the same way regardless of which client (plugin
# or Hermes) consumes the secret.

ENV_PROVIDER = "TOTALRECLAW_CREDENTIALS_PROVIDER"
ENV_EXTERNAL_JSON = "TOTALRECLAW_EXTERNAL_CREDENTIALS_JSON"
ENV_EXTERNAL_PATH = "TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH"
ENV_CREDENTIALS_PATH = "TOTALRECLAW_CREDENTIALS_PATH"


def _resolve_credentials_path() -> Path:
    """Default credentials path — matches ``onboarding.CANONICAL_CREDENTIALS_PATH``.

    Honours ``TOTALRECLAW_CREDENTIALS_PATH`` env override (used by the
    pair-tool integration tests + by operators who relocate the dotfile).
    """
    override = os.environ.get(ENV_CREDENTIALS_PATH)
    if override:
        return Path(override).expanduser()
    return Path.home() / ".totalreclaw" / "credentials.json"


def _resolve_provider_mode() -> ProviderMode:
    raw = os.environ.get(ENV_PROVIDER, "file").strip().lower()
    if raw == "external":
        return "external"
    # Anything else (unset, empty, "file", typo) → file mode. Symmetric
    # with the TS side which also defaults to file. We do not silently
    # honour unknown modes — that would mask a deploy-time mistake.
    return "file"


def get_credential_provider(
    *,
    credentials_path: Optional[Path] = None,
    provider_mode: Optional[ProviderMode] = None,
    inline_json: Optional[str] = None,
    external_file_path: Optional[Path] = None,
) -> CredentialProvider:
    """Factory — pick the configured provider.

    All parameters are optional; unset values fall back to env vars (so
    production callers can call with zero args and tests can override by
    passing explicit values).

    In ``external`` mode with neither transport set, we still return an
    ``ExternalCredentialProvider`` so the caller observes the configured
    mode + sees ``None`` from ``load()``. Mirroring the TS stage-1
    behaviour: we do NOT silently fall back to ``file`` mode (that would
    mask a deploy-time mistake by reading a stale credentials.json left
    on disk).
    """
    mode: ProviderMode = (
        provider_mode if provider_mode is not None else _resolve_provider_mode()
    )

    if mode == "external":
        resolved_inline = (
            inline_json if inline_json is not None else os.environ.get(ENV_EXTERNAL_JSON)
        )
        resolved_path: Optional[Path]
        if external_file_path is not None:
            resolved_path = external_file_path
        else:
            env_path = os.environ.get(ENV_EXTERNAL_PATH)
            resolved_path = Path(env_path).expanduser() if env_path else None

        return ExternalCredentialProvider(
            inline_json=resolved_inline,
            file_path=resolved_path,
        )

    resolved_credentials_path = (
        credentials_path if credentials_path is not None else _resolve_credentials_path()
    )
    return FileCredentialProvider(credentials_path=resolved_credentials_path)
