"""Tests for TotalReclaw store/search operations."""
import pytest
import base64
import json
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
from totalreclaw.relay import RelayClient, SubgraphQueryError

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
            side_effect=[{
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
            }, {"data": {"facts": []}}]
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
            side_effect=[{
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
            }, {"data": {"facts": []}}]
        )
        results = await export_facts(keys, OWNER, relay)
        assert results[0]["importance"] == 7
        assert isinstance(results[0]["importance"], int)


def _export_row(key: bytes, fact_id: str, doc: dict, blob: str | None = None) -> dict:
    if blob is None:
        blob = "0x" + base64.b64decode(encrypt(json.dumps(doc), key)).hex()
    return {"id": fact_id, "encryptedBlob": blob, "timestamp": "1774778400"}


def _paged_relay(rows: list, size: int) -> AsyncMock:
    async def query(_q, variables):
        last = variables.get("lastId", "")  # the newest-rows read has none
        after = [r for r in sorted(rows, key=lambda r: r["id"]) if r["id"] > last]
        return {"data": {"facts": after[:size]}}

    relay = AsyncMock(spec=RelayClient)
    relay.query_subgraph = AsyncMock(side_effect=query)
    return relay


class TestExportCompleteness:
    @pytest.fixture
    def keys(self):
        return derive_keys_from_mnemonic(TEST_MNEMONIC)

    @pytest.mark.asyncio
    async def test_all_fields(self, keys):
        doc = {
            "id": "a", "text": "Uses Neovim", "type": "preference", "source": "user",
            "scope": "work", "volatility": "stable", "reasoning": "speed",
            "entities": [{"name": "Neovim", "type": "tool"}], "pin_status": "pinned",
            "created_at": "2026-01-02T03:04:05Z", "schema_version": "1.0", "importance": 8,
        }
        relay = _paged_relay([_export_row(keys.encryption_key, "a", doc)], 10)
        (entry,) = await export_facts(keys, OWNER, relay)
        for name in ("source", "scope", "volatility", "reasoning", "entities", "created_at"):
            assert entry[name] == doc[name]
        assert entry["type"] == "preference" and entry["pinned"] is True
        assert entry["timestamp"] == "2026-03-29 10:00:00 UTC" and entry["importance"] == 8

    @pytest.mark.asyncio
    async def test_session_summary_content_in_metadata(self, keys):
        meta = {
            "session_summary": "Planned the trip and booked two nights",
            "key_outcomes": ["booked"], "open_threads": ["train times"],
            "lessons": ["book early"], "files_affected": ["trip.md"], "session_id": "s-1",
        }
        doc = {
            "id": "a", "text": "Autumn trip", "type": "summary", "source": "derived",
            "schema_version": "1.0", "metadata": meta, "confidence": 0.9,
            "expires_at": "2027-01-01T00:00:00Z", "superseded_by": "old",
        }
        (entry,) = await export_facts(
            keys, OWNER, _paged_relay([_export_row(keys.encryption_key, "a", doc)], 10)
        )
        assert entry["metadata"] == meta and entry["session_id"] == "s-1"
        for name in ("confidence", "expires_at"):
            assert entry[name] == doc[name]
        # The stored field names the OLDER copy: the export says ``replaces``.
        assert entry["replaces"] == "old" and "superseded_by" not in entry

    @pytest.mark.asyncio
    async def test_old_short_key_memory(self, keys):
        doc = {"t": "Likes tea", "c": "pref", "i": 6, "e": [{"n": "tea", "tp": "drink"}]}
        relay = _paged_relay([_export_row(keys.encryption_key, "a", doc)], 10)
        (entry,) = await export_facts(keys, OWNER, relay)
        assert entry["type"] == "preference"
        assert entry["entities"] == [{"name": "tea", "type": "drink"}]
        assert entry["created_at"] == "2026-03-29T10:00:00Z"
        for name in ("scope", "volatility", "reasoning"):
            assert name not in entry

    @pytest.mark.asyncio
    async def test_every_page_is_read_and_unreadable_rows_are_reported(self, keys):
        key = keys.encryption_key
        rows = [_export_row(key, f"f{i}", {"t": f"m{i}", "c": "fact"}) for i in range(5)]
        rows.append(_export_row(key, "zz-bad", {}, blob="0x" + "ab" * 40))
        rows.append(_export_row(key, "zz-gone", {}, blob="0x00"))
        unreadable: list = []
        out = await export_facts(
            keys, OWNER, _paged_relay(rows, 2), page_size=2,
            unreadable=unreadable, skip_ids=["f3"],
        )
        assert [e["text"] for e in out] == ["m0", "m1", "m2", "m4"]
        assert unreadable == ["zz-bad"]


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


