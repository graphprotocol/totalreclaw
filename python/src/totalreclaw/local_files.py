"""Sealed local state files (graphprotocol/totalreclaw#945).

The disk side of the three files a client keeps next to the vault: the forget
ledger, the pending-store queue and the pending-extraction queue. The format
and its keys live in core (``seal_local_file``); this module does the files:
a lock shared by every process, atomic 0600 writes in a 0700 directory,
setting an unreadable file aside without losing it, and importing the files
older versions wrote.

Rules:

- A file is put aside only after its content was read and did not open. Any
  read error, a busy lock or something that is not a regular file leaves it
  "blocked": kept, not written, tried again at the next call.
- State and lock files are opened without following links and without blocking.
- An old file is renamed to ``<name>.importing`` before it is imported, because
  a version that takes no lock (Hermes 2.6.0) may write it at any moment.

Names, one per role and EOA (lowercase), in the state directory:
``forget-ledger-<eoa>.sealed``, ``pending-store-<eoa>.sealed`` and
``pending-extract-<eoa>.sealed``. The old names are never written by a version
that can seal, so an older client cannot overwrite a sealed file. If an older
client creates an old file again, it is imported again; it never replaces the
sealed one.
"""
from __future__ import annotations

import asyncio
import contextlib
import errno
import hashlib
import json
import logging
import os
import re
import stat
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterator, Optional

try:  # POSIX only; elsewhere the lock covers this process alone
    import fcntl
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

_MAGIC = b"\x89TRL"
_VERSION = 1
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}")

#: How long a caller waits for a state file's lock before the file is blocked.
LOCK_TIMEOUT_S = 5.0
#: On an event loop a wait would stall every task, so it is this short.
LOOP_LOCK_TIMEOUT_S = 0.1
#: After a lock stayed busy for the full limit, do not wait for it for this long.
BUSY_PAUSE_S = 60.0
_NO_LOCKS = {errno.ENOLCK, errno.ENOSYS, errno.EOPNOTSUPP, errno.ENOTSUP}
_busy_until: dict[str, float] = {}
_warned_no_locks = False


def _lock_wait(name: str) -> float:
    if time.monotonic() < _busy_until.get(name, 0.0):
        return 0.0
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return LOCK_TIMEOUT_S
    return min(LOCK_TIMEOUT_S, LOOP_LOCK_TIMEOUT_S)


def _note_busy(name: str, waited: float) -> None:
    if waited >= LOCK_TIMEOUT_S:
        _busy_until[name] = time.monotonic() + BUSY_PAUSE_S
#: Temp files of a write that was killed are removed after this long.
STALE_TEMP_S = 3600.0


class LockBusy(OSError):
    """The lock of a state file cannot be taken."""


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


def open_regular(path: Path, flags: int, mode: int = 0o600) -> int:
    """``os.open`` for a state or lock file: no symlinks, never blocks, regular
    files only. Raises ``OSError``."""
    flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(str(path), flags, mode)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(f"{Path(path).name} is not a regular file")
    except BaseException:
        os.close(fd)
        raise
    return fd


def read_regular(path: Path) -> bytes:
    with os.fdopen(open_regular(path, os.O_RDONLY), "rb") as fh:
        return fh.read()


def lexists(path: Path) -> bool:
    return os.path.lexists(str(path))


@contextlib.contextmanager
def file_lock(lock_path: Path) -> Iterator[None]:
    """Exclusive lock across threads and processes. Reentrant. Raises
    :class:`LockBusy` when it cannot be taken within :data:`LOCK_TIMEOUT_S`;
    the caller then leaves the file alone."""
    name = str(lock_path)
    with _LOCKS_GUARD:
        lock = _LOCKS.setdefault(name, threading.RLock())
    wait = _lock_wait(name)
    deadline = time.monotonic() + wait
    if not lock.acquire(timeout=wait):
        _note_busy(name, wait)
        raise LockBusy(f"{lock_path.name} is busy")
    try:
        held = getattr(_HELD, "names", None)
        if held is None:
            held = _HELD.names = set()
        if name in held:
            yield
            return
        fd = None
        if fcntl is not None:
            try:
                make_private_dir(lock_path.parent)
                fd = open_regular(lock_path, os.O_RDWR | os.O_CREAT)
                while True:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except BlockingIOError:
                        if time.monotonic() >= deadline:
                            _note_busy(name, wait)
                            raise
                        time.sleep(0.02)
                _busy_until.pop(name, None)
            except OSError as e:
                if fd is not None:
                    os.close(fd)
                    fd = None
                if e.errno not in _NO_LOCKS:
                    raise LockBusy(f"cannot lock {lock_path.name} ({type(e).__name__})") from e
                global _warned_no_locks
                if not _warned_no_locks:
                    _warned_no_locks = True
                    logger.warning(
                        "local files: this file system has no file locks; do not run two "
                        "processes on the same TotalReclaw directory"
                    )
        held.add(name)
        try:
            yield
        finally:
            held.discard(name)
            if fd is not None:
                try:
                    # Unlock first: a forked child shares the open file.
                    fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)
    finally:
        lock.release()


