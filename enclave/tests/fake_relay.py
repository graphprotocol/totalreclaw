"""The memory service and the chain behind this server, on this machine.

One HTTP server stands in for the relay (sign-in, plan, bundler, subgraph) and
for the public chain node, over the fakes of the Python client's own tests. It
keeps the vaults in memory, and it notes every request that names another
account than the one of its session (``mixed``).
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import re
import secrets
import ssl
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import ModuleType
from typing import Any
from urllib.parse import urlsplit

import totalreclaw_core

from totalreclaw_enclave.settings import STAGING_DATA_EDGE

DIMS = 640


def word_vector(text: str) -> list[float]:
    """Close for texts that share most words."""
    vector = [0.0] * DIMS
    for word in re.findall(r"\w+", text.lower()) or ["-"]:
        vector[int.from_bytes(hashlib.sha256(word.encode()).digest()[:4], "big") % DIMS] += 1.0
    size = math.sqrt(sum(x * x for x in vector))
    return [x / size for x in vector]


def _client_fake(name: str) -> ModuleType:
    """A module of ``python/tests/fakes``; this folder is also called ``tests``."""
    full = f"client_fakes_{name}"
    if full not in sys.modules:
        path = Path(__file__).parents[2] / "python" / "tests" / "fakes" / f"{name}.py"
        spec = importlib.util.spec_from_file_location(full, path)
        assert spec is not None and spec.loader is not None
        sys.modules[full] = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sys.modules[full])
    return sys.modules[full]


class FakeRelay:
    def __init__(
        self,
        *,
        mine_delay: float = 0.0,
        limit: int = 250,
        public: tuple[str, ssl.SSLContext] | None = None,  # (address of the relay, certificate): on port 443
    ) -> None:
        erc = _client_fake("fake_erc4337")
        self._http_fault, self._cut = erc.HttpFault, erc.TransportFault
        self.world = erc.World(
            clock=time.monotonic, mine_delay=mine_delay, bundle_delay=0.0, block_time=0.5, strict=False
        )
        self.edge = _client_fake("fake_dataedge").FakeDataEdge("v2")
        self.lock = threading.RLock()
        self.limit = limit
        self.plan: dict[str, str] = {}
        self.data_edge = STAGING_DATA_EDGE
        self.used: dict[str, int] = {}
        self.down: set[str] = set()  # paths that answer 503
        self.seen: list[tuple[str, str | None]] = []  # (path, account of the session)
        self.mixed: list[str] = []
        self.signed_out: list[str] = []
        self._tokens: dict[str, str] = {}
        self._nonces: set[str] = set()
        self._landed = 0
        relay = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _serve(self, method: str) -> None:
                size = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(size) or b"null")
                with relay.lock:
                    status, answer = relay._answer(method, self.path, body, self.headers)
                data = json.dumps(answer).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:
                self._serve("GET")

            def do_POST(self) -> None:
                self._serve("POST")

            def log_message(self, *_args: Any) -> None:
                pass

        self._server = ThreadingHTTPServer(("0.0.0.0", 443) if public else ("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        if public:
            self.url, context = public
            # The greeting is read in the thread of its connection.
            self._server.socket = context.wrap_socket(
                self._server.socket, server_side=True, do_handshake_on_connect=False
            )
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    # -- what a test looks at --------------------------------------------------

    def active(self, account: str) -> int:
        with self.lock:
            self._index()
            return sum(r["isActive"] and r["owner"] == account for r in self.edge.facts["v2"].values())

    # -- the service -----------------------------------------------------------

    def _index(self) -> None:
        """Put what the chain executed into the index, under the account that sent it."""
        self.world.tick()
        for event in self.world.events[self._landed :]:
            if event["kind"] == "uop" and event["success"]:
                for payload in self.world.ops[event["hash"]].payloads:
                    self.edge._emit(event["sender"], payload)
        self._landed = len(self.world.events)

    def _rpc(self, call: Any, body: dict[str, Any]) -> tuple[int, Any]:
        try:
            answer = call(body["method"], body.get("params") or [])
        except self._http_fault as fault:
            return fault.status, {"error": "upstream"}
        except self._cut:
            return 504, {"error": "no answer"}
        return 200, {"jsonrpc": "2.0", "id": body.get("id", 1), **answer}

    def _answer(self, method: str, target: str, body: Any, headers: Any) -> tuple[int, Any]:
        path = target.partition("?")[0]
        if path == "/rpc" or (method, path) == ("POST", "/"):  # the public chain node has no path
            return self._rpc(self.world.public_rpc, body)
        token = (headers.get("authorization") or "").removeprefix("Bearer ")
        account = self._tokens.get(token)
        self.seen.append((path, account))
        if path in self.down:
            return 503, {"error": "down"}
        if path == "/v1/auth/challenge":
            nonce = "0x" + secrets.token_hex(32)
            self._nonces.add(nonce)
            domain = urlsplit(self.url).netloc
            return 200, {"nonce": nonce, "domain": domain, "chain_id": 100, "expiry": int(time.time()) + 300}
        if path == "/v1/auth/login":
            if body["nonce"] not in self._nonces:
                return 401, {"error_code": "challenge_invalid"}
            self._nonces.remove(body["nonce"])
            token = "session-" + secrets.token_hex(16)
            self._tokens[token] = body["smart_account"].lower()
            return 200, {"access_token": token, "expires_in": 3600}
        if account is None:
            return 401, {"error_code": "token_unknown"}
        if path == "/v1/auth/logout":
            self.signed_out.append(self._tokens.pop(token))
            return 200, {}
        named = self._accounts_in(path, target, body)
        if any(one.lower() != account for one in named):
            self.mixed.append(path)
            return 403, {"error_code": "wrong_account"}
        if path == "/v1/register":
            return 200, {"user_id": "u-" + account[-6:]}
        if path == "/v1/billing/status":
            return 200, self._billing(account)
        if path == "/v1/billing/checkout":
            return 200, {"success": True, "checkout_url": "https://checkout.stripe.example/c/" + account[-6:]}
        if path == "/v1/subgraph":
            self._index()
            return 200, _run(self.edge.query(body["query"], body.get("variables") or {}))
        if path == "/v1/bundler":
            return self._bundler(account, body)
        return 404, {"error": "not found"}

    def _accounts_in(self, path: str, target: str, body: Any) -> list[str]:
        if path == "/v1/subgraph":
            return [body["variables"]["owner"]]
        if path == "/v1/billing/checkout":
            return [body["wallet_address"]]
        if path == "/v1/billing/status":
            return re.findall(r"wallet_address=(0x[0-9a-fA-F]{40})", target)
        if path == "/v1/bundler" and isinstance((body.get("params") or [None])[0], dict):
            return [body["params"][0]["sender"]]
        return []

    def _billing(self, account: str) -> dict[str, Any]:
        return {
            "tier": self.plan.get(account, "free"),
            "free_writes_used": self.used.get(account, 0),
            "free_writes_limit": self.limit,
            "upgrade_writes_limit": 3000,
            "resets_at": "2026-10-01T00:00:00Z",
            "chain_id": 100,
            "data_edge_address": self.data_edge,
            "features": {"max_candidate_pool": 250},
        }

    def _bundler(self, account: str, body: dict[str, Any]) -> tuple[int, Any]:
        if body["method"] == "eth_sendUserOperation":
            count = self.world._n_facts(body["params"][0])
            if self.used.get(account, 0) + count > self.limit:
                return 403, {"success": False, "error_code": "quota_exceeded", "error": "quota exceeded"}
            self.used[account] = self.used.get(account, 0) + count
        return self._rpc(self.world.relay_rpc, body)


def _run(coroutine: Any) -> Any:
    """The fake index never waits."""
    try:
        coroutine.send(None)
    except StopIteration as done:
        return done.value
    raise RuntimeError("the fake index waited")


def account_of(phrase: str) -> str:
    return totalreclaw_core.smart_account_address(totalreclaw_core.derive_eoa_address(phrase)).lower()
