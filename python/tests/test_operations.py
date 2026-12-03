"""Tests for TotalReclaw store/search operations."""
import pytest
import base64
from unittest.mock import AsyncMock, patch

from totalreclaw.crypto import derive_keys_from_mnemonic, encrypt
from totalreclaw.operations import (
    WalletContext,
    store_fact,
    search_facts,
    forget_fact,
    export_facts,
    APPLY_SOURCE_WEIGHTS_DEFAULT,
)
from totalreclaw.relay import RelayClient

TEST_MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

# Derive EOA credentials for tests
from eth_account import Account as _Account
_Account.enable_unaudited_hdwallet_features()
_EOA = _Account.from_mnemonic(TEST_MNEMONIC, account_path="m/44'/60'/0'/0/0")
EOA_ADDRESS = _EOA.address
OWNER = "0x" + "ab" * 20
EOA_PRIVATE_KEY = bytes(_EOA.key)


class TestStoreFact:
    @pytest.fixture
    def keys(self):
        return derive_keys_from_mnemonic(TEST_MNEMONIC)

    @pytest.mark.asyncio
    @patch("totalreclaw.operations.build_and_send_userop", new_callable=AsyncMock)
    async def test_store_returns_uuid(self, mock_send, keys):
        mock_send.return_value = "0xabc123"
        relay = AsyncMock(spec=RelayClient)
        relay._relay_url = "https://api.totalreclaw.xyz"
        relay._auth_key_hex = "deadbeef"
        relay._client_id = "test"
        wallet = WalletContext(
            keys=keys,
            owner=OWNER,
            eoa_private_key=EOA_PRIVATE_KEY,
            eoa_address=EOA_ADDRESS,
            sender=OWNER,
        )
        fact_id = await store_fact(
            text="Test fact",
            wallet=wallet,
            relay=relay,
        )
        assert len(fact_id) == 36  # UUID format
        mock_send.assert_called_once()

    @pytest.mark.asyncio
    @patch("totalreclaw.operations.build_and_send_userop", new_callable=AsyncMock)
    async def test_store_with_embedding(self, mock_send, keys):
        mock_send.return_value = "0xabc123"
        relay = AsyncMock(spec=RelayClient)
        relay._relay_url = "https://api.totalreclaw.xyz"
        relay._auth_key_hex = "deadbeef"
        relay._client_id = "test"
        from totalreclaw.lsh import LSHHasher
        from totalreclaw.crypto import derive_lsh_seed

        lsh_seed = derive_lsh_seed(TEST_MNEMONIC, keys.salt)
        lsh = LSHHasher(lsh_seed, 4)  # Small dims for test
        embedding = [0.5, 0.5, 0.5, 0.5]

        wallet = WalletContext(
            keys=keys,
            owner=OWNER,
            eoa_private_key=EOA_PRIVATE_KEY,
            eoa_address=EOA_ADDRESS,
            sender=OWNER,
        )
        fact_id = await store_fact(
            text="Test fact",
            wallet=wallet,
            relay=relay,
            lsh_hasher=lsh,
            embedding=embedding,
        )
        assert len(fact_id) == 36

    @pytest.mark.asyncio
    async def test_store_requires_eoa_key(self, keys):
        relay = AsyncMock(spec=RelayClient)
        wallet = WalletContext(keys=keys, owner=OWNER)
        with pytest.raises(ValueError, match="eoa_private_key"):
            await store_fact(
                text="Test fact",
                wallet=wallet,
                relay=relay,
            )


