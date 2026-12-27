"""The rows every client's export is checked against
(``tests/parity/fixtures/export-rows-v1.json``)."""
import base64
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from totalreclaw.crypto import derive_keys_from_mnemonic, encrypt
from totalreclaw.operations import export_facts
from totalreclaw.relay import RelayClient

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/export-rows-v1.json").read_text()
)
MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
OWNER = "0x" + "ab" * 20


def _hex_blob(blob, key: bytes) -> str:
    if blob is None:
        return "0x" + "ab" * 40  # does not decrypt
    text = blob if isinstance(blob, str) else json.dumps(blob)
    return "0x" + base64.b64decode(encrypt(text, key)).hex()


@pytest.mark.asyncio
async def test_export_of_the_shared_rows():
    keys = derive_keys_from_mnemonic(MNEMONIC)
    rows = FIXTURE["rows"]
    chain = [
        {
            "id": r["id"],
            "encryptedBlob": _hex_blob(r["blob"], keys.encryption_key),
            "createdAt": str(FIXTURE["stored_at"]),
        }
        for r in rows
    ]
    relay = AsyncMock(spec=RelayClient)
    relay.query_subgraph = AsyncMock(
        side_effect=[{"data": {"facts": chain}}, {"data": {"facts": []}}]
    )

    unreadable: list = []
    out = await export_facts(
        keys, OWNER, relay, unreadable=unreadable,
        skip_ids=[r["id"] for r in rows if r.get("forgotten")],
    )
    exported = {e["id"]: e for e in out}

    assert unreadable == [r["id"] for r in rows if r["expect"] == "unreadable"]
    assert sorted(exported) == sorted(r["id"] for r in rows if isinstance(r["expect"], dict))
    for r in rows:
        if not isinstance(r["expect"], dict):
            continue
        entry = exported[r["id"]]
        got = {name: entry.get(name) for name in r["expect"]}
        assert got == r["expect"], r["case"]
        assert not [n for n in r.get("absent", []) if n in entry], r["case"]
