"""The local socket of a dstack machine, as docs/guest-api-v0.md of dstack 0.6.9 describes it.

``python -m tests.fake_machine <path>`` serves it until it is stopped.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import sys
import tempfile
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import ThreadingMixIn, UnixStreamServer
from typing import Any

COMPOSE_HASH = "1c" * 32
OS_IMAGE_HASH = "2d" * 32


class FakeMachine:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.seen: list[tuple[str, dict[str, Any]]] = []
        self.epochs = (0, 0)  # the newest key epochs of the key service
        self.changed: dict[str, dict[str, Any]] = {}  # method -> fields that answer something else
        self.left_out: tuple[str, ...] = ()  # fields that an older machine does not have
        self.status = 200

    def answer(self, method: str, body: dict[str, Any]) -> dict[str, Any]:
        answer = self._answer(method, body) | self.changed.get(method, {})
        return {name: value for name, value in answer.items() if name not in self.left_out}

    def _answer(self, method: str, body: dict[str, Any]) -> dict[str, Any]:
        if method == "Info":
            return {"app_id": "ab" * 20, "compose_hash": COMPOSE_HASH, "os_image_hash": OS_IMAGE_HASH}
        if method == "GetQuote":
            data = body["report_data"].ljust(128, "0")
            quote = ("04" * 568) + data + "05" * 64
            return {"quote": quote, "event_log": "[]", "report_data": data, "vm_config": "{}"}
        if method == "GetKey":
            epochs = (body.get("root_epoch", self.epochs[0]), body.get("app_epoch", self.epochs[1]))
            key = hashlib.sha256(json.dumps([body["path"], epochs]).encode()).hexdigest()
            return {"key": key, "signature_chain": [], "root_epoch": epochs[0], "app_epoch": epochs[1]}
        raise AssertionError(method)


class _Server(ThreadingMixIn, UnixStreamServer):
    daemon_threads = True


@contextlib.contextmanager
def fake_machine(path: Path | None = None) -> Iterator[FakeMachine]:
    with tempfile.TemporaryDirectory(dir="/tmp") as folder:  # noqa: S108 - a socket path has at most 107 characters
        machine = FakeMachine(path or Path(folder, "dstack.sock"))

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                prefix, _, method = self.path.rpartition("/")
                body = json.loads(self.rfile.read(int(self.headers["content-length"])) or b"{}")
                machine.seen.append((method, body))
                known = prefix == "/v0" and self.headers["content-type"] == "application/json"
                status = machine.status if known else 404
                answer = machine.answer(method, body) if status == 200 else {"error": "secret-detail"}
                raw = json.dumps(answer).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *_args: Any) -> None:
                pass

        server = _Server(str(machine.path), Handler)
        machine.path.chmod(0o777)  # as on the machine
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield machine
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    with fake_machine(Path(sys.argv[1])):
        threading.Event().wait()
