"""Fact ids on DataEdge V1 and V2 (core ``fact_id`` / ``confirm``).

V1 keys a fact by the payload id, V2 by ``<sender>:<payload id>``, and a client
does not know which one the relay uses. So raw subgraph ids stay inside query
code; everything stored, compared, returned, logged or written is the payload
id. ``owner`` is the Smart Account that sends the UserOps, never the EOA.

No local fallback: a second implementation of these rules could disagree with
core, and a wrong id is a lost or destroyed memory. ``pyproject.toml`` requires
a core that has them.
"""
from __future__ import annotations

import json
from typing import Any, Iterable, Optional

import totalreclaw_core as _core


class FactNotFoundError(LookupError):
    """The subgraph answered without a row for this fact: not indexed yet, not
    on the deployment that answered, or never written. Says nothing about the
    fact's state, so a caller must not change or remove anything because of it."""

    def __init__(self) -> None:
        super().__init__("no memory with that id was found; nothing was changed")


class FactUnreadableError(ValueError):
    """The fact's row is there but cannot be decrypted. Reading it again gives
    the same answer."""

    def __init__(self) -> None:
        super().__init__("that memory cannot be decrypted; nothing was changed")


def _fn(name: str) -> Any:
    fn = getattr(_core, name, None)
    if fn is None:
        raise RuntimeError(
            f"the installed totalreclaw-core has no {name}; upgrade totalreclaw-core"
        )
    return fn


def to_payload_id(owner: str, fact_id: str) -> str:
    """Payload id of an id the subgraph or a local file returned (total: a
    foreign prefix stays). For an id from a user or a model use
    :func:`own_payload_id`."""
    return _fn("to_payload_id")(owner, fact_id)


def lookup_ids(owner: str, fact_id: str) -> list[str]:
    """Ids for one owner-scoped ``id_in`` query. Raises ``ValueError`` for an
    empty id or another account's id."""
    return list(_fn("lookup_ids")(owner, fact_id))


def own_payload_id(owner: str, fact_id: str) -> str:
    """Payload id of a fact of ``owner``, from either form. Raises
    ``ValueError`` for an empty id or another account's id, so call it before
    any write that names an existing fact."""
    if not isinstance(fact_id, str) or not fact_id.strip():
        raise ValueError("fact_id must be a non-empty string")
    fact_id = fact_id.strip()
    lookup_ids(owner, fact_id)
    return to_payload_id(owner, fact_id)


def select_fact_row(owner: str, fact_id: str, body: dict) -> Optional[dict]:
    """The row of one fact in a ``facts(where: {id_in, owner})`` response, or
    ``None`` when the subgraph has no row. Raises on an unreadable answer."""
    row = _fn("select_fact_row")(owner, fact_id, json.dumps(body))
    return None if row is None else json.loads(row)


def confirm_lookup_query() -> str:
    return _fn("confirm_lookup_query")()


def confirm_lookup_parse(owner: str, fact_id: str, body: dict) -> str:
    """``"active"``, ``"inactive"`` or ``"missing"``."""
    return _fn("confirm_lookup_parse")(owner, fact_id, json.dumps(body))


def by_payload_id(owner: str, rows: Iterable[dict]) -> dict[str, dict]:
    """Subgraph rows keyed by payload id, in order. When both forms of one id
    come back (a composite id written on V1), the bare row is the fact."""
    out: dict[str, dict] = {}
    for row in rows:
        raw = (row or {}).get("id")
        if not raw:
            continue
        payload_id = to_payload_id(owner, raw)
        if payload_id not in out or raw == payload_id:
            out[payload_id] = row
    return out


async def payload_id_for(client: Any, fact_id: str) -> str:
    """``client.payload_fact_id(fact_id)``: the payload id of the caller's own
    fact (``ValueError`` for another account's id). Client stand-ins without
    that method have no Smart Account to compare with: the id is unchanged."""
    fn = getattr(type(client), "payload_fact_id", None)
    return fact_id if fn is None else await fn(client, fact_id)
