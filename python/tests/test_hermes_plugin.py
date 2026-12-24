"""Tests for TotalReclaw Hermes plugin."""
import json
import os
import time
import pytest
from unittest.mock import MagicMock, AsyncMock, patch
from pathlib import Path

from totalreclaw.hermes.state import (
    PluginState, BILLING_CACHE_TTL,
    DEFAULT_EXTRACTION_INTERVAL, DEFAULT_MAX_FACTS, DEFAULT_MIN_IMPORTANCE,
    DEFAULT_RECALL_TOP_K,
)
from totalreclaw.hermes import schemas


def _make_state(**env_overrides):
    """Helper to create a PluginState with clean env and no credentials file."""
    with patch.dict(os.environ, env_overrides, clear=True):
        with patch.object(Path, "exists", return_value=False):
            return PluginState()


class TestPluginState:
    def test_initial_state(self):
        state = _make_state()
        assert not state.is_configured()
        assert state.turn_count == 0

    def test_configure(self):
        mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
        state = _make_state()
        with patch.object(Path, "write_text"), patch.object(Path, "chmod"), \
             patch.object(Path, "mkdir", return_value=None):
            state.configure(mnemonic)
        assert state.is_configured()
        assert state.get_client() is not None

    def test_turn_tracking(self):
        state = _make_state()
        state.increment_turn()
        state.increment_turn()
        assert state.turn_count == 2
        state.reset_turn_counter()
        assert state.turn_count == 0

    def test_message_buffer(self):
        state = _make_state()
        state.add_message("user", "hello")
        state.add_message("assistant", "hi")
        assert len(state.get_unprocessed_messages()) == 2
        assert state.has_unprocessed_messages()
        state.mark_messages_processed()
        assert not state.has_unprocessed_messages()
        assert len(state.get_unprocessed_messages()) == 0

    def test_clear_messages(self):
        state = _make_state()
        state.add_message("user", "test")
        state.clear_messages()
        assert len(state.get_unprocessed_messages()) == 0

    def test_billing_cache(self):
        state = _make_state()
        assert state.get_cached_billing() is None
        state.set_billing_cache({"tier": "free", "free_writes_used": 10, "free_writes_limit": 500})
        cached = state.get_cached_billing()
        assert cached["tier"] == "free"

    def test_billing_cache_ttl_is_2_hours(self):
        """Billing cache TTL should be 7200 seconds (2 hours)."""
        assert BILLING_CACHE_TTL == 7200

    def test_extraction_config_defaults(self):
        state = _make_state()
        assert state.get_extraction_interval() == DEFAULT_EXTRACTION_INTERVAL
        assert state.get_max_facts_per_extraction() == DEFAULT_MAX_FACTS
        assert state.get_min_importance() == DEFAULT_MIN_IMPORTANCE
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K

    # --- recall_top_k config ---

    def test_recall_top_k_default_is_16(self):
        """Default recall top_k is 16 with no env var or billing override."""
        state = _make_state()
        assert state.get_recall_top_k() == 16
        assert DEFAULT_RECALL_TOP_K == 16

    def test_recall_top_k_billing_cache_override(self):
        """Billing cache recall_top_k overrides default."""
        state = _make_state()
        state.update_from_billing({"features": {"recall_top_k": 32}})
        assert state.get_recall_top_k() == 32

    def test_recall_top_k_env_override(self):
        """TOTALRECLAW_RECALL_TOP_K env var overrides default."""
        state = _make_state(TOTALRECLAW_RECALL_TOP_K="24")
        assert state.get_recall_top_k() == 24

    def test_recall_top_k_env_beats_billing_cache(self):
        """Env var recall_top_k is not overridden by billing cache (env wins)."""
        state = _make_state(TOTALRECLAW_RECALL_TOP_K="24")
        state.update_from_billing({"features": {"recall_top_k": 40}})
        assert state.get_recall_top_k() == 24  # env wins

    def test_recall_top_k_billing_beats_default(self):
        """Billing cache recall_top_k overrides DEFAULT_RECALL_TOP_K when no env set."""
        state = _make_state()
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K
        state.update_from_billing({"features": {"recall_top_k": 40}})
        assert state.get_recall_top_k() == 40  # billing wins over default

    def test_recall_top_k_invalid_env_keeps_default(self):
        """Invalid TOTALRECLAW_RECALL_TOP_K env value keeps default."""
        state = _make_state(TOTALRECLAW_RECALL_TOP_K="not_a_number")
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K

    def test_recall_top_k_zero_env_keeps_default(self):
        """Zero value for TOTALRECLAW_RECALL_TOP_K is rejected (must be >0)."""
        state = _make_state(TOTALRECLAW_RECALL_TOP_K="0")
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K

    def test_recall_top_k_invalid_billing_keeps_current(self):
        """Invalid recall_top_k in billing features is silently ignored."""
        state = _make_state()
        state.update_from_billing({"features": {"recall_top_k": "bad"}})
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K

    def test_recall_top_k_zero_billing_keeps_current(self):
        """Zero recall_top_k in billing features is ignored (must be >0)."""
        state = _make_state()
        state.update_from_billing({"features": {"recall_top_k": 0}})
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K

    def test_recall_top_k_no_billing_features_keeps_default(self):
        """update_from_billing with no features leaves recall_top_k at default."""
        state = _make_state()
        state.update_from_billing({})
        assert state.get_recall_top_k() == DEFAULT_RECALL_TOP_K

    # --- max_facts_per_extraction config (#364 self-host env parity) ---

    def test_max_facts_default_is_15(self):
        """Default max_facts is 15 with no env var or billing override."""
        state = _make_state()
        assert state.get_max_facts_per_extraction() == 15

    def test_max_facts_env_override(self):
        """TOTALRECLAW_MAX_FACTS_PER_EXTRACTION env var overrides default."""
        state = _make_state(TOTALRECLAW_MAX_FACTS_PER_EXTRACTION="25")
        assert state.get_max_facts_per_extraction() == 25

    def test_max_facts_billing_override(self):
        """Billing cache max_facts overrides default when no env set."""
        state = _make_state()
        state.update_from_billing({"features": {"max_facts_per_extraction": 30}})
        assert state.get_max_facts_per_extraction() == 30

    def test_max_facts_env_beats_billing(self):
        """Env var max_facts is not overridden by billing cache (env wins)."""
        state = _make_state(TOTALRECLAW_MAX_FACTS_PER_EXTRACTION="25")
        state.update_from_billing({"features": {"max_facts_per_extraction": 30}})
        assert state.get_max_facts_per_extraction() == 25

    def test_max_facts_invalid_env_keeps_default(self):
        """Invalid TOTALRECLAW_MAX_FACTS_PER_EXTRACTION keeps default."""
        state = _make_state(TOTALRECLAW_MAX_FACTS_PER_EXTRACTION="nope")
        assert state.get_max_facts_per_extraction() == 15

    # --- max_candidate_pool config (#364 — wire dead billing field) ---

    def test_candidate_pool_default_is_250(self):
        """Default candidate pool is 250 with no env var or billing override."""
        state = _make_state()
        assert state.get_max_candidate_pool() == 250

    def test_candidate_pool_billing_override(self):
        """A billing pool below the cap overrides the default."""
        state = _make_state()
        state.update_from_billing({"features": {"max_candidate_pool": 100}})
        assert state.get_max_candidate_pool() == 100

    def test_candidate_pool_billing_capped(self):
        """A billing pool above MAX_SERVER_CANDIDATE_POOL is capped (#696)."""
        state = _make_state()
        state.update_from_billing({"features": {"max_candidate_pool": 2000}})
        assert state.get_max_candidate_pool() == 250

    def test_candidate_pool_env_not_capped(self):
        """The env override can exceed the server cap."""
        state = _make_state()
        state.update_from_billing({"features": {"max_candidate_pool": 2000}})
        with patch.dict(os.environ, {"CANDIDATE_POOL_MAX_FREE": "1000"}):
            assert state.get_max_candidate_pool() == 1000

    def test_candidate_pool_env_free_override(self):
        """CANDIDATE_POOL_MAX_FREE applies when tier is free/unknown.

        The pool env is read at call time (tier-aware, matching the Rust
        crate), so the override is patched around the getter call.
        """
        state = _make_state()
        with patch.dict(os.environ, {"CANDIDATE_POOL_MAX_FREE": "500"}):
            assert state.get_max_candidate_pool() == 500

    def test_candidate_pool_env_pro_tier_aware(self):
        """CANDIDATE_POOL_MAX_PRO applies when billing tier is pro."""
        state = _make_state()
        state.set_billing_cache({"tier": "pro"})
        with patch.dict(os.environ, {"CANDIDATE_POOL_MAX_PRO": "1200"}):
            assert state.get_max_candidate_pool() == 1200

    def test_candidate_pool_env_beats_billing(self):
        """Tier-aware env override wins over billing-advertised pool."""
        state = _make_state()
        state.update_from_billing({"features": {"max_candidate_pool": 800}})
        with patch.dict(os.environ, {"CANDIDATE_POOL_MAX_FREE": "500"}):
            assert state.get_max_candidate_pool() == 500

    def test_update_from_billing_sets_server_config(self):
        """Server-driven extraction config from billing features dict."""
        state = _make_state()
        billing = {
            "features": {
                "extraction_interval": 5,
                "max_facts_per_extraction": 20,
            }
        }
        state.update_from_billing(billing)
        assert state.get_extraction_interval() == 5
        assert state.get_max_facts_per_extraction() == 20

    def test_update_from_billing_no_features(self):
        """update_from_billing with no features dict keeps defaults."""
        state = _make_state()
        state.update_from_billing({})
        assert state.get_extraction_interval() == DEFAULT_EXTRACTION_INTERVAL
        assert state.get_max_facts_per_extraction() == DEFAULT_MAX_FACTS

    def test_update_from_billing_partial_features(self):
        """Partial features only updates present keys."""
        state = _make_state()
        state.update_from_billing({"features": {"extraction_interval": 7}})
        assert state.get_extraction_interval() == 7
        assert state.get_max_facts_per_extraction() == DEFAULT_MAX_FACTS

    def test_update_from_billing_invalid_types(self):
        """Invalid types in features are ignored gracefully."""
        state = _make_state()
        state.update_from_billing({"features": {"extraction_interval": "not_a_number"}})
        assert state.get_extraction_interval() == DEFAULT_EXTRACTION_INTERVAL

    def test_env_var_overrides_extraction_interval(self):
        """TOTALRECLAW_EXTRACT_INTERVAL env var overrides default and server config."""
        state = _make_state(TOTALRECLAW_EXTRACT_INTERVAL="10")
        assert state.get_extraction_interval() == 10

        # Server config should NOT override env var
        state.update_from_billing({"features": {"extraction_interval": 5}})
        assert state.get_extraction_interval() == 10

    def test_env_var_overrides_min_importance(self):
        """TOTALRECLAW_MIN_IMPORTANCE env var overrides default."""
        state = _make_state(TOTALRECLAW_MIN_IMPORTANCE="8")
        assert state.get_min_importance() == 8

    def test_env_var_invalid_value_keeps_default(self):
        """Invalid env var values are ignored, defaults kept."""
        state = _make_state(TOTALRECLAW_EXTRACT_INTERVAL="abc", TOTALRECLAW_MIN_IMPORTANCE="xyz")
        assert state.get_extraction_interval() == DEFAULT_EXTRACTION_INTERVAL
        assert state.get_min_importance() == DEFAULT_MIN_IMPORTANCE

    def test_env_var_does_not_block_max_facts_from_server(self):
        """TOTALRECLAW_EXTRACT_INTERVAL env var only blocks interval, not max_facts."""
        state = _make_state(TOTALRECLAW_EXTRACT_INTERVAL="10")
        state.update_from_billing({"features": {"max_facts_per_extraction": 25}})
        assert state.get_extraction_interval() == 10  # env wins
        assert state.get_max_facts_per_extraction() == 25  # server applied

    def test_quota_warning_lifecycle(self):
        """Quota warning set/get/clear lifecycle."""
        state = _make_state()
        assert state.get_quota_warning() is None

        state.set_quota_warning("80% used")
        assert state.get_quota_warning() == "80% used"

        state.clear_quota_warning()
        assert state.get_quota_warning() is None