@contextlib.contextmanager
def heartbeat(refresh: Callable[[], None], interval_s: float) -> Iterator[None]:
    """Call *refresh* every *interval_s* while the block runs (best effort)."""
    stop = threading.Event()

    def run() -> None:
        while not stop.wait(interval_s):
            try:
                refresh()
            except Exception as e:  # noqa: BLE001
                logger.debug("local files: refresh failed: %s", type(e).__name__)

    thread = threading.Thread(target=run, name="totalreclaw-claim", daemon=True)
    try:
        thread.start()
    except RuntimeError:  # interpreter shutting down
        thread = None
    try:
        yield
    finally:
        stop.set()
        if thread is not None:
            thread.join(LOCK_TIMEOUT_S)


# -- files ------------------------------------------------------------------


def make_private_dir(directory: Path) -> None:
    """Create *directory* with mode 0700. An existing one keeps its mode."""
    if directory.is_dir():
        return
    directory.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(directory, 0o700)


def remove_stale_temps(path: Path) -> None:
    """Remove temp files a killed :func:`write_atomic` of *path* left behind."""
    for tmp in path.parent.glob(path.name + ".*.tmp"):
        with contextlib.suppress(OSError):
            if time.time() - tmp.lstat().st_mtime > STALE_TEMP_S:
                tmp.unlink()


_WARNED_UNREADABLE: set[str] = set()


#: Account (lowercase) -> its state files, for :func:`drop_account`.
_ACCOUNT_FILES: dict[str, set[str]] = {}


def note_account_file(account: str, entry_file: "EntryFile") -> None:
    with _LOCKS_GUARD:
        _ACCOUNT_FILES.setdefault(account.lower(), set()).update(entry_file.paths())


def account_files(account: str) -> set[str]:
    with _LOCKS_GUARD:
        return set(_ACCOUNT_FILES.get(account.lower(), ()))


def account_locked(account: str) -> bool:
    """True while another thread holds a file lock of *account*."""
    with _LOCKS_GUARD:
        locks = [_LOCKS.get(path) for path in _ACCOUNT_FILES.get(account.lower(), ())]
    for lock in locks:
        if lock is not None:
            if not lock.acquire(blocking=False):
                return True
            lock.release()
    return False


def drop_account(account: str) -> None:
    """Forget what this module keeps about the files of *account*."""
    with _LOCKS_GUARD:
        for path in _ACCOUNT_FILES.pop(account.lower(), ()):
            _LOCKS.pop(path, None)
            _busy_until.pop(path, None)
            _WARNED_UNREADABLE.discard(path)


def warn_unreadable(path: Path) -> None:
    """Say once that the installed core cannot read *path*."""
    if str(path) not in _WARNED_UNREADABLE:
        _WARNED_UNREADABLE.add(str(path))
        logger.warning(
            "local files: %s cannot be read by the installed totalreclaw-core and is left as "
            "it is. What it holds is not used until totalreclaw-core is updated.", path.name,
        )


class FileChanged(OSError):
    """Another program replaced the file since it was read."""


def write_atomic(path: Path, data: bytes, unchanged: Optional[Callable[[], bool]] = None) -> None:
    """Replace *path* with *data*: unique 0600 temp file, fsync, rename, fsync
    the directory. Raises ``OSError``; the old file is then untouched.

    ``unchanged`` is asked right before the rename; when it says no,
    :class:`FileChanged` is raised."""
    make_private_dir(path.parent)
    remove_stale_temps(path)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if unchanged is not None and not unchanged():
            raise FileChanged(f"{path.name} changed since it was read")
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


