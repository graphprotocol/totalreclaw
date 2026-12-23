"""A forget of a memory with no usable vector puts one in the forgotten list
(#934), as the MCP server does. Without it only the word rules hold."""
from __future__ import annotations

import time
from unittest.mock import patch

import pytest

from .test_complete_forget_934 import SCUBA, _forget, env, fake_embedding  # noqa: F401


def _listed(client, fact_id):
    (entry,) = [e for e in client.forget_ledger.entries() if e["id"] == fact_id]
    return entry.get("embedding")


def _model(there: bool):
    return patch("totalreclaw.embedding.is_model_available_locally", return_value=there)


@pytest.mark.parametrize("stored", [None, "0x00ff00ff"], ids=["none", "broken"])
def test_the_entry_gets_a_vector_when_the_memory_has_none(env, stored):
    state, client, vault = env
    target = vault.add(SCUBA, embedding=False)
    vault.rows[target]["emb"] = stored

    with _model(True):
        out = _forget(state, target)

    assert out["deleted"] is True, out
    assert _listed(client, target) == pytest.approx(fake_embedding(SCUBA), abs=1e-3)


def test_words_only_when_the_model_is_not_there(env):
    state, client, vault = env
    target = vault.add(SCUBA, embedding=False)

    with _model(False), patch(
        "totalreclaw.embedding.get_embedding", side_effect=AssertionError("would download"),
    ) as embed:
        out = _forget(state, target)

    assert out["deleted"] is True, out
    assert not embed.called
    assert _listed(client, target) is None


def test_a_slow_model_does_not_hold_the_forget(env):
    state, client, vault = env
    target = vault.add(SCUBA, embedding=False)

    def slow(text):
        time.sleep(2)
        return fake_embedding(text)

    with _model(True), patch("totalreclaw.embedding.get_embedding", new=slow), patch(
        "totalreclaw.forget_op._EMBED_TIMEOUT_S", 0.05,
    ):
        out = _forget(state, target)

    assert out["deleted"] is True, out
    assert _listed(client, target) is None
