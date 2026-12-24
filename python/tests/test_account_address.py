"""The account address is computed from the key on this computer.

Key -> owner -> address equals core's fixture (read once from the chain). An
address from a caller or a credentials file is not used, and nothing is asked
over the network.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from totalreclaw.bundle import derive_bundle_from_mnemonic
from totalreclaw.client import (
    TotalReclaw,
    _derive_smart_account_address,
    _get_eoa_address,
    smart_account_of_owner,
)

PHRASE = "abandon " * 11 + "about"
FIXTURE = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/account-address-v1.json").read_text()
)
# The fixture's first owner is the key of PHRASE.
OWNER = FIXTURE["vectors"][0]["owner"]
ACCOUNT = FIXTURE["vectors"][0]["smart_account"].lower()
OTHER = "0x" + "d4" * 20


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    import httpx

    def _refuse(*a, **k):
        raise AssertionError("no request may be made for the address")

    monkeypatch.setattr(httpx, "AsyncClient", _refuse)
    monkeypatch.setattr(httpx, "Client", _refuse)


def test_every_fixture_row():
    for row in FIXTURE["vectors"]:
        assert smart_account_of_owner(row["owner"]) == row["smart_account"].lower()


@pytest.mark.asyncio
async def test_key_owner_address_equal_the_fixture():
    assert _get_eoa_address(PHRASE).lower() == OWNER.lower()
    assert await _derive_smart_account_address(PHRASE) == ACCOUNT


@pytest.mark.asyncio
@pytest.mark.parametrize("passed", [None, OWNER, OTHER, ACCOUNT.upper().replace("0X", "0x")])
async def test_a_passed_address_is_not_used(monkeypatch, passed):
    monkeypatch.setattr("totalreclaw.client.RelayClient", lambda *a, **k: object())
    c = TotalReclaw(mnemonic=PHRASE, wallet_address=passed)
    assert c.wallet_address == ACCOUNT
    assert await c.resolve_address() == ACCOUNT


@pytest.mark.parametrize(
    "named, says",
    [
        (OWNER, "names the signing key's own address"),
        (OTHER, "names another account address"),
        (ACCOUNT, None),
    ],
)
def test_a_bundle_file_naming(named, says):
    bundle = derive_bundle_from_mnemonic(PHRASE, 100, "test", named)
    c = TotalReclaw.from_bundle(bundle, server_url="https://relay.invalid")
    assert c.wallet_address == ACCOUNT
    if says is None:
        assert c.account_note is None
    else:
        assert says in c.account_note