def set_aside(path: Path, name_as: Optional[Path] = None) -> bool:
    """Rename a file whose content does not open out of the way, mode 0600.
    False (and no rename) when it cannot be read. Never logs content."""
    try:
        data = read_regular(path)
        target = aside_path(name_as or path, data)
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
            with os.fdopen(open_regular(self.path, os.O_RDONLY), "rb") as fh:
                return self._foreign(fh.read(len(_MAGIC) + 1))
        except OSError:
            return False

    def read(self, repair: bool = True) -> tuple[str, Optional[bytes]]:
        """``("ok", plaintext)``, ``("missing", None)``, or ``("blocked", None)``
        for a file that exists, cannot be used now and must not be overwritten.
        A file that was read and does not open is renamed aside and reads as
        missing. With ``repair`` false nothing is renamed or removed, so no
        lock is needed."""
        if repair:
            remove_stale_temps(self.path)
        try:
            data = read_regular(self.path)
        except FileNotFoundError:
            return "missing", None
        except OSError as e:
            logger.warning("local files: cannot read %s (%s); left as it is", self.path.name, type(e).__name__)
            return "blocked", None
        if self._foreign(data):
            warn_unreadable(self.path)
            return "blocked", None
        try:
            return "ok", bytes(_core().open_local_file(bytes(self._key), self._role, self._owner, data))
        except Exception:  # noqa: BLE001 - tampered, wrong key or not this file
            if not repair:
                return "blocked", None
            return ("missing", None) if set_aside(self.path) else ("blocked", None)

    def snapshot(self) -> Optional[bytes]:
        """The bytes on disk, or ``None`` with no file. Raises ``OSError``."""
        try:
            return read_regular(self.path)
        except FileNotFoundError:
            return None

    def write(self, plaintext: bytes, unchanged: Optional[Callable[[], bool]] = None) -> None:
        """Atomically replace the file. Raises ``OSError`` when it cannot."""
        if not self.sealable:
            raise OSError("this totalreclaw-core cannot seal local files")
        if self.foreign_on_disk():
            raise OSError("file needs a newer totalreclaw-core")
        data = bytes(_core().seal_local_file(bytes(self._key), self._role, self._owner, bytes(plaintext)))
        write_atomic(self.path, data, *([unchanged] if unchanged else []))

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
        repair: Callable[[dict], dict] = lambda e: e,
    ) -> None:
        self._sealed = SealedFile(path, key, role, owner)
        self._legacy = Path(legacy_path)
        self._staged = self._legacy.with_name(self._legacy.name + ".importing")
        self._key = key
        self._identity = identity
        self._order = order
        self._repair = repair  # applied to imported entries
        self._lock_path = Path(path).with_name(Path(path).name + ".lock")
        self._bad_legacy_shape = False
        # The staged old file already merged into the entries, as a digest. It
        # is stored in the sealed file, so it is not merged a second time when
        # it could not be removed.
        self._imported: Optional[str] = None
        self._old_digest: Optional[str] = None
        # A file that could neither be read nor renamed: never write over it.
        self._sealed_stuck = False
        self._legacy_stuck = False

    @property
    def path(self) -> Path:
        """The file written by this install."""
        return self._sealed.path if self._sealed.sealable else self._legacy

    def paths(self) -> set[str]:
        """Every path this module's maps can hold for this file."""
        return {str(self._sealed.path), str(self._legacy), str(self._lock_path)}

    def lock(self):
        return file_lock(self._lock_path)

    @property
    def blocked(self) -> bool:
        """True after a call that could not read or lock a file. Try again."""
        return self._sealed_stuck or self._legacy_stuck

    def stamp(self) -> tuple:
        """Changes when a file does. Raises ``OSError``."""
        out = []
        for path in (self._sealed.path, self._legacy, self._staged):
            try:
                st = path.lstat()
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
            or (not sealed.sealable and sealed.path != self._legacy and lexists(sealed.path))
            or (not sealed.sealable and lexists(self._staged))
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
        doc: dict = {"v": 1, "entries": entries}
        if self._imported and lexists(self._staged):
            doc["imported"] = self._imported
        return json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    def _read_old(self, path: Path) -> Optional[list[dict]]:
        """The entries of a file in the older format. ``None`` when there is no
        file or it cannot be used (then it is left, blocked or put aside)."""
        self._bad_legacy_shape = False
        self._legacy_stuck = False
        try:
            data = read_regular(path)
        except FileNotFoundError:
            return None
        except OSError as e:
            self._legacy_stuck = True
            logger.warning("local files: cannot read %s (%s); left as it is", path.name, type(e).__name__)
            return None
        try:
            from .crypto import decrypt

            plaintext = decrypt(data.decode("ascii").strip(), self._key).encode("utf-8")
        except Exception:  # noqa: BLE001 - wrong key or damaged
            self._legacy_stuck = not set_aside(path, name_as=self._legacy)
            return None
        self._old_digest = hashlib.sha256(data).hexdigest()
        entries = self._parse(plaintext)
        if entries is None:
            # The old format binds nothing to the file, so anything sealed with
            # the vault key decrypts. Not this file's shape: leave it alone.
            self._bad_legacy_shape = True
            logger.warning("local files: %s is not in the expected shape; left as it is", path.name)
        return entries

    def peek(self) -> list[dict]:
        """The sealed entries, read without the lock and without importing.
        Writes replace the file, so a read never sees half of one."""
        if not self._sealed.sealable:
            return []
        status, plaintext = self._sealed.read(repair=False)
        return (self._parse(plaintext) or []) if status == "ok" else []

    def load(self) -> list[dict]:
        """Every readable entry. Imports the old file when this install can seal."""
        try:
            with self.lock():
                return self._load_locked()
        except LockBusy as e:
            logger.warning("local files: %s; not read this time", e)
            self._sealed_stuck = self._legacy_stuck = True
            return []

    def _load_locked(self) -> list[dict]:
        if not self._sealed.sealable:
            if self._sealed.path != self._legacy and lexists(self._sealed.path):
                warn_unreadable(self._sealed.path)
            self._sealed_stuck = False
            return self._read_old(self._legacy) or []
        status, plaintext = self._sealed.read()
        self._sealed_stuck = status == "blocked"
        self._legacy_stuck = False
        if status == "blocked":
            return []
        entries: list[dict] = []
        self._imported = None
        if status == "ok":
            parsed = self._parse(plaintext)
            if parsed is None:
                self._sealed_stuck = not set_aside(self._sealed.path)
                if self._sealed_stuck:
                    return []
                status = "missing"
            else:
                entries = parsed
                self._imported = json.loads(plaintext).get("imported")
        # A leftover of an import that was cut short first, then the old file.
        if lexists(self._staged):
            entries, status, done = self._import(entries, status)
            if not done:
                return entries
        if self._legacy == self._sealed.path:  # no older file to import
            return entries
        if lexists(self._legacy) and self._read_old(self._legacy) is not None:
            try:
                os.replace(self._legacy, self._staged)
            except OSError as e:
                self._legacy_stuck = True
                logger.warning("local files: cannot import %s yet (%s)", self._legacy.name, type(e).__name__)
                return entries
            entries, status, _ = self._import(entries, status)
        return entries

    def _import(self, entries: list[dict], status: str) -> tuple[list[dict], str, bool]:
        """Merge the staged old file into the sealed one and remove it.
        Returns ``(entries, status of the sealed file, finished)``."""
        old = self._read_old(self._staged)
        if old is None:
            # Not this file's shape: it must not stand in the way of the real
            # old file.
            if self._bad_legacy_shape:
                set_aside(self._staged, name_as=self._legacy)
            return entries, status, not lexists(self._staged)
        if self._old_digest == self._imported:  # merged before, only not removed
            try:
                self._staged.unlink(missing_ok=True)
            except OSError as e:
                logger.warning("local files: cannot remove %s (%s)", self._staged.name, type(e).__name__)
                return entries, status, False
            return entries, status, True
        # Whatever is saved from here on holds these entries or dropped them.
        self._imported = self._old_digest
        known = {self._identity(e) for e in entries}
        added = [self._repair(e) for e in old if self._identity(e) not in known]
        merged = sorted(entries + added, key=self._order) if added else entries
        try:
            if added or status != "ok":
                self._sealed.write_verified(self._dump(merged))
            self._staged.unlink(missing_ok=True)
        except OSError as e:
            logger.warning("local files: cannot import %s yet (%s)", self._legacy.name, type(e).__name__)
            return merged, status, False
        logger.warning(
            "local files: imported %d of %d entries from %s. After the upgrade itself, this "
            "means an older client still writes it.", len(added), len(old), self._legacy.name,
        )
        return merged, "ok", True

    def snapshot(self) -> Optional[bytes]:
        """What :meth:`save` can compare with. Raises ``OSError``."""
        return self._sealed.snapshot()

    def save(
        self, entries: list[dict], keep_empty: bool, unchanged: Optional[Callable[[], bool]] = None,
    ) -> None:
        """Replace the entries. Raises ``OSError`` when it cannot, and
        :class:`FileChanged` when ``unchanged`` says no (sealed file only)."""
        if self._sealed_stuck if self._sealed.sealable else self._legacy_stuck:
            raise OSError("an unreadable file is in the way")
        # An empty file is kept while it has to remember a merged old file.
        if not entries and not keep_empty and not (self._imported and lexists(self._staged)):
            if self._sealed.foreign_on_disk():
                raise OSError("file needs a newer totalreclaw-core")
            self.path.unlink(missing_ok=True)
            return
        if self._sealed.sealable:
            self._sealed.write(self._dump(entries), *([unchanged] if unchanged else []))
            return
        from .crypto import encrypt

        write_atomic(self._legacy, encrypt(self._dump(entries).decode("utf-8"), self._key).encode("ascii"))
