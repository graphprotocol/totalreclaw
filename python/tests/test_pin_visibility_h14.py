"""H14: recall marks pinned memories; forget reports ``was_pinned``."""
from __future__ import annotations

import json
import logging
from unittest.mock import AsyncMock, MagicMock

from totalreclaw.hermes import tools
from totalreclaw.operations import ForgetResult
from totalreclaw.reranker import RerankerResult

PINNED_ID = "655a229d-713b-4984-9add-322dbf2b443a"
PINNED_TEXT = (
    "Tidewater is moving analytics workloads off Postgres to ClickHouse; "
    "Postgres will be retained for transactional workloads only."
)


def _state(client):
    state = MagicMock()
    state.get_client.return_value = client
    state.get_recall_top_k.return_value = 8
    state.get_max_candidate_pool.return_value = 250
    return state


async def _recall(results):
    client = MagicMock()
    client.recall = AsyncMock(return_value=results)
    out = await tools.recall({"query": "analytics"}, _state(client))
    return json.loads(out)["memories"]


async def test_recall_marks_pinned_memory() -> None:
    mems = await _recall([RerankerResult(id=PINNED_ID, text=PINNED_TEXT, pinned=True)])
    assert mems[0]["pinned"] is True


async def test_recall_omits_pinned_key_when_not_pinned() -> None:
    mems = await _recall([RerankerResult(id="x1", text="User likes jazz", pinned=False)])
    assert "pinned" not in mems[0]


def _forget_client(result):
    client = MagicMock()
    client.get_fact_pin_status = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=result)
    return client


async def test_forget_reports_was_pinned(caplog) -> None:
    client = _forget_client(ForgetResult(success=True, fact_id=PINNED_ID, pinned=True))
    caplog.set_level(logging.INFO, logger="totalreclaw.hermes.tools")
    out = json.loads(await tools.forget({"fact_id": PINNED_ID}, _state(client), _from_mirror=True))
    assert out == {"deleted": True, "fact_id": PINNED_ID, "was_pinned": True}
    client.forget.assert_awaited_once()
    assert "forget: tombstoned (pinned=true, via=mirror)" in caplog.text
    assert PINNED_ID not in caplog.text


async def test_forget_unpinned_has_no_was_pinned(caplog) -> None:
    client = _forget_client(ForgetResult(success=True, fact_id="x1", pinned=False))
    caplog.set_level(logging.INFO, logger="totalreclaw.hermes.tools")
    out = json.loads(await tools.forget({"fact_id": "x1"}, _state(client), _from_mirror=True))
    assert out == {"deleted": True, "fact_id": "x1"}
    assert "forget: tombstoned (pinned=false, via=mirror)" in caplog.text


async def test_forget_unknown_pin_state_and_mirror(caplog) -> None:
    client = _forget_client(ForgetResult(success=True, fact_id="x1"))
    caplog.set_level(logging.INFO, logger="totalreclaw.hermes.tools")
    out = json.loads(await tools.forget({"fact_id": "x1"}, _state(client), _from_mirror=True))
    assert "was_pinned" not in out
    assert "forget: tombstoned (pinned=unknown, via=mirror)" in caplog.text


async def test_forget_failure_has_no_was_pinned(caplog) -> None:
    client = _forget_client(ForgetResult(success=False, fact_id=PINNED_ID, pinned=True))
    caplog.set_level(logging.INFO, logger="totalreclaw.hermes.tools")
    out = json.loads(await tools.forget({"fact_id": PINNED_ID}, _state(client), _from_mirror=True))
    assert out == {"deleted": False, "fact_id": PINNED_ID}
    assert "forget: tombstoned" not in caplog.text


async def test_export_marks_pinned_facts() -> None:
    import base64

    from totalreclaw.crypto import derive_keys_from_mnemonic, encrypt
    from totalreclaw.operations import export_facts

    keys = derive_keys_from_mnemonic(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
    )

    def fact(fid: str, text: str, pinned: bool) -> dict:
        claim = {
            "id": fid, "text": text, "type": "claim", "source": "user",
            "created_at": "2026-09-01T00:00:00Z", "schema_version": "1.0", "importance": 8,
        }
        if pinned:
            claim["pin_status"] = "pinned"
        blob = "0x" + base64.b64decode(encrypt(json.dumps(claim), keys.encryption_key)).hex()
        return {"id": fid, "encryptedBlob": blob, "decayScore": "0.9", "createdAt": "1700000000"}

    relay = MagicMock()
    relay.query_subgraph = AsyncMock(side_effect=[{"data": {"facts": [
        fact("p1", "Tidewater moves analytics to ClickHouse", True),
        fact("u1", "User likes jazz", False),
    ]}}, {"data": {"facts": []}}])
    out = {e["id"]: e for e in await export_facts(keys, "0x" + "ab" * 20, relay)}
    assert out["p1"]["pinned"] is True
    assert "pinned" not in out["u1"]
