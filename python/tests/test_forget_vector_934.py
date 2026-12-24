"""A forget of a memory with no usable vector puts one in the forgotten list
(#934), as the MCP server does. Without it only the word rules hold."""
from __future__ import annotations

import asyncio
import gc
import threading
import time
from unittest.mock import patch

import pytest

from totalreclaw import forget_op
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.agent.recall import _run_daemon

from .test_complete_forget_934 import SCUBA, _forget, env, fake_embedding  # noqa: F401


def _listed(client, fact_id):
    (entry,) = [e for e in client.forget_ledger.entries() if e["id"] == fact_id]
    return entry.get("embedding")


def _model(there: bool):
    return patch("totalreclaw.embedding.model_files_cached", return_value=there)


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


@pytest.fixture(autouse=True)
def _no_call_left_over(monkeypatch):
    monkeypatch.setattr(forget_op, "_embed_call", None)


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


def test_a_vector_that_is_not_finite_counts_as_none(env):
    state, client, vault = env
    target = vault.add(SCUBA, embedding=False)
    broken = [float("nan")] + fake_embedding(SCUBA)[1:]

    with _model(True), patch("totalreclaw.embedding.get_embedding", new=lambda text: broken):
        out = _forget(state, target)

    assert out["deleted"] is True, out
    assert _listed(client, target) is None


def test_a_hanging_model_is_not_waited_for_twice(env, caplog):
    state, client, vault = env
    first, second = vault.add(SCUBA, embedding=False), vault.add("User keeps bees", embedding=False)
    release, calls = threading.Event(), []

    def hang(text):
        calls.append(text)
        release.wait(10)
        raise RuntimeError("late model error")

    with _model(True), patch("totalreclaw.embedding.get_embedding", new=hang), patch(
        "totalreclaw.forget_op._EMBED_TIMEOUT_S", 0.05,
    ):
        assert _forget(state, first)["deleted"] is True
        assert _forget(state, second)["deleted"] is True
        release.set()
        time.sleep(0.1)
        run_sync(asyncio.sleep(0.05))  # the loop sees the late error
        gc.collect()

    assert calls == [SCUBA]
    assert "never retrieved" not in caplog.text


def test_a_half_downloaded_model_is_not_cached(monkeypatch, tmp_path):
    from totalreclaw import embedding

    monkeypatch.setattr(embedding, "_session", None)
    monkeypatch.setattr(
        "huggingface_hub.try_to_load_from_cache",
        lambda repo, name: None if name.endswith("onnx_data") else str(tmp_path / name),
    )
    assert embedding.model_files_cached() is False


def test_a_young_model_call_is_waited_for(env):
    """A slow first load is not a hanging model: the next forget gets its vector."""
    state, client, vault = env
    target = vault.add(SCUBA, embedding=False)
    release = threading.Event()
    threading.Timer(0.3, release.set).start()
    forget_op._embed_call = forget_op._Call(
        _run_daemon(release.wait, 10), time.monotonic(),
    )

    with _model(True):
        out = _forget(state, target)

    assert out["deleted"] is True, out
    assert _listed(client, target) == pytest.approx(fake_embedding(SCUBA), abs=1e-3)


def test_a_summary_rewrite_does_not_start_a_download(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.crystal(f"Planned a trip. {SCUBA}. Packed the bags.")

    with _model(False), patch(
        "totalreclaw.embedding.get_embedding", side_effect=AssertionError("would download"),
    ) as embed:
        out = _forget(state, target)

    assert out["complete"] is True, out
    assert not embed.called
    assert any("Packed the bags" in t for t in vault.active_texts())


def test_a_summary_rewrite_does_not_wait_for_a_hanging_model(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.crystal(f"Planned a trip. {SCUBA}. Packed the bags.")
    release = threading.Event()

    with _model(True), patch(
        "totalreclaw.embedding.get_embedding", new=lambda text: release.wait(10),
    ), patch("totalreclaw.forget_op._EMBED_TIMEOUT_S", 0.05):
        started = time.monotonic()
        out = _forget(state, target)
        took = time.monotonic() - started
    release.set()

    assert out["complete"] is True, out
    assert took < 5
