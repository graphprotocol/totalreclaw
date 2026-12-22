"""Sealed local state files (graphprotocol/totalreclaw#945).

The disk side of the three files a client keeps next to the vault: the forget
ledger, the pending-store queue and the pending-extraction queue. The format
and its keys live in core (``seal_local_file``); this module does the files:
a lock shared by every process, atomic 0600 writes in a 0700 directory, and
setting an unreadable file aside without losing it.
"""
from __future__ import annotations

import contextlib
import hashlib
import logging
import os
import re
import tempfile
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterator, Optional

try:  # POSIX only; elsewhere the lock covers this process alone
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

_MAGIC = b"TRLF"
_V1_HEADER = b"TRLF\x01"
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")


@dataclass(frozen=True)
class LocalVault:
    """What it takes to seal this account's local files: the EOA address (the
    owner bound into each file) and the vault encryption key."""

    eoa: str
    key: bytes = field(repr=False)


def _core():
    """``totalreclaw_core`` when it can seal local files, else ``None``."""
    try:
        import totalreclaw_core
    except ImportError:  # pragma: no cover - core is a hard dependency
        return None
    if hasattr(totalreclaw_core, "seal_local_file") and hasattr(totalreclaw_core, "open_local_file"):
        return totalreclaw_core
    return None


def can_seal(owner: Optional[str]) -> bool:
    """True when files for *owner* can be written in the sealed format."""
    return bool(owner and _ADDRESS.fullmatch(owner)) and _core() is not None


# -- locking ----------------------------------------------------------------

_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()
_HELD = threading.local()


@contextlib.contextmanager
def file_lock(lock_path: Path) -> Iterator[None]:
    """Exclusive lock across threads and processes. Reentrant. A lock file that
    cannot be opened leaves the in-process lock only (never blocks a chat)."""
    name = str(lock_path)
    with _LOCKS_GUARD:
        lock = _LOCKS.setdefault(name, threading.RLock())
    with lock:
        held = getattr(_HELD, "names", None)
        if held is None:
            held = _HELD.names = set()
        if name in held:
            yield
            return
        fh = None
        if fcntl is not None:
            try:
                make_private_dir(lock_path.parent)
                fh = os.fdopen(os.open(name, os.O_RDWR | os.O_CREAT, 0o600), "a")
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX)
            except OSError as e:
                logger.debug("local files: lock unavailable: %s", e)
                if fh is not None:
                    fh.close()
                    fh = None
        held.add(name)
        try:
            yield
        finally:
            held.discard(name)
            if fh is not None:
                fh.close()  # closing releases the flock


# -- files ------------------------------------------------------------------


def make_private_dir(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(directory, 0o700)


def write_atomic(path: Path, data: bytes) -> None:
    """Replace *path* with *data*: unique 0600 temp file, fsync, rename, fsync
    the directory. Raises ``OSError``; the old file is then untouched."""
    make_private_dir(path.parent)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise
    with contextlib.suppress(OSError):
        dir_fd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)


def aside_path(path: Path, data: bytes) -> Path:
    """Where unreadable content of *path* is kept. Named after the content, so
    a repeat after a crash overwrites the same file."""
    return path.with_name(f"{path.name}.unreadable-{hashlib.sha256(data).hexdigest()[:12]}")


def set_aside(path: Path) -> bool:
    """Rename an unreadable file out of the way, mode 0600. Never logs content."""
    try:
        try:
            tag = path.read_bytes()
        except OSError:
            tag = os.urandom(16)
        target = aside_path(path, tag)
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
        os.replace(path, target)
    except OSError as e:
        logger.warning("local files: %s is unreadable and could not be renamed (%s)", path.name, type(e).__name__)
        return False
    logger.warning("local files: %s was unreadable; kept as %s", path.name, target.name)
    return True


class SealedFile:
    """One sealed state file. Callers hold :func:`file_lock` around a
    read-modify-write.

    ``legacy_text`` marks a file whose old format was base64 XChaCha20-Poly1305
    under the raw vault key: it is read once and rewritten sealed. With a core
    that cannot seal (or an owner that is not an address) such a file keeps the
    old format.
    """

    def __init__(self, path: Path, key: bytes, role: str, owner: Optional[str], legacy_text: bool) -> None:
        self.path = Path(path)
        self._key = key
        self._role = role
        self._owner = owner
        self._legacy_text = legacy_text

    @property
    def sealable(self) -> bool:
        return can_seal(self._owner)

    def _foreign(self, data: bytes) -> bool:
        """A sealed file this install cannot handle: left exactly as it is."""
        return data.startswith(_MAGIC) and not (self.sealable and data.startswith(_V1_HEADER))

    def foreign_on_disk(self) -> bool:
        try:
            with open(self.path, "rb") as fh:
                return self._foreign(fh.read(len(_V1_HEADER)))
        except OSError:
            return False

    def read(self) -> tuple[str, Optional[bytes]]:
        """``("ok", plaintext)``, ``("missing", None)``, or ``("blocked", None)``
        for a file that exists, cannot be read and must not be overwritten.
        An unreadable file is renamed aside and reads as missing."""
        try:
            data = self.path.read_bytes()
        except FileNotFoundError:
            return "missing", None
        except OSError as e:
            logger.warning("local files: cannot read %s (%s)", self.path.name, type(e).__name__)
            return ("missing", None) if set_aside(self.path) else ("blocked", None)
        if self._foreign(data):
            logger.warning(
                "local files: %s needs a newer totalreclaw-core; leaving it untouched", self.path.name
            )
            return "blocked", None
        try:
            if data.startswith(_MAGIC):
                return "ok", bytes(_core().open_local_file(self._key, self._role, self._owner, data))
            if not self._legacy_text:
                raise ValueError("no sealed header")
            from .crypto import decrypt

            plaintext = decrypt(data.decode("ascii").strip(), self._key).encode("utf-8")
        except Exception:  # noqa: BLE001 - tampered, wrong key or not this file
            return ("missing", None) if set_aside(self.path) else ("blocked", None)
        if self.sealable:
            # Migrate now: the atomic replace leaves one copy at every instant.
            try:
                self.write(plaintext)
            except OSError as e:
                logger.warning("local files: cannot rewrite %s yet (%s)", self.path.name, type(e).__name__)
        return "ok", plaintext

    def write(self, plaintext: bytes) -> None:
        """Atomically replace the file. Raises ``OSError`` when it cannot."""
        if self.foreign_on_disk():
            raise OSError("file needs a newer totalreclaw-core")
        if self.sealable:
            data = bytes(_core().seal_local_file(self._key, self._role, self._owner, plaintext))
        elif self._legacy_text:
            from .crypto import encrypt

            data = encrypt(plaintext.decode("utf-8"), self._key).encode("ascii")
        else:
            raise OSError("this totalreclaw-core cannot seal local files")
        write_atomic(self.path, data)