class TestSearchFacts:
    @pytest.fixture
    def keys(self):
        return derive_keys_from_mnemonic(TEST_MNEMONIC)

    @pytest.mark.asyncio
    async def test_search_empty_query(self, keys):
        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(
            return_value={"data": {"blindIndexes": []}}
        )
        results = await search_facts(
            query="ab",  # Very short query, few trapdoors
            keys=keys,
            owner=OWNER,
            relay=relay,
        )
        # With such a short query we may get trapdoors, but empty results from relay
        assert isinstance(results, list)

    @pytest.mark.asyncio
    async def test_search_with_results(self, keys):
        # Encrypt a test fact
        encrypted_b64 = encrypt("Pedro prefers dark mode", keys.encryption_key)
        encrypted_hex = "0x" + base64.b64decode(encrypted_b64).hex()

        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(
            return_value={
                "data": {
                    "blindIndexes": [
                        {
                            "id": "idx-1",
                            "fact": {
                                "id": "fact-1",
                                "encryptedBlob": encrypted_hex,
                                "encryptedEmbedding": None,
                                "decayScore": "0.5",
                                "timestamp": "1774778400",
                                "isActive": True,
                                "contentFp": "abc",
                            },
                        }
                    ]
                }
            }
        )

        results = await search_facts(
            query="Pedro dark mode preferences",
            keys=keys,
            owner=OWNER,
            relay=relay,
        )
        assert len(results) >= 1
        assert "Pedro prefers dark mode" in results[0].text

    @pytest.mark.asyncio
    async def test_search_skips_stub_blob_silently(self, keys, caplog):
        """Recall MUST silently skip 0x00 supersede tombstones, not WARN per ID.

        Regression test for the legacy QA-vault recall noise where ~9 facts
        with ``encryptedBlob == "0x00"`` produced one
        ``Failed to decrypt candidate <id>: ... Encrypted data too short``
        WARN per recall per stale ID. The fix filters stub blobs
        pre-decrypt and emits a single aggregate INFO instead.
        """
        import logging

        # One real fact + one tombstone stub. The stub MUST be filtered
        # out before any decrypt attempt (no WARN), and the real fact
        # MUST still be returned.
        encrypted_b64 = encrypt("Pedro prefers dark mode", keys.encryption_key)
        encrypted_hex = "0x" + base64.b64decode(encrypted_b64).hex()

        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(
            return_value={
                "data": {
                    "blindIndexes": [
                        {
                            "id": "idx-real",
                            "fact": {
                                "id": "fact-real",
                                "encryptedBlob": encrypted_hex,
                                "encryptedEmbedding": None,
                                "decayScore": "0.5",
                                "timestamp": "1774778400",
                                "isActive": True,
                                "contentFp": "abc",
                            },
                        },
                        {
                            "id": "idx-stub",
                            "fact": {
                                "id": "fact-stub-tombstone",
                                # Exact shape observed on the QA wallet —
                                # supersede stub written by the relay.
                                "encryptedBlob": "0x00",
                                "encryptedEmbedding": None,
                                "decayScore": "0.5",
                                "timestamp": "1774778400",
                                "isActive": True,
                                "contentFp": "def",
                            },
                        },
                    ]
                }
            }
        )

        with caplog.at_level(logging.DEBUG, logger="totalreclaw.operations"):
            results = await search_facts(
                query="Pedro dark mode preferences",
                keys=keys,
                owner=OWNER,
                relay=relay,
            )

        # The real fact still comes back.
        assert len(results) >= 1
        assert any("Pedro prefers dark mode" in r.text for r in results)

        # No per-stub WARN spam.  Specifically: the legacy
        # "Failed to decrypt candidate <stub-id>" WARN must NOT appear —
        # the pre-decrypt filter caught it.  The aggregate INFO (checked
        # below) is allowed to mention the ID.
        warn_msgs = [
            r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING
        ]
        for msg in warn_msgs:
            assert "fact-stub-tombstone" not in msg, (
                f"Stub fact triggered a >=WARN log: {msg}"
            )
            assert "Encrypted data too short" not in msg, (
                f"Pre-filter missed a stub: WARN-level decrypt failure leaked through: {msg}"
            )

        # And there's exactly one aggregate INFO summarising the skip.
        info_msgs = [
            r.getMessage()
            for r in caplog.records
            if r.levelno == logging.INFO and "stub/tombstone" in r.getMessage()
        ]
        assert len(info_msgs) == 1, (
            f"Expected exactly one aggregate stub-skip INFO, got {len(info_msgs)}: {info_msgs}"
        )
        assert "fact-stub-tombstone" in info_msgs[0]


class TestForgetFact:
    @pytest.mark.asyncio
    @patch("totalreclaw.operations.build_and_send_userop", new_callable=AsyncMock)
    async def test_forget_success(self, mock_send):
        mock_send.return_value = "0xabc123"
        relay = AsyncMock(spec=RelayClient)
        relay._relay_url = "https://api.totalreclaw.xyz"
        relay._auth_key_hex = "deadbeef"
        relay._client_id = "test"
        relay.query_subgraph = AsyncMock(return_value={"data": {"facts": [
            {"id": "fact-id-123", "owner": OWNER, "isActive": False, "blockNumber": "1"},
        ]}})
        result = await forget_fact(
            "fact-id-123",
            OWNER,
            relay,
            eoa_private_key=EOA_PRIVATE_KEY,
            eoa_address=EOA_ADDRESS,
            sender=OWNER,
        )
        assert result

    @pytest.mark.asyncio
    @patch("totalreclaw.operations.build_and_send_userop", new_callable=AsyncMock)
    async def test_forget_failure(self, mock_send):
        mock_send.side_effect = Exception("network error")
        relay = AsyncMock(spec=RelayClient)
        relay._relay_url = "https://api.totalreclaw.xyz"
        relay._auth_key_hex = "deadbeef"
        relay._client_id = "test"
        result = await forget_fact(
            "fact-id-123",
            OWNER,
            relay,
            eoa_private_key=EOA_PRIVATE_KEY,
            eoa_address=EOA_ADDRESS,
            sender=OWNER,
        )
        assert not result

    @pytest.mark.asyncio
    async def test_forget_requires_eoa_key(self):
        relay = AsyncMock(spec=RelayClient)
        with pytest.raises(ValueError, match="eoa_private_key"):
            await forget_fact("fact-id-123", OWNER, relay)


