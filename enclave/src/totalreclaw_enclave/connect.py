"""What the connect page of the vault app calls, and the way back to the host.

Contract: ``docs/specs/totalreclaw/hosted-connect.md``.

* ``GET /connect/{cs}/attestation``: a quote over the one-time key of this
  session and the assistant that connects, which comes from its callback address. The key is made at the first call and stays the same after it.
* ``GET /connect/{cs}/collateral``: what the page needs to check the quote.
* ``POST /connect/{cs}/invitation``: signed by the owner of the account. An invited
  account goes on; for another one an invitation code is held for this sign-in.
* ``POST /connect/{cs}/complete``: the vault's keys as a ``derived-bundle-v1``,
  encrypted to the one-time key (``totalreclaw-pair-v2``). Stores them sealed and
  returns the continue token. A new vault needs a held code
  (``invitations.py``) where the settings ask for one.
* ``GET /oauth/authorize/continue``: sends the browser back to the host with the
  code (``sessions.redeem_continue``).

The vault a bundle belongs to is calculated from its signing key. The account
that the bundle names must be the same one.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import secrets
import sqlite3
from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Coroutine, Iterable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, Final
from urllib.parse import urlsplit

import httpx
import totalreclaw_core
from eth_account import Account
from eth_account.messages import encode_defunct
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse, RedirectResponse, Response
from starlette.routing import BaseRoute, Route
from totalreclaw.pair.crypto import decrypt_pairing_payload, generate_gateway_keypair
from totalreclaw.userop import session_key_active

from totalreclaw_enclave import connection_keys, invitations
from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import Clock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.deps import NotConfiguredError
from totalreclaw_enclave.oauth.binding import browser_binding_from_headers, expired_browser_binding_cookie
from totalreclaw_enclave.oauth.credentials import SESSION_ID_RE
from totalreclaw_enclave.oauth.http import (
    JSON_MEDIA_TYPE,
    UNAVAILABLE,
    Endpoint,
    loads_json_strict,
    media_type,
    oauth_route,
    parse_params,
    read_body,
)
from totalreclaw_enclave.oauth.metadata import AUTHORIZE_CONTINUE_PATH, issuer
from totalreclaw_enclave.oauth.policy import MAX_OPEN_SESSIONS, assistant_of
from totalreclaw_enclave.oauth.sessions import SESSION_PENDING, SESSIONS, ConnectSessions
from totalreclaw_enclave.rows import Row, SignedRows
from totalreclaw_enclave.sealing import aad_for
from totalreclaw_enclave.subsystems import Subsystem

if TYPE_CHECKING:
    from totalreclaw_enclave.attestation import Attestor
    from totalreclaw_enclave.deps import Deps, Sealer
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

REPORT_DATA_DOMAIN: Final = b"tr-connect-v2"
PAYLOAD_TYPE: Final = "derived-bundle-v1"
# With session keys: the proof also covers the address of this sign-in's key, and
# the page sends the vault keys without a key that can sign.
KEY_REPORT_DATA_DOMAIN: Final = b"tr-connect-v3"
KEY_PAYLOAD_TYPE: Final = "vault-keys-v1"
_KEYS_TABLE: Final = "connect_session_keys"
MAX_COMPLETE_BYTES: Final = 16 * 1024
# A quote takes the machine some time; more requests wait, and above the second get 503.
MAX_QUOTES_AT_ONCE: Final = 4
MAX_QUOTES_WAITING: Final = 32
MAX_PROOFS_KEPT: Final = 256
PROOF_TTL_S: Final = 600
CHAIN_TIMEOUT_S: Final = 10.0
# A node that answers from an older block than this gives no usable answer.
MAX_BLOCK_AGE_S: Final = 90
# The public node also serves every write: few reads at once, and above the second number 503.
MAX_CHAIN_READS_AT_ONCE: Final = 4
MAX_CHAIN_READS_WAITING: Final = 16
# A quote or collateral that takes longer counts as failed, and gives its place back.
PROOF_TIMEOUT_S: float = 30
_B64URL_32: Final = re.compile(r"[A-Za-z0-9_-]{43}")
_B64URL_12: Final = re.compile(r"[A-Za-z0-9_-]{16}")
_B64URL: Final = re.compile(r"[A-Za-z0-9_-]+")
MAX_INVITATION_BYTES: Final = 1024
_ACCOUNT: Final = re.compile(r"0x[0-9a-fA-F]{40}")
_SIGNATURE: Final = re.compile(r"0x[0-9a-fA-F]{130}")
MAX_CHECKS_WAITING: Final = 16
_INVITATION: Final = re.compile(r"[A-Za-z0-9 -]{1,64}")
START_AGAIN: Final = "This connection could not be completed. Start again in your assistant.\n"


class Refused(Exception):
    """An answer other than success. ``reason`` is a log-safe slug and the body of the answer."""

    def __init__(self, status: int, reason: str) -> None:
        super().__init__(reason)
        self.status = status
        self.reason = reason


@dataclass(frozen=True, slots=True)
class Offer:
    eph_pub: bytes
    nonce: bytes
    assistant: str
    session_key: str | None = None  # the address


@dataclass(frozen=True, slots=True)
class VaultKeys:
    """A checked bundle: its account, and the JSON that is sealed."""

    vault_id: str = field(repr=False)
    signing_kind: str
    bundle: bytes = field(repr=False)
    # With session keys: the key made here, and the bundle with it. ``bundle`` is
    # then the vault keys with a key that no account knows.
    key_address: str | None = None
    own_bundle: bytes | None = field(default=None, repr=False)


def _b64url(raw: bytes) -> str:
    return urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def report_data(session_id: str, offer: Offer) -> bytes:
    """The 64 bytes that the quote covers."""
    domain, key = REPORT_DATA_DOMAIN, b""
    if offer.session_key is not None:
        domain, key = KEY_REPORT_DATA_DOMAIN, bytes.fromhex(offer.session_key.removeprefix("0x"))
    bound = hashlib.sha256(
        domain + session_id.encode("ascii") + offer.eph_pub + key + offer.assistant.encode("ascii")
    ).digest()
    return bound + offer.nonce


def check_bundle(plaintext: bytes, *, chain_id: int, allow_owner_eoa: bool) -> VaultKeys:
    """Raises ``Refused``. The message never says what was in the bundle.

    Core refuses a field that the format does not have, so nothing else is stored.
    """
    try:
        bundle = totalreclaw_core.parse_bundle_v1(plaintext.decode("utf-8"))
        kind, signing = bundle["signing"]["kind"], bundle["signing"]
        named, chain = bundle["account"]["smart_account"], bundle["account"]["chain_id"]
        if kind != "owner-eoa" or not allow_owner_eoa:
            raise Refused(422, "signing_kind_not_accepted")
        vault_id = totalreclaw_core.smart_account_address(signing["address"]).lower()
    except Refused:
        raise
    except Exception:
        raise Refused(422, "bundle_not_valid") from None
    if chain != chain_id or named.lower() != vault_id:
        raise Refused(422, "account_not_accepted")
    return VaultKeys(vault_id, kind, plaintext)


def check_vault_keys(plaintext: bytes, key: bytes, *, chain_id: int) -> VaultKeys:
    """The bundle made of the vault keys and this sign-in's key. Raises ``Refused``.

    The account is only claimed here: ``complete`` asks the chain whether its
    owner added the key before anything is stored.
    """
    try:
        text = plaintext.decode("utf-8")
        made = totalreclaw_core.session_key_bundle(text, key)
        unknown = totalreclaw_core.session_key_bundle(text, secrets.token_bytes(32))
        account = totalreclaw_core.parse_bundle_v1(made)["account"]
        named, chain = account["smart_account"], account["chain_id"]
    except Exception:
        raise Refused(422, "bundle_not_valid") from None
    if chain != chain_id:
        raise Refused(422, "account_not_accepted")
    address = str(Account.from_key(key).address).lower()
    return VaultKeys(named.lower(), "session-key", unknown.encode("utf-8"), address, made.encode("utf-8"))


def keys_text(
    server: str, session_id: str, key_address: str, account: str, chain_id: int, vault_keys: str
) -> str:
    """What the owner signs in the last step. Fixture ``connect-keys-signature-v1.json``."""
    return (
        f"totalreclaw-connect-keys-v1\nserver: {server}\nsession: {session_id}\n"
        f"key: {key_address}\naccount: {account}\nchain: {chain_id}\n"
        f"vault-keys-sha256: {hashlib.sha256(vault_keys.encode('utf-8')).hexdigest()}"
    )


def parse_signed_keys(plaintext: bytes) -> tuple[str, str]:
    """The vault keys, as the text that was signed, and the owner's signature."""
    try:
        body: Any = loads_json_strict(plaintext)
        if (
            isinstance(body, dict)
            and body.keys() == {"v", "vault_keys", "owner_signature"}
            and type(body["v"]) is int
            and body["v"] == 1
            and isinstance(body["vault_keys"], str)
            and isinstance(body["owner_signature"], str)
            and _SIGNATURE.fullmatch(body["owner_signature"])
        ):
            body["vault_keys"].encode("utf-8")  # no lone surrogate
            return body["vault_keys"], body["owner_signature"]
    except (ValueError, RecursionError):
        pass
    raise Refused(422, "bundle_not_valid")


