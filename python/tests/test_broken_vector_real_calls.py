"""One stored vector with a number that is not finite, through the real calls.

``json.dumps`` writes NaN and infinity as tokens that are not JSON, so core
refused the whole list: every forget failed and new facts were lost. The read
now gives no vector for such a row.
"""
from __future__ import annotations

import base64
import json
import math
import socket
import struct

import pytest

from totalreclaw import same_fact_judge, write_gate
from totalreclaw.agent import lifecycle
from totalreclaw.agent.lifecycle import auto_extract
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.crypto import decrypt_embedding, encrypt

from .test_complete_forget_934 import (  # noqa: F401  (env, seeded: fixtures)
    PIZZA, SCUBA, _extract_returning, _forget, env, fake_embedding, seeded,
)

NEW = "User plays the cello every evening"
BAD = [math.nan, math.inf, -math.inf]


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """No call leaves this machine."""
    def no(*a, **k):
        raise OSError("network is off in this test")
    monkeypatch.setattr(socket.socket, "connect", no)
    monkeypatch.setattr(socket.socket, "connect_ex", no)
    monkeypatch.setattr(socket, "getaddrinfo", no)


def _break(vault, fact_id: str, value: float) -> None:
    vector = fake_embedding("something else")
    vector[7] = value
    packed = base64.b64encode(struct.pack("<640e", *vector)).decode()
    vault.rows[fact_id]["emb"] = encrypt(packed, vault.keys.encryption_key)


def _reads(vault, client, monkeypatch) -> None:
    """Searches return the vault's rows, so the real decode and rerank run."""
    by_id = vault.query_subgraph

    async def query(text, variables, chain=None):
        if "ids" in variables or "id_gt" in text:
            return await by_id(text, variables, chain)
        rows = [vault._row(i) for i, r in vault.rows.items() if r["active"]]
        hits = [{"id": r["id"], "fact": r} for r in rows]
        return {"data": {"facts": rows, "blindIndexes": hits, "blindIndices": hits}}

    client._relay.query_subgraph = query

    async def send(*a, **kw):
        vault.sends.append([kw])
        return "0x" + "cd" * 32

    monkeypatch.setattr("totalreclaw.operations.build_and_send_userop", send)


@pytest.mark.parametrize("value", BAD)
def test_decrypt_refuses_a_vector_that_is_not_finite(env, value) -> None:
    _, client, vault = env
    fact_id = vault.add(PIZZA)
    _break(vault, fact_id, value)
    with pytest.raises(ValueError, match="not finite"):
        decrypt_embedding(vault.rows[fact_id]["emb"], client.keys.encryption_key)


@pytest.mark.parametrize("broken", ["another", "itself"])
def test_forget(seeded, broken) -> None:
    state, _, vault, ids = seeded
    _break(vault, ids["pizza" if broken == "another" else "scuba"], math.nan)
    out = _forget(state, ids["scuba"])
    assert not vault.rows[ids["scuba"]]["active"], out


@pytest.mark.parametrize("call", ["recall", "remember", "extract"])
def test_recall_remember_and_extraction(env, call, monkeypatch) -> None:
    from totalreclaw.hermes import tools

    state, client, vault = env
    broken = vault.add(PIZZA)
    vault.add("User drinks oat milk")
    _break(vault, broken, math.nan)
    _reads(vault, client, monkeypatch)

    if call == "recall":
        out = json.loads(run_sync(tools.recall({"query": "favourite pizza topping"}, state)))
        assert len(out.get("memories") or out.get("results") or []) == 2, out
        return
    if call == "remember":
        out = run_sync(tools.remember({"text": NEW}, state))
    else:
        state.add_message("user", "I play the cello every evening.")
        state.add_message("assistant", "Nice.")
        with _extract_returning([(NEW, "claim")]):
            out = auto_extract(state)
    assert len(vault.sends) == 1, out


def test_a_new_vector_that_is_not_finite() -> None:
    """The new fact's own vector does not come from a read."""
    rows = [{"id": "a", "text": "tea time", "embedding": [1.0, 0.0]}]
    broken = [math.nan, 1.0]
    assert write_gate.decide_write("green tea", broken, rows).action == "store"
    plan = same_fact_judge.plan_judged_write("green tea", broken, rows)
    assert plan["decision"]["action"] == "store"
    assert lifecycle._is_near_duplicate(broken, rows) is False
