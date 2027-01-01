"""The whole service on this machine, from a host's first request to a restart. Made-up vaults only.

    PYTHONPATH=src:../python/src python -m tests.local_run             # about 1 minute
    PYTHONPATH=src:../python/src python -m tests.local_run --browser   # with the real connect page, 1 to 2 minutes

Two users connect with an invitation code, save, recall, change and forget. After
a restart one of them disconnects, and the operator stops the other one and lifts
the stop.

The server is a real process with the real embedding model. The host is the MCP
SDK with its own sign-in client (discovery, registration, PKCE, refresh). The
memory service and the chain are ``tests/fake_relay.py``, with a block every few
seconds; the connect page is ``tests/connect_page.py``. Nothing leaves the
machine, except that the model is downloaded when it is not in the cache.

``--browser`` then runs ``app/e2e/connect-local.mjs`` against the same server: the
vault app in a headless Chromium. It needs ``npm ci`` in ``app/`` and a Chromium
(``npx playwright install chromium``, or ``CHROMIUM_PATH``).

``--front <folder>`` is for ``image/try.sh``: the same two users against the built
image behind its front door. This process is then the memory service and the chain
under their real names, with a certificate of its own, and the folder is how it
and the script wait for each other.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from collections.abc import AsyncIterator, Callable, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Final
from urllib.parse import parse_qs, urlsplit

import httpx
import totalreclaw_core
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from cryptography.x509.oid import NameOID
from eth_account import Account
from eth_account.messages import encode_defunct
from mcp import Client
from mcp.client.auth import OAuthClientProvider
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthToken

from tests.connect_page import PHRASE_B, PHRASE_C, bundle_of, send_keys, session_of
from tests.fake_relay import FakeRelay, account_of
from tests.oauth_support import authorize_params, pkce_pair
from tests.test_connections import PHRASE_OPERATOR, key_of, sign
from totalreclaw_enclave import operator_cli
from totalreclaw_enclave.attestation import DEV_QUOTE_PREFIX
from totalreclaw_enclave.connect import invitation_text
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
SECRETS: Final = ("lisbon", "oslo", "espresso", "peanuts", "cello", "4111 1111")
# What the service asks for under its real name, for --front.
MEMORY_SERVICE: Final = "https://api-staging.totalreclaw.xyz"
CHAIN: Final = "https://rpc.gnosischain.com"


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
            "ENCLAVE_OPERATOR_ADDRESS": totalreclaw_core.derive_eoa_address(PHRASE_OPERATOR),
            "ENCLAVE_REQUIRE_INVITATION": "1",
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
            wait_for(self.url, lambda: process.poll() is None)
            yield process
        finally:
            began = time.monotonic()
            process.send_signal(signal.SIGTERM)
            code = process.wait(60)
            say(f"server stopped with code {code} after {time.monotonic() - began:.1f} s")


def wait_for(url: str, alive: Callable[[], bool] = lambda: True) -> None:
    last = ""
    for _ in range(1200):
        if not alive():
            break
        try:
            answer = httpx.get(url + "/healthz")
            if answer.status_code == 200:
                return
            last = str(answer)
        except httpx.TransportError as exc:
            last = repr(exc)
        time.sleep(0.1)
    raise SystemExit(f"the server does not answer: {last}")


class Operator:
    def __init__(self, url: str, key: bytes) -> None:
        self._url, self._key = url, key
        self._post = operator_cli.poster(url)

    def invite(self) -> str:
        return str(operator_cli.invite(self._url, self._key, self._post)["code"])

    def order(self, action: str, phrase: str) -> dict[str, Any]:
        return operator_cli.send(self._url, action, account_of(phrase), self._key, self._post)


def admit(http: httpx.Client, link: str, phrase: str, code: str | None) -> None:
    """The page's question before it sends the keys: is this account invited? If not, with a code."""
    session, owner = session_of(link), totalreclaw_core.derive_eoa_address(phrase).lower()
    text = invitation_text(http.base_url.netloc.decode(), session, owner)
    signature = Account.sign_message(encode_defunct(text=text), key_of(phrase)).signature
    body = {"v": 1, "owner": owner, "signature": "0x" + bytes(signature).hex()}
    first = http.post(f"/connect/{session}/invitation", json=body)
    if code is None:
        assert first.status_code == 204, first.text
        return
    assert first.json()["error"] == "invitation_needed", first.text
    second = http.post(f"/connect/{session}/invitation", json=body | {"invitation": code})
    assert second.status_code == 204, second.text