def bundle_aad(vault_id: str) -> bytes:
    return aad_for("vaults", "sealed_bundle", vault_id)


def invitation_text(server: str, session_id: str, owner: str) -> str:
    return f"totalreclaw-invitation-v1\nserver: {server}\nsession: {session_id}\nowner: {owner}"


def signer_of(text: str, signature: str) -> str | None:
    """Who signed this text (EIP-191), or ``None``."""
    try:
        return str(Account.recover_message(encode_defunct(text=text), signature=signature)).lower()
    except Exception:  # the library has no common error for a signature that fits no key
        return None


class SignatureChecks:
    """One check at a time, in a thread of its own, so no other work holds it up."""

    def __init__(self) -> None:
        self._thread = ThreadPoolExecutor(1, "signature-check")
        self._waiting = 0

    async def signer(self, text: str, signature: str, *, most: int | None = None) -> str | None:
        """Raises ``Refused`` (503) when ``most`` already wait."""
        if most is not None and self._waiting >= most:
            raise Refused(503, "busy")
        self._waiting += 1
        try:
            return await asyncio.get_running_loop().run_in_executor(self._thread, signer_of, text, signature)
        finally:
            self._waiting -= 1


class ConnectFlow:
    def __init__(
        self,
        db: Database,
        clock: Clock,
        rows: SignedRows,
        sealer: Sealer,
        sessions: ConnectSessions,
        audit: AuditLogger,
        *,
        chain_id: int,
        allow_owner_eoa: bool,
        max_vaults: int,
        require_invitation: bool,
        host: str,
        key_active: Callable[[str, str], Awaitable[bool]] | None = None,
    ) -> None:
        self._db = db
        self._clock = clock
        self._rows = rows
        self._sealer = sealer
        self._sessions = sessions
        self._audit = audit
        self._chain_id = chain_id
        self._allow_owner_eoa = allow_owner_eoa
        self._max_vaults = max_vaults
        self._require_invitation = require_invitation
        self._host = host
        # With session keys: does this account take the key now? (account, address)
        self._key_active = key_active
        self._signatures = SignatureChecks()
        self._chain_reads = asyncio.Semaphore(MAX_CHAIN_READS_AT_ONCE)
        self._chain_asking: set[str] = set()  # accounts with a question open
        # session -> wrong codes it has sent; the oldest entry goes first
        self._tries: OrderedDict[str, int] = OrderedDict()

    def _open_session(self, conn: sqlite3.Connection, session_id: str) -> Row:
        row = self._rows.read_one(conn, SESSIONS, session_id) if SESSION_ID_RE.fullmatch(session_id) else None
        if row is None or row["expires_at"] <= self._clock.now():
            raise Refused(404, "no_such_session")
        return row

    async def offer(self, session_id: str) -> Offer:
        """The one-time public key and nonce of an open session; made at the first call."""

        def tx(conn: sqlite3.Connection) -> Offer | Refused:
            try:
                row = self._open_session(conn, session_id)
            except Refused as exc:
                return exc  # not raised here: the report of an altered row is kept
            if row["status"] != SESSION_PENDING:
                return Refused(410, "session_used")
            assistant = assistant_of((row["redirect_uri"],))
            if assistant is None:  # a callback that is not allowed any more
                return Refused(404, "no_such_session")
            if row["eph_pub"] is not None:
                return Offer(row["eph_pub"], row["nonce"], assistant, self._session_key(conn, session_id))
            pair = generate_gateway_keypair()
            offer = Offer(_from_b64url(pair.pk_b64), secrets.token_bytes(32), assistant)
            sealed = self._sealer.seal_for_instance(pair.sk_b64.encode("ascii"), aad=_key_aad(session_id))
            self._rows.update(
                conn, SESSIONS, row, eph_pub=offer.eph_pub, nonce=offer.nonce, sealed_eph_priv=sealed
            )
            return replace(offer, session_key=self._session_key(conn, session_id))

        return _raised(await self._db.run(tx))

    def _session_key(self, conn: sqlite3.Connection, session_id: str) -> str | None:
        """The address of the key of this sign-in; made at the first call."""
        if self._key_active is None:
            return None
        key = self._stored_key(conn, session_id)
        if key is None:
            key = secrets.token_bytes(32)
            sealed = self._sealer.seal_for_instance(key, aad=_session_key_aad(session_id))
            conn.execute(f"INSERT INTO {_KEYS_TABLE} VALUES (?, ?)", (session_id, sealed))
        return str(Account.from_key(key).address).lower()

    def _stored_key(self, conn: sqlite3.Connection, session_id: str) -> bytes | None:
        row = conn.execute(
            f"SELECT sealed_key FROM {_KEYS_TABLE} WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            return None
        return self._sealer.open_for_instance(bytes(row[0]), aad=_session_key_aad(session_id))

    async def complete(self, session_id: str, envelope: dict[str, str]) -> str:
        """Store the keys and return the continue token. Raises ``Refused``.

        The transaction that stores is the one that ends the sign-in, so its
        one-time key opens one envelope that is accepted, and no other. With
        session keys the chain is asked first, and a refusal writes nothing.
        """
        keys = None
        if self._key_active is not None:
            keys = await self._checked_on_chain(session_id, envelope, self._key_active)

        def tx(conn: sqlite3.Connection) -> str | Refused:
            try:
                found = keys if keys is not None else self._open_envelope(conn, session_id, envelope)
                known, invited = self._may_store(conn, session_id, found)
            except Refused as exc:
                return exc
            self._store(conn, found, known)
            if found.key_address is not None and found.own_bundle is not None:
                sealed = self._sealer.seal_for_vault(
                    found.vault_id, found.own_bundle, aad=bundle_aad(found.vault_id)
                )
                connection_keys.add(
                    conn,
                    self._rows,
                    session_id=session_id,
                    vault_id=found.vault_id,
                    key_address=found.key_address,
                    sealed_bundle=sealed,
                    now=self._clock.now(),
                )
            conn.execute(f"DELETE FROM {_KEYS_TABLE} WHERE session_id = ?", (session_id,))  # in the bundle
            if invited is not None:
                invitations.use_up(conn, invited)
                invited_as = self._audit.vault_hash(found.vault_id)
                invitations.remember(conn, self._rows, invited_as, self._clock.now())
                self._audit.write(conn, "vault.invitation.used", vault_id=found.vault_id)
            token = self._sessions.complete(conn, session_id, found.vault_id)
            if token is None:  # the time ended just now; raised, so nothing is stored
                raise Refused(404, "no_such_session")
            self._audit.write(conn, "vault.keys.stored", vault_id=found.vault_id)
            return token

        return _raised(await self._db.run(tx))

    async def _checked_on_chain(
        self, session_id: str, envelope: dict[str, str], key_active: Callable[[str, str], Awaitable[bool]]
    ) -> VaultKeys:
        """The keys, if the owner signed them for this sign-in and the account takes
        its key. Everything that can refuse comes before the chain is asked."""

        def opened(conn: sqlite3.Connection) -> tuple[VaultKeys, str, str, str] | Refused:
            try:
                plaintext = self._plaintext(conn, session_id, envelope)
                key = self._stored_key(conn, session_id)
                if key is None:
                    raise Refused(400, "no_attestation_yet")
                vault_keys, signature = parse_signed_keys(plaintext)
                keys = check_vault_keys(vault_keys.encode("utf-8"), key, chain_id=self._chain_id)
            except Refused as exc:
                return exc
            address = str(Account.from_key(key).address).lower()
            text = keys_text(self._host, session_id, address, keys.vault_id, self._chain_id, vault_keys)
            return keys, address, text, signature

        keys, address, text, signature = _raised(await self._db.run(opened))
        # Before anything is said about the account: did its owner send this?
        signer = await self._signatures.signer(text, signature, most=MAX_CHECKS_WAITING)
        if signer is None or str(totalreclaw_core.smart_account_address(signer)).lower() != keys.vault_id:
            raise Refused(403, "not_signed_by_the_owner")

        def may(conn: sqlite3.Connection) -> Refused | None:
            try:
                self._may_store(conn, session_id, keys)
            except Refused as exc:
                return exc
            return None

        refused = await self._db.run(may)
        if refused is not None:
            raise refused
        # One question for each account, so one account cannot take every place.
        if keys.vault_id in self._chain_asking or len(self._chain_asking) >= MAX_CHAIN_READS_WAITING:
            raise Refused(503, "busy")
        self._chain_asking.add(keys.vault_id)
        try:
            async with self._chain_reads:
                active = await key_active(keys.vault_id, address)
        except Exception as exc:
            logger.warning("connect.chain_unreachable", extra={"error": type(exc).__name__})
            raise Refused(503, "chain_unreachable") from None
        finally:
            self._chain_asking.discard(keys.vault_id)
        if not active:
            raise Refused(409, "key_not_on_chain")
        return keys

    def _open_envelope(
        self, conn: sqlite3.Connection, session_id: str, envelope: dict[str, str]
    ) -> VaultKeys:
        """The bundle with the owner's key in ``envelope``. Writes nothing."""
        plaintext = self._plaintext(conn, session_id, envelope)
        return check_bundle(plaintext, chain_id=self._chain_id, allow_owner_eoa=self._allow_owner_eoa)

    def _plaintext(self, conn: sqlite3.Connection, session_id: str, envelope: dict[str, str]) -> bytes:
        """What the page sealed to this sign-in. Writes nothing."""
        row = self._open_session(conn, session_id)
        if row["status"] != SESSION_PENDING:
            raise Refused(409, "already_connected")
        if row["sealed_eph_priv"] is None:
            raise Refused(400, "no_attestation_yet")
        key = self._sealer.open_for_instance(bytes(row["sealed_eph_priv"]), aad=_key_aad(session_id))
        try:
            return decrypt_pairing_payload(
                key.decode("ascii"),
                envelope["client_pubkey"],
                session_id,
                envelope["nonce"],
                envelope["ciphertext"],
            )
        except Exception:
            raise Refused(400, "not_readable") from None

    def _may_store(
        self, conn: sqlite3.Connection, session_id: str, keys: VaultKeys
    ) -> tuple[Row | None, str | None]:
        """The stored row of the vault and the invitation to use up. Writes nothing."""
        if self._open_session(conn, session_id)["status"] != SESSION_PENDING:
            raise Refused(409, "already_connected")
        known = self._rows.read_one(conn, "vaults", keys.vault_id)
        stored = conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (keys.vault_id,)).fetchone()
        # A row that this server did not write: nobody can tell whether it was a stop.
        if known["stopped_at"] is not None if known is not None else stored is not None:
            raise Refused(403, "vault_stopped")
        if known is None:
            if self._vaults_with_keys(conn) >= self._max_vaults:
                raise Refused(503, "full")
        invited = None
        if known is None and self._require_invitation and not self._is_invited(conn, keys.vault_id):
            invited = invitations.held_by(conn, self._rows, session_id)
            if invited is None:
                raise Refused(403, "invitation_needed")
        return known, invited

    def _is_invited(self, conn: sqlite3.Connection, vault_id: str) -> bool:
        return invitations.is_invited(conn, self._rows, self._audit.vault_hash(vault_id))

    async def invite(self, session_id: str, owner: str, signature: str, typed: str | None) -> None:
        """Before anything else is done: may the account of ``owner`` come? Holds the
        code for this sign-in if the account needs one. Raises ``Refused``."""

        # First the sign-in: a made-up one costs no signature check.
        def there(conn: sqlite3.Connection) -> Refused | None:
            try:
                self._open_session(conn, session_id)
            except Refused as exc:
                return exc  # not raised here: the report of an altered row is kept
            return None

        _raised(await self._db.run(there))
        text = invitation_text(self._host, session_id, owner)
        if await self._signatures.signer(text, signature, most=MAX_CHECKS_WAITING) != owner:
            raise Refused(403, "not_signed_by_the_owner")  # says nothing about the account
        account = str(totalreclaw_core.smart_account_address(owner)).lower()

        def tx(conn: sqlite3.Connection) -> Refused | None:
            try:
                self._admit(conn, session_id, account, typed)
            except Refused as exc:
                return exc
            return None

        refused = await self._db.run(tx)
        if refused is not None:
            raise refused

    def _admit(self, conn: sqlite3.Connection, session_id: str, account: str, typed: str | None) -> None:
        if self._open_session(conn, session_id)["status"] != SESSION_PENDING:
            raise Refused(409, "already_connected")
        known = self._rows.read_one(conn, "vaults", account)
        if known is not None and known["stopped_at"] is not None:
            raise Refused(403, "vault_stopped")  # before it sends its keys
        if not self._require_invitation:
            return
        if known is not None and known["sealed_bundle"]:
            return  # connected: no code and no new place
        invited = self._is_invited(conn, account)
        if not invited:
            if self._tries.get(session_id, 0) >= invitations.MAX_INVITATION_TRIES:
                raise Refused(429, "too_many_tries")
            if typed is None:
                raise Refused(403, "invitation_needed")
        now = self._clock.now()

        def is_open(other: str) -> bool:
            row = self._rows.read_one(conn, SESSIONS, other)
            return row is not None and row["status"] == SESSION_PENDING and row["expires_at"] > now

        # Refused here, and not after the keys: a code held is a place taken.
        taken = self._vaults_with_keys(conn) + invitations.held_by_others(conn, session_id, is_open)
        if taken >= self._max_vaults:
            raise Refused(503, "full")
        if invited or typed is None:
            return
        if not invitations.reserve(conn, self._rows, typed, session_id, now, is_open):
            self._tries[session_id] = self._tries.get(session_id, 0) + 1
            while len(self._tries) > MAX_OPEN_SESSIONS:
                self._tries.popitem(last=False)
            raise Refused(403, "invitation_not_valid")

    def _vaults_with_keys(self, conn: sqlite3.Connection) -> int:
        [count] = conn.execute("SELECT count(*) FROM vaults WHERE sealed_bundle <> x''").fetchone()
        return int(count)

    def _store(self, conn: sqlite3.Connection, keys: VaultKeys, known: Row | None) -> None:
        now = self._clock.now()
        sealed = self._sealer.seal_for_vault(keys.vault_id, keys.bundle, aad=bundle_aad(keys.vault_id))
        values = {"sealed_bundle": sealed, "signing_kind": keys.signing_kind, "last_seen_at": now}
        if known is not None:
            self._rows.update(conn, "vaults", known, **values)
        else:
            self._rows.insert(conn, "vaults", {"vault_id": keys.vault_id, "created_at": now, **values})


