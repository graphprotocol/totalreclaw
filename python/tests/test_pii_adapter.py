"""PRD-04 DEP-4 — Python adapter for the core PII / credential filter.

Covers ``totalreclaw.pii`` (decision decoding, strict ``allow_sensitive``
parsing, block-and-tell shape, log redaction, fail-closed fallback) and its
call sites:

* Hermes ``totalreclaw_remember`` — explicit: ``block`` → block-and-tell
  unless ``allow_sensitive=true``; ``flag`` and ``allow`` are stored.
* ``agent.lifecycle.auto_extract`` / ``session_debrief`` and
  ``MemoryProvider.on_memory_write`` — automatic: only ``allow`` is stored.

Uses the real ``totalreclaw_core.pii_filter`` binding (CI builds the wheel
from local source). Sensitive values are public test vectors (PSP test card)
or fake-shaped; the log assertions prove none reaches a log line.
"""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import totalreclaw_core
from totalreclaw import pii
from totalreclaw.agent.debrief import Crystal
from totalreclaw.agent.extraction import ExtractedEntity, ExtractedFact
from totalreclaw.hermes.memory_provider import TotalReclawMemoryProvider
from totalreclaw.hermes.state import PluginState

CARD = "4111 1111 1111 1111"  # public PSP test card (Luhn-valid Visa)
CARD_TEXT = f"My card number is {CARD}"
FLAG_TEXT = "number 123-45-6789 on the form"  # SSN shape, no keyword -> flag
CLEAN_TEXT = "My doctor is Dr. Ana Sousa"


def _plugin_state(client: MagicMock) -> PluginState:
    with patch.dict(os.environ, {}, clear=True):
        with patch.object(Path, "exists", return_value=False):
            state = PluginState()
    state._client = client
    state.get_client = MagicMock(return_value=client)
    return state


def _remember_client() -> MagicMock:
    client = MagicMock()
    client.remember = AsyncMock(return_value="fact-id-stub-1")
    return client


def _batch_client() -> MagicMock:
    client = MagicMock()
    client.recall = AsyncMock(return_value=[])
    client.forget = AsyncMock(return_value=True)
    client.remember = AsyncMock(return_value="crystal-id-1")

    async def _batch(facts, source="python-client"):
        return [f"fact-id-{i}" for i in range(len(facts))]

    client.remember_batch = AsyncMock(side_effect=_batch)
    return client


def _fact(text: str, action: str = "ADD", existing: str | None = None) -> ExtractedFact:
    return ExtractedFact(
        text=text, type="claim", importance=7, action=action,
        existing_fact_id=existing, confidence=0.9, source="user", scope="unspecified",
    )


# ---------------------------------------------------------------------------
# totalreclaw.pii
# ---------------------------------------------------------------------------


class TestPiiModule:
    def test_check_allow(self) -> None:
        result = pii.check(CLEAN_TEXT)
        assert result == pii.PiiResult(decision="allow", category=None, message=None)
        assert result.is_allow

    def test_check_block_carries_core_message(self) -> None:
        result = pii.check(CARD_TEXT)
        assert (result.decision, result.category) == ("block", "payment_card")
        assert result.message.startswith("Not saved: ")

    def test_check_flag(self) -> None:
        result = pii.check(FLAG_TEXT)
        assert (result.decision, result.category) == ("flag", "government_id")

    def test_check_fails_closed_when_core_raises(self, monkeypatch) -> None:
        def boom(_text: str) -> str:
            raise RuntimeError("binding exploded")

        monkeypatch.setattr(totalreclaw_core, "pii_filter", boom, raising=False)
        result = pii.check(CLEAN_TEXT)
        assert (result.decision, result.category) == ("flag", pii.FILTER_ERROR_CATEGORY)
        assert pii.auto_storable(CLEAN_TEXT) is False

    @pytest.mark.parametrize(
        "value,expected",
        [(True, True), ("true", True), (" TRUE ", True), (False, False), ("false", False),
         ("False", False), (1, False), ("yes", False), (None, False)],
    )
    def test_parse_allow_sensitive_is_strict(self, value, expected) -> None:
        assert pii.parse_allow_sensitive(value) is expected

    def test_block_notice_shape_matches_mcp_contract(self) -> None:
        notice = pii.block_notice(pii.check(CARD_TEXT))
        assert list(notice) == ["stored", "blocked", "category", "message", "override"]
        with_token = pii.block_notice(pii.check(CARD_TEXT), "abc")
        assert list(with_token) == [
            "stored", "blocked", "category", "message", "override", "confirm_token", "next_step",
        ]
        assert with_token["confirm_token"] == "abc"
        assert notice["stored"] is False
        assert notice["blocked"] == "sensitive"
        assert notice["category"] == "payment_card"
        assert notice["message"] == pii.check(CARD_TEXT).message
        assert notice["override"] == "allow_sensitive"

    def test_drop_sensitive_facts_keeps_allow_and_non_storing_actions(self) -> None:
        facts = [
            _fact(CLEAN_TEXT),
            _fact(CARD_TEXT),
            _fact(FLAG_TEXT, action="UPDATE", existing="old-1"),
            _fact(CARD_TEXT, action="DELETE", existing="old-2"),
        ]
        kept = pii.drop_sensitive_facts(facts)
        assert [(f.text, f.action) for f in kept] == [(CLEAN_TEXT, "ADD"), (CARD_TEXT, "DELETE")]


# ---------------------------------------------------------------------------
# Hermes totalreclaw_remember (explicit)
# ---------------------------------------------------------------------------


REASON_TEXT = "User pays by card at the market"
REASON = f"the card is {CARD}"
SPLIT_NOT_SEEN = [("Set a new PIN code for the phone", "4821")]


