"""Two accounts in one process: nothing of one account reaches the other.

No test uses the network.
"""
from __future__ import annotations

import asyncio
import types
from unittest.mock import MagicMock

from totalreclaw import client as client_mod
from totalreclaw.client import TotalReclaw

# Public BIP-39 test vectors.
PHRASE_A = "abandon " * 11 + "about"
PHRASE_B = "legal winner thank year wave sausage worth useful legal winner thank yellow"
RELAY = "http://relay.test"
OLD, NEW = "0x" + "a1" * 20, "0x" + "b2" * 20


def test_each_account_may_read_a_changed_contract_address(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))

    class Billing:
        def __init__(self, *a, **kw): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *exc): return False
        async def get(self, *a, **kw):
            return MagicMock(status_code=200, json=lambda: {"data_edge_address": NEW})

    monkeypatch.setattr(client_mod, "_httpx", types.SimpleNamespace(AsyncClient=Billing))
    clients = [TotalReclaw(mnemonic=p, relay_url=RELAY, wallet_address="0x" + n * 40)
               for p, n in ((PHRASE_A, "1"), (PHRASE_B, "2"))]

    async def both():
        out = []
        for c in clients:
            c._data_edge_address = OLD
            out.append(await c._refresh_data_edge_address(OLD))
        return out

    assert asyncio.run(both()) == [NEW, NEW]
