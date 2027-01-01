"""One client per vault, kept while the vault is in use.

Every tool gets the session of the vault its token names; there is no "current"
vault in the process. Connections of one vault share its session, because what
was written a moment ago must be known to all of them. A session ends when it was
not used for ``IDLE_S``, or when the vault has no keys any more, is stopped or was
connected again. Then the client is closed and what the client library holds for
the account is dropped. That waits while a write is not settled: its outcome is
known only here. A vault whose keys are deleted does not wait: no new call gets the
session, a call that runs ends, and then nothing of the vault stays.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import shutil
import sqlite3
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final

from totalreclaw import TotalReclaw
from totalreclaw.bundle import parse_bundle_v1
from totalreclaw.relay import BillingStatus
from totalreclaw.userop import (
    AccountNotSettledError,
    drop_account,
    pending_records,
    pending_session_keys,
    session_key_gone,
    take_ended_session_key,
)

from totalreclaw_enclave import connection_keys
from totalreclaw_enclave.connect import bundle_aad
from totalreclaw_enclave.mcp.registry import ToolError
from totalreclaw_enclave.memory import descriptions as say
from totalreclaw_enclave.memory.key_checks import KeyChecks, Verdict
from totalreclaw_enclave.oauth.grants import GRANTS, grant_problem
from totalreclaw_enclave.rows import Row, SignedRows

if TYPE_CHECKING:
    from totalreclaw_enclave.clock import Clock
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.memory.embed import Embedder
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

# Longer than the client library remembers its own writes for the duplicate check.
IDLE_S: Final = 30 * 60
PLAN_TTL_S: Final = 2 * 3600
WRITE_WAIT_S: Final = 20.0
CLOSE_WAIT_S: Final = 15.0
# How long one round waits for the open writes of a vault; the next round goes on. Longer than the
# client library takes to prepare a lost write again: one that is cut off there is not tried again.
END_WAIT_S: Final = 75.0
# A call goes on when its host hangs up, so the limit of the endpoint does not count it any more.
MAX_CALLS: Final = 24
# Sessions whose keys are deleted and that wait for their last call. Above it a new one starts only
# while fewer sessions are open than there may be vaults, and these.
MAX_ENDING: Final = 4

NOT_CONNECTED: Final = "This vault is not connected any more. The user can connect TotalReclaw again in the settings of this app."
TOO_MANY: Final = "Too many requests are running. Try again in a minute."
BUSY: Final = "Nothing was changed: another change to this vault is still running. Try again in a minute."


class VaultSession:
    def __init__(
        self, vault_id: str, client: TotalReclaw, sealed: bytes, embedder: Embedder, clock: Clock
    ) -> None:
        self.vault_id = vault_id
        self.client = client
        self.sealed = sealed  # what it was made from
        self.users = 0
        self.calls: set[asyncio.Task[Any]] = set()
        self.ending = False  # the keys are deleted
        self.last_used = clock.now()
        self._clock = clock
        self._embedder = embedder
        self._embedding = asyncio.Lock()
        self._writing = asyncio.Lock()
        self.per_connection = False  # the keys are one per connection
        # Before a write (``Sessions``): sets the key, or refuses.
        self.take_key: Callable[[VaultSession], Awaitable[None]] | None = None
        self.key_address: str | None = None
        # call -> the key that the chain refused in its write
        self.refused_keys: dict[asyncio.Task[Any] | None, str] = {}
        self._plan: tuple[int, BillingStatus] | None = None

    def __repr__(self) -> str:
        return "VaultSession(...)"

    def stop(self) -> None:
        """The keys are deleted. What runs ends where it is; only what is already sent can still land."""
        self.ending = True
        for call in self.calls - {asyncio.current_task()}:
            call.cancel()

    async def embed(self, text: str) -> list[float] | None:
        """One text at a time, so one vault cannot fill the line of the model."""
        async with self._embedding:
            return await self._embedder.embed(text)

    @contextlib.asynccontextmanager
    async def writing(self) -> AsyncIterator[None]:
        """One change to a vault at a time: each one checks what is stored first."""
        try:
            await asyncio.wait_for(self._writing.acquire(), WRITE_WAIT_S)
        except TimeoutError:
            raise ToolError(BUSY) from None
        try:
            if self.ending:  # it waited while the keys were deleted
                raise ToolError(NOT_CONNECTED)
            if self.take_key is not None:
                await self.take_key(self)
            yield
        finally:
            ended = take_ended_session_key(self.vault_id)  # of this write: one at a time
            if ended is not None:
                self.refused_keys[asyncio.current_task()] = ended
            self._writing.release()

    async def plan(self, *, fresh: bool = False) -> BillingStatus:
        if fresh or self._plan is None or self._clock.now() - self._plan[0] >= PLAN_TTL_S:
            self._plan = (self._clock.now(), await self.client.status())
        return self._plan[1]


class Sessions:
    def __init__(
        self,
        settings: Settings,
        deps: Deps,
        embedder: Embedder,
        *,
        open_client: Callable[..., TotalReclaw] = TotalReclaw.from_bundle,
    ) -> None:
        self._settings = settings
        self._deps = deps
        self._rows = SignedRows(deps.require_sealer(), deps.audit)
        self._embedder = embedder
        self._open_client = open_client
        self.checks = KeyChecks(settings, deps, self._rows)
        self._open: dict[str, VaultSession] = {}
        self._starting = asyncio.Lock()
        self._folders = settings.db_path.parent / "vaults"
        self._ends: set[asyncio.Task[None]] = set()

    @contextlib.asynccontextmanager
    async def use(self, vault_id: str) -> AsyncIterator[VaultSession]:
        session = self._open.get(vault_id)
        if session is None:
            async with self._starting:
                session = self._open.get(vault_id) or await self._start(vault_id)
        # Nothing waits between the lookup and this, so the session cannot end in between.
        if session.ending:
            raise ToolError(BUSY)
        if session.users >= MAX_CALLS:
            raise ToolError(TOO_MANY)
        session.users += 1
        call = asyncio.current_task()
        assert call is not None
        session.calls.add(call)
        try:
            yield session
        except asyncio.CancelledError:
            if not session.ending:
                raise
            raise ToolError(NOT_CONNECTED) from None
        finally:
            session.calls.discard(call)
            session.users -= 1
            session.last_used = self._deps.clock.now()
            if session.ending:
                self._end_soon(session)

    def close_vault(self, vault_id: str) -> None:
        """The keys of this vault are deleted: its session ends with the last call that runs."""
        session = self._open.get(vault_id)
        if session is not None:
            session.stop()
            self._end_soon(session)

    def _end_soon(self, session: VaultSession) -> None:
        task = asyncio.create_task(self._end_removed(session))
        self._ends.add(task)
        task.add_done_callback(self._ends.discard)

    async def _end_removed(self, session: VaultSession) -> None:
        await self._end_in_time(session)
        with self._one_vault():
            await self._delete_folders()

    async def _take_key(self, session: VaultSession) -> None:
        """For a write: the newest key of a connection that the chain still takes.
        The caller holds the write lock. Raises ``ToolError`` if there is none."""
        vault_id = session.vault_id
        found = await self._deps.db.run(lambda conn: connection_keys.claimed(conn, self._rows, vault_id))
        unknown = False
        for row in found:
            if await self._live(row["grant_id"]) is None:
                continue
            verdict = await self.checks.verdict(row)
            if verdict is Verdict.GOOD:
                break
            unknown = unknown or verdict is Verdict.UNKNOWN
        else:
            raise ToolError(say.TRY_LATER if unknown else say.CONNECT_AGAIN)
        if row["key_address"] != session.key_address:
            bundle = self._deps.require_sealer().open_for_vault(
                vault_id, row["sealed_bundle"], aad=bundle_aad(vault_id)
            )
            session.client.use_session_bundle(parse_bundle_v1(bundle.decode("utf-8")))
            session.key_address = row["key_address"]
        await self._note_dead_keys(session)

    async def _note_dead_keys(self, session: VaultSession) -> None:
        """An open write of a key that the chain does not take any more can never
        land: say so, and it is forgotten as sent, or sent again with the key in use."""
        for address in pending_session_keys(session.vault_id) - {session.key_address}:
            try:
                if not await self.checks.ask(session.vault_id, address):
                    session_key_gone(session.vault_id, address)
            except Exception:
                logger.info("memory.key.unchecked")

    async def _live(self, grant_id: str) -> Row | None:
        def read(conn: sqlite3.Connection) -> Row | None:
            grant = self._rows.read_one(conn, GRANTS, grant_id)
            now, max_age_s = self._deps.clock.now(), self._settings.grant_max_age_days * 86400
            if grant is None or grant_problem(conn, self._rows, grant, now, max_age_s) is not None:
                return None
            return grant

        return await self._deps.db.run(read)

    async def check_connection(self, vault_id: str, grant_id: str) -> None:
        """Before a call of a connection. Raises ``ToolError`` if its key does not
        let it go on; a vault with the owner's key has nothing to check."""

        def read(conn: sqlite3.Connection) -> tuple[bool, Row | None]:
            vault = self._rows.read_one(conn, "vaults", vault_id)
            own_keys = vault is not None and vault["signing_kind"] == "session-key"
            return own_keys, connection_keys.of_grant(conn, self._rows, grant_id)

        own_keys, row = await self._deps.db.run(read)
        if not own_keys:
            return
        # A session that was opened with the owner's key ends before it is used, if it
        # can do so without waiting for a write.
        session = self._open.get(vault_id)
        if (
            session is not None
            and not session.per_connection
            and not (session.ending or session.users or session._writing.locked())
            and not pending_records(vault_id)
        ):
            await self._end_in_time(session)
        if row is None:
            raise ToolError(say.CONNECT_AGAIN)
        verdict = await self.checks.verdict(row)
        if verdict is not Verdict.GOOD:
            raise ToolError(say.TRY_LATER if verdict is Verdict.UNKNOWN else say.CONNECT_AGAIN)

    async def key_refused(self, vault_id: str, grant_id: str, key_address: str) -> str:
        """A write found this key refused. Ends its connection if the chain agrees,
        and says what the caller can do."""
        found = await self._deps.db.run(lambda conn: connection_keys.claimed(conn, self._rows, vault_id))
        for row in found:
            if row["key_address"] == key_address.lower():
                await self.checks.verdict(row, fresh=True)
        return say.TRY_AGAIN if await self._live(grant_id) is not None else say.CONNECT_AGAIN

    async def _not_with_the_owners_key(self, session: VaultSession) -> None:
        """For a session with the owner's key: no write any more once the vault has keys
        of its connections. The next round ends the session."""

        def read(conn: sqlite3.Connection) -> bool:
            vault = self._rows.read_one(conn, "vaults", session.vault_id)
            return vault is not None and vault["signing_kind"] == "session-key"

        if await self._deps.db.run(read):
            raise ToolError(say.TRY_LATER)

    async def _sealed(self, vault_id: str) -> bytes | None:
        """The sealed keys of a vault that may be used."""

        def read(conn: sqlite3.Connection) -> bytes | None:
            row = self._rows.read_one(conn, "vaults", vault_id)
            return row["sealed_bundle"] if row is not None and row["stopped_at"] is None else None

        return await self._deps.db.run(read) or None

    async def _start(self, vault_id: str) -> VaultSession:
        ending = sum(session.ending for session in self._open.values())
        if ending >= MAX_ENDING and len(self._open) >= self._settings.max_vaults + MAX_ENDING:
            raise ToolError(TOO_MANY)
        sealed = await self._sealed(vault_id)
        if sealed is None:
            raise ToolError(NOT_CONNECTED)
        bundle = self._deps.require_sealer().open_for_vault(vault_id, sealed, aad=bundle_aad(vault_id))
        folder = self._folders / self._deps.audit.vault_hash(vault_id)
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        parsed = parse_bundle_v1(bundle.decode("utf-8"))
        client = self._open_client(
            parsed,
            strict=True,
            server_url=self._settings.relay_url,
            chain_id=self._settings.chain_id,
            data_edge_address=self._settings.data_edge,
            state_dir=folder,
        )
        if client.wallet_address.lower() != vault_id:  # the account is calculated from the signing key
            raise RuntimeError("the keys belong to another account")
        session = VaultSession(vault_id, client, sealed, self._embedder, self._deps.clock)
        session.per_connection = parsed.signing.kind == "session-key"
        session.take_key = self._take_key if session.per_connection else self._not_with_the_owners_key
        self._open[vault_id] = session
        logger.info("memory.session.started", extra={"open": len(self._open)})
        return session

    async def sweep(self) -> None:
        """End what has to end. Trouble with one vault does not hold the others."""
        gone: list[VaultSession] = []
        unused: list[VaultSession] = []
        for session in list(self._open.values()):
            with self._one_vault():
                sealed = await self._sealed(session.vault_id)
                if sealed is None:
                    session.stop()
                    gone.append(session)
                # With a key per connection the vault's row is new after every sign-in.
                elif (
                    not session.per_connection and sealed != session.sealed
                ) or self._deps.clock.now() - session.last_used >= IDLE_S:
                    unused.append(session)
        # First the ones that wait for no write.
        await asyncio.gather(*(self._end_in_time(session) for session in gone))
        await asyncio.gather(*(self._end_in_time(session) for session in unused))
        await self._delete_folders()

    @contextlib.contextmanager
    def _one_vault(self) -> Iterator[None]:
        try:
            yield
        except Exception:
            logger.warning("memory.session.sweep_failed", exc_info=True)

    async def _end_in_time(self, session: VaultSession) -> None:
        with self._one_vault():
            async with asyncio.timeout(END_WAIT_S):
                await self._end(session)

    async def _end(self, session: VaultSession) -> None:
        if session.users or session._writing.locked():
            return
        async with session._writing:  # a write of a call that comes now waits for what is sent again here
            if not session.ending:
                try:
                    await asyncio.to_thread(
                        session.client.forget_ledger.entries
                    )  # saves what could not be saved
                    if pending_records(session.vault_id):
                        if session.per_connection and session.take_key is not None:
                            await session.take_key(session)  # what is sent again needs a live key
                        await session.client.settle_pending_writes(profile="interactive")
                except Exception:
                    logger.info("memory.session.not_settled")
        # From here to the removal nothing waits, so nobody can take the session.
        if session.users or self._open.get(session.vault_id) is not session:
            return
        try:
            given_up = drop_account(session.vault_id, give_up=session.ending)
        except AccountNotSettledError:
            return  # the next round tries again
        del self._open[session.vault_id]
        await self._close_client(session)
        if given_up is not None:
            logger.warning("memory.session.gave_up_open_work")
        logger.info("memory.session.ended", extra={"open": len(self._open)})

    async def _close_client(self, session: VaultSession) -> None:
        try:
            await session.client.close()
        except Exception:
            logger.warning("memory.session.close_failed", exc_info=True)

    async def _delete_folders(self) -> None:
        """The local files of a vault go with its keys."""

        def listed() -> set[str]:
            return {path.name for path in self._folders.iterdir()} if self._folders.is_dir() else set()

        async with self._starting:  # no vault comes back while its folder goes
            found = await asyncio.to_thread(listed)
            rows = await self._deps.db.fetchall("SELECT vault_id FROM vaults WHERE sealed_bundle <> x''")
            used = {row["vault_id"] for row in rows} | set(self._open)
            for name in found - {self._deps.audit.vault_hash(vault_id) for vault_id in used}:
                await asyncio.to_thread(shutil.rmtree, Path(self._folders, name), ignore_errors=True)

    async def close(self) -> None:
        """At the end of the service: settle what can be settled in ``CLOSE_WAIT_S``, then close all."""
        sessions: list[VaultSession] = list(self._open.values())
        ending: Any = asyncio.gather(
            *self._ends, *(self._end(session) for session in sessions), return_exceptions=True
        )
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(ending, CLOSE_WAIT_S)
        for session in list(self._open.values()):
            logger.warning("memory.session.closed_unsettled")
            await self._close_client(session)
        self._open.clear()