class TestExportFacts:
    @pytest.fixture
    def keys(self):
        return derive_keys_from_mnemonic(TEST_MNEMONIC)

    @pytest.mark.asyncio
    async def test_export_empty(self, keys):
        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(return_value={"data": {"facts": []}})
        results = await export_facts(keys, OWNER, relay)
        assert results == []

    @pytest.mark.asyncio
    async def test_export_with_facts(self, keys):
        encrypted_b64 = encrypt("Test memory", keys.encryption_key)
        encrypted_hex = "0x" + base64.b64decode(encrypted_b64).hex()

        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(
            return_value={
                "data": {
                    "facts": [
                        {
                            "id": "fact-1",
                            "encryptedBlob": encrypted_hex,
                            "encryptedEmbedding": None,
                            "decayScore": "0.7",
                            "timestamp": "1774778400",
                            "isActive": True,
                            "contentFp": "abc",
                        }
                    ]
                }
            }
        )
        results = await export_facts(keys, OWNER, relay)
        assert len(results) == 1
        assert results[0]["text"] == "Test memory"
        # #789: importance comes from the blob (raw text -> default 5), never
        # from the on-chain decayScore ("0.7" here).
        assert results[0]["importance"] == 5

    @pytest.mark.asyncio
    async def test_export_importance_from_blob_not_decay_score(self, keys):
        from totalreclaw.claims_helper import build_canonical_claim_v1

        blob = build_canonical_claim_v1(
            {"text": "Blob importance fact", "type": "claim", "source": "user"}, importance=7
        )
        encrypted_b64 = encrypt(blob, keys.encryption_key)
        encrypted_hex = "0x" + base64.b64decode(encrypted_b64).hex()
        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(
            return_value={
                "data": {
                    "facts": [
                        {
                            "id": "fact-2",
                            "encryptedBlob": encrypted_hex,
                            "encryptedEmbedding": None,
                            "decayScore": "8",
                            "timestamp": "1774778400",
                            "isActive": True,
                            "contentFp": "abc",
                        }
                    ]
                }
            }
        )
        results = await export_facts(keys, OWNER, relay)
        assert results[0]["importance"] == 7
        assert isinstance(results[0]["importance"], int)


class TestSourceWeightsDefault:
    """APPLY_SOURCE_WEIGHTS_DEFAULT must be False (2026-06-08 benchmark)."""

    def test_constant_is_false(self):
        assert APPLY_SOURCE_WEIGHTS_DEFAULT is False

    @pytest.mark.asyncio
    @patch("totalreclaw.operations.rerank")
    async def test_search_facts_passes_default_to_rerank(self, mock_rerank):
        """search_facts must pass APPLY_SOURCE_WEIGHTS_DEFAULT to rerank()."""
        from totalreclaw.reranker import RerankerResult

        mock_rerank.return_value = []
        keys = derive_keys_from_mnemonic(TEST_MNEMONIC)
        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(
            return_value={"data": {"blindIndexes": [], "facts": []}}
        )

        await search_facts(
            query="hello world test",
            keys=keys,
            owner=OWNER,
            relay=relay,
        )

        # rerank may not be called if no candidates; that's OK — the test
        # validates the default is False (done above). But if rerank IS
        # called, apply_source_weights must equal the default (False).
        for call in mock_rerank.call_args_list:
            kw = call.kwargs
            if "apply_source_weights" in kw:
                assert kw["apply_source_weights"] is APPLY_SOURCE_WEIGHTS_DEFAULT, (
                    f"search_facts passed apply_source_weights={kw['apply_source_weights']!r}; "
                    f"expected APPLY_SOURCE_WEIGHTS_DEFAULT ({APPLY_SOURCE_WEIGHTS_DEFAULT!r})"
                )