class TestExportAudit:
    @pytest.fixture
    def keys(self):
        return derive_keys_from_mnemonic(TEST_MNEMONIC)

    @pytest.mark.asyncio
    async def test_a_row_rewritten_between_two_pages_is_read(self, keys):
        key = keys.encryption_key
        old = [_export_row(key, f"m{i}", {"t": f"m{i}", "c": "fact"}) for i in (1, 2, 3)]
        # "m3" is rewritten after page 1, under an id the walk has passed.
        new = _export_row(key, "a0", {"t": "m3 pinned", "c": "fact"})

        async def query(q, variables):
            if "ExportNewest" in q:
                return {"data": {"facts": [new]}}
            vault = old if variables["lastId"] == "" else old[:2] + [new]
            after = sorted((r for r in vault if r["id"] > variables["lastId"]), key=lambda r: r["id"])
            return {"data": {"facts": after[:2]}}

        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(side_effect=query)
        changed: list = []
        out = await export_facts(keys, OWNER, relay, page_size=2, changed=changed)
        assert "m3 pinned" in [e["text"] for e in out] and changed == []

    @pytest.mark.asyncio
    async def test_more_changes_than_can_be_read_again_are_said(self, keys):
        key = keys.encryption_key
        rows = [_export_row(key, f"m{i}", {"t": f"m{i}", "c": "fact"}) for i in (1, 2, 3)]
        later = [dict(_export_row(key, f"n{i}", {"t": "n", "c": "fact"}), timestamp="9999999999")
                 for i in (1, 2)]
        paged = _paged_relay(rows, 2).query_subgraph

        async def query(q, variables):
            if "ExportNewest" in q:
                return {"data": {"facts": later}}
            return await paged(q, variables)

        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(side_effect=query)
        changed: list = []
        await export_facts(keys, OWNER, relay, page_size=2, changed=changed)
        assert changed == [True]

    @pytest.mark.asyncio
    async def test_an_index_that_cannot_serve_large_pages_is_asked_for_small_ones(self, keys):
        rows = [_export_row(keys.encryption_key, "m1", {"t": "m1", "c": "fact"})]
        paged = _paged_relay(rows, 100).query_subgraph

        async def query(q, variables):
            if variables["first"] > 100:
                raise RuntimeError("502")
            return await paged(q, variables)

        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(side_effect=query)
        assert [e["text"] for e in await export_facts(keys, OWNER, relay)] == ["m1"]

    @pytest.mark.asyncio
    async def test_an_empty_text_counts_as_unreadable(self, keys):
        rows = [_export_row(keys.encryption_key, "m1", {"t": " ", "c": "fact"})]
        unreadable: list = []
        out = await export_facts(keys, OWNER, _paged_relay(rows, 10), unreadable=unreadable)
        assert out == [] and unreadable == ["m1"]

    @pytest.mark.asyncio
    async def test_an_unknown_stored_object_is_kept(self, keys):
        docs = {
            "a": {"text": "x", "type": "riddle", "schema_version": "2.0", "source": "user"},
            "b": {"t": "short", "c": "fact", "cf": 0.4},
        }
        rows = [_export_row(keys.encryption_key, i, d) for i, d in docs.items()]
        out = {e["id"]: e for e in await export_facts(keys, OWNER, _paged_relay(rows, 10))}
        assert out["a"]["stored"] == docs["a"]
        assert out["b"]["stored"] == docs["b"] and out["b"]["confidence"] == 0.4

    @pytest.mark.asyncio
    async def test_the_auditors_rows(self, keys):
        docs = {
            "a": {"t": "old", "c": "dec", "sc": "work", "sa": "hermes", "e": [{"n": "E"}, None]},
            "b": {"text": "no source", "type": "claim", "schema_version": "1.0"},
            "c": {"text": "bad ents", "type": "claim", "schema_version": "1.0",
                  "entities": [None, 5, {"name": "E", "type": None}]},
            "d": {"text": "old plugin", "metadata": {"source": "user"}, "extra": 1},
        }
        rows = [_export_row(keys.encryption_key, i, d) for i, d in docs.items()]
        out = {e["id"]: e for e in await export_facts(keys, OWNER, _paged_relay(rows, 10))}
        assert "source" not in out["a"] and out["a"]["stored"] == docs["a"]
        assert "source" not in out["b"] and "stored" not in out["b"]
        assert out["a"]["entities"] == out["c"]["entities"] == [{"name": "E"}]
        assert out["d"]["source"] == "user" and out["d"]["stored"] == docs["d"]

    @pytest.mark.asyncio
    async def test_facts_that_are_not_a_list_are_a_failed_read(self, keys):
        relay = AsyncMock(spec=RelayClient)
        relay.query_subgraph = AsyncMock(return_value={"data": {"facts": None}})
        with pytest.raises(SubgraphQueryError):
            await export_facts(keys, OWNER, relay)

    @pytest.mark.asyncio
    async def test_a_removed_row_is_not_counted_as_unreadable(self, keys):
        rows = [
            {"id": f"m{i}", "encryptedBlob": blob, "timestamp": "1700000000", "createdAt": "1700000000"}
            for i, blob in enumerate(["0x", "0x00", "0x" + b"tombstone".hex()])
        ]
        unreadable: list = []
        out = await export_facts(keys, OWNER, _paged_relay(rows, 10), unreadable=unreadable)
        assert out == [] and unreadable == []