def _raised[T](result: T | Refused) -> T:
    if isinstance(result, Refused):
        raise result
    return result


class Proofs:
    """What the attestor made, kept for a while and made once however many ask for it."""

    def __init__(self, clock: Clock) -> None:
        self._clock = clock
        self._at_once = asyncio.Semaphore(MAX_QUOTES_AT_ONCE)
        self._kept: OrderedDict[bytes, tuple[int, asyncio.Task[Any]]] = OrderedDict()

    async def get(self, key: bytes, make: Callable[[], Coroutine[Any, Any, Any]]) -> Any:
        """Raises ``Refused`` (503) when too many wait, or when none could be made."""
        now = self._clock.now()
        for old in [k for k, (until, task) in self._kept.items() if until <= now and task.done()]:
            del self._kept[old]
        kept = self._kept.get(key)
        if kept is None:
            if sum(not task.done() for _, task in self._kept.values()) >= MAX_QUOTES_WAITING:
                raise Refused(503, "busy")
            kept = (now + PROOF_TTL_S, asyncio.create_task(self._make(make)))
            self._kept[key] = kept
            for old in [k for k, (_, task) in self._kept.items() if task.done()][
                : max(0, len(self._kept) - MAX_PROOFS_KEPT)
            ]:
                del self._kept[old]
        try:
            return await asyncio.shield(kept[1])
        except asyncio.CancelledError:
            raise
        except Exception:
            if self._kept.get(key) is kept:
                del self._kept[key]  # the next request tries again
                logger.exception("connect.proof.failed")
            raise Refused(503, "no_proof") from None

    async def _make(self, make: Callable[[], Coroutine[Any, Any, Any]]) -> Any:
        async with self._at_once:
            return await asyncio.wait_for(make(), PROOF_TIMEOUT_S)


