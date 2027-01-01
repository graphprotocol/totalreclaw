"""The whole service on this machine, from a host's first request to a restart. Made-up vaults only.

    PYTHONPATH=src:../python/src python -m tests.local_run             # about 1 minute
    PYTHONPATH=src:../python/src python -m tests.local_run --browser   # with the real connect page, 1 to 2 minutes

The server is a real process with the real embedding model. The host is the MCP
SDK with its own sign-in client (discovery, registration, PKCE, refresh). The
memory service and the chain are ``tests/fake_relay.py``, with a block every few
seconds; the connect page is ``tests/connect_page.py``. Nothing leaves the
machine, except that the model is downloaded when it is not in the cache.

``--browser`` then runs ``app/e2e/connect-local.mjs`` against the same server: the
vault app in a headless Chromium. It needs ``npm ci`` in ``app/`` and a Chromium
(``npx playwright install chromium``, or ``CHROMIUM_PATH``).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any, Final
from urllib.parse import parse_qs, urlsplit

import httpx
from mcp import Client
from mcp.client.auth import OAuthClientProvider
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthToken

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, send_keys
from tests.fake_relay import FakeRelay, account_of
from tests.test_connections import sign
from totalreclaw_enclave.attestation import DEV_QUOTE_PREFIX
from totalreclaw_enclave.oauth.policy import GROK_REDIRECT_URIS

# The chain node has no setting, so that no start can move it: changed here, in the process only.
LAUNCH = """
import sys
from totalreclaw import userop
userop._CHAIN_RPCS[100] = sys.argv.pop(1)
from totalreclaw_enclave.__main__ import main
raise SystemExit(main())
"""


APP: Final = Path(__file__).resolve().parents[2] / "app"
APP_PORT: Final = "5173"


class Server:
    def __init__(self, folder: Path, relay: FakeRelay) -> None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}"
        self.log = folder / "server.log"
        self._relay = relay
        kept = {k: v for k, v in os.environ.items() if not k.startswith(("TOTALRECLAW_", "ENCLAVE_"))}
        self._env = {
            **kept,
            "ENCLAVE_ENV": "dev",
            "ENCLAVE_PUBLIC_URL": self.url,
            "ENCLAVE_PORT": str(port),
            "ENCLAVE_DB_PATH": str(folder / "enclave.sqlite3"),
            "ENCLAVE_RELAY_URL": relay.url,
            "ENCLAVE_ALLOW_OWNER_EOA": "1",
            "ENCLAVE_SPA_ORIGIN": f"http://localhost:{APP_PORT}",  # a passkey needs a name
        }

    @contextlib.contextmanager
    def running(self) -> Iterator[subprocess.Popen[bytes]]:
        with self.log.open("ab") as log:
            process = subprocess.Popen(
                [sys.executable, "-c", LAUNCH, self._relay.url + "/rpc"],
                env=self._env,
                stdout=log,
                stderr=log,
            )
        try:
            self._wait(process)
            yield process
        finally:
            began = time.monotonic()
            process.send_signal(signal.SIGTERM)
            code = process.wait(60)
            say(f"server stopped with code {code} after {time.monotonic() - began:.1f} s")

    def _wait(self, process: subprocess.Popen[bytes]) -> None:
        for _ in range(300):
            if process.poll() is not None:
                raise SystemExit(self.log.read_text()[-2000:])
            with contextlib.suppress(httpx.TransportError):
                if httpx.get(self.url + "/healthz").status_code == 200:
                    return
            time.sleep(0.1)
        raise SystemExit("the server does not answer")


class Host:
    """A chat app of one user. It keeps its tokens, as a real one does."""

    def __init__(self, url: str, phrase: str) -> None:
        self._url, self._phrase = url, phrase
        self.signed_in = 0
        self.tokens: OAuthToken | None = None
        self._registered: OAuthClientInformationFull | None = None
        self._callback: dict[str, list[str]] = {}
        self._auth = OAuthClientProvider(
            url + "/mcp",
            OAuthClientMetadata(
                redirect_uris=[GROK_REDIRECT_URIS[0]],  # type: ignore[list-item]
                token_endpoint_auth_method="none",
                client_name="local run",
            ),
            self,
            redirect_handler=self._browser,
            callback_handler=self._code,
        )

    async def get_tokens(self) -> OAuthToken | None:
        return self.tokens

    async def set_tokens(self, tokens: OAuthToken) -> None:
        self.tokens = tokens

    async def get_client_info(self) -> OAuthClientInformationFull | None:
        return self._registered

    async def set_client_info(self, client_info: OAuthClientInformationFull) -> None:
        self._registered = client_info

    async def _browser(self, address: str) -> None:
        self.signed_in += 1
        await asyncio.to_thread(self._visit, address)

    def _visit(self, address: str) -> None:
        """The user's browser. It keeps the cookie, which needs https anywhere but here."""
        with httpx.Client(base_url=self._url) as http:
            opened = http.get(address)
            assert opened.status_code == 302, opened.text
            cookie = opened.headers["set-cookie"].split(";", 1)[0]
            path = send_keys(
                http, opened.headers["location"], bundle_of(self._phrase), prefix=DEV_QUOTE_PREFIX
            )
            back = http.get(path, headers={"cookie": cookie})
        assert back.status_code == 302, back.text
        self._callback = parse_qs(urlsplit(back.headers["location"]).query)

    async def _code(self) -> Any:
        from mcp.client.auth import AuthorizationCodeResult

        found = {name: values[0] for name, values in self._callback.items()}
        return AuthorizationCodeResult(**found)

    def expire(self) -> str:
        """The access token ran out meanwhile. Returns it."""
        assert self.tokens is not None
        self._auth.context.token_expiry_time = 1
        return self.tokens.access_token

    @contextlib.asynccontextmanager
    async def open(self, mode: str) -> AsyncIterator[Client]:
        async with Client(self._url + "/mcp", auth=self._auth, mode=mode) as client:  # type: ignore[arg-type]
            yield client


