"""Which files the import tools open.

Import tools do not read files from the TotalReclaw folder, and they read
normal files only.
"""
from __future__ import annotations

import os
import stat
from pathlib import Path
from typing import List, Optional, Tuple

REFUSED_MESSAGE = "Import tools do not read files from the TotalReclaw folder."
NOT_A_FILE_MESSAGE = "Import tools read normal files only."

# Folders whose entries look like files but are the system's own state.
_SYSTEM_FOLDERS = ("/proc/", "/sys/", "/dev/")


def _identity(path: str) -> Optional[Tuple[int, int]]:
    """Device and inode, links followed. ``None`` when nothing is there."""
    try:
        found = os.stat(path)
    except OSError:
        return None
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


def import_path_refusal(file_path: object) -> Optional[str]:
    """Why ``file_path`` must not be imported, or ``None``. Call it before the
    file is opened.

    ``~`` is expanded as the import adapters expand it. Files and folders are
    compared by identity, so another spelling of the same place does not pass.
    A path with nothing behind it passes: the adapter reports it.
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
    if system or not stat.S_ISREG(found.st_mode):
        return NOT_A_FILE_MESSAGE
    return None