class Host:
    """A chat app of one user. It keeps its tokens, as a real one does."""

    def __init__(self, url: str, phrase: str, code: str | None, *, prefix: bytes | None) -> None:
        self._url, self._phrase, self._code, self.prefix = url, phrase, code, prefix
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
            callback_handler=self._answer,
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
            link = opened.headers["location"]
            admit(http, link, self._phrase, self._code)
            path = send_keys(http, link, bundle_of(self._phrase), prefix=self.prefix)
            back = http.get(path, headers={"cookie": cookie})
        assert back.status_code == 302, back.text
        self._callback = parse_qs(urlsplit(back.headers["location"]).query)

    async def _answer(self) -> Any:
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


async def stop_one(url: str, operator: Operator, phrase: str, host: Host, mode: str) -> None:
    """The operator stops a user who is just saving something, and lifts the stop later."""
    with contextlib.suppress(Exception):  # the open connection ends with an error of the SDK
        async with host.open(mode) as client:
            facts = [{"text": "User plays the cello"}]
            running = asyncio.create_task(client.call_tool("totalreclaw_remember", {"facts": facts}))
            await asyncio.sleep(0.5)
            stopped = await asyncio.to_thread(operator.order, "stop", phrase)
            cut = (await asyncio.gather(running, return_exceptions=True))[0]
    say(f"  the save that was running: {str(cut)[:160]!r}")
    assert stopped == {"stopped": True, "ended": 1}, stopped
    assert isinstance(cut, Exception) or cut.is_error or "stored_count" not in str(cut), cut
    assert host.tokens is not None
    late = httpx.post(url + "/mcp", json={}, headers={"authorization": f"Bearer {host.tokens.access_token}"})
    assert late.status_code == 401
    assert refusal(url, phrase, host) == "vault_stopped"
    assert operator.order("resume", phrase) == {"stopped": False}


def refusal(url: str, phrase: str, host: Host) -> str:
    """A new sign-in of a user that may not connect: the error the page gets."""
    with httpx.Client(base_url=url) as http:
        opened = http.get("/oauth/authorize", params=authorize_params("grok", pkce_pair()[1]))
        try:
            send_keys(http, opened.headers["location"], bundle_of(phrase), prefix=host.prefix)
        except httpx.HTTPStatusError as exc:
            return str(exc.response.json()["error"])
    raise AssertionError("the service took the keys")


async def browser(server: Server, relay: FakeRelay, operator: Operator) -> None:
    """The vault app itself connects, ends a connection and refuses wrong links."""
    script = await asyncio.create_subprocess_exec(
        "node",
        "e2e/connect-local.mjs",
        cwd=APP,
        env=os.environ
        | {
            "ENCLAVE_URL": server.url,
            "RELAY_URL": relay.url,
            "APP_PORT": APP_PORT,
            "INVITATION_CODES": f"{operator.invite()},{operator.invite()}",
        },
    )
    if await script.wait():
        raise SystemExit("the run in the browser failed")