def say(text: str) -> None:
    print(text, flush=True)


async def call(client: Client, tool: str, **arguments: Any) -> dict[str, Any]:
    began = time.monotonic()
    result = await client.call_tool(f"totalreclaw_{tool}", arguments)
    say(f"  {tool:<9} {time.monotonic() - began:5.1f} s")
    assert result.structured_content is not None, result
    return dict(result.structured_content)


async def first_day(host: Host, mode: str, city: str, drink: str) -> None:
    async with host.open(mode) as client:
        assert len((await client.list_tools()).tools) == 10
        assert (await call(client, "recall", query="What do you know about me?"))["count"] == 0
        facts = [
            {"text": f"User lives in {city} with two cats", "scope": "personal"},
            {"text": f"User drinks {drink} after lunch", "type": "preference"},
            {"text": "User is allergic to peanuts", "scope": "health"},
        ]
        saved = await call(client, "remember", facts=facts)
        assert saved["stored_count"] == 3, saved
        ids = [one["memory_id"] for one in saved["results"]]
        # No word in common: only the real model finds it.
        found = await call(client, "recall", query="favourite beverage")
        assert drink in found["memories"][0]["text"], found
        pinned = await call(client, "pin", memory_id=ids[2])
        assert (await call(client, "forget", memory_id=pinned["memory_id"]))["refused"] == "pinned_forget"
        assert (await call(client, "forget", memory_id=ids[1]))["deleted"] is True
        assert (await call(client, "unpin", memory_id=pinned["memory_id"]))["refused"] == "pinned_unpin"
        retyped = await call(client, "retype", memory_id=ids[0], new_type="episode")
        moved = await call(client, "set_scope", memory_id=retyped["memory_id"], scope="family")
        assert retyped["changed"] and moved["changed"] and moved["memory_id"] != ids[0]
        assert (await call(client, "upgrade"))["checkout_url"].startswith("https://")
        card = await call(client, "remember", facts=[{"text": "My card is 4111 1111 1111 1111"}])
        assert card["results"][0]["refused"] == "sensitive"
        texts = [memory["text"] for memory in (await call(client, "export"))["memories"]]
        assert sorted(texts) == sorted([facts[0]["text"], facts[2]["text"]]), texts
        assert (await call(client, "status"))["memories_used_this_month"] >= 3


