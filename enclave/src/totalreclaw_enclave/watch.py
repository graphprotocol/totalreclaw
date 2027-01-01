"""Look whether the service still has the data it had at the last look. Run by hand or by cron.

    python -m totalreclaw_enclave.watch https://<the service> [--memory-file FILE]

Nothing on the disk of the service proves that it is the newest copy, so this is
noticed from outside. The service counts up with each entry of its audit log and
gives each number a random mark (``/.well-known/totalreclaw-state.json``). An
older copy of the data does not know the last number seen here, or gives it
another mark.

Everything that looks (the job and the operator command) must use one memory file
on one computer: only then does the job learn what an order just added. It should
look every minute. What to do at an alarm: ``enclave/README.md``, "An older copy of the data".

It ends with 0 if all is well, 2 at an alarm and 3 if it could not look. The
fifth time in a row that it could not look is an alarm too, and so is each after it.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import http.client
import json
import os
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

STATE_PATH: Final = "/.well-known/totalreclaw-state.json"
DEFAULT_FOLDER: Final = Path.home() / "totalreclaw-operator"
OK: Final = 0
ALARM: Final = 2
CANNOT_LOOK: Final = 3
MISSES_FOR_ALARM: Final = 5
# Answers that say "busy" or "not running now", not "I am something else".
_NOT_NOW: Final = frozenset({429, 500, 502, 503, 504})

Get = Callable[[str], tuple[int, bytes]]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args: Any) -> None:
        return None


def get(url: str) -> tuple[int, bytes]:
    """The status and the body. Raises ``OSError`` if there is no answer."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(url, timeout=30) as response:
            return response.status, response.read(4096)
    except urllib.error.HTTPError as exc:
        return exc.code, b""


def write_private(path: Path, text: str) -> None:
    """A file that only its owner can read. It takes the place of the old one at once."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    new = path.with_name(f"{path.name}.{os.getpid()}.new")
    descriptor = os.open(new, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        os.fchmod(file.fileno(), 0o600)
        file.write(text)
    os.replace(new, path)


@contextlib.contextmanager
def locked(path: Path) -> Iterator[None]:
    """One process at a time, from reading ``path`` to writing it."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(path.with_name(f"{path.name}.lock"), os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _entry(value: Any) -> tuple[int, str] | None:
    if isinstance(value, dict) and type(value.get("number")) is int and isinstance(value.get("mark"), str):
        return value["number"], value["mark"]
    return None


def look(server: str, memory: Path, fetch: Get = get) -> tuple[int, str]:
    """One look. The memory of the last good one stays as it is after an alarm."""
    server = server.rstrip("/")
    with locked(memory):
        result, text = _look(server, memory, fetch)
        if result != CANNOT_LOOK:
            return result, text
        known = _known(memory)
        entry = known.get(server)
        entry = entry if isinstance(entry, dict) else {}
        missed = entry.get("missed", 0) + 1
        known[server] = {**entry, "missed": missed}
        write_private(memory, json.dumps(known))
    if missed < MISSES_FOR_ALARM:
        return result, text
    return ALARM, f"ALARM: could not look {missed} times in a row ({text})"


def _known(memory: Path) -> dict[str, Any]:
    try:
        return dict(json.loads(memory.read_text("utf-8")))
    except FileNotFoundError:
        return {}


def _look(server: str, memory: Path, fetch: Get) -> tuple[int, str]:
    known = _known(memory)
    last = _entry(known.get(server))
    asked = f"?at={last[0]}" if last else ""
    try:
        status, body = fetch(server + STATE_PATH + asked)
    except (OSError, http.client.HTTPException) as exc:
        return CANNOT_LOOK, f"cannot look: no answer ({type(exc).__name__})"
    if status in _NOT_NOW:
        return CANNOT_LOOK, f"cannot look: the service answers {status}"
    answer: Any = None
    if status == 200:
        with contextlib.suppress(ValueError):
            answer = json.loads(body)
    if isinstance(known.get(server), dict) and known[server].pop("missed", 0):
        write_private(memory, json.dumps(known))
    newest = _entry(answer)
    if newest is None:
        return ALARM, f"ALARM: the service gives no number (status {status})"
    if last is not None and (newest[0] < last[0] or _entry(answer.get("at")) != last):
        return ALARM, f"ALARM: the service does not know number {last[0]} as it was seen here"
    known[server] = {"number": newest[0], "mark": newest[1]}
    write_private(memory, json.dumps(known))
    return OK, f"ok: number {newest[0]}" + ("" if last else " (first look)")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Does the service still have its newest data?")
    parser.add_argument("server")
    parser.add_argument("--memory-file", type=Path, default=DEFAULT_FOLDER / "watch.json")
    args = parser.parse_args(argv)
    if not args.server.startswith("https://") or not urlsplit(args.server).netloc:
        parser.error("the address of the service must start with https://")
    result, text = look(args.server, args.memory_file)
    print(text, file=sys.stdout if result == OK else sys.stderr)
    return result


if __name__ == "__main__":
    raise SystemExit(main())