async def machine_proof(
    proofs: Proofs, attestor: Attestor, settings: Settings, data: bytes
) -> dict[str, str]:
    """The quote over ``data``, and what a verifier compares it with."""
    quote = await proofs.get(data, lambda: attestor.quote(data))
    return {
        "quote": quote.quote.hex(),
        "event_log": quote.event_log,
        "compose_hash": settings.compose_hash,
        "os_image_hash": settings.os_image_hash,
    }


async def machine_collateral(proofs: Proofs, attestor: Attestor) -> dict[str, str]:
    """What a verifier needs besides the quote. Raises ``Refused`` (503)."""
    found = await proofs.get(b"collateral", attestor.collateral)
    if found is None:
        raise Refused(503, "no_collateral")
    return dict(found)


def _from_b64url(text: str) -> bytes:
    return urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _session_key_aad(session_id: str) -> bytes:
    return aad_for(_KEYS_TABLE, "sealed_key", session_id)


def _key_aad(session_id: str) -> bytes:
    return aad_for(SESSIONS, "sealed_eph_priv", session_id)


def parse_envelope(raw: bytes, payload_type: str = PAYLOAD_TYPE) -> dict[str, str]:
    """The body of ``/complete``, with exactly the fields of the contract."""
    try:
        body: Any = loads_json_strict(raw)
    except (ValueError, RecursionError):
        raise Refused(400, "not_readable") from None
    shapes = {"client_pubkey": _B64URL_32, "nonce": _B64URL_12, "ciphertext": _B64URL}
    if (
        not isinstance(body, dict)
        or body.keys() != {"v", "payload_type", *shapes}
        or body["v"] != 2
        or body["payload_type"] != payload_type
        or not all(
            isinstance(body[name], str) and rule.fullmatch(body[name]) for name, rule in shapes.items()
        )
    ):
        raise Refused(400, "not_readable")
    return {name: body[name] for name in shapes}