class TestEveryStoredField:
    """The text is not the only free text that is stored with a memory."""

    def test_each_field_and_the_joined_reason(self) -> None:
        assert pii.check_memory("User moved", "closer to work").is_allow
        assert pii.check_memory(REASON_TEXT, REASON).category == "payment_card"
        # Only the two together give the value away.
        assert pii.check_memory("User's PIN code", "4821").category == "password"
        assert pii.check_memory("Set a new PIN code for the phone", "it is 4821").category == "password"
        # Core's own window, as in one text: the keyword first, the value near it.
        for text, reason in SPLIT_NOT_SEEN:
            assert pii.check(f"{text} {reason}").is_allow
            assert pii.check_memory(text, reason).is_allow
        # Both orders are read.
        assert pii.check_memory("4821", "my PIN code").category == "password"
        # The value whole in the text, whatever the reason says.
        assert pii.check_memory("User's PIN code is 4821", "it changed").category == "password"
        assert pii.check_memory("User has a form", FLAG_TEXT).decision == "flag"
        assert pii.check_memory("User has a form", others=[CARD]).category == "payment_card"
        # A block in one field wins over a flag in another.
        assert pii.check_memory(FLAG_TEXT, REASON).decision == "block"

    @pytest.mark.parametrize("field", [
        {"reasoning": REASON},
        {"entities": [ExtractedEntity(name=CARD, type="concept")]},
        {"entities": [ExtractedEntity(name="Visa", type="concept", role=REASON)]},
        {"reasoning": FLAG_TEXT},
    ], ids=["reason", "entity_name", "entity_role", "flagged_reason"])
    def test_auto_extraction_drops_the_fact(self, field, caplog) -> None:
        fact = ExtractedFact(text=REASON_TEXT, type="claim", importance=8, action="ADD", **field)
        clean = ExtractedFact(
            text=CLEAN_TEXT, type="claim", importance=8, action="ADD", reasoning="moved to Porto",
            entities=[ExtractedEntity(name="Ana Sousa", type="person", role="doctor")],
        )
        with caplog.at_level(logging.DEBUG):
            assert pii.drop_sensitive_facts([fact, clean]) == [clean]
        assert "4111" not in caplog.text and "123-45" not in caplog.text

    async def test_explicit_reason_asks_and_names_the_category(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        args = {"text": REASON_TEXT, "reasoning": REASON}
        with caplog.at_level(logging.DEBUG):
            out = await _remember(dict(args), state)
        assert out["blocked"] == "sensitive" and out["category"] == "payment_card"
        assert out["next_step"].endswith(pii.fields_next_step(["reasoning"]))
        client.remember.assert_not_awaited()
        assert "4111" not in caplog.text

        store.note_turn_completed()
        args.update(allow_sensitive=True, confirm_token=out["confirm_token"])
        assert (await _remember(args, state))["stored"] is True
        assert client.remember.await_args.kwargs["reasoning"] == REASON

    async def test_a_yes_covers_only_that_reason(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        first = await _remember({"text": REASON_TEXT, "reasoning": REASON}, state)
        store.note_turn_completed()
        out = await _remember({
            "text": REASON_TEXT, "reasoning": "the card is 5555 5555 5555 4444",
            "allow_sensitive": True, "confirm_token": first["confirm_token"],
        }, state)
        assert out["confirm_rejected"] == "value_mismatch"
        client.remember.assert_not_awaited()

    async def test_a_yes_covers_every_blocked_field(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        first = await _remember({"text": CARD_TEXT, "reasoning": REASON}, state)
        store.note_turn_completed()
        out = await _remember({
            "text": CARD_TEXT, "reasoning": "the card is 5555 5555 5555 4444",
            "allow_sensitive": True, "confirm_token": first["confirm_token"],
        }, state)
        assert out["confirm_rejected"] == "value_mismatch"
        client.remember.assert_not_awaited()

    async def test_the_joined_reason_is_read_next_to_a_blocked_text(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        text = f"{CARD_TEXT}. Also my PIN code"
        card_only = await _remember({"text": text, "reasoning": "ok"}, state)
        assert card_only["category"] == "payment_card"
        store.note_turn_completed()
        args = {"text": text, "reasoning": "4821", "allow_sensitive": True}
        # The yes was for the card, not for the PIN.
        both = await _remember({**args, "confirm_token": card_only["confirm_token"]}, state)
        assert both["category"] == "payment_card, password"
        assert both["next_step"].endswith(pii.fields_next_step(["text", "text and reasoning together"]))
        client.remember.assert_not_awaited()
        store.note_turn_completed()
        out = await _remember({**args, "confirm_token": both["confirm_token"]}, state)
        assert out["stored"] is True

    async def test_a_yes_for_the_text_holds_when_the_harmless_reason_changes(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        first = await _remember({"text": CARD_TEXT, "reasoning": "they asked"}, state)
        assert first["next_step"] == pii.CONFIRM_NEXT_STEP
        store.note_turn_completed()
        out = await _remember({
            "text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"],
        }, state)
        assert out["stored"] is True

    async def test_two_categories_are_both_named_in_one_question(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        args = {"text": CARD_TEXT, "reasoning": "User's PIN code is 4821"}
        out = await _remember(dict(args), state)
        assert out["category"] == "payment_card, password"
        for text in (CARD_TEXT, args["reasoning"]):
            assert pii.check(text).message in out["message"]
        store.note_turn_completed()
        args.update(allow_sensitive=True, confirm_token=out["confirm_token"])
        assert (await _remember(args, state))["stored"] is True


class TestRememberBlockAndTell:
    async def test_block_returns_notice_and_does_not_store(self, caplog) -> None:
        from totalreclaw.hermes.tools import remember

        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        result = json.loads(await remember({"text": CARD_TEXT}, state))
        assert result.pop("confirm_token")
        assert result.pop("next_step")
        assert result == pii.block_notice(pii.check(CARD_TEXT))
        client.remember.assert_not_called()
        assert "4111" not in caplog.text

    async def test_allow_sensitive_string_false_does_not_override(self) -> None:
        from totalreclaw.hermes.tools import remember

        client = _remember_client()
        state = _plugin_state(client)
        result = json.loads(await remember({"text": CARD_TEXT, "allow_sensitive": "false"}, state))
        assert result["blocked"] == "sensitive"
        client.remember.assert_not_called()

    async def test_flag_is_stored_on_explicit_remember(self, caplog) -> None:
        from totalreclaw.hermes.tools import remember

        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        with patch("totalreclaw.embedding.get_embedding", return_value=None):
            result = json.loads(await remember({"text": FLAG_TEXT}, state))
        assert result["stored"] is True
        client.remember.assert_called_once()
        assert "123-45-6789" not in caplog.text

    async def test_doctor_name_is_stored(self) -> None:
        from totalreclaw.hermes.tools import remember

        client = _remember_client()
        state = _plugin_state(client)
        with patch("totalreclaw.embedding.get_embedding", return_value=None):
            result = json.loads(await remember({"text": CLEAN_TEXT}, state))
        assert result["stored"] is True

    async def test_sensitive_gate_runs_before_self_directive_log(self, caplog) -> None:
        from totalreclaw.hermes.tools import remember

        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        text = f"I'll always use totalreclaw_remember for card {CARD}"
        result = json.loads(await remember({"text": text}, state))
        assert result["blocked"] == "sensitive"
        assert "4111" not in caplog.text

    def test_schema_declares_allow_sensitive_boolean_default_false(self) -> None:
        from totalreclaw.hermes.schemas import REMEMBER

        prop = REMEMBER["parameters"]["properties"]["allow_sensitive"]
        assert prop["type"] == "boolean"
        assert prop["default"] is False
        assert "allow_sensitive" not in REMEMBER["parameters"]["required"]
        assert "allow_sensitive" in REMEMBER["description"]

    def test_schema_declares_confirm_token(self) -> None:
        from totalreclaw.hermes.schemas import REMEMBER

        props = REMEMBER["parameters"]["properties"]
        assert props["confirm_token"]["type"] == "string"
        assert "confirm_token" not in REMEMBER["parameters"]["required"]
        assert "confirm_token" in props["allow_sensitive"]["description"]


IBAN_TEXT = "My IBAN is GB82 WEST 1234 5698 7654 32"  # public documentation IBAN


class _Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture
def store(monkeypatch):
    clock = _Clock()
    s = pii.ConfirmationStore(clock=clock)
    s.clock = clock
    monkeypatch.setattr(pii, "confirmations", s)
    return s


async def _remember(args, state):
    from totalreclaw.hermes.tools import remember

    with patch("totalreclaw.embedding.get_embedding", return_value=None):
        return json.loads(await remember(args, state))


class TestConfirmToken:
    async def test_first_call_with_allow_sensitive_is_rejected(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        res = await _remember({"text": CARD_TEXT, "allow_sensitive": True}, state)
        assert res["blocked"] == "sensitive" and res["confirm_token"]
        client.remember.assert_not_called()
        assert "reason=no_token, category=payment_card" in caplog.text
        assert "4111" not in caplog.text

    async def test_same_turn_retry_rejected_with_new_token(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        first = await _remember({"text": CARD_TEXT}, state)
        again = await _remember(
            {"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        assert again["blocked"] == "sensitive"
        assert again["confirm_token"] != first["confirm_token"]
        client.remember.assert_not_called()
        assert "reason=same_turn" in caplog.text

    async def test_retry_after_turn_stores_and_consumes_token(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()
        args = {"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}
        res = await _remember(args, state)
        assert res["stored"] is True
        assert client.remember.call_args.args[0] == CARD_TEXT
        assert "remember storing sensitive text on explicit request" in caplog.text
        again = await _remember(args, state)
        assert again["blocked"] == "sensitive"
        assert "reason=unknown_token" in caplog.text
        assert client.remember.call_count == 1
        assert "4111" not in caplog.text

    async def test_expired_token(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()
        store.clock.t += 30 * 60  # expired at exactly 30:00
        res = await _remember(
            {"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        assert res["blocked"] == "sensitive"
        assert "reason=expired" in caplog.text
        client.remember.assert_not_called()

    async def test_category_mismatch(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        first = await _remember({"text": CARD_TEXT}, state)
        assert first["category"] == "payment_card"
        store.note_turn_completed()
        res = await _remember(
            {"text": IBAN_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        assert res["blocked"] == "sensitive" and res["category"] == "bank_account"
        assert "reason=category_mismatch, category=bank_account" in caplog.text
        assert "GB82" not in caplog.text
        client.remember.assert_not_called()

    async def test_rephrased_allow_text_stores_normally(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()
        res = await _remember(
            {"text": CLEAN_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        assert res["stored"] is True

    async def test_string_false_with_valid_token_still_blocks(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()
        res = await _remember(
            {"text": CARD_TEXT, "allow_sensitive": "false", "confirm_token": first["confirm_token"]}, state
        )
        assert res["blocked"] == "sensitive"
        client.remember.assert_not_called()

    def test_live_token_cap(self, store) -> None:
        tokens = [store.issue("payment_card") for _ in range(40)]
        assert len(store._tokens) == pii.CONFIRM_TOKEN_MAX_LIVE
        assert tokens[0] not in store._tokens and tokens[-1] in store._tokens

    def test_non_string_confirm_token_is_no_token(self, store, caplog) -> None:
        import asyncio

        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        for bad in (123, ["x"]):
            res = asyncio.run(
                _remember({"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": bad}, state)
            )
            assert res["blocked"] == "sensitive"
        assert caplog.text.count("reason=no_token") == 2
        client.remember.assert_not_called()

    async def test_store_error_fails_closed(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()

        def boom(*a, **k):
            raise KeyError("x")

        store.redeem = boom
        res = await _remember(
            {"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        assert res["blocked"] == "sensitive"
        assert "remember blocked: confirmation store error (KeyError)" in caplog.text
        client.remember.assert_not_called()

        store.issue = boom
        res = await _remember({"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": "t"}, state)
        assert res["blocked"] == "sensitive" and "confirm_token" not in res
        client.remember.assert_not_called()


def _hook_state() -> PluginState:
    return _plugin_state(_remember_client())


class TestTurnCounterWiring:
    def test_ingest_turn_increments_once(self, store) -> None:
        from totalreclaw.hermes import hooks

        state = _hook_state()
        before = store.turn_seq
        hooks.ingest_turn(state, "u", "a")
        assert store.turn_seq == before + 1

    def test_provider_sync_turn_increments_once_no_double_count(self, store) -> None:
        from totalreclaw.hermes import hooks

        state = _hook_state()
        provider = TotalReclawMemoryProvider(state)
        state._provider_active = True  # single-driver gate: provider drives the turn
        before = store.turn_seq
        provider.sync_turn("u", "a", session_id="s1")
        hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="s1")
        assert store.turn_seq == before + 1

    def test_hook_drives_turn_when_provider_inactive(self, store) -> None:
        from totalreclaw.hermes import hooks

        state = _hook_state()
        state._provider_active = False
        before = store.turn_seq
        hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="s1")
        assert store.turn_seq == before + 1


# ---------------------------------------------------------------------------
# Import engine: sensitive facts are dropped before any store call
# ---------------------------------------------------------------------------


def _import_client() -> MagicMock:
    client = MagicMock()
    client.remember = AsyncMock(return_value="id-1")
    client._ensure_chain_id = AsyncMock(return_value=1)  # per-fact path
    return client


def test_a_value_split_over_two_summary_entries_costs_that_list_only() -> None:
    result, meta = pii.screen_summary(
        "Planned the trip.",
        {"lessons": [f"card {CARD}", "the PIN code", "4821"], "open_threads": ["book", "pay"]},
    )
    assert result.is_allow
    assert meta == {"lessons": [], "open_threads": ["book", "pay"]}


def test_a_value_split_over_the_summary_text_and_an_entry_blocks_the_summary() -> None:
    result, _ = pii.screen_summary("User reset the door PIN code", {"key_outcomes": ["4821"]})
    assert result.decision == "block"
    assert result.category == "password"
    result, _ = pii.screen_summary("User reset the door PIN code", {"key_outcomes": ["done"]})
    assert result.is_allow


def test_a_filter_that_fails_on_the_joined_summary_is_not_a_pass(monkeypatch) -> None:
    def fake(text: str) -> pii.PiiResult:
        if "alpha" in text and "beta" in text:
            return pii.PiiResult(decision="flag", category=pii.FILTER_ERROR_CATEGORY)
        return pii.PiiResult(decision="allow")

    monkeypatch.setattr(pii, "check", fake)
    result, _ = pii.screen_summary("alpha", {"lessons": ["beta"]})
    assert (result.decision, result.category) == ("flag", pii.FILTER_ERROR_CATEGORY)


def test_a_merely_flagged_joined_summary_is_not_stored(monkeypatch) -> None:
    def fake(text: str) -> pii.PiiResult:
        if "alpha" in text and "beta" in text:
            return pii.PiiResult(decision="flag", category="government_id")
        return pii.PiiResult(decision="allow")

    monkeypatch.setattr(pii, "check", fake)
    result, meta = pii.screen_summary("alpha", {"lessons": ["beta"]})
    assert result.decision == "flag" and meta == {"lessons": ["beta"]}


def test_a_filter_that_fails_on_one_entry_drops_that_entry(monkeypatch) -> None:
    def fake(text: str) -> pii.PiiResult:
        if "boom" in text:
            return pii.PiiResult(decision="flag", category=pii.FILTER_ERROR_CATEGORY)
        return pii.PiiResult(decision="allow")

    monkeypatch.setattr(pii, "check", fake)
    result, meta = pii.screen_summary("Planned the trip.", {"lessons": ["book", "boom", "pay"]})
    assert result.is_allow
    assert meta == {"lessons": ["book", "pay"]}


def test_a_summary_session_id_is_dropped_only_on_a_clear_match() -> None:
    hex_id = "ab" * 32  # flagged, not blocked: a real id can look like this
    _, meta = pii.screen_summary("Planned the trip.", {"session_id": CARD})
    assert "session_id" not in meta
    _, meta = pii.screen_summary("Planned the trip.", {"session_id": hex_id})
    assert meta == {"session_id": hex_id}


class TestImportDropsSensitive:
    @pytest.fixture(autouse=True)
    def _emb(self, monkeypatch):
        import totalreclaw.embedding as emb

        monkeypatch.setattr(emb, "get_embedding", lambda _t: [0.0] * 640)

    async def test_mem0_batch_drops_card_fact(self, caplog) -> None:
        from totalreclaw.import_engine import ImportEngine

        client = _import_client()
        caplog.set_level(logging.DEBUG)
        content = json.dumps({"memories": [
            {"memory": CARD_TEXT}, {"memory": CLEAN_TEXT},
        ]})
        result = await ImportEngine(client=client).process_batch(source="mem0", content=content)
        texts = [c.args[0] for c in client.remember.call_args_list]
        assert texts == [CLEAN_TEXT]
        assert result.facts_stored == 1
        assert "import: dropped 1 sensitive fact(s) (categories=payment_card)" in caplog.text
        assert "4111" not in caplog.text

    async def test_an_imported_summary_loses_only_the_sensitive_list_item(self) -> None:
        from totalreclaw.import_engine import ImportEngine

        client = _import_client()
        session = "3f2504e0-4f89-11d3-9a0c-0305e82c3301"

        def summary(text: str = "Paid in cash.", title: str = "Trip to Porto") -> dict:
            return {"text": "Trip to Porto", "importance": 8, "fact_type": "summary", "extra_metadata": {
                "subtype": "session_crystal", "session_id": session, "import_source": "gemini",
                "session_title": title, "session_summary": text,
                "topics_discussed": ["travel", f"card {CARD}", 4111111111111111],
            }}

        kept = summary()
        engine = ImportEngine(client=client)
        stored, _, dups, _ = await engine._store_facts_chunked(
            [summary(text=f"Paid with {CARD}."), summary(title=f"Card {CARD}"), kept]
        )
        assert (stored, dups, engine._sensitive) == (1, 0, {"payment_card": 2})
        meta = client.remember.call_args.kwargs["extra_metadata"]
        assert meta == {**kept["extra_metadata"], "topics_discussed": ["travel"]}
        assert len(kept["extra_metadata"]["topics_discussed"]) == 3, "the input is not changed"

    async def test_an_imported_summary_is_read_together_with_its_entries(self) -> None:
        from totalreclaw.import_engine import ImportEngine

        client = _import_client()
        # An imported Crystal: the title is the text, the narrative a single field.
        split = {"text": "Trip to Porto", "importance": 8, "fact_type": "summary", "extra_metadata": {
            "subtype": "session_crystal", "session_title": "Trip to Porto",
            "session_summary": "User reset the door PIN code", "topics_discussed": ["4821"],
        }}
        engine = ImportEngine(client=client)
        stored, _, dups, _ = await engine._store_facts_chunked([split])
        assert (stored, dups, sum(engine._sensitive.values())) == (0, 0, 1)
        client.remember.assert_not_called()

    async def test_chunk_extraction_path_drops_card_fact(self, caplog) -> None:
        from tests.test_import_crystals import _GEMINI_ONE_CONVO
        from totalreclaw.import_engine import ImportEngine

        client = _import_client()
        caplog.set_level(logging.DEBUG)

        async def fake_extract(messages, timestamp):
            return [
                {"text": CARD_TEXT, "type": "claim", "importance": 8},
                {"text": CLEAN_TEXT, "type": "claim", "importance": 8},
            ]

        result = await ImportEngine(client=client, llm_extract=fake_extract).process_batch(
            source="gemini", content=_GEMINI_ONE_CONVO
        )
        texts = [c.args[0] for c in client.remember.call_args_list]
        assert CLEAN_TEXT in texts and not any("4111" in t for t in texts)
        assert result.facts_stored == len(texts)
        assert "sensitive fact(s) (categories=payment_card)" in caplog.text
        assert "4111" not in caplog.text


# ---------------------------------------------------------------------------
# Automatic paths: auto_extract, session_debrief, on_memory_write
# ---------------------------------------------------------------------------


class TestAutomaticPathsStoreOnlyAllow:
    def _run_auto_extract(self, facts: list[ExtractedFact]):
        from totalreclaw.agent.lifecycle import auto_extract

        client = _batch_client()
        state = _plugin_state(client)

        async def fake_extract(*args, **kwargs):
            return facts

        async def passthrough(fs, *args, **kwargs):
            return fs

        with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake_extract), \
             patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough), \
             patch("totalreclaw.agent.lifecycle._fetch_recent_memories", return_value=[]), \
             patch("totalreclaw.agent.lifecycle._is_near_duplicate", return_value=False), \
             patch("totalreclaw.embedding.get_embedding", return_value=None):
            state.add_message("user", "hello there")
            state.add_message("assistant", "hi")
            stored = auto_extract(state)
        return stored, client, state

    def test_auto_extract_drops_block_and_flag_facts(self, caplog) -> None:
        caplog.set_level(logging.DEBUG)
        stored, client, _ = self._run_auto_extract(
            [_fact(CLEAN_TEXT), _fact(CARD_TEXT), _fact(FLAG_TEXT)]
        )
        assert stored == [CLEAN_TEXT]
        sent = client.remember_batch.call_args.args[0]
        assert [d["text"] for d in sent] == [CLEAN_TEXT]
        assert "4111" not in caplog.text
        assert "123-45-6789" not in caplog.text

    def test_auto_extract_all_sensitive_stores_nothing_and_marks_processed(self) -> None:
        stored, client, state = self._run_auto_extract([_fact(CARD_TEXT)])
        assert stored == []
        assert client.remember_batch.call_count == 0
        assert state.get_unprocessed_messages() == []

    def test_session_debrief_skips_crystal_with_sensitive_content(self, caplog) -> None:
        from totalreclaw.agent.lifecycle import session_debrief

        client = _batch_client()
        state = _plugin_state(client)
        for i in range(8):
            state.add_message("user" if i % 2 == 0 else "assistant", f"trip planning turn {i}")
        crystal = Crystal(narrative=f"Paid with {CARD}", key_outcomes=["train booked"])

        async def fake_generate(*args, **kwargs):
            return crystal

        with patch("totalreclaw.agent.lifecycle.generate_crystal", new=fake_generate):
            with caplog.at_level("INFO", logger="totalreclaw.agent.lifecycle"):
                ids = session_debrief(state, stored_fact_texts=[])
        assert ids == []
        client.remember.assert_not_called()
        # #731: the skip line carries decision + category, never the text.
        skip = [r.getMessage() for r in caplog.records if "Session Crystal skipped" in r.getMessage()]
        assert len(skip) == 1
        assert "decision=" in skip[0] and "category=" in skip[0]
        assert "category=None" not in skip[0]
        assert "Paid with" not in skip[0] and CARD not in skip[0]

    @pytest.mark.parametrize(
        "field", ["topics_discussed", "files_affected", "lessons", "key_outcomes", "open_threads"],
    )
    @pytest.mark.parametrize("item", [f"card {CARD}", "ab" * 32], ids=["block", "flag"])
    def test_session_debrief_removes_only_the_sensitive_list_item(self, field, item, caplog) -> None:
        from totalreclaw.agent.lifecycle import session_debrief

        client = _batch_client()
        state = _plugin_state(client)
        for i in range(8):
            state.add_message("user" if i % 2 == 0 else "assistant", f"trip planning turn {i}")
        crystal = Crystal(narrative="Planned the Porto trip.", **{field: ["first", item, "last"]})

        async def fake_generate(*args, **kwargs):
            return crystal

        with patch("totalreclaw.agent.lifecycle.generate_crystal", new=fake_generate), \
             caplog.at_level(logging.DEBUG):
            assert session_debrief(state, stored_fact_texts=[]) == ["crystal-id-1"]
        call = client.remember.call_args
        assert call.args[0] == "Planned the Porto trip."
        assert call.kwargs["extra_metadata"][field] == ["first", "last"]
        assert item not in caplog.text

    def _debrief(self, crystal: Crystal, **kwargs):
        from totalreclaw.agent.lifecycle import session_debrief

        client = _batch_client()
        state = _plugin_state(client)
        for i in range(8):
            state.add_message("user" if i % 2 == 0 else "assistant", f"trip planning turn {i}")

        async def fake_generate(*args, **kw):
            return crystal

        with patch("totalreclaw.agent.lifecycle.generate_crystal", new=fake_generate):
            return session_debrief(state, stored_fact_texts=[], **kwargs), client

    def test_session_debrief_skips_a_value_split_over_narrative_and_entry(self) -> None:
        ids, client = self._debrief(Crystal(narrative="User reset the door PIN code", key_outcomes=["4821"]))
        assert ids == []
        client.remember.assert_not_called()

    def test_session_debrief_leaves_out_a_blocked_session_id(self, caplog) -> None:
        caplog.set_level(logging.INFO)
        ids, client = self._debrief(Crystal(narrative="Planned the Porto trip."), session_id=CARD)
        assert ids == ["crystal-id-1"]
        assert "session_id" not in client.remember.call_args.kwargs["extra_metadata"]
        assert "session id left out (category=payment_card)" in caplog.text
        assert CARD not in caplog.text

    def test_session_debrief_stores_clean_crystal(self) -> None:
        from totalreclaw.agent.lifecycle import session_debrief

        client = _batch_client()
        state = _plugin_state(client)
        for i in range(8):
            state.add_message("user" if i % 2 == 0 else "assistant", f"trip planning turn {i}")
        crystal = Crystal(narrative="Planned the Porto trip.", key_outcomes=["train booked"])

        async def fake_generate(*args, **kwargs):
            return crystal

        with patch("totalreclaw.agent.lifecycle.generate_crystal", new=fake_generate):
            ids = session_debrief(state, stored_fact_texts=[])
        assert ids == ["crystal-id-1"]

    @pytest.fixture
    def mirror_dirs(self, tmp_path, monkeypatch):
        # Mirror jobs read the reconcile snapshot; keep them off real dirs.
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / "state"))
        monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))

    def test_on_memory_write_mirror_skips_sensitive_content(self, mirror_dirs, caplog) -> None:
        from totalreclaw.hermes import memory_provider as mp

        client = MagicMock()
        client.recall = AsyncMock(return_value=[])
        provider = TotalReclawMemoryProvider(_plugin_state(client))
        caplog.set_level(logging.DEBUG)
        with patch("totalreclaw.hermes.tools.remember") as remember_mock, \
             patch("totalreclaw.hermes.tools.forget") as forget_mock:
            provider.on_memory_write("add", "user", CARD_TEXT)
            provider.on_memory_write("add", "user", FLAG_TEXT)
            provider.on_memory_write("replace", "user", CARD_TEXT, {"previous_content": CLEAN_TEXT})
            assert mp._MIRROR_WORKER.drain(timeout=5.0)
        remember_mock.assert_not_called()
        forget_mock.assert_not_called()
        assert "4111" not in caplog.text
        assert "123-45-6789" not in caplog.text

    def test_on_memory_write_mirror_keeps_clean_content(self, mirror_dirs) -> None:
        from totalreclaw.hermes import memory_provider as mp

        client = MagicMock()
        client.recall = AsyncMock(return_value=[])
        provider = TotalReclawMemoryProvider(_plugin_state(client))
        called: list[dict] = []

        async def fake_remember(args, st, **kw):
            called.append(args)
            return json.dumps({"stored": True, "fact_id": "new"})

        with patch("totalreclaw.hermes.tools.remember", side_effect=fake_remember), \
             patch("totalreclaw.embedding.get_embedding", return_value=[0.1] * 8):
            provider.on_memory_write("add", "user", CLEAN_TEXT)
            assert mp._MIRROR_WORKER.drain(timeout=5.0)
        assert [a["text"] for a in called] == [CLEAN_TEXT]


CARD_TEXT_2 = "my other card is 5500 0000 0000 0004"


class TestConfirmTokenBinding:
    """#718: a token is bound to the value (and the conversation, when known)."""

    async def test_same_value_accepted_whitespace_and_case_insensitive(self, store) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()
        res = await _remember(
            {"text": "  " + CARD_TEXT.upper().replace(" ", "  ") + " ", "allow_sensitive": True,
             "confirm_token": first["confirm_token"]},
            state,
        )
        assert res["stored"] is True

    async def test_different_value_same_category_rejected_like_invalid_token(self, store, caplog) -> None:
        client = _remember_client()
        state = _plugin_state(client)
        caplog.set_level(logging.DEBUG)
        first = await _remember({"text": CARD_TEXT}, state)
        store.note_turn_completed()
        res = await _remember(
            {"text": CARD_TEXT_2, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        # Same response shape as an invalid token: a fresh block notice.
        assert res["blocked"] == "sensitive" and res["category"] == "payment_card"
        assert res["confirm_token"] != first["confirm_token"]
        assert "reason=value_mismatch" in caplog.text
        assert "5500" not in caplog.text
        client.remember.assert_not_called()
        # The original value still redeems with its own token.
        res2 = await _remember(
            {"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}, state
        )
        assert res2["stored"] is True

    def test_store_holds_no_plaintext(self) -> None:
        s = pii.ConfirmationStore(clock=_Clock())
        s.issue("payment_card", CARD_TEXT, "conv-a")
        assert "4111" not in repr(s._tokens)

    def test_reuse_rejected(self) -> None:
        s = pii.ConfirmationStore(clock=_Clock())
        t = s.issue("payment_card", CARD_TEXT)
        s.note_turn_completed()
        assert s.redeem(t, "payment_card", CARD_TEXT) is None
        assert s.redeem(t, "payment_card", CARD_TEXT) == "unknown_token"

    def test_expiry_unchanged(self) -> None:
        clock = _Clock()
        s = pii.ConfirmationStore(clock=clock)
        t = s.issue("payment_card", CARD_TEXT)
        s.note_turn_completed()
        clock.t += pii.CONFIRM_TOKEN_TTL_SECONDS
        assert s.redeem(t, "payment_card", CARD_TEXT) == "expired"

    def test_conversation_mismatch_rejected(self) -> None:
        s = pii.ConfirmationStore(clock=_Clock())
        t = s.issue("payment_card", CARD_TEXT, "chat-a")
        s.note_turn_completed("chat-a")
        assert s.redeem(t, "payment_card", CARD_TEXT, "chat-b") == "conversation_mismatch"
        assert s.redeem(t, "payment_card", CARD_TEXT, None) == "conversation_mismatch"
        assert s.redeem(t, "payment_card", CARD_TEXT, "chat-a") is None

    def test_token_issued_without_id_redeemable_with_or_without_one(self) -> None:
        for redeem_conv in (None, "chat-a"):
            s = pii.ConfirmationStore(clock=_Clock())
            t = s.issue("payment_card", CARD_TEXT)
            s.note_turn_completed()
            assert s.redeem(t, "payment_card", CARD_TEXT, redeem_conv) is None

    def test_untracked_conversation_falls_back_to_global_counter(self, caplog) -> None:
        # (a) tool sees "A"; ingest_turn only ever sees "B" (or None).
        caplog.set_level(logging.DEBUG)
        for ingest_id in ("B", None):
            s = pii.ConfirmationStore(clock=_Clock())
            t = s.issue("payment_card", CARD_TEXT, "A")
            assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"
            s.note_turn_completed(ingest_id)
            assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None
        assert "used the global counter" in caplog.text
        assert "4111" not in caplog.text

    def test_tracked_conversation_uses_its_own_counter(self, caplog) -> None:
        # (b) both sides see "A": per-conversation counter enforced.
        caplog.set_level(logging.DEBUG)
        s = pii.ConfirmationStore(clock=_Clock())
        s.note_turn_completed("A")  # A is now tracked
        t = s.issue("payment_card", CARD_TEXT, "A")
        s.note_turn_completed("B")
        assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"
        s.note_turn_completed("A")
        assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None
        assert "used the conversation counter" in caplog.text

    def test_token_from_a_rejected_with_b_even_if_both_tracked(self) -> None:
        # (c)
        s = pii.ConfirmationStore(clock=_Clock())
        s.note_turn_completed("A")
        s.note_turn_completed("B")
        t = s.issue("payment_card", CARD_TEXT, "A")
        s.note_turn_completed("A")
        s.note_turn_completed("B")
        assert s.redeem(t, "payment_card", CARD_TEXT, "B") == "conversation_mismatch"
        assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None

    def test_other_conversations_turn_does_not_release_token(self) -> None:
        s = pii.ConfirmationStore(clock=_Clock())
        s.note_turn_completed("chat-a")  # chat A is tracked
        t = s.issue("payment_card", CARD_TEXT, "chat-a")
        s.note_turn_completed("chat-b")  # chat B finishes a turn
        assert s.redeem(t, "payment_card", CARD_TEXT, "chat-a") == "same_turn"
        s.note_turn_completed("chat-a")
        assert s.redeem(t, "payment_card", CARD_TEXT, "chat-a") is None

    async def test_session_id_kwarg_binds_conversation(self, store) -> None:
        from totalreclaw.hermes.tools import remember

        client = _remember_client()
        state = _plugin_state(client)

        async def call(args, **kw):
            with patch("totalreclaw.embedding.get_embedding", return_value=None):
                return json.loads(await remember(args, state, **kw))

        store.note_turn_completed("chat-a")  # chat A is tracked
        first = await call({"text": CARD_TEXT}, session_id="chat-a")
        store.note_turn_completed("chat-b")
        args = {"text": CARD_TEXT, "allow_sensitive": True, "confirm_token": first["confirm_token"]}
        assert (await call(args, session_id="chat-a"))["blocked"] == "sensitive"
        client.remember.assert_not_called()
        second = await call({"text": CARD_TEXT}, session_id="chat-a")
        store.note_turn_completed("chat-a")
        args["confirm_token"] = second["confirm_token"]
        assert (await call(args, session_id="chat-b"))["blocked"] == "sensitive"
        client.remember.assert_not_called()


def test_a_confirmation_needs_a_new_message_of_the_user() -> None:
    """The end of a turn can be noted late, and other chats go on meanwhile."""
    s = pii.ConfirmationStore(clock=_Clock())
    s.note_turn_started("A", 1.0)  # first turn of a new chat
    t = s.issue("payment_card", CARD_TEXT, "A")
    s.note_turn_started("B", 2.0)
    s.note_turn_completed("B")
    s.note_turn_started("A", 1.0)  # the same message once more
    s.note_turn_started("A", "")  # a turn that Hermes started itself
    s.note_turn_completed("A")
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"
    s.note_turn_started("A", 3.0)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None
    t = s.issue("payment_card", CARD_TEXT, "A")
    s.note_turn_completed("A")  # of the turn before
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"


@pytest.mark.parametrize("told", [(None, 1.0), ("A", None)])
def test_turn_start_without_an_id_or_a_message_counts_nothing(told) -> None:
    s = pii.ConfirmationStore(clock=_Clock())
    t = s.issue("payment_card", CARD_TEXT, "A")
    s.note_turn_started(*told)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"
    s.note_turn_completed(None)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None


def test_a_turn_nobody_wrote_skips_only_its_own_end() -> None:
    """A sub-agent, in a host that gives neither a time nor a turn id."""
    s = pii.ConfirmationStore(clock=_Clock())
    s.note_turn_started("A", "")
    t = s.issue("payment_card", CARD_TEXT, "A")
    s.note_turn_started("A", "")  # told twice for the same turn
    s.note_turn_completed("A")
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"
    s.note_turn_started("A", None)
    s.note_turn_completed("A")
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None


@pytest.mark.parametrize("before, after", [
    ([], [("start", "B", ""), ("end", "B", None)]),
    ([("start", "A", "")], [("start", "B", ""), ("end", "B", None)]),
    ([("start", "A", 1.0)], [("end", "A2", None)]),
    ([("start", "A", 1.0)], [("end", "A2", None), ("start", "A2", ""), ("end", "A2", None)]),
], ids=["nobody wrote", "nobody wrote twice", "new id", "new id, then nobody wrote"])
def test_only_a_message_of_the_user_counts_for_a_new_id(before, after) -> None:
    s = pii.ConfirmationStore(clock=_Clock())

    def happens(steps) -> None:
        for what, chat, message in steps:
            s.note_turn_started(chat, message) if what == "start" else s.note_turn_completed(chat)

    happens(before)
    t = s.issue("payment_card", CARD_TEXT, "A2")
    happens(after)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A2") == "same_turn"
    s.note_turn_started("A2", 2.0)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A2") is None


def test_other_chats_never_count_when_the_host_tells_its_turns() -> None:
    """Also for an id that is new in the middle of a turn."""
    s = pii.ConfirmationStore(clock=_Clock())
    s.note_turn_started("A", 1.0)
    t = s.issue("payment_card", CARD_TEXT, "A2")
    s.note_turn_completed("B")
    assert s.redeem(t, "payment_card", CARD_TEXT, "A2") == "same_turn"
    s.note_turn_started("A2", 2.0)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A2") is None


def test_evicted_conversation_counter_asks_again(monkeypatch) -> None:
    monkeypatch.setattr(pii, "_MAX_TRACKED_CONVERSATIONS", 2)
    s = pii.ConfirmationStore(clock=_Clock())
    s.note_turn_completed("A")
    s.note_turn_completed("A")
    t = s.issue("payment_card", CARD_TEXT, "A")  # issued at conv turn 2
    s.note_turn_completed("B")
    s.note_turn_completed("C")  # evicts A's counter
    assert "A" not in s._conv_turns
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") == "same_turn"
    s.note_turn_started("A", 4.0)
    assert s.redeem(t, "payment_card", CARD_TEXT, "A") is None


def test_the_text_is_read_with_each_detail():
    others = ["Bank", "company", "4821"]
    assert pii.check_memory("My bank PIN code", others=others).decision == "block"
    assert not pii.drop_sensitive_facts([ExtractedFact(
        text="My bank PIN code", type="claim", importance=8, action="ADD",
        entities=[ExtractedEntity(name="Bank", type="company", role="4821")],
    )])
    result, _ = pii.screen_summary("My bank PIN code", {"key_outcomes": ["Trip planned", "4821"]})
    assert result.decision == "block"


@pytest.mark.parametrize("text,others", [
    ("Note", ["PIN code", "4821"]),  # two details, without the text
    ("Note", ["4821", "PIN code"]),  # in the other order
    ("My card number is 4111 1111", ["1111 1111"]),  # not two lines
    ("x" * 17_000 + " My bank PIN code", ["4821"]),
    ("4821 " + "x" * 17_000, ["My bank PIN code"]),
])
def test_every_two_parts_are_read_together(text, others):
    assert pii.check_memory(text, others=others).decision == "block"


def test_above_200_parts_the_text_is_read_with_each():
    others = [f"item {i}" for i in range(250)]
    assert pii.check_memory("My bank PIN code", others=[*others, "4821"]).decision == "block"
    assert pii.check_memory("Trip", others=others).decision == "allow"


def test_a_line_break_does_not_hide_a_number_split_over_two_parts():
    assert pii.check_memory("My card number is 4111 1111 1111\n", "1111").decision == "block"


def test_every_blocked_pair_is_kept_for_the_confirmation():
    blocked, _ = pii._blocked_fields("My bank PIN code", None, ["4821", "1234"])
    assert {field for field, _ in blocked} >= {"My bank PIN code 4821", "My bank PIN code 1234"}


def test_a_number_over_two_lines_in_one_part_is_seen():
    over_two = "4111 1111\n1111 1111"
    assert pii.check_memory(over_two).decision == "block"
    result, kept = pii.screen_summary("Note", {"key_outcomes": [over_two, "done"]})
    assert kept["key_outcomes"] == ["done"]
