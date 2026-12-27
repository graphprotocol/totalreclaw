"""HTTP 426: the relay no longer accepts this version (internal#573). Every
path says so; none shows an empty vault."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from totalreclaw import relay
from totalreclaw.agent.recall import auto_recall
from totalreclaw.hermes import tools
from totalreclaw.hermes.state import PluginState

from totalreclaw import userop
from totalreclaw.client import TotalReclaw

SENTENCE = "This version of TotalReclaw is too old. Update it to use your memory."


MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"


@pytest.fixture
def state(monkeypatch, tmp_path):
    """A state whose relay answers 426 on both routes. No request leaves."""
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

    def refused(request: httpx.Request) -> httpx.Response:
        return httpx.Response(426, text="upgrade required")

    real = httpx.AsyncClient

    def mocked(*a, **kw):
        kw["transport"] = httpx.MockTransport(refused)
        return real(*a, **kw)

    monkeypatch.setattr(httpx, "AsyncClient", mocked)
    for name, value in (("get_nonce", 5), ("_eth_get_code", "0x01"), ("_eth_block_number", 1000)):
        monkeypatch.setattr(userop, name, AsyncMock(return_value=value))
    client = TotalReclaw(
        recovery_phrase=MNEMONIC,
        server_url="https://relay.example",
        wallet_address="0x2c0cf74b2b76110708ca431796367779e3738250",
    )
    client._registered = True
    client._chain_id_resolved = True
    with patch.dict(os.environ, {}, clear=True), patch.object(Path, "exists", return_value=False):
        plugin_state = PluginState()
    plugin_state._client = client
    return plugin_state


def test_automatic_recall_says_it_once(state):
    first = auto_recall("what do i prefer about databases?", state)
    assert SENTENCE in first and "Update TotalReclaw" in first and "no memories" in first
    assert not auto_recall("and which editor do i use?", state)


@pytest.mark.parametrize("name,args", [
    ("recall", {"query": "database preference"}),
    ("export_all", {}),
    ("remember", {"text": "User prefers PostgreSQL"}),
    ("forget", {"fact_id": "f1"}),
    ("pin", {"fact_id": "f1"}),
])
def test_tools_say_it_and_never_show_an_empty_result(state, name, args):
    out = asyncio.run(getattr(tools, name)(args, state))
    assert SENTENCE in out, out
    body = json.loads(out)
    assert "count" not in body and "memories" not in body and "facts" not in body


def test_a_refused_write_raises_it():
    resp = httpx.Response(426, request=httpx.Request("POST", "https://relay.example/v1/bundler"))
    with pytest.raises(relay.RelayClientTooOld, match="too old"):
        relay.raise_for_bundler_status(resp)