def parse_invitation(raw: bytes) -> tuple[str, str, str | None]:
    """The body of ``/invitation``: owner, signature and, if the account needs one, the code."""
    try:
        body: Any = loads_json_strict(raw)
    except (ValueError, RecursionError):
        raise Refused(400, "not_readable") from None
    shapes = {"owner": _ACCOUNT, "signature": _SIGNATURE}
    if isinstance(body, dict) and "invitation" in body:
        shapes["invitation"] = _INVITATION
    if (
        not isinstance(body, dict)
        or body.keys() != {"v", *shapes}
        or type(body["v"]) is not int
        or body["v"] != 1
        or not all(
            isinstance(body[name], str) and shape.fullmatch(body[name]) for name, shape in shapes.items()
        )
    ):
        raise Refused(400, "not_readable")
    return body["owner"].lower(), body["signature"], body.get("invitation")


def answers(endpoint: Callable[[Request], Any]) -> Endpoint:
    async def answered(request: Request) -> Response:
        try:
            result: Response = await endpoint(request)
            return result
        except Refused as exc:
            logger.info("connect.refused", extra={"reason": exc.reason})
            return JSONResponse({"error": exc.reason}, status_code=exc.status)
        except UNAVAILABLE:
            raise
        except Exception:
            logger.exception("connect.failed")
            return JSONResponse({"error": "internal_error"}, status_code=500)

    return answered