class TestSchemas:
    def test_remember_schema(self):
        assert schemas.REMEMBER["name"] == "totalreclaw_remember"
        assert "text" in schemas.REMEMBER["parameters"]["properties"]
        assert "text" in schemas.REMEMBER["parameters"]["required"]

    def test_recall_schema(self):
        assert schemas.RECALL["name"] == "totalreclaw_recall"
        assert "query" in schemas.RECALL["parameters"]["properties"]

    def test_forget_schema(self):
        assert schemas.FORGET["name"] == "totalreclaw_forget"
        assert "fact_id" in schemas.FORGET["parameters"]["required"]

    def test_export_schema(self):
        assert schemas.EXPORT["name"] == "totalreclaw_export"

    def test_status_schema(self):
        assert schemas.STATUS["name"] == "totalreclaw_status"

    def test_setup_schema(self):
        # 2.3.1rc4 — ``totalreclaw_setup`` schema is retained in schemas.py
        # for backward-compat with older code, but is NO LONGER registered
        # as an agent tool (see ``TestRegister.test_register`` below). The
        # schema itself still validates because internal callers may
        # reference the shape; the security invariant is enforced at
        # registration time.
        assert schemas.SETUP["name"] == "totalreclaw_setup"
        assert "recovery_phrase" in schemas.SETUP["parameters"]["properties"]
        assert "required" not in schemas.SETUP["parameters"]

    def test_pair_schema(self):
        """2.3.1rc4 — totalreclaw_pair is the canonical agent-tool surface
        for setup. Returns {url, pin, expires_at} — no phrase material."""
        from totalreclaw.hermes import pair_tool

        assert pair_tool.PAIR_SCHEMA["name"] == "totalreclaw_pair"
        props = pair_tool.PAIR_SCHEMA["parameters"]["properties"]
        assert "mode" in props
        # No phrase-shaped params — crucial for the phrase-safety contract.
        for forbidden in ("recovery_phrase", "phrase", "mnemonic"):
            assert forbidden not in props


