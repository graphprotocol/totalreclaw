"""An import waits on a 429 and the user forgets a memory during the pause (#934)."""
import asyncio
import gc
import threading
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from totalreclaw import userop
from totalreclaw.import_engine import ImportEngine
from totalreclaw.imports import relay_wait
from totalreclaw.userop import NothingSentError

from .test_complete_forget_934 import SA, SCUBA, TEST_MNEMONIC, _forget, env  # noqa: F401

COPY = "User wants to get a scuba diving certification in Egypt"
OTHER = "User plays the cello"


def refusal():
    req = httpx.Request("POST", "https://relay.invalid/v1/bundler")
    err = httpx.HTTPStatusError(
        "429", request=req, response=httpx.Response(429, json={"retry_after": 1}, request=req))
    err.nothing_sent = True  # as userop marks a refused gas-price, sponsor or send call
    return err


@pytest.mark.parametrize("stage", ["gas price", "send"])
@pytest.mark.parametrize("when", ["never", "in the pause", "in the pause, other process"])
def test_forget(env, when, stage):
    state, client, vault = env
    target = vault.add(SCUBA)
    client.find_duplicate_texts = AsyncMock(return_value=None)
    client._ensure_registered = AsyncMock()
    sends, said = [], {}

    async def send(*, protobuf_payloads, fact_ids=None, **kw):
        sends.append(len(protobuf_payloads))
        if len(sends) == 1:
            if stage == "send":
                assert userop.may_send(fact_ids)
            raise refusal()
        if not userop.may_send(fact_ids):  # as _build_sign_send does before the send
            raise NothingSentError("A forget stopped this write before it was sent.")
        return await vault.send_batch(protobuf_payloads=protobuf_payloads, **kw)

    def forget(with_state):
        t = threading.Thread(target=lambda: said.update(_forget(with_state, target)))
        t.start()
        t.join()

    def pause(seconds):
        if seconds is None or not when.startswith("in the pause"):
            return
        if when == "in the pause":
            return forget(state)
        from totalreclaw.client import TotalReclaw
        from totalreclaw.hermes.state import PluginState
        other = TotalReclaw(recovery_phrase=TEST_MNEMONIC, wallet_address=SA)
        other._registered = other._chain_id_resolved = True
        other._chain_id = 100
        other._relay.query_subgraph = vault.query_subgraph
        st = PluginState()
        st._client = other
        checks = list(userop._SEND_CHECKS)
        forget(st)
        userop._SEND_CHECKS[:] = checks  # the other process's memory is not ours

    if when == "before the import":
        forget(state)
    engine = ImportEngine(client=client, llm_extract=None)
    engine.wait_for_relay = True
    engine.on_relay_pause = pause
    with patch("totalreclaw.operations.build_and_send_userop_batch", new=send):
        res = asyncio.run(engine._store_facts_chunked([
            {"text": COPY, "type": "fact", "importance": 7},
            {"text": OTHER, "type": "fact", "importance": 7},
        ]))
    assert said.get("complete") is not False
    assert sorted(vault.active_texts()) == sorted([SCUBA, COPY, OTHER] if when == "never" else [OTHER])


@pytest.mark.parametrize("forget_it", [False, True])
def test_forget_on_the_single_fact_path(env, forget_it):
    state, client, vault = env
    client.find_duplicate_texts = AsyncMock(return_value=None)
    engine = ImportEngine(client=client, llm_extract=None)
    engine._resolve_chain_id_safely = AsyncMock(return_value=None)
    tries, stored = [], []

    async def store(fact):
        tries.append(fact["text"])
        if len(tries) == 1:
            raise refusal()
        stored.append(fact["text"])

    engine._store_fact = store
    engine.wait_for_relay = True
    target = vault.add(SCUBA)

    def pause(seconds):
        if seconds and forget_it:
            t = threading.Thread(target=lambda: _forget(state, target))
            t.start()
            t.join()

    engine.on_relay_pause = pause
    asyncio.run(engine._store_facts_chunked(
        [{"text": t, "type": "fact", "importance": 7} for t in (COPY, OTHER)]))
    assert stored == ([OTHER] if forget_it else [COPY, OTHER]) and engine._not_stored == []