def page_route(path: str, endpoint: Callable[[Request], Any], methods: Iterable[str], origin: str) -> Route:
    """A route that scripts of the connect page, and of no other origin, may read."""
    inner = oauth_route(path, answers(endpoint), methods=methods)
    app = CORSMiddleware(
        inner.handle,
        allow_origins=[origin],
        allow_methods=list(methods),
        allow_headers=["content-type"],
        max_age=600,
    )
    return Route(path, app, methods=[*methods, "OPTIONS"])


def _routes(
    settings: Settings, flow: ConnectFlow, sessions: ConnectSessions, attestor: Attestor, clock: Clock
) -> list[Route]:
    proofs = Proofs(clock)

    async def attestation(request: Request) -> Response:
        session_id = request.path_params["cs"]
        offer = await flow.offer(session_id)
        measured = await machine_proof(proofs, attestor, settings, report_data(session_id, offer))
        key = {} if offer.session_key is None else {"session_key": offer.session_key}
        return JSONResponse(
            {
                **key,
                **measured,
                "eph_pub": _b64url(offer.eph_pub),
                "nonce": _b64url(offer.nonce),
                "assistant": offer.assistant,
            }
        )

    async def collateral(request: Request) -> Response:
        await flow.offer(request.path_params["cs"])
        return JSONResponse(await machine_collateral(proofs, attestor))

    async def invitation(request: Request) -> Response:
        if media_type(request) != JSON_MEDIA_TYPE:
            raise Refused(415, "not_readable")
        raw = await read_body(request, MAX_INVITATION_BYTES)
        if raw is None:
            raise Refused(413, "too_large")
        await flow.invite(request.path_params["cs"], *parse_invitation(raw))
        return Response(status_code=204)

    async def complete(request: Request) -> Response:
        if media_type(request) != JSON_MEDIA_TYPE:
            raise Refused(415, "not_readable")
        raw = await read_body(request, MAX_COMPLETE_BYTES)
        if raw is None:
            raise Refused(413, "too_large")
        payload_type = KEY_PAYLOAD_TYPE if settings.session_keys else PAYLOAD_TYPE
        token = await flow.complete(request.path_params["cs"], parse_envelope(raw, payload_type))
        logger.info("connect.completed")
        return JSONResponse({"v": 1, "continue_token": token})

    async def go_back(request: Request) -> Response:
        params = parse_params(request.url.query) or {}
        result = await sessions.redeem_continue(
            session_id=params.get("cs", ""),
            browser_binding=browser_binding_from_headers(request.scope["headers"]),
            continue_token=params.get("ct"),
        )
        logger.info("connect.continue", extra={"reason": result.reason})
        if result.redirect_url is None:
            return PlainTextResponse(START_AGAIN, status_code=400)
        response = RedirectResponse(result.redirect_url, status_code=302)
        response.headers["Set-Cookie"] = expired_browser_binding_cookie()
        return response

    page = settings.spa_origin
    return [
        page_route("/connect/{cs}/attestation", attestation, ["GET"], page),
        page_route("/connect/{cs}/collateral", collateral, ["GET"], page),
        page_route("/connect/{cs}/invitation", invitation, ["POST"], page),
        page_route("/connect/{cs}/complete", complete, ["POST"], page),
        oauth_route(AUTHORIZE_CONTINUE_PATH, go_back, methods=["GET"]),
    ]


