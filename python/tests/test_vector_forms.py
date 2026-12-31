"""A stored search vector reads in both forms (the OpenClaw plugin writes hex),
and a rewrite of a memory keeps it."""
import dataclasses
import json
from pathlib import Path

import pytest

from totalreclaw.crypto import decrypt_embedding, vector_for_rewrite
from totalreclaw.lsh import LSHHasher

SHARED = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/search-vector-forms-v1.json").read_text()
)
KEY = bytes.fromhex(SHARED["key_hex"])
VECTOR = [((i % 7) - 3) / 8 for i in range(SHARED["dims"])]


HASHER = LSHHasher(bytes(range(32)), SHARED["dims"])


def _no_model():
    raise RuntimeError("no model")


@pytest.mark.parametrize("form", ["base64", "hex"])
def test_reads_both_forms(form):
    assert decrypt_embedding(SHARED[form], KEY) == VECTOR


@pytest.mark.parametrize("form", ["base64", "hex"])
def test_a_rewrite_keeps_the_stored_vector(form):
    for embed in (_no_model, lambda: [0.5] * 640):
        assert vector_for_rewrite(SHARED[form], KEY, embed) == (VECTOR, SHARED[form])


def test_without_a_stored_vector():
    vector, sealed = vector_for_rewrite(None, KEY, lambda: VECTOR)
    assert vector == VECTOR and decrypt_embedding(sealed, KEY) == VECTOR
    assert vector_for_rewrite(None, KEY, _no_model) == (None, None)


def test_an_unreadable_vector_is_not_dropped():
    assert vector_for_rewrite("00ff", KEY, lambda: VECTOR)[0] == VECTOR
    with pytest.raises(ValueError, match="search vector cannot be read"):
        vector_for_rewrite("00ff", KEY, _no_model)


# Pin and retype without the search model (rows of this client and of the plugin).
@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["pin", "retype"])
@pytest.mark.parametrize("form", ["base64", "hex"])
async def test_a_change_without_the_model_keeps_the_vector(change, form, monkeypatch):
    result, sent = await _change(change, SHARED[form], monkeypatch)
    assert result["success"] is True
    assert SHARED[form].encode() in sent
    # One similarity tag for each table, made from the stored vector.
    buckets = HASHER.hash_keyed(VECTOR)
    assert len(buckets) == 20
    assert all(bucket.encode() in sent for bucket in buckets)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["pin", "retype"])
async def test_an_unreadable_vector_stops_the_change(change, monkeypatch):
    result, sent = await _change(change, "00ff", monkeypatch)
    assert result["success"] is False
    assert "search vector cannot be read" in result["error"]
    assert sent == b""


async def _change(change, stored, monkeypatch):
    from tests.test_pin_unpin import EOA_ADDRESS, EOA_PRIVATE_KEY, OWNER, _build_relay_mock
    from totalreclaw import operations, retype_setscope
    from totalreclaw.crypto import derive_keys_from_mnemonic

    keys = derive_keys_from_mnemonic("abandon " * 11 + "about")
    keys = dataclasses.replace(keys, encryption_key=KEY)  # the key of the shared vector
    relay = _build_relay_mock(keys, fact_id="old", text="Lives in Lisbon")
    query = relay.query_subgraph.side_effect

    async def with_vector(query_str, variables, chain=None):
        answer = await query(query_str, variables, chain)
        for fact in answer["data"].get("facts", []):
            fact["encryptedEmbedding"] = stored
        return answer

    relay.query_subgraph.side_effect = with_vector
    sent = []

    async def send(**kwargs):
        sent.extend(kwargs["protobuf_payloads"])
        return "0xok"

    def no_model(_text):
        raise RuntimeError("no model")

    for module in (operations, retype_setscope):
        monkeypatch.setattr(module, "get_embedding", no_model)
        monkeypatch.setattr(module, "build_and_send_userop_batch", send)
    args = dict(keys=keys, owner=OWNER, relay=relay, eoa_private_key=EOA_PRIVATE_KEY,
                eoa_address=EOA_ADDRESS, sender=OWNER, lsh_hasher=HASHER)
    if change == "pin":
        result = await operations.pin_fact(fact_id="old", **args)
    else:
        result = await retype_setscope.execute_retype("old", "preference", **args)
    return result, b"".join(sent)