class TestTools:
    @pytest.mark.asyncio
    async def test_remember_not_configured(self):
        from totalreclaw.hermes.tools import remember
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                state = PluginState()
        result = json.loads(await remember({"text": "test"}, state))
        assert "error" in result

    @pytest.mark.asyncio
    async def test_remember_no_text(self):
        from totalreclaw.hermes.tools import remember
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                state = PluginState()
        result = json.loads(await remember({"text": ""}, state))
        assert "error" in result

    @pytest.mark.asyncio
    async def test_recall_not_configured(self):
        from totalreclaw.hermes.tools import recall
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                state = PluginState()
        result = json.loads(await recall({"query": "test"}, state))
        assert "error" in result

    def test_setup_no_phrase_generates_one(self):
        from totalreclaw.hermes.tools import setup
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                state = PluginState()
        with patch.object(Path, "write_text"), patch.object(Path, "chmod"), \
             patch.object(Path, "mkdir", return_value=None):
            result = json.loads(setup({"recovery_phrase": ""}, state))
        assert result["configured"] is True
        assert result["generated"] is True
        assert len(result["recovery_phrase"].split()) == 12
        assert result["eoa_address"].startswith("0x")
        assert result["wallet_address"] != result["eoa_address"].lower()

    def test_setup_success(self):
        from totalreclaw.hermes.tools import setup
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                state = PluginState()
        mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
        with patch.object(Path, "write_text"), patch.object(Path, "chmod"), \
             patch.object(Path, "mkdir", return_value=None):
            result = json.loads(setup({"recovery_phrase": mnemonic}, state))
        assert result["configured"] is True
        assert result["eoa_address"].startswith("0x")
        # The Smart Account of the public "abandon ... about" test phrase.
        assert result["wallet_address"] == client_account(mnemonic)


