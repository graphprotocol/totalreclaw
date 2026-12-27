"""Which files the import tools open.

Import tools do not read files from the TotalReclaw folder, and they read
normal files only. A ChatGPT export folder is read file by file, and each file
passes the same rule.
"""
from __future__ import annotations

import glob
import os
import stat
from pathlib import Path
from typing import List, Optional, Tuple

REFUSED_MESSAGE = "Import tools do not read files from the TotalReclaw folder."
NOT_A_FILE_MESSAGE = "Import tools read normal files only."

# Folders whose entries look like files but are the system's own state.
_SYSTEM_FOLDERS = ("/proc/", "/sys/", "/dev/")


def _identity(path: str) -> Optional[Tuple[object, ...]]:
    """Device and inode, links followed; the resolved path where the file
    system gives no inode. ``None`` when nothing is there."""
    try:
        found = os.stat(path)
    except OSError:
        return None
    if not found.st_ino:
        return "path", os.path.normcase(os.path.realpath(path))
    return found.st_dev, found.st_ino


def _credentials_files() -> List[str]:
    from totalreclaw.credential_provider import (
        ENV_EXTERNAL_PATH,
        _resolve_credentials_path,
    )

    files = [
        str(Path.home() / ".totalreclaw" / "credentials.json"),
        str(_resolve_credentials_path()),
        os.environ.get(ENV_EXTERNAL_PATH, ""),
    ]
    files = [os.path.expanduser(name) for name in files if name]
    return files + [os.path.realpath(name) for name in files]


def _is_copy(path: str, credentials: str) -> bool:
    """``path`` is ``credentials`` with a suffix, in the same folder."""
    name = os.path.basename(path).lstrip(".").lower()
    base = os.path.basename(credentials).lstrip(".").lower()
    folder = _identity(os.path.dirname(path))
    return name.startswith(base) and folder == _identity(os.path.dirname(credentials))


def _is_totalreclaw_file(real: str) -> bool:
    credentials = _credentials_files()
    if any(_is_copy(real, name) for name in credentials):
        return True

    places = [
        str(Path.home() / ".totalreclaw"),
        os.environ.get("TOTALRECLAW_STATE_DIR", "").strip(),
        *credentials,
    ]
    # A hard link to a copy of a credentials file, from another folder.
    for name in credentials:
        try:
            with os.scandir(os.path.dirname(name)) as entries:
                places += [e.path for e in entries if _is_copy(e.path, name)]
        except OSError:
            pass

    refused = {_identity(place) for place in places if place} - {None}
    current = real
    while True:
        if _identity(current) in refused:
            return True
        parent = os.path.dirname(current)
        if parent == current:
            return False
        current = parent


def import_path_refusal(
    file_path: object, export_folder: bool = False
) -> Optional[str]:
    """Why ``file_path`` must not be imported, or ``None``. Call it before the
    file is opened.

    ``~`` is expanded as the import adapters expand it. Files and folders are
    compared by identity, so another spelling of the same place does not pass.
    A path with nothing behind it passes: the adapter reports it.

    With ``export_folder`` a folder passes if every ``conversations*.json`` in
    it, the files the ChatGPT adapter reads, passes.
    """
    if not file_path:
        return None
    if not isinstance(file_path, str):
        return NOT_A_FILE_MESSAGE
    expanded = os.path.expanduser(file_path)
    try:
        found = os.stat(expanded)
    except OSError:
        return None
    except ValueError:  # a NUL byte
        return NOT_A_FILE_MESSAGE
    real = os.path.realpath(expanded)
    if _is_totalreclaw_file(real):
        return REFUSED_MESSAGE
    system = any(
        path.startswith(_SYSTEM_FOLDERS)
        for path in (real, os.path.abspath(expanded))
    )
    if not system and export_folder and stat.S_ISDIR(found.st_mode):
        pattern = os.path.join(glob.escape(expanded), "conversations*.json")
        refusals = map(import_path_refusal, glob.glob(pattern))
        return next((refusal for refusal in refusals if refusal), None)
    if system or not stat.S_ISREG(found.st_mode):
        return NOT_A_FILE_MESSAGE
    return None


_NOT_ALLOWED = (
    "file_not_allowed",
    "This file is in the TotalReclaw folder. Only the exports saved there can be imported.",
)


def own_export_refusal(file_path: str, exports_dir: str) -> Optional[Tuple[str, str]]:
    """``(code, message)`` when the import of our own export files must not open
    *file_path*. Of the TotalReclaw folder only a ``totalreclaw-*.json`` file
    directly in *exports_dir* is read, after links are resolved."""
    refusal = import_path_refusal(file_path)
    if refusal is None:
        return None
    if refusal != REFUSED_MESSAGE:
        return "file_not_read", "That path is not a file."
    real = os.path.realpath(os.path.expanduser(file_path))
    name = os.path.basename(real)
    secrets_ = {_identity(f) for f in _credentials_files()} - {None}
    if (
        os.path.dirname(real) == os.path.realpath(exports_dir)
        and name.startswith("totalreclaw-") and name.endswith(".json")
        and os.path.isfile(real)
        and _identity(real) not in secrets_
    ):
        return None
    return _NOT_ALLOWED
