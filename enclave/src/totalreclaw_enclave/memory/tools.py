"""The tools of ``/mcp`` in their fixed order, and what each one does."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any, Final

import mcp_types as types
from totalreclaw import explicit_save, pii
from totalreclaw.agent.recall import RECALL_DATA_NOTE, RECALL_DATA_SOURCE, _fmt_date, _shown_at
from totalreclaw.memory_types import VALID_MEMORY_SCOPES, VALID_MEMORY_TYPES
from totalreclaw.pin_confirm import confirm_or_notice, pinned_change_notice
from totalreclaw.unreachable import one_call, watch_search

from totalreclaw_enclave.mcp.registry import ToolCall, ToolError, ToolHandler, ToolSpec
from totalreclaw_enclave.memory import descriptions as say
from totalreclaw_enclave.memory.answers import failure, own_id, without_stored_text
from totalreclaw_enclave.memory.embed import Embedder
from totalreclaw_enclave.memory.refusals import Refusals
from totalreclaw_enclave.memory.remember import MAX_FACTS, remember
from totalreclaw_enclave.memory.sessions import CLOSE_WAIT_S, NOT_CONNECTED, Sessions, VaultSession
from totalreclaw_enclave.oauth.grants import live_grants
from totalreclaw_enclave.rows import SignedRows

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

Answer = dict[str, Any]
Run = Callable[[VaultSession, Mapping[str, Any]], Awaitable[Answer]]

DEFAULT_RESULTS: Final = 8
MAX_RESULTS: Final = 50
DEFAULT_POOL: Final = 250
EXPORT_INLINE_MAX_BYTES: Final = 20_000
SWEEP_EVERY_S: Final = 60
LOG_REFUSALS_EVERY: Final = 60  # rounds of the sweep

_ID: Final = {
    "type": "string",
    "minLength": 1,
    "maxLength": 128,
    "description": "The id of the memory, from a totalreclaw_recall result.",
}
_SCOPE: Final = {"type": "string", "enum": list(VALID_MEMORY_SCOPES), "description": say.SCOPE}
_TYPE: Final = {"type": "string", "enum": list(VALID_MEMORY_TYPES), "description": say.TYPE}


def _object(properties: Mapping[str, Any], *required: str) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": dict(properties),
        "required": list(required),
        "additionalProperties": False,
    }


def _result(answer: Answer) -> types.CallToolResult:
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=json.dumps(answer, ensure_ascii=False))],
        structured_content=answer,
        is_error="error" in answer,
    )


class MemoryTools:
    """Built once per app. ``running`` is part of the app's lifespan."""

    def __init__(self, settings: Settings, deps: Deps, *, embedder: Embedder | None = None) -> None:
        pii.refuse_all_questions()
        self._embedder = embedder or Embedder()
        self.sessions = Sessions(settings, deps, self._embedder)
        deps.on_vault_removed.append(self.sessions.close_vault)
        self.refusals = Refusals(settings.spa_origin)
        self._app_url = settings.spa_origin
        self._deps = deps
        self._rows = SignedRows(deps.require_sealer(), deps.audit)
        self._grant_max_age_s = settings.grant_max_age_days * 86400
        self._calls: set[asyncio.Task[types.CallToolResult]] = set()

    # -- running --------------------------------------------------------------

    def _handler(self, run: Run) -> ToolHandler:
        async def work(call: ToolCall) -> types.CallToolResult:
            with one_call():
                await self.sessions.check_connection(call.grant.vault_id, call.grant.grant_id)
                async with self.sessions.use(call.grant.vault_id) as session:
                    try:
                        answer = await run(session, call.arguments)
                        if session.ending:  # the vault was stopped or disconnected meanwhile
                            raise ToolError(NOT_CONNECTED)
                        if "memory.read" not in call.grant.scopes:
                            answer = without_stored_text(answer)
                        return _result(await self._told_of_key(session, call.grant.grant_id, answer))
                    except ToolError:
                        raise
                    except Exception as exc:
                        return _result(await self._told_of_key(session, call.grant.grant_id, failure(exc)))

        async def handler(call: ToolCall) -> types.CallToolResult:
            # A host that hangs up must not stop a change half way.
            task = asyncio.create_task(work(call))
            self._calls.add(task)
            task.add_done_callback(self._finished)
            return await asyncio.shield(task)

        return handler

    async def _told_of_key(self, session: VaultSession, grant_id: str, answer: Any) -> Any:
        """Adds a notice when this call's write found that the chain refuses the key."""
        refused = session.refused_keys.pop(asyncio.current_task(), None)
        if refused is None:
            return answer
        notice = await self.sessions.key_refused(session.vault_id, grant_id, refused)
        return answer | {"notice": notice} if isinstance(answer, dict) else answer

    def _finished(self, task: asyncio.Task[types.CallToolResult]) -> None:
        self._calls.discard(task)
        if not task.cancelled():
            task.exception()  # nobody waits for it any more when the host hung up

    @contextlib.asynccontextmanager
    async def running(self) -> AsyncIterator[None]:
        sweeper = asyncio.create_task(self._sweep_for_ever())
        warm_up = asyncio.create_task(self._embedder.embed("warm up"))
        try:
            yield
        finally:
            for task in (sweeper, warm_up):
                task.cancel()
            await asyncio.gather(sweeper, warm_up, return_exceptions=True)
            if self._calls:
                _done, late = await asyncio.wait(self._calls, timeout=CLOSE_WAIT_S)
                for task in late:
                    task.cancel()
                await asyncio.gather(*late, return_exceptions=True)
            await self.sessions.close()
            self.refusals.log()
            self._embedder.close()

    async def _sweep_for_ever(self) -> None:
        rounds = 0
        while True:
            await asyncio.sleep(SWEEP_EVERY_S)
            rounds += 1
            try:
                await self.sessions.sweep()
            except Exception:
                logger.warning("memory.sweep.failed", exc_info=True)
            if rounds % LOG_REFUSALS_EVERY == 0:
                self.refusals.log()

    # -- the tools ------------------------------------------------------------

    async def recall(self, session: VaultSession, args: Mapping[str, Any]) -> Answer:
        query = args["query"].strip()
        if not query:
            raise ToolError("The query is empty.")
        pool = DEFAULT_POOL
        try:
            features = (await session.plan()).features
            pool = min(DEFAULT_POOL, (features and features.max_candidate_pool) or DEFAULT_POOL)
        except Exception:  # only the size of the search depends on it
            logger.info("memory.plan.unknown")
        vector = await session.embed(query)
        wanted, scope = args.get("k", DEFAULT_RESULTS), args.get("scope")
        with watch_search() as lost:
            found = await session.client.recall(
                query,
                query_embedding=vector,
                max_candidates=pool,
                # Filtered here: the service cannot see the scope of a memory.
                top_k=wanted if scope is None else MAX_RESULTS,
                include_embeddings=vector is not None,
            )
        memories = []
        for hit in found:
            its_scope = (hit.metadata or {}).get("scope") or "unspecified"
            if scope is not None and its_scope != scope:
                continue
            memory = {
                "id": hit.id,
                "text": hit.text,
                "type": hit.category,
                "scope": its_scope,
                "date": _fmt_date(_shown_at(hit)),
                "source": hit.source,
                "score": round(hit.rrf_score, 4),
            }
            if hit.pinned:
                memory["pinned"] = True
            memories.append({name: value for name, value in memory.items() if value not in (None, "")})
        answer: Answer = {"source": RECALL_DATA_SOURCE, "note": RECALL_DATA_NOTE}
        if lost:
            answer |= {"incomplete": True, "incomplete_note": explicit_save.INCOMPLETE}
        return answer | {"count": len(memories[:wanted]), "memories": memories[:wanted]}

    async def remember(self, session: VaultSession, args: Mapping[str, Any]) -> Answer:
        return await remember(session, self.refusals, args["facts"])

    async def forget(self, session: VaultSession, args: Mapping[str, Any]) -> Answer:
        memory_id = await own_id(session.client, args["memory_id"])
        async with session.writing():
            answer = await session.client.complete_forget(
                memory_id,
                confirm_pinned=lambda target: confirm_or_notice("forget", target, target),
                embed=session.embed,
            )
        return self._told(answer)

    def _told(self, answer: Mapping[str, Any]) -> Answer:
        if answer.get("refused"):
            return self.refusals.answer(answer)
        return {("memory_id" if name == "fact_id" else name): value for name, value in answer.items()}

    def _change(self, action: str, *, argument: str | None = None) -> Run:
        """``pin``, ``unpin``, ``retype``, ``set_scope``: the memory is written again with the change."""
        call = {"pin": "pin_fact", "unpin": "unpin_fact"}.get(action, action)

        async def run(session: VaultSession, args: Mapping[str, Any]) -> Answer:
            client = session.client
            memory_id = await own_id(client, args["memory_id"])
            async with session.writing():
                if action != "pin":
                    notice = await pinned_change_notice(client, action, memory_id, {}, {})
                    if notice is not None:
                        return self.refusals.answer(notice)
                values = [args[argument]] if argument else []
                result = await getattr(session.client, call)(memory_id, *values, profile="interactive")
            if result.get("success") is False:
                logger.info("memory.change.refused", extra={"tool": action})
                return {"error": say.NOT_CHANGED}
            new_id = result.get("new_fact_id") or memory_id
            answer: Answer = {"changed": not result.get("idempotent"), "memory_id": new_id}
            if result.get("idempotent"):
                answer["message"] = "It was already so. Nothing was written."
            elif new_id != memory_id:
                answer["message"] = "Done. The memory has a new id; use it from now on."
            return answer

        return run

    async def export(self, session: VaultSession, args: Mapping[str, Any]) -> Answer:
        unreadable: list[str] = []
        changed: list[bool] = []
        facts = await session.client.export_all(unreadable=unreadable, changed=changed)
        waiting = session.client.unconfirmed_writes({fact["id"] for fact in facts} | set(unreadable))
        gaps = []
        if unreadable:
            gaps.append(f"{len(unreadable)} memories could not be read and are not in this export.")
        if waiting:
            gaps.append(f"{waiting} changes are not confirmed yet and are not in this export.")
        if changed:
            gaps.append("The memories changed while they were read, so some may be missing.")
        answer: Answer = {"source": RECALL_DATA_SOURCE, "note": RECALL_DATA_NOTE, "count": len(facts)}
        if gaps:
            answer |= {"incomplete": True, "incomplete_note": " ".join([*gaps, "Tell the user."])}
        if not facts:
            return answer | {
                "message": "There are no memories to export." if not gaps else "Nothing was exported."
            }
        content: Any = facts
        if args.get("format") == "markdown":
            content = "\n".join(
                f"- [{fact['type']}] {' '.join(fact['text'].split())} ({fact.get('created_at', '')[:10]})"
                for fact in facts
            )
        if len(json.dumps(content, ensure_ascii=False).encode("utf-8")) > EXPORT_INLINE_MAX_BYTES:
            return answer | {
                "exported": False,
                "message": (
                    "The export is too large for this chat, so it is not here. The user can save it as a file in "
                    f"the TotalReclaw app: {self._app_url}, Settings, Export."
                ),
            }
        return answer | {"exported": True, "memories": content}

    async def _connections(self, vault_id: str) -> list[Answer]:
        now = self._deps.clock.now()
        live = await self._deps.db.run(
            lambda conn: live_grants(conn, self._rows, vault_id, now, self._grant_max_age_s)
        )
        return [
            {"since": _fmt_date(grant["started_at"]), "last_used": _fmt_date(grant["refreshed_at"])}
            for grant in sorted(live, key=lambda row: row["started_at"])
        ]

    async def status(self, session: VaultSession, _args: Mapping[str, Any]) -> Answer:
        plan = await session.plan(fresh=True)
        answer: Answer = {
            "plan": plan.tier,
            "memories_used_this_month": plan.free_writes_used,
            "memories_per_month": plan.free_writes_limit,
            "resets_at": plan.resets_at,
            "plan_ends_at": plan.expires_at,
            "pro_memories_per_month": plan.upgrade_writes_limit,
            "account": session.client.wallet_address,
            "connections": await self._connections(session.vault_id),
            "app": self._app_url,
        }
        return {name: value for name, value in answer.items() if value is not None}

    async def upgrade(self, session: VaultSession, _args: Mapping[str, Any]) -> Answer:
        with contextlib.suppress(Exception):  # the check must not stand in the way of an upgrade
            if (await session.plan(fresh=True)).tier.lower() == "pro":
                return {
                    "already_pro": True,
                    "message": "This account is already on Pro. There is nothing to upgrade.",
                }
        try:
            checkout = await session.client.relay.create_checkout()
        except Exception:
            logger.warning("memory.checkout.failed", exc_info=True)
            return {
                "error": "The page for the upgrade could not be opened. Nothing was charged. Try again later."
            }
        return {
            "checkout_url": checkout.checkout_url,
            "message": "Give the user this link. They pay on the page of Stripe; nothing is charged before that.",
        }

    # -- the list -------------------------------------------------------------

    def specs(self) -> Sequence[ToolSpec]:
        def tool(
            name: str, run: Run, scope: str, schema: dict[str, Any] | None = None, **hints: bool
        ) -> ToolSpec:
            return ToolSpec(
                name=f"totalreclaw_{name}",
                description=say.TOOLS[name],
                input_schema=schema or _object({}),
                required_scope=scope,
                handler=self._handler(run),
                annotations=types.ToolAnnotations(
                    title=say.TITLES[name],
                    read_only_hint=hints.get("read_only", False),
                    destructive_hint=hints.get("destructive", False),
                    idempotent_hint=hints.get("idempotent", False),
                    open_world_hint=False,
                ),
            )

        fact = _object(
            {
                "text": {"type": "string", "minLength": 5, "maxLength": 512, "description": say.FACT_TEXT},
                "type": _TYPE,
                "scope": _SCOPE,
                "importance": {"type": "integer", "minimum": 1, "maximum": 10, "description": say.IMPORTANCE},
                "reasoning": {"type": "string", "maxLength": 256, "description": say.REASONING},
                "replaces": {"type": "string", "minLength": 1, "maxLength": 128, "description": say.REPLACES},
                "force": {"type": "boolean", "description": say.FORCE},
            },
            "text",
        )
        facts = {"type": "array", "minItems": 1, "maxItems": MAX_FACTS, "items": fact}
        query = {"type": "string", "minLength": 1, "maxLength": 1000, "description": say.QUERY}
        k = {"type": "integer", "minimum": 1, "maximum": MAX_RESULTS, "default": DEFAULT_RESULTS}
        by_id = _object({"memory_id": _ID}, "memory_id")
        read, write, account = "memory.read", "memory.write", "account.read"
        return (
            tool(
                "recall",
                self.recall,
                read,
                _object({"query": query, "k": k, "scope": _SCOPE}, "query"),
                read_only=True,
                idempotent=True,
            ),
            tool("remember", self.remember, write, _object({"facts": facts}, "facts"), idempotent=True),
            tool("forget", self.forget, write, by_id, destructive=True, idempotent=True),
            tool(
                "export",
                self.export,
                read,
                _object({"format": {"type": "string", "enum": ["json", "markdown"], "default": "json"}}),
                read_only=True,
                idempotent=True,
            ),
            tool("status", self.status, account, read_only=True, idempotent=True),
            tool("upgrade", self.upgrade, account),
            tool("pin", self._change("pin"), write, by_id, idempotent=True),
            tool("unpin", self._change("unpin"), write, by_id, idempotent=True),
            tool(
                "retype",
                self._change("retype", argument="new_type"),
                write,
                _object({"memory_id": _ID, "new_type": _TYPE}, "memory_id", "new_type"),
                idempotent=True,
            ),
            tool(
                "set_scope",
                self._change("set_scope", argument="scope"),
                write,
                _object({"memory_id": _ID, "scope": _SCOPE}, "memory_id", "scope"),
                idempotent=True,
            ),
        )