def client_account(phrase: str) -> str:
    from totalreclaw.client import _get_eoa_address, smart_account_of_owner

    return smart_account_of_owner(_get_eoa_address(phrase))


class TestHooks:
    def test_on_session_start_not_configured(self):
        from totalreclaw.hermes.hooks import on_session_start
        state = _make_state()
        # Should not raise
        on_session_start(state, session_id="test")

    def test_on_session_start_updates_billing_config(self):
        """on_session_start should call update_from_billing with cached billing."""
        from totalreclaw.hermes.hooks import on_session_start
        state = _make_state()
        state._client = MagicMock()  # Pretend configured
        billing = {
            "free_writes_used": 10,
            "free_writes_limit": 500,
            "features": {"extraction_interval": 5, "max_facts_per_extraction": 20},
        }
        state.set_billing_cache(billing)
        on_session_start(state, session_id="test")
        assert state.get_extraction_interval() == 5
        assert state.get_max_facts_per_extraction() == 20

    def test_on_session_start_sets_quota_warning_above_80_pct(self):
        """on_session_start sets quota warning when usage > 80%."""
        from totalreclaw.hermes.hooks import on_session_start
        state = _make_state()
        state._client = MagicMock()
        billing = {"free_writes_used": 450, "free_writes_limit": 500, "features": {}}
        state.set_billing_cache(billing)
        on_session_start(state, session_id="test")
        warning = state.get_quota_warning()
        assert warning is not None
        assert "450/500" in warning
        assert "90%" in warning

    def test_on_session_start_no_quota_warning_below_80_pct(self):
        """on_session_start does NOT set quota warning when usage <= 80%."""
        from totalreclaw.hermes.hooks import on_session_start
        state = _make_state()
        state._client = MagicMock()
        # conftest pins TOTALRECLAW_SERVER_URL to staging, which queues the
        # staging banner on the same channel; that banner has its own tests
        # (test_env_binding_and_rc_banner.py). Mark it shown to isolate quota.
        state._totalreclaw_staging_banner_shown = True
        billing = {"free_writes_used": 200, "free_writes_limit": 500, "features": {}}
        state.set_billing_cache(billing)
        on_session_start(state, session_id="test")
        assert state.get_quota_warning() is None

    def test_pre_llm_call_not_configured(self):
        """2.3.7rc3 contract change: when the plugin is not configured,
        pre_llm_call now SURFACES the setup nudge on first turn
        regardless of message content (was: returned None unless the
        message looked like a memory intent). The nudge must contain
        the rc3 contract markers: ``totalreclaw_pair`` tool name +
        ``create a new account`` / ``restore an existing one`` decision
        copy. See ``TestRc3SetupNudgeFirstTurn`` in
        ``test_v2_02_hermes_fixes.py`` for the rationale (abandoned-
        mid-setup path after a /restart wipes chat history).

        Note: ``_maybe_reconfigure_from_disk`` runs at the head of
        ``pre_llm_call`` and re-stats ``credentials.json``, so dev
        machines with a real ``~/.totalreclaw/credentials.json``
        would silently flip the state to configured during the call
        (test passed pre-rc3 by luck — returning None matched). Mock
        ``Path.exists`` through the call so the test is deterministic.
        """
        from totalreclaw.hermes.hooks import pre_llm_call
        state = _make_state()
        with patch.object(Path, "exists", return_value=False):
            result = pre_llm_call(state, is_first_turn=True, user_message="hello")
        assert result is not None, (
            "rc3 expected the setup nudge on first turn of an "
            "unconfigured session. Got None."
        )
        ctx = result.get("context", "").lower()
        assert "totalreclaw_pair" in ctx
        assert "create a new account" in ctx
        assert "restore" in ctx

        # rc3 latch contract — second call within the same session must
        # NOT re-fire the nudge.
        with patch.object(Path, "exists", return_value=False):
            result2 = pre_llm_call(state, is_first_turn=False, user_message="more")
        if result2 is not None:
            ctx2 = result2.get("context", "").lower()
            assert "totalreclaw_pair" not in ctx2
            assert "create a new account" not in ctx2

    def test_pre_llm_call_injects_quota_warning(self):
        """pre_llm_call should inject and clear quota warning."""
        from totalreclaw.hermes.hooks import pre_llm_call
        state = _make_state()
        state._client = MagicMock()
        state.set_quota_warning("TotalReclaw: 450/500 memories used")

        result = pre_llm_call(state, is_first_turn=False, user_message="")
        assert result is not None
        assert "450/500" in result["context"]

        # Warning should be cleared after injection
        assert state.get_quota_warning() is None

        # Second call should not inject warning
        result2 = pre_llm_call(state, is_first_turn=False, user_message="")
        assert result2 is None

    def test_pre_llm_call_auto_recall_top_k_default(self):
        """Auto-recall should use DEFAULT_RECALL_TOP_K (16) when no override."""
        from totalreclaw.hermes.hooks import pre_llm_call
        from totalreclaw.hermes.state import DEFAULT_RECALL_TOP_K

        state = _make_state()
        mock_client = MagicMock()
        mock_result = MagicMock()
        mock_result.text = "User prefers dark mode"

        async def mock_recall(query, top_k=DEFAULT_RECALL_TOP_K, max_candidates=250, include_embeddings=True, query_embedding=None):
            assert top_k == DEFAULT_RECALL_TOP_K, f"Expected top_k={DEFAULT_RECALL_TOP_K}, got top_k={top_k}"
            return [mock_result]

        mock_client.recall = mock_recall
        state._client = mock_client

        result = pre_llm_call(state, is_first_turn=True, user_message="hello")
        assert result is not None
        assert "dark mode" in result["context"]

    def test_pre_llm_call_quota_warning_and_memories_combined(self):
        """pre_llm_call combines quota warning and memories when both present."""
        from totalreclaw.hermes.hooks import pre_llm_call

        state = _make_state()
        mock_client = MagicMock()
        mock_result = MagicMock()
        mock_result.text = "User likes Python"

        async def mock_recall(query, top_k=16, max_candidates=250, include_embeddings=True, query_embedding=None):
            return [mock_result]

        mock_client.recall = mock_recall
        state._client = mock_client
        state.set_quota_warning("Quota warning text")

        result = pre_llm_call(state, is_first_turn=True, user_message="hello")
        assert result is not None
        assert "Quota warning text" in result["context"]
        assert "Python" in result["context"]

    def test_post_llm_call_increments_turn(self):
        from totalreclaw.hermes.hooks import post_llm_call
        state = _make_state()
        post_llm_call(state, user_message="hi", assistant_response="hello")
        assert state.turn_count == 1

    def test_on_session_end_not_configured(self):
        from totalreclaw.hermes.hooks import on_session_end
        state = _make_state()
        # Should not raise
        on_session_end(state, session_id="test", completed=True, interrupted=False)

    def test_heuristic_extract(self):
        from totalreclaw.hermes.extractor import extract_facts_heuristic
        messages = [
            {"role": "user", "content": "I prefer dark mode for all my editors"},
            {"role": "assistant", "content": "Got it, dark mode preference noted"},
            {"role": "user", "content": "My name is Pedro and I work at TotalReclaw"},
        ]
        facts = extract_facts_heuristic(messages, 15)
        assert len(facts) >= 2
        assert any("dark mode" in f.text.lower() for f in facts)


