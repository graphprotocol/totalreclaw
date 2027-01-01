"""``/healthz`` and ``/.well-known/totalreclaw-enclave.json`` (spec §4.1)."""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Sequence

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import BaseRoute, Route

from totalreclaw_enclave import __version__
from totalreclaw_enclave.deps import Deps
from totalreclaw_enclave.settings import Settings
from totalreclaw_enclave.subsystems import Subsystem
from totalreclaw_enclave.watch import STATE_PATH

HEALTHZ_PATH = "/healthz"
ENCLAVE_DOC_PATH = "/.well-known/totalreclaw-enclave.json"
_NUMBER = re.compile(r"[1-9][0-9]{0,17}")


def _mark(conn: sqlite3.Connection, number: int | None = None) -> dict[str, int | str | None]:
    """The mark of ``number``, or the newest number and its mark."""
    if number is None:
        row = conn.execute("SELECT number, mark FROM state_marks ORDER BY number DESC LIMIT 1").fetchone()
        return {"number": 0, "mark": ""} if row is None else {"number": row["number"], "mark": row["mark"]}
    row = conn.execute("SELECT mark FROM state_marks WHERE number = ?", (number,)).fetchone()
    return {"number": number, "mark": None if row is None else row["mark"]}


def enclave_document(settings: Settings) -> dict[str, str | None]:
    """The public transparency document. Keys exactly as spec §4.1."""
    return {
        "version": __version__,
        "compose_hash": settings.compose_hash,
        "os_image_hash": settings.os_image_hash,
        "near_contract": settings.near_contract,
        "measurement_id": settings.measurement_id,
        "inference_policy_version": settings.inference_policy_version,
        "transparency_url": settings.transparency_url,
    }


def routes(settings: Settings, deps: Deps) -> Sequence[BaseRoute]:
    document = enclave_document(settings)

    async def healthz(_request: Request) -> JSONResponse:
        # Liveness only: no DB, no network, no state (spec §4.1).
        return JSONResponse({"status": "ok"}, headers={"Cache-Control": "no-store"})

    async def enclave_json(_request: Request) -> JSONResponse:
        return JSONResponse(document, headers={"Cache-Control": "no-cache"})

    async def state_json(request: Request) -> JSONResponse:
        asked = request.query_params.get("at", "")
        number = int(asked) if _NUMBER.fullmatch(asked) else None

        def read(conn: sqlite3.Connection) -> dict[str, object]:
            answer: dict[str, object] = dict(_mark(conn))
            if number is not None:
                answer["at"] = _mark(conn, number)
            return answer

        return JSONResponse(await deps.db.run(read), headers={"Cache-Control": "no-store"})

    return [
        Route(HEALTHZ_PATH, healthz, methods=["GET"]),
        Route(ENCLAVE_DOC_PATH, enclave_json, methods=["GET"]),
        Route(STATE_PATH, state_json, methods=["GET"]),
    ]


SUBSYSTEM = Subsystem(name="wellknown", routes=routes)
