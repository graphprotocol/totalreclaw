"""After the user's yes, one ``totalreclaw_remember`` with ``replaces`` finishes
the change of a pinned memory, also when automatic extraction has already
stored the new statement in other words. The new memory carries the pin."""
from __future__ import annotations

import json
import sys
import time
from unittest.mock import AsyncMock

import pytest
import totalreclaw_core as core

from totalreclaw.agent import llm_client as L
from totalreclaw.hermes import tools
from totalreclaw.pii import note_turn_completed
from totalreclaw.write_gate import ledger_for

from .test_llm_hermes_own_client import cfg, hermes, home, stand_in  # noqa: F401
from .test_replace_keeps_old_887_886 import NEW_LINE, OLD_ID, stack  # noqa: F401
from .test_same_fact_judge_p1 import ReplClient, _env, _plugin_state, _remember, fake_embedding  # noqa: F401

PINNED = "User drinks green tea"
NOTE = "User is vegetarian"
NEW = "The user follows a vegetarian diet"  # a near duplicate of NOTE


class Client(ReplClient):
    async def remember(self, text, embedding=None, **kw):
        fid = await super().remember(text, embedding=embedding, **kw)
        self.facts[fid]["pinned"] = kw.get("pinned", False)
        return fid


@pytest.fixture
def vault():
    client = Client()
    old = client.seed(PINNED, pinned=True)
    return client, _plugin_state(client), old


def _ask_and_agree(state, old, text=NEW, **args):
    first = _remember(state, text, replaces=old, **args)
    assert first["confirmation_required"] == "pinned_replace"
    note_turn_completed()
    return first["confirm_token"]


def _active(client):
    return {f["text"]: f["pinned"] for f in client.facts.values()}


@pytest.mark.parametrize("force", [False, True])
def test_one_call_after_the_yes_replaces_the_pinned_memory(vault, force):
    client, state, old = vault
    token = _ask_and_agree(state, old)
    client.seed(NOTE)  # automatic extraction, before the user's answer
    out = _remember(state, NEW, replaces=old, confirm_token=token, force=force)
    assert out["stored"] is True and out["replaced_fact_id"] == old
    assert out["pinned"] is True
    # The note can be another fact (0.85 does not tell): it stays.
    assert _active(client) == {NOTE: False, NEW: True}


def test_the_ledger_knows_the_pin_at_once(vault):
    client, state, old = vault
    token = _ask_and_agree(state, old)
    out = _remember(state, NEW, replaces=old, confirm_token=token)
    own = {c["id"]: c["pinned"] for c in ledger_for(client).candidates()}
    assert own[out["fact_id"]] is True


@pytest.mark.parametrize("case", ["no_token", "other_text", "other_fact", "same_turn", "used"])
def test_without_a_yes_for_exactly_this_change_nothing_moves(vault, case):
    client, state, old = vault
    client.seed(NOTE)
    other = client.seed("User drinks black tea", pinned=True)
    args = {"replaces": old}
    if case == "same_turn":
        args["confirm_token"] = _remember(state, NEW, replaces=old)["confirm_token"]
    elif case != "no_token":
        args["confirm_token"] = _ask_and_agree(
            state, other if case == "other_fact" else old,
            text="User moved to Porto" if case == "other_text" else NEW,
        )
    if case == "used":
        assert _remember(state, NEW, **args)["stored"] is True
        args["replaces"] = other
    before = _active(client)
    out = _remember(state, NEW, **args)
    assert out["confirmation_required"] == "pinned_replace"
    assert _active(client) == before


def test_another_pinned_memory_that_is_close_still_asks(vault):
    """Also when an unpinned one is closer to the new text."""
    client, state, old = vault
    token = _ask_and_agree(state, old)
    client.seed(NOTE)
    near = client.seed("User eats no meat", pinned=True)
    vec = fake_embedding(NEW)
    vec[-1] += 0.3 * sum(x * x for x in vec) ** 0.5
    client.facts[near]["embedding"] = vec
    out = _remember(state, NEW, replaces=old, confirm_token=token)
    assert out["confirmation_required"] == "pinned_remember" and out["fact_id"] == near
    assert client.writes == [] and client.forgotten == []
    note_turn_completed()
    out = _remember(state, NEW, replaces=old, confirm_token=out["confirm_token"])
    assert out["stored"] is True and client.forgotten == [old]


def test_a_memory_without_a_pin_gets_none_and_keeps_its_check():
    client = Client()
    old = client.seed(PINNED)
    note = client.seed(NOTE)
    state = _plugin_state(client)
    out = _remember(state, NEW, replaces=old)
    assert out["possible_duplicate"] is True and client.writes == []
    client.facts.pop(note)
    out = _remember(state, NEW, replaces=old)
    assert out["stored"] is True and "pinned" not in out
    assert _active(client) == {NEW: False}


@pytest.mark.asyncio
async def test_the_stored_blob_holds_the_pin(stack):  # noqa: F811
    w, client, state = stack
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": True})
    first = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    note_turn_completed()
    out = json.loads(await tools.remember(
        {"text": NEW_LINE, "replaces": OLD_ID, "confirm_token": first["confirm_token"]}, state))
    assert out["stored"] is True and out["pinned"] is True
    blob = next(b for i, b, _ in ledger_for(client).blobs() if i == out["fact_id"])
    assert core.is_pinned_claim(blob)


# -- a stored key that Hermes has put aside -----------------------------------


@pytest.mark.parametrize("provider", ["zai", "nous", "custom"])
@pytest.mark.parametrize("status,said", [("exhausted", "used up"), ("dead", "no longer valid")])
def test_the_status_says_that_hermes_put_the_key_aside(home, monkeypatch, provider, status, said):  # noqa: F811
    row = {"access_token": "k-stored", "priority": 0, "last_status": status,
           "last_status_at": time.time()}
    config = cfg(provider)
    if provider == "nous":
        stand_in(monkeypatch)
        sys.modules["agent.auxiliary_client"].resolve_provider_client = (
            lambda provider, model=None, async_mode=False, explicit_base_url=None: (None, None)
        )
    if provider == "custom":
        config["model"]["base_url"] = "https://llm.example/v1"
    pool = "custom:custom" if provider == "custom" else provider
    hermes(home, monkeypatch, config, auth={"credential_pool": {pool: [row]}})
    assert L.detect_llm_config() is None
    reason = L.llm_unavailable_reason()
    assert "Hermes has marked" in reason and said in reason and provider in reason
    assert "no API key" not in reason and "k-stored" not in reason
    assert ". " not in reason  # one sentence


def test_without_any_key_the_status_still_says_so(home, monkeypatch):  # noqa: F811
    hermes(home, monkeypatch, cfg("zai"))
    assert L.llm_unavailable_reason().startswith("no API key for provider zai")