_has_cosine = hasattr(__import__("totalreclaw_core"), "cosine_similarity")


@pytest.mark.skipif(not _has_cosine, reason="totalreclaw_core missing cosine_similarity")
class TestStoreTimeDedup:
    """Tests for cosine-based near-duplicate detection at store time."""

    def test_is_near_duplicate_above_threshold(self):
        from totalreclaw.hermes.hooks import _is_near_duplicate
        # Identical vectors -> cosine sim = 1.0, well above 0.85
        embedding = [1.0, 0.0, 0.0]
        existing = [{"id": "1", "text": "test", "embedding": [1.0, 0.0, 0.0]}]
        assert _is_near_duplicate(embedding, existing) is True

    def test_is_near_duplicate_below_threshold(self):
        from totalreclaw.hermes.hooks import _is_near_duplicate
        # Orthogonal vectors -> cosine sim = 0.0
        embedding = [1.0, 0.0, 0.0]
        existing = [{"id": "1", "text": "test", "embedding": [0.0, 1.0, 0.0]}]
        assert _is_near_duplicate(embedding, existing) is False

    def test_is_near_duplicate_empty_embedding(self):
        from totalreclaw.hermes.hooks import _is_near_duplicate
        existing = [{"id": "1", "text": "test", "embedding": [1.0, 0.0]}]
        assert _is_near_duplicate([], existing) is False
        assert _is_near_duplicate(None, existing) is False

    def test_is_near_duplicate_no_existing_embeddings(self):
        from totalreclaw.hermes.hooks import _is_near_duplicate
        embedding = [1.0, 0.0, 0.0]
        # Existing memory has no embedding
        existing = [{"id": "1", "text": "test", "embedding": None}]
        assert _is_near_duplicate(embedding, existing) is False

    def test_is_near_duplicate_empty_existing_list(self):
        from totalreclaw.hermes.hooks import _is_near_duplicate
        embedding = [1.0, 0.0, 0.0]
        assert _is_near_duplicate(embedding, []) is False

    def test_is_near_duplicate_custom_threshold(self):
        from totalreclaw.hermes.hooks import _is_near_duplicate
        # Vectors at ~45 degree angle -> cosine sim ~ 0.707
        import math
        embedding = [1.0, 0.0]
        existing = [{"id": "1", "text": "test", "embedding": [1.0, 1.0]}]
        # Should be duplicate at 0.7 threshold
        assert _is_near_duplicate(embedding, existing, threshold=0.7) is True
        # Should NOT be duplicate at 0.8 threshold
        assert _is_near_duplicate(embedding, existing, threshold=0.8) is False

    def test_dedup_skips_add_but_allows_update(self):
        """Near-duplicate detection skips ADD but allows UPDATE actions."""
        from totalreclaw.hermes.hooks import _extract_and_store, _is_near_duplicate
        from totalreclaw.hermes.extractor import ExtractedFact

        state = _make_state()
        mock_client = MagicMock()
        state._client = mock_client

        # Setup: existing memories with embeddings
        mock_recall_result = MagicMock()
        mock_recall_result.id = "existing-1"
        mock_recall_result.text = "User prefers dark mode"
        mock_recall_result.embedding = [1.0, 0.0, 0.0]

        async def mock_recall(query, top_k=50, **kwargs):
            return [mock_recall_result]

        async def mock_forget(fact_id):
            return True

        mock_client.recall = mock_recall
        mock_client.forget = mock_forget

        # PRD-04 DEP-5: the pin guard reads the UPDATE target's pin state.
        async def mock_get_fact_pin_status(fact_id):
            return False

        mock_client.get_fact_pin_status = mock_get_fact_pin_status

        state.add_message("user", "I like dark mode")
        state.add_message("assistant", "OK")

        add_fact = ExtractedFact(
            text="User prefers dark mode", type="preference",
            importance=8, action="ADD"
        )
        update_fact = ExtractedFact(
            text="User prefers dark mode for all apps", type="preference",
            importance=9, action="UPDATE", existing_fact_id="existing-1"
        )

        # As of v2.2.1 auto_extract uses remember_batch instead of remember.
        batch_calls = []

        async def tracking_remember_batch(facts, source="python-client"):
            batch_calls.append((facts, source))
            return ["new-id"] * len(facts)

        mock_client.remember_batch = tracking_remember_batch

        with patch("totalreclaw.agent.lifecycle.extract_facts_llm") as mock_llm, \
             patch("totalreclaw.agent.lifecycle.heuristic_fallback_facts"), \
             patch("totalreclaw.embedding.get_embedding", return_value=[1.0, 0.0, 0.0]):

            async def llm_extract(messages, mode, existing_memories, llm_config=None, **kwargs):
                return [add_fact, update_fact]

            mock_llm.side_effect = llm_extract

            _extract_and_store(state, mode="turn")

            # ADD should be skipped (near-duplicate of existing [1,0,0])
            # UPDATE should go through (bypasses dedup)
            # So we expect exactly 1 batch call with 1 fact dict (the UPDATE)
            assert len(batch_calls) == 1, (
                f"expected 1 remember_batch call, got {len(batch_calls)}"
            )
            facts_in_batch, source = batch_calls[0]
            assert len(facts_in_batch) == 1, (
                f"expected 1 fact in batch (UPDATE only), got {len(facts_in_batch)}"
            )
            assert source == "hermes-auto"