class Story:
    """What two users and the operator do, whatever the service runs in."""

    def __init__(self, url: str, relay: FakeRelay, operator: bytes, *, prefix: bytes | None) -> None:
        self._url, self._relay, self._prefix = url, relay, prefix
        self.operator = Operator(url, operator)
        self._hosts: list[tuple[Host, str, str, str]] = []

    def _host(self, phrase: str, code: str | None) -> Host:
        return Host(self._url, phrase, code, prefix=self._prefix)

    async def before_the_restart(self) -> None:
        say("first day")
        self._hosts = [
            (self._host(PHRASE_B, self.operator.invite()), "2026-07-28", "Lisbon", "espresso"),
            (self._host(PHRASE_C, self.operator.invite()), "legacy", "Oslo", "green tea"),
        ]
        await asyncio.gather(*(first_day(*host) for host in self._hosts))

    async def after_the_restart(self) -> None:
        say("after a restart")
        await asyncio.gather(*(next_day(*host) for host in self._hosts))
        first, second = self._hosts
        end_connection(self._url, PHRASE_B, first[0])
        say("the first user has disconnected")
        await stop_one(self._url, self.operator, PHRASE_C, second[0], second[1])
        say("the operator has stopped the second user, and lifted the stop")
        # Both are still invited, and their memories are still theirs.
        for phrase, (_, mode, city, _) in ((PHRASE_B, first), (PHRASE_C, second)):
            async with self._host(phrase, None).open(mode) as client:
                texts = [one["text"] for one in (await call(client, "export"))["memories"]]
                assert any(city in text for text in texts) and len(texts) <= 3, texts

    def end(self, log: str) -> None:
        accounts = {account_of(PHRASE_B), account_of(PHRASE_C)}
        assert self._relay.mixed == [], self._relay.mixed
        assert accounts <= set(self._relay.signed_out), "every session is signed out at the end"
        for secret in (*SECRETS, *(account[2:] for account in accounts)):
            assert secret not in log.lower(), secret
        levels = [json.loads(line).get("level") for line in log.splitlines() if line.startswith("{")]
        bad = sum(level.lower() in ("warning", "error") for level in levels)
        say(f"log: {len(levels)} lines, {bad} warnings or errors")
        self._relay.close()
        say("all good")


async def run(folder: Path, *, with_browser: bool) -> None:
    relay = FakeRelay(mine_delay=3.0)
    server = Server(folder, relay)
    story = Story(server.url, relay, key_of(PHRASE_OPERATOR), prefix=DEV_QUOTE_PREFIX)
    with server.running() as process:
        await story.before_the_restart()
        say(f"server memory: {memory_of(process)} MB")
    with server.running() as process:
        await story.after_the_restart()
        say(f"server memory: {memory_of(process)} MB")
        if with_browser:
            say("the connect page in a browser")
            await browser(server, relay, story.operator)
    story.end(server.log.read_text())


async def run_front(folder: Path) -> None:
    """Behind the front door. ``image/try.sh`` starts, restarts and reads the service when this asks."""

    def ask(step: str) -> None:
        (folder / f"{step}.please").touch()
        for _ in range(1800):
            if (folder / f"{step}.done").exists():
                return
            time.sleep(0.1)
        raise SystemExit(f"no answer to {step}")

    url = json.loads((folder / "inputs.json").read_text())["environment"]["ENCLAVE_PUBLIC_URL"]
    relay = FakeRelay(
        mine_delay=3.0, public=(MEMORY_SERVICE, certificate(folder / "ca.pem", MEMORY_SERVICE, CHAIN))
    )
    os.environ["SSL_CERT_FILE"] = str(folder / "root.pem")
    ask("start")
    wait_for(url)
    operator = bytes.fromhex((folder / "operator.key").read_text().removeprefix("0x"))
    story = Story(url, relay, operator, prefix=None)
    await story.before_the_restart()
    ask("restart")
    wait_for(url)
    await story.after_the_restart()
    ask("stop")
    story.end((folder / "service.log").read_text())


def certificate(path: Path, *addresses: str) -> ssl.SSLContext:
    """A certificate for these addresses. It signs itself and is written to ``path`` for who must trust it."""
    now, key = datetime.now(UTC), ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "stand-in")])
    hosts = [x509.DNSName(str(urlsplit(address).hostname)) for address in addresses]
    made = (
        x509.CertificateBuilder(name, name, key.public_key(), x509.random_serial_number())
        .not_valid_before(now - timedelta(hours=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName(hosts), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .sign(key, hashes.SHA256())
    )
    public = made.public_bytes(Encoding.PEM)
    path.write_bytes(public)
    private = key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption())
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with tempfile.NamedTemporaryFile() as both:
        both.write(private + public)
        both.flush()
        context.load_cert_chain(both.name)
    return context


if __name__ == "__main__":
    if sys.argv[1:2] == ["--front"]:
        asyncio.run(run_front(Path(sys.argv[2])))
        raise SystemExit
    with tempfile.TemporaryDirectory() as name:
        folder = Path(name)
        try:
            asyncio.run(run(folder, with_browser="--browser" in sys.argv[1:]))
        except BaseException:
            if (folder / "server.log").exists():
                say((folder / "server.log").read_text()[-4000:])
            raise
