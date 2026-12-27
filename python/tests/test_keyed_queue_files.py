"""A queue file written by 2.7.x is stored with keyed tags (internal#573).

A queue entry holds the fact, never a built payload. Stale tag or fingerprint
fields in a file must not reach the wire.
"""
from __future__ import annotations

from totalreclaw.agent import lifecycle, pending_store
from totalreclaw.agent.state import AgentState

from tests.test_wire_no_unkeyed_573 import (  # noqa: F401  (env is a fixture)
    BANNED, STUB_EMB, TEXTS, _bun_calldata_bodies, _phrase_client, check_payload, env, scan,
    sent_payloads,
)


def test_queued_facts_are_built_again_with_keyed_tags(env, monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda *a, **k: list(STUB_EMB))
    client = _phrase_client(env)
    client._chain_id_resolved = True
    queue = lifecycle._pending_store(client)
    stale = sorted(BANNED)[0]
    assert queue._save([{
        "queued_at": "2026-12-01T00:00:00Z", "reason": "quota", "attempts": 0,
        "fact": {
            "text": TEXTS[0], "importance": 8, "fact_type": "claim",
            "blind_indices": [stale], "content_fp": stale, "protobuf": stale,
        },
    }])

    stored = lifecycle.drain_pending_stores(AgentState(), client)

    assert stored == 1 and queue.count() == 0
    (payload,) = sent_payloads(env)
    check_payload(payload)
    assert scan(_bun_calldata_bodies(env)) == []
    assert stale.encode() not in payload