class TestRegister:
    def test_register(self):
        from totalreclaw.hermes import register
        ctx = MagicMock()
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                register(ctx)
        # v2.1.0 — 10 base tools (+ upgrade + debrief).
        # 2.3.1rc3 — +1 RC-gated `totalreclaw_report_qa_bug` when the
        # installed version is a pre-release.
        # 2.3.1rc4 — `totalreclaw_setup` REMOVED (phrase-safety), replaced
        # by `totalreclaw_pair`. Count stays the same (10 stable, 11 RC)
        # because it's a 1-for-1 swap.
        # 2.3.1rc6 — `totalreclaw_pin` + `totalreclaw_unpin` wired into
        # ``register()`` to match plugin.yaml. Count → 12 stable, 13 RC.
        # 2.3.1rc23 — `totalreclaw_retype` + `totalreclaw_set_scope` added
        # for Hermes Python parity with plugin retype-setscope.ts (issue
        # #150). Count → 14 stable, 15 RC. Cross-link: plugin.yaml +
        # test_hermes_plugin_manifest_parity.py + this test must agree.
        # imp-1 — `totalreclaw_import_status` + `totalreclaw_import_abort`
        # added (background import Phase 1). Count → 16 stable, 17 RC.
        # internal#412 — `totalreclaw_top_up` registered (schema + handler
        # shipped in 2.4.5rc10 but never wired into register(), so the
        # agent could not invoke it). Count → 17 stable, 18 RC.
        # 2.5.3rc4 — `totalreclaw_set_extraction_model` (user picks the
        # extraction model in chat). Count → 18 stable, 19 RC.
        from totalreclaw import __version__
        from totalreclaw.hermes.qa_bug_report import is_rc_build
        expected_tools = 19 if is_rc_build(__version__) else 18
        assert ctx.register_tool.call_count == expected_tools, (
            f"expected {expected_tools} tools for version {__version__!r}, "
            f"got {ctx.register_tool.call_count}"
        )
        assert ctx.register_hook.call_count == 8
        hook_names = [call.args[0] for call in ctx.register_hook.call_args_list]
        assert "on_session_finalize" in hook_names  # issue #101
        assert "on_session_reset" in hook_names  # issue #101
        assert {"pre_tool_call", "post_tool_call"} <= set(hook_names)  # notes written in a group

        # Check tool names — every memory tool plus the new pair tool.
        tool_names = [call.kwargs["name"] for call in ctx.register_tool.call_args_list]
        assert "totalreclaw_remember" in tool_names
        assert "totalreclaw_recall" in tool_names
        assert "totalreclaw_forget" in tool_names
        assert "totalreclaw_export" in tool_names
        assert "totalreclaw_status" in tool_names
        # 2.3.1rc4 — the canonical setup surface is now pair, not setup.
        assert "totalreclaw_pair" in tool_names
        # 2.3.1rc6 — pin/unpin now wired (closes manifest↔register drift).
        assert "totalreclaw_pin" in tool_names
        assert "totalreclaw_unpin" in tool_names
        assert "totalreclaw_import_from" in tool_names
        assert "totalreclaw_import_batch" in tool_names
        assert "totalreclaw_upgrade" in tool_names
        # internal#412 — top_up must be in the LIVE manifest (rc10 shipped
        # the handler without registering it; no steering can invoke an
        # unregistered tool).
        assert "totalreclaw_top_up" in tool_names
        assert "totalreclaw_debrief" in tool_names

        # Check hook names
        hook_names = [call.args[0] for call in ctx.register_hook.call_args_list]
        assert "on_session_start" in hook_names
        assert "pre_llm_call" in hook_names
        assert "post_llm_call" in hook_names
        assert "on_session_end" in hook_names

    def test_register_phrase_safety_no_onboard_or_setup_tool(self):
        """2.3.1rc4 phrase-safety contract: NEITHER `totalreclaw_setup`
        nor any `totalreclaw_onboard*` variant may be registered as an
        agent tool. Governed by
        ``~/.claude/projects/-Users-pdiogo-Documents-code-totalreclaw-
        internal/memory/project_phrase_safety_rule.md`` — recovery phrases
        MUST NEVER cross the LLM context in any form. `totalreclaw_pair`
        is the single approved agent-facilitated setup path (browser-side
        crypto keeps the phrase out of the LLM round-trip)."""
        from totalreclaw.hermes import register
        ctx = MagicMock()
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                register(ctx)
        tool_names = [call.kwargs["name"] for call in ctx.register_tool.call_args_list]

        forbidden = [
            "totalreclaw_setup",
            "totalreclaw_onboard",
            "totalreclaw_onboarding_start",
            "totalreclaw_onboard_generate",
            "totalreclaw_restore",
            "totalreclaw_restore_phrase",
        ]
        for f in forbidden:
            assert f not in tool_names, (
                f"Phrase-safety violation: agent tool {f!r} is registered. "
                f"Recovery phrases MUST NEVER cross the LLM context. "
                f"Use totalreclaw_pair instead."
            )
        # And the approved replacement MUST be present.
        assert "totalreclaw_pair" in tool_names


