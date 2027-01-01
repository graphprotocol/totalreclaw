"""What ``/healthz`` says when the service cannot start: one word of ``Word``.

Nobody can read the logs on the machine, so this word is all that its operator
gets. Anybody can ask for it. It never holds a text of an error, a setting or a value.
"""

from __future__ import annotations

import asyncio
import sqlite3
from enum import StrEnum
from typing import Final

import uvicorn
from starlette.responses import JSONResponse, Response
from starlette.types import Receive, Scope, Send

from totalreclaw_enclave.db.migrations import MigrationError
from totalreclaw_enclave.machine import MachineError
from totalreclaw_enclave.sealing import OtherRootError, RootProviderError, SealFormatError, SealOpenError
from totalreclaw_enclave.wellknown import HEALTHZ_PATH

# Then the process ends, and the machine starts it again.
SAID_FOR_S: float = 30.0


class Word(StrEnum):
    SETTINGS = "settings"
    MACHINE = "machine"  # it did not say which program it runs
    KEY_SERVICE = "key service"
    OTHER_KEY = "other key"  # the stored data was sealed with another key
    STORAGE = "storage"
    UNKNOWN = "unknown"


# For an error while the app starts; the first that fits. ``__main__`` has read the settings then.
_WORDS: Final[tuple[tuple[type[Exception], Word], ...]] = (
    (OtherRootError, Word.OTHER_KEY),
    (MachineError, Word.KEY_SERVICE),
    (RootProviderError, Word.KEY_SERVICE),
    (MigrationError, Word.STORAGE),
    (SealOpenError, Word.STORAGE),
    (SealFormatError, Word.STORAGE),
    (sqlite3.Error, Word.STORAGE),
    (OSError, Word.STORAGE),
)


def word_for(error: Exception) -> Word:
    return next((word for kind, word in _WORDS if isinstance(error, kind)), Word.UNKNOWN)


def say_why(word: Word, host: str, port: int) -> None:
    """Serve ``word`` for ``SAID_FOR_S`` seconds. Every other request gets an empty 503."""

    async def app(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return
        headers = {"Cache-Control": "no-store"}
        answer = Response(status_code=503, headers=headers)
        if scope["path"] == HEALTHZ_PATH and scope["method"] in ("GET", "HEAD"):
            answer = JSONResponse({"status": str(word)}, status_code=503, headers=headers)
        await answer(scope, receive, send)

    async def serve() -> None:
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                host=host,
                port=port,
                log_config=None,
                access_log=False,
                proxy_headers=False,
                server_header=False,
                lifespan="off",
                ws="none",
                timeout_graceful_shutdown=1,
            )
        )
        asyncio.get_running_loop().call_later(SAID_FOR_S, setattr, server, "should_exit", True)
        await server.serve()

    asyncio.run(serve())
