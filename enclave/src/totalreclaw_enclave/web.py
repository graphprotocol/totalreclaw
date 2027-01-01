"""ASGI application factory (Starlette).

``create_app(settings, deps=None, subsystems=None)`` builds the app from an
ordered tuple of ``Subsystem`` values (``subsystems.default_subsystems()``
when omitted). The lifespan opens the database (running migrations), writes
the ``enclave.boot`` audit row, then enters each subsystem lifespan in order;
shutdown unwinds in reverse and closes the database.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import AsyncIterator, Sequence
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Any

from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.requests import ClientDisconnect
from starlette.routing import BaseRoute, Mount, Route
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from totalreclaw_enclave import __version__
from totalreclaw_enclave.deps import Deps, NotConfiguredError, build_deps
from totalreclaw_enclave.settings import Settings
from totalreclaw_enclave.start_failure import word_for
from totalreclaw_enclave.subsystems import Subsystem

# Named ``logger`` (not ``_log``): ruff's G/LOG rules only check logging calls
# on loggers they recognise by name, so any other name silently escapes lint.
logger = logging.getLogger("totalreclaw_enclave.web")

UNMATCHED_ROUTE = "unmatched"
BODY_DEADLINE_S = 15.0

# Starlette path parameter, with optional convertor: {name} or {name:int}.
_PATH_PARAM = re.compile(r"\{([a-zA-Z_][a-zA-Z0-9_]*)(?::[a-zA-Z_][a-zA-Z0-9_]*)?\}")


def _route_chain(routes: Sequence[BaseRoute], target: BaseRoute) -> list[BaseRoute] | None:
    """The routes from the app root down to ``target``: enclosing Mounts, then ``target``."""
    for route in routes:
        if route is target:
            return [route]
        if isinstance(route, Mount):
            below = _route_chain(route.routes, target)
            if below is not None:
                return [route, *below]
    return None


def route_template(scope: Scope) -> str:
    """The matched route's path template with parameters shown as ``:name``.

    Built from the route definitions Starlette matched (``scope["route"]``,
    found under the top-level ``scope["router"]`` with its enclosing Mounts),
    never from the request path: ``/connect/{id}`` ids are capabilities and
    must not reach a log line.
    """
    router, matched = scope.get("router"), scope.get("route")
    if router is None or matched is None:
        return UNMATCHED_ROUTE
    chain = _route_chain(router.routes, matched)
    if chain is None:
        return UNMATCHED_ROUTE
    prefix = "".join(getattr(mount, "path", "") for mount in chain[:-1])
    return _PATH_PARAM.sub(r":\1", prefix + getattr(matched, "path_format", ""))


class RequestLogMiddleware:
    """Logs ``http.request`` (method, route template, status, duration)."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = time.perf_counter()
        status = {"code": 500}

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                status["code"] = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        except Exception:
            logger.exception(
                "http.request.error",
                extra={"method": scope["method"], "route": route_template(scope)},
            )
            raise
        finally:
            logger.info(
                "http.request",
                extra={
                    "method": scope["method"],
                    "route": route_template(scope),
                    "status": status["code"],
                    "duration_ms": round((time.perf_counter() - started) * 1000, 1),
                },
            )


def _only_disconnects(exc: BaseException) -> bool:
    """A task group wraps what its tasks raise."""
    if isinstance(exc, BaseExceptionGroup):
        return all(_only_disconnects(inner) for inner in exc.exceptions)
    return isinstance(exc, ClientDisconnect)