class TestUpdateNoticeHook:
    """Integration of _maybe_queue_update_notice into the session-start
    billing-cache flow. Isolates the disk sentinel to a temp dir."""

    @pytest.fixture(autouse=True)
    def _isolate(self, tmp_path, monkeypatch):
        from totalreclaw import update_notice as un

        monkeypatch.setattr(un, "_STATE_DIR", tmp_path / ".totalreclaw")
        monkeypatch.delenv("TOTALRECLAW_DISABLE_UPDATE_NOTICE", raising=False)

    def _billing(self, latest=None, used=0, limit=250, tier="free"):
        feats = {"recall_top_k": 16}
        if latest is not None:
            feats["latest_stable_python"] = latest
        return {
            "tier": tier,
            "free_writes_used": used,
            "free_writes_limit": limit,
            "features": feats,
        }

    def test_queues_notice_when_newer(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setattr("totalreclaw.__version__", "2.4.4", raising=False)

        state = _make_state()
        hooks._maybe_queue_update_notice(state, self._billing(latest="2.4.5"))
        warn = state.get_quota_warning()
        assert warn is not None
        assert "2.4.5 is available" in warn
        assert "2.4.4" in warn

    def test_no_notice_when_equal(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setattr("totalreclaw.__version__", "2.4.5", raising=False)
        state = _make_state()
        hooks._maybe_queue_update_notice(state, self._billing(latest="2.4.5"))
        assert state.get_quota_warning() is None

    def test_no_notice_when_field_absent(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setattr("totalreclaw.__version__", "2.4.4", raising=False)
        state = _make_state()
        hooks._maybe_queue_update_notice(state, self._billing(latest=None))
        assert state.get_quota_warning() is None

    def test_kill_switch_suppresses(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setenv("TOTALRECLAW_DISABLE_UPDATE_NOTICE", "1")
        monkeypatch.setattr("totalreclaw.__version__", "2.4.4", raising=False)
        state = _make_state()
        hooks._maybe_queue_update_notice(state, self._billing(latest="2.4.5"))
        assert state.get_quota_warning() is None

    def test_fires_once_within_window(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setattr("totalreclaw.__version__", "2.4.4", raising=False)

        state1 = _make_state()
        hooks._maybe_queue_update_notice(state1, self._billing(latest="2.4.5"))
        assert state1.get_quota_warning() is not None

        # A second (fresh) session within 24h must NOT re-notify — the disk
        # sentinel was burned by the first call.
        state2 = _make_state()
        hooks._maybe_queue_update_notice(state2, self._billing(latest="2.4.5"))
        assert state2.get_quota_warning() is None

    def test_rc_user_notified_when_final_ships(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setattr("totalreclaw.__version__", "2.4.5rc11", raising=False)
        state = _make_state()
        hooks._maybe_queue_update_notice(state, self._billing(latest="2.4.5"))
        assert state.get_quota_warning() is not None

    def test_newer_rc_user_not_notified(self, monkeypatch):
        from totalreclaw.hermes import hooks

        monkeypatch.setattr("totalreclaw.__version__", "2.4.6rc1", raising=False)
        state = _make_state()
        hooks._maybe_queue_update_notice(state, self._billing(latest="2.4.5"))
        assert state.get_quota_warning() is None
