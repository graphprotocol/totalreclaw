"""Tests for TotalReclaw relay client."""
import httpx
import asyncio

import pytest
from unittest.mock import AsyncMock, patch

from totalreclaw.relay import (
    RelayClient,
    BillingStatus,
    BillingFeatures,
    _detect_client_id,
    _client_header_value,
)


class TestDetectClientId:
    def test_default(self):
        with patch.dict("os.environ", {}, clear=True):
            assert _detect_client_id() == "python-client"

    def test_hermes(self):
        with patch.dict("os.environ", {"HERMES_HOME": "/path"}):
            assert _detect_client_id() == "python-client:hermes-agent"


class TestRelayClient:
    @pytest.fixture
    def client(self):
        return RelayClient(
            relay_url="https://api.example.com",
            auth_key_hex="abc123",
            wallet_address="0x1234",
        )

    def test_base_headers(self, client):
        headers = client._base_headers()
        # Added for each request by client.auth, not kept in the headers.
        assert "Authorization" not in headers
        assert asyncio.run(client.auth.header()) == "Bearer abc123"
        # Header now carries an observability version suffix:
        # `python-client/<version>`. The relay buckets on the part before
        # the first `/`, so we assert the prefix, not an exact match.
        assert headers["X-TotalReclaw-Client"].startswith("python-client")
        assert "/" in headers["X-TotalReclaw-Client"]
        assert headers["X-TotalReclaw-Client"].split("/", 1)[0] == "python-client"
        assert headers["Content-Type"] == "application/json"

    def test_url_strip_trailing_slash(self):
        c = RelayClient(relay_url="https://api.example.com/")
        assert c._relay_url == "https://api.example.com"

    def test_no_auth(self):
        c = RelayClient()
        headers = c._base_headers()
        assert "Authorization" not in headers

    def test_is_test_header_present(self):
        c = RelayClient(is_test=True)
        headers = c._base_headers()
        assert headers["X-TotalReclaw-Test"] == "true"

    def test_is_test_header_absent_by_default(self):
        c = RelayClient()
        headers = c._base_headers()
        assert "X-TotalReclaw-Test" not in headers

    def test_is_test_from_env(self):
        with patch.dict("os.environ", {"TOTALRECLAW_TEST": "true"}):
            c = RelayClient()
            assert c._is_test is True
            headers = c._base_headers()
            assert headers["X-TotalReclaw-Test"] == "true"

    @pytest.mark.asyncio
    async def test_close_no_http(self):
        c = RelayClient()
        await c.close()  # Should not raise


class TestClientHeaderValue:
    def test_appends_version(self):
        val = _client_header_value("python-client")
        assert val.startswith("python-client/")
        # bucket (before first '/') is preserved for relay analytics
        assert val.split("/", 1)[0] == "python-client"

    def test_preserves_hermes_bucket(self):
        val = _client_header_value("python-client:hermes-agent")
        assert val.split("/", 1)[0] == "python-client:hermes-agent"

    def test_version_is_nonempty(self):
        from totalreclaw.relay import _client_version

        # Resolves to the installed __version__ (or "unknown" on failure),
        # never empty.
        assert _client_version()
        # And the composed header always has exactly one bucket + version.
        val = _client_header_value("python-client")
        assert val.count("/") >= 1


class TestBillingStatusParsing:
    """get_billing_status must parse latest_stable_python from features."""

    def _relay_with_response(self, payload: dict) -> RelayClient:
        def _handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json=payload)

        transport = httpx.MockTransport(_handler)
        rc = RelayClient(
            relay_url="https://api-staging.totalreclaw.xyz",
            auth_key_hex="00" * 32,
            wallet_address="0x" + "ab" * 20,
        )

        async def _mock_get_http() -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=transport, timeout=10.0)

        rc._get_http = _mock_get_http  # type: ignore[assignment]
        return rc

    @pytest.mark.asyncio
    async def test_parses_latest_stable_python(self):
        rc = self._relay_with_response(
            {
                "tier": "free",
                "free_writes_used": 1,
                "free_writes_limit": 250,
                "features": {"recall_top_k": 16, "latest_stable_python": "2.4.5"},
            }
        )
        status = await rc.get_billing_status()
        assert status.features is not None
        assert status.features.latest_stable_python == "2.4.5"

    @pytest.mark.asyncio
    async def test_absent_latest_stable_python_is_none(self):
        rc = self._relay_with_response(
            {
                "tier": "free",
                "free_writes_used": 1,
                "free_writes_limit": 250,
                "features": {"recall_top_k": 16},
            }
        )
        status = await rc.get_billing_status()
        assert status.features is not None
        assert status.features.latest_stable_python is None

    @pytest.mark.asyncio
    async def test_billing_status_parses_upgrade_and_grace(self):
        """Spec: write-quota source of truth §3.3 — the relay sends the Pro
        cap (Free wallets only) and the grace allowance alongside the
        tier-correct ``free_writes_limit``."""
        rc = self._relay_with_response(
            {
                "tier": "free",
                "free_writes_used": 1,
                "free_writes_limit": 250,
                "upgrade_writes_limit": 3000,
                "write_grace": 0,
            }
        )
        status = await rc.get_billing_status()
        assert status.upgrade_writes_limit == 3000
        assert status.write_grace == 0

    @pytest.mark.asyncio
    async def test_billing_status_without_new_fields(self):
        """An older relay sends neither field: both parse to None."""
        rc = self._relay_with_response(
            {
                "tier": "pro",
                "free_writes_used": 10,
                "free_writes_limit": 3000,
            }
        )
        status = await rc.get_billing_status()
        assert status.upgrade_writes_limit is None
        assert status.write_grace is None


class TestSubgraphWalletHeader:
    """issue #486 — recall returned 0 results for Pro vaults.

    The relay routes ``/v1/subgraph`` to the correct chain by reading the
    ``X-Wallet-Address`` header and looking up the wallet's tier (Pro →
    Gnosis, Free → Base Sepolia), failing open to *free* when the header is
    absent. ``query_subgraph`` used to send only ``_base_headers()`` (no
    wallet), so Pro-tier reads landed on the Base Sepolia subgraph and
    returned nothing while writes/status/web-app all used Gnosis. Recall,
    export, and confirm-indexed all go through ``query_subgraph``, so the
    wallet header must ride along on every subgraph read.
    """

    def _capturing_relay(self, captured: dict, wallet_address):
        def _handler(request: httpx.Request) -> httpx.Response:
            captured["headers"] = request.headers
            return httpx.Response(200, json={"data": {"facts": []}})

        transport = httpx.MockTransport(_handler)
        rc = RelayClient(
            relay_url="https://api-staging.totalreclaw.xyz",
            auth_key_hex="00" * 32,
            wallet_address=wallet_address,
        )

        async def _mock_get_http() -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=transport, timeout=10.0)

        rc._get_http = _mock_get_http  # type: ignore[assignment]
        return rc

    @pytest.mark.asyncio
    async def test_issue_486_query_subgraph_sends_wallet_header(self):
        wallet = "0x" + "ab" * 20
        captured: dict = {}
        rc = self._capturing_relay(captured, wallet)
        await rc.query_subgraph("query { facts { id } }", {"owner": wallet})
        # Pre-patch this header was absent → relay fell open to Base Sepolia.
        assert captured["headers"].get("x-wallet-address") == wallet

    @pytest.mark.asyncio
    async def test_issue_486_no_wallet_omits_header(self):
        captured: dict = {}
        rc = self._capturing_relay(captured, None)
        await rc.query_subgraph("query { facts { id } }", {})
        assert "x-wallet-address" not in captured["headers"]