async def next_day(host: Host, mode: str, city: str, drink: str) -> None:
    """After a restart: the same connection, the same memories, and the forgotten fact stays away."""
    before = host.expire()
    async with host.open(mode) as client:
        [home] = [
            memory["text"]
            for memory in (await call(client, "recall", query="home town"))["memories"]
            if "lives in" in memory["text"]
        ]
        assert city in home
        again = await call(client, "remember", facts=[{"text": f"User drinks {drink} after lunch"}])
        assert again["results"][0]["refused"] == "restates_forgotten", again
    assert host.signed_in == 1 and host.tokens is not None
    assert host.tokens.access_token != before, "the host refreshed its token"


def end_connection(url: str, phrase: str, host: Host) -> None:
    """What Settings in the vault app does with the owner key."""
    assert host.tokens is not None
    with httpx.Client(base_url=url) as app:
        nonce = app.post("/connections/challenge", json={}).raise_for_status().json()["nonce"]
        owner, signature = sign(urlsplit(url).netloc, phrase, nonce)
        proof = {"v": 1, "owner": owner, "nonce": nonce, "signature": signature}
        token = app.post("/connections/session", json=proof).raise_for_status().json()["token"]
        app.headers["authorization"] = f"Bearer {token}"
        [entry] = app.get("/connections").raise_for_status().json()["connections"]
        assert entry["assistant"] == "grok" and entry["last_used_at"] >= entry["connected_at"]
        assert app.delete(f"/connections/{entry['id']}").status_code == 204
        assert app.get("/connections").json() == {"connections": []}
    late = httpx.post(url + "/mcp", json={}, headers={"authorization": f"Bearer {host.tokens.access_token}"})
    assert late.status_code == 401


def memory_of(process: subprocess.Popen[bytes]) -> int:
    status = Path(f"/proc/{process.pid}/status").read_text()
    return int(status.split("VmRSS:")[1].split()[0]) // 1024


async def browser(server: Server, relay: FakeRelay) -> None:
    """The vault app itself connects, ends a connection and refuses wrong links."""
    script = await asyncio.create_subprocess_exec(
        "node",
        "e2e/connect-local.mjs",
        cwd=APP,
        env=os.environ | {"ENCLAVE_URL": server.url, "RELAY_URL": relay.url, "APP_PORT": APP_PORT},
    )
    if await script.wait():
        raise SystemExit("the run in the browser failed")


async def run(folder: Path, *, with_browser: bool) -> None:
    relay = FakeRelay(mine_delay=3.0)
    server = Server(folder, relay)
    hosts = [
        (Host(server.url, PHRASE_A), "2026-07-28", "Lisbon", "espresso"),
        (Host(server.url, PHRASE_B), "legacy", "Oslo", "green tea"),
    ]
    for name, day in (("first day", first_day), ("after a restart", next_day)):
        say(name)
        with server.running() as process:
            await asyncio.gather(*(day(*host) for host in hosts))
            say(f"server memory: {memory_of(process)} MB")
            if day is next_day:
                end_connection(server.url, PHRASE_A, hosts[0][0])
                say("the connection of the first user is ended")
                if with_browser:
                    say("the connect page in a browser")
                    await browser(server, relay)
    accounts = {account_of(PHRASE_A), account_of(PHRASE_B)}
    assert relay.mixed == [], relay.mixed
    assert accounts <= set(relay.signed_out), "every session is signed out at the end"
    log = server.log.read_text().lower()
    for secret in ("lisbon", "oslo", "espresso", "peanuts", "4111", *(account[2:] for account in accounts)):
        assert secret not in log, secret
    levels = [json.loads(line).get("level") for line in log.splitlines() if line.startswith("{")]
    say(
        f"log: {len(levels)} lines, {sum(level in ('warning', 'error') for level in levels)} warnings or errors"
    )
    relay.close()
    say("all good")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as name:
        folder = Path(name)
        try:
            asyncio.run(run(folder, with_browser="--browser" in sys.argv[1:]))
        except BaseException:
            if (folder / "server.log").exists():
                say((folder / "server.log").read_text()[-4000:])
            raise