class BodyDeadline:
    """Answers ``408`` when a request body is not complete in time.

    The clock runs only while the app waits for the body, so a slow tool is not
    affected. A request whose body nobody reads is not affected either.
    """

    def __init__(self, app: ASGIApp, *, seconds: float = BODY_DEADLINE_S) -> None:
        self.app = app
        self._seconds = seconds

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        left, complete, late, started = self._seconds, False, False, False

        async def timed_receive() -> Message:
            nonlocal left, complete, late
            if late:
                return {"type": "http.disconnect"}
            if complete or started:
                return await receive()
            began = time.monotonic()
            try:
                async with asyncio.timeout(left):
                    message = await receive()
            except TimeoutError:
                complete = late = True
                # What the app sees when a client goes away; ``send`` below answers.
                return {"type": "http.disconnect"}
            left = max(0.0, left - (time.monotonic() - began))
            complete = not message.get("more_body", False)
            return message

        async def late_send(message: Message) -> None:
            nonlocal started
            if not late:
                started = started or message["type"] == "http.response.start"
                await send(message)

        try:
            await self.app(scope, timed_receive, late_send)
        except Exception as exc:
            if not late or not _only_disconnects(exc):
                raise
        if late and not started:
            logger.warning("http.request.body_late", extra={"route": route_template(scope)})
            headers = [(b"content-type", b"text/plain"), (b"connection", b"close")]
            await send({"type": "http.response.start", "status": 408, "headers": headers})
            await send({"type": "http.response.body", "body": b"The request body took too long."})


def _route_key(route: BaseRoute) -> tuple[str, frozenset[str] | None]:
    """``(path, methods)``; ``None`` methods = every method (a Mount, or a Route without ``methods``)."""
    if isinstance(route, Route):
        return route.path, frozenset(route.methods) if route.methods is not None else None
    if isinstance(route, Mount):
        return route.path, None
    raise TypeError("subsystem routes must be starlette Route or Mount instances")


def _methods_overlap(a: frozenset[str] | None, b: frozenset[str] | None) -> bool:
    return a is None or b is None or not a.isdisjoint(b)


def create_app(
    settings: Settings,
    deps: Deps | None = None,
    *,
    subsystems: Sequence[Subsystem],
) -> Starlette:
    deps = deps if deps is not None else build_deps(settings)
    if settings.env != "dev" and deps.sealer is None:
        raise NotConfiguredError("outside ENCLAVE_ENV=dev the app needs a sealer")
    chosen = tuple(subsystems)

    names = [s.name for s in chosen]
    if len(set(names)) != len(names):
        raise ValueError("duplicate subsystem name")

    # A path may be registered more than once only with disjoint methods
    # (e.g. GET and POST routes on one path); anything else would shadow.
    routes: list[BaseRoute] = []
    seen: dict[str, list[tuple[frozenset[str] | None, str]]] = {}
    for subsystem in chosen:
        for route in subsystem.routes(settings, deps):
            path, methods = _route_key(route)
            for other_methods, owner in seen.get(path, []):
                if _methods_overlap(methods, other_methods):
                    raise ValueError(f"route {path} registered by both {owner} and {subsystem.name}")
            seen.setdefault(path, []).append((methods, subsystem.name))
            routes.append(route)

    @asynccontextmanager
    async def lifespan(app: Starlette) -> AsyncIterator[dict[str, Any]]:
        started = False
        try:
            applied = await deps.db.open(now=deps.clock.now())
            try:
                await deps.audit.record(
                    "enclave.boot",
                    details={"env": settings.env, "version": __version__, "migrations_applied": len(applied)},
                )
                async with AsyncExitStack() as stack:
                    for subsystem in chosen:
                        if subsystem.lifespan is not None:
                            await stack.enter_async_context(subsystem.lifespan(settings, deps))
                    logger.info("enclave.started", extra={"env": settings.env, "subsystems": len(chosen)})
                    started = True
                    yield {}
            finally:
                await deps.db.close()
        except Exception as exc:
            if not started:
                # The word only: the error holds on to everything that was in memory.
                app.state.start_failure = word_for(exc)
            raise

    app = Starlette(
        debug=False,
        routes=routes,
        middleware=[Middleware(RequestLogMiddleware), Middleware(BodyDeadline)],
        lifespan=lifespan,
    )
    # Starlette would redirect "/mcp/" to an address made from the Host header.
    app.router.redirect_slashes = False
    app.state.settings = settings
    app.state.deps = deps
    app.state.start_failure = None
    return app
