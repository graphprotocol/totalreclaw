"""Sealed local state files (graphprotocol/totalreclaw#945).

The disk side of the three files a client keeps next to the vault: the forget
ledger, the pending-store queue and the pending-extraction queue. The format
and its keys live in core (``seal_local_file``); this module does the files:
a lock shared by every process, atomic 0600 writes in a 0700 directory,
setting an unreadable file aside without losing it, and importing the files
older versions wrote.

Names, one per role and EOA (lowercase), in the state directory:
``forget-ledger-<eoa>.sealed``, ``pending-store-<eoa>.sealed`` and
``pending-extract-<eoa>.sealed``. The old names are never written by a version
that can seal, so an older client cannot overwrite a sealed file. If an older
client creates an old file again, it is imported again; it never replaces the
sealed one.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import tempfile
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterator, Optional

try:  # POSIX only; elsewhere the lock covers this process alone
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

_MAGIC = b"TRLF"
_VERSION = 1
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
    names = ("seal_local_file", "open_local_file", "local_file_version")
    if all(hasattr(totalreclaw_core, n) for n in names):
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


def has_aside_copy(path: Path) -> bool:
    """True when content of *path* was once set aside as unreadable."""
    return any(not p.name.endswith(".tmp") for p in path.parent.glob(path.name + ".unreadable-*"))


class SealedFile:
    """One sealed state file. Callers hold :func:`file_lock` around a
    read-modify-write."""

    def __init__(self, path: Path, key: bytes, role: str, owner: Optional[str]) -> None:
        self.path = Path(path)
        self._key = key
        self._role = role
        self._owner = owner

    @property
    def sealable(self) -> bool:
        return can_seal(self._owner)

    def _foreign(self, data: bytes) -> bool:
        """A sealed file this install cannot handle: left exactly as it is."""
        if not data.startswith(_MAGIC):
            return False
        return not self.sealable or _core().local_file_version(data) not in (None, _VERSION)

    def foreign_on_disk(self) -> bool:
        try:
            with open(self.path, "rb") as fh:
                return self._foreign(fh.read(len(_MAGIC) + 1))
        except OSError:
            return False

    def read(self) -> tuple[str, Optional[bytes]]:
        """``("ok", plaintext)``, ``("missing", None)``, or ``("blocked", None)``
        for a file that exists, cannot be read and must not be overwritten.
        A file that does not open is renamed aside and reads as missing."""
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
            return "ok", bytes(_core().open_local_file(bytes(self._key), self._role, self._owner, data))
        except Exception:  # noqa: BLE001 - tampered, wrong key or not this file
            return ("missing", None) if set_aside(self.path) else ("blocked", None)

    def write(self, plaintext: bytes) -> None:
        """Atomically replace the file. Raises ``OSError`` when it cannot."""
        if not self.sealable:
            raise OSError("this totalreclaw-core cannot seal local files")
        if self.foreign_on_disk():
            raise OSError("file needs a newer totalreclaw-core")
        data = bytes(_core().seal_local_file(bytes(self._key), self._role, self._owner, bytes(plaintext)))
        write_atomic(self.path, data)

    def write_verified(self, plaintext: bytes) -> None:
        """:meth:`write`, then open the file again. Used before an old file is
        removed."""
        self.write(plaintext)
        if self.read() != ("ok", bytes(plaintext)):
            raise OSError("the new file does not read back")


class EntryFile:
    """A ``{"v": 1, "entries": [...]}`` state file: the forget ledger and the
    pending store.

    ``legacy_path`` holds the older format (base64 XChaCha20-Poly1305 under the
    raw vault key). With a core that can seal, its entries are merged into the
    sealed file and it is removed. Without one, it is the file in use.
    ``identity`` says when two entries are the same; the sealed one wins.
    Callers hold :meth:`lock` around a read-modify-write.
    """

    def __init__(
        self, path: Path, legacy_path: Path, key: bytes, role: str, owner: Optional[str],
        identity: Callable[[dict], str], order: Callable[[dict], object],
    ) -> None:
        self._sealed = SealedFile(path, key, role, owner)
        self._legacy = Path(legacy_path)
        self._key = key
        self._identity = identity
        self._order = order
        self._lock_path = Path(path).with_name(Path(path).name + ".lock")
        self._bad_legacy_shape = False
        # A file that could neither be read nor renamed: never write over it.
        self._sealed_stuck = False
        self._legacy_stuck = False

    @property
    def path(self) -> Path:
        """The file written by this install."""
        return self._sealed.path if self._sealed.sealable else self._legacy

    def lock(self):
        return file_lock(self._lock_path)

    def stamp(self) -> tuple:
        """Changes when either file does. Raises ``OSError``."""
        out = []
        for path in (self._sealed.path, self._legacy):
            try:
                st = path.stat()
                out.append((st.st_mtime_ns, st.st_size, st.st_ino))
            except FileNotFoundError:
                out.append(None)
        return tuple(out)

    @property
    def unreadable(self) -> bool:
        """True when some stored entries cannot be read: a file left untouched
        or one set aside earlier. The entries returned are then not all."""
        sealed = self._sealed
        return (
            self._bad_legacy_shape
            or self._sealed_stuck
            or self._legacy_stuck
            or sealed.foreign_on_disk()
            or (not sealed.sealable and sealed.path != self._legacy and sealed.path.exists())
            or has_aside_copy(sealed.path)
            or has_aside_copy(self._legacy)
        )

    def _parse(self, plaintext: bytes) -> Optional[list[dict]]:
        try:
            doc = json.loads(plaintext)
        except ValueError:
            return None
        if not isinstance(doc, dict) or doc.get("v") != 1 or not isinstance(doc.get("entries"), list):
            return None
        return [e for e in doc["entries"] if isinstance(e, dict)]

    def _dump(self, entries: list[dict]) -> bytes:
        return json.dumps({"v": 1, "entries": entries}, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    def _read_legacy(self) -> Optional[list[dict]]:
        self._bad_legacy_shape = False
        self._legacy_stuck = False
        try:
            data = self._legacy.read_bytes()
        except FileNotFoundError:
            return None
        except OSError:
            self._legacy_stuck = not set_aside(self._legacy)
            return None
        try:
            from .crypto import decrypt

            plaintext = decrypt(data.decode("ascii").strip(), self._key).encode("utf-8")
        except Exception:  # noqa: BLE001 - wrong key or damaged
            self._legacy_stuck = not set_aside(self._legacy)
            return None
        entries = self._parse(plaintext)
        if entries is None:
            # The old format binds nothing to the file, so anything sealed with
            # the vault key decrypts. Not this file's shape: leave it alone.
            self._bad_legacy_shape = True
            logger.warning("local files: %s is not in the expected shape; left as it is", self._legacy.name)
        return entries

    def load(self) -> list[dict]:
        """Every readable entry. Imports the old file when this install can seal."""
        with self.lock():
            if not self._sealed.sealable:
                return self._read_legacy() or []
            status, plaintext = self._sealed.read()
            self._sealed_stuck = status == "blocked"
            if status == "blocked":
                return []
            entries: list[dict] = []
            if status == "ok":
                parsed = self._parse(plaintext)
                if parsed is None:
                    set_aside(self._sealed.path)
                else:
                    entries = parsed
            old = self._read_legacy()
            if old is None:
                return entries
            known = {self._identity(e) for e in entries}
            added = [e for e in old if self._identity(e) not in known]
            merged = sorted(entries + added, key=self._order) if added else entries
            try:
                if added or status != "ok":
                    self._sealed.write_verified(self._dump(merged))
                self._legacy.unlink(missing_ok=True)
                logger.warning(
                    "local files: imported %d of %d entries from %s. After the upgrade itself, this "
                    "means an older client still writes it.", len(added), len(old), self._legacy.name,
                )
            except OSError as e:
                logger.warning("local files: cannot import %s yet (%s)", self._legacy.name, type(e).__name__)
            return merged

    def save(self, entries: list[dict], keep_empty: bool) -> None:
        """Replace the entries. Raises ``OSError`` when it cannot."""
        if self._sealed_stuck if self._sealed.sealable else self._legacy_stuck:
            raise OSError("an unreadable file is in the way")
        if not entries and not keep_empty:
            if self._sealed.foreign_on_disk():
                raise OSError("file needs a newer totalreclaw-core")
            self.path.unlink(missing_ok=True)
            return
        if self._sealed.sealable:
            self._sealed.write(self._dump(entries))
            return
        from .crypto import encrypt

        write_atomic(self._legacy, encrypt(self._dump(entries).decode("utf-8"), self._key).encode("ascii"))
