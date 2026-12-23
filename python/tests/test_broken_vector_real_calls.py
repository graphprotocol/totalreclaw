"""A vector with a number that is not finite, through the real calls.

``json.dumps`` writes NaN and infinity as tokens that are not JSON, so core
refused the whole list: every forget failed and new facts were lost. The read
of a stored vector and the model call now refuse such a vector.
"""
from __future__ import annotations

import base64
import json
import math
import socket
import struct
from contextlib import contextmanager
from unittest.mock import patch

import pytest

from totalreclaw import embedding
from totalreclaw.agent.lifecycle import auto_extract
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.crypto import decrypt_embedding, encrypt

from .test_complete_forget_934 import (  # noqa: F401  (env, seeded: fixtures)
    PIZZA, SCUBA, _extract_returning, _forget, env, fake_embedding, seeded,
)

NEW = "User plays the cello every evening"
FOUR = [NEW, "User cycles to the office", "User is allergic to walnuts",
        "User reads science fiction before bed"]
#: The real function, before any fixture puts a fake in its place.
REAL_GET_EMBEDDING = embedding.get_embedding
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


@contextmanager
def _model_breaks_on(bad_text: str):
    """The real ``get_embedding`` runs, on a model that gives NaN for one text.

    A context inside the test: it has to end before ``env`` removes its own
    fake, or the undo would put that fake back for good.
    """
    np = pytest.importorskip("numpy")

    class Output:
        name = "sentence_embedding"

    class Session:
        def get_outputs(self):
            return [Output()]

        def run(self, names, feed):
            return [np.array([[math.nan] * 640])]

    class Tokenizer:
        eos_token_id = None

        def __call__(self, text, **kw):
            return {"input_ids": np.array([[1]]), "attention_mask": np.array([[1]])}

    def get(text):
        if text != bad_text:
            return fake_embedding(text)
        with patch.object(embedding, "_ensure_loaded", lambda: (Session(), Tokenizer())):
            return REAL_GET_EMBEDDING(text)

    with patch.object(embedding, "get_embedding", get), \
         patch("totalreclaw.operations.get_embedding", new=get, create=True):
        yield


def test_the_model_call_refuses_a_vector_that_is_not_finite() -> None:
    with _model_breaks_on(NEW), pytest.raises(ValueError, match="not finite"):
        embedding.get_embedding(NEW)


def test_one_broken_new_vector_does_not_lose_the_other_facts(env, monkeypatch) -> None:
    state, client, vault = env
    _reads(vault, client, monkeypatch)
    state.add_message("user", "I play the cello, cycle, avoid walnuts and read.")
    state.add_message("assistant", "Nice.")
    with _model_breaks_on(NEW), _extract_returning([(t, "claim") for t in FOUR]):
        out = auto_extract(state)
    assert sorted(out) == sorted(FOUR)


def test_recall_with_a_broken_query_vector(env, monkeypatch) -> None:
    from totalreclaw.hermes import tools

    state, client, vault = env
    vault.add(PIZZA)
    _reads(vault, client, monkeypatch)
    with _model_breaks_on("favourite pizza topping"):
        out = json.loads(run_sync(tools.recall({"query": "favourite pizza topping"}, state)))
    assert len(out.get("memories") or out.get("results") or []) == 1, out