def connect_flow(deps: Deps) -> tuple[ConnectFlow, ConnectSessions]:
    sealer = deps.require_sealer()
    rows = SignedRows(sealer, deps.audit)
    sessions = ConnectSessions(deps.db, deps.clock, rows, deps.audit, issuer=issuer(deps.settings))
    flow = ConnectFlow(
        deps.db,
        deps.clock,
        rows,
        sealer,
        sessions,
        deps.audit,
        chain_id=deps.settings.chain_id,
        allow_owner_eoa=deps.settings.allow_owner_eoa,
        max_vaults=deps.settings.max_vaults,
        require_invitation=deps.settings.require_invitation,
        host=urlsplit(deps.settings.public_url).netloc,
        key_active=_key_check(deps.settings) if deps.settings.session_keys else None,
    )
    return flow, sessions


def _key_check(settings: Settings) -> Callable[[str, str], Awaitable[bool]]:
    """Core's "is this key valid now", on the entry the account holds."""

    async def active(account: str, address: str) -> bool:
        async with httpx.AsyncClient(timeout=CHAIN_TIMEOUT_S) as http:
            return await session_key_active(
                http, account, address, settings.chain_id, settings.data_edge, max_block_age_s=MAX_BLOCK_AGE_S
            )

    return active


def connect_subsystem(attestor: Attestor) -> Subsystem:
    def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
        if attestor.kind != "tdx" and settings.env != "dev":
            raise NotConfiguredError("only the quote of the machine is accepted unless ENCLAVE_ENV=dev")
        return _routes(settings, *connect_flow(deps), attestor, deps.clock)

    return Subsystem(name="connect", routes=routes)
