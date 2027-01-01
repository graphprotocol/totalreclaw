"""Session keys through the PyO3 bindings of core (`session_keys`, `vault-keys-v1`)."""

import json

import pytest
import totalreclaw_core as core
from eth_account import Account
from eth_hash.auto import keccak

ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032"
ACCOUNT = "0x2c0CF74B2b76110708CA431796367779e3738250"
CONTRACT = "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6"
PAYMASTER = "0x3333333333333333333333333333333333333333"
PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
PRIVATE_KEY = bytes([7]) * 32
KEY = Account.from_key(PRIVATE_KEY).address


def _op(**changes):
    op = {
        "sender": ACCOUNT,
        "nonce": hex((int(KEY, 16) << 64) + 2),
        "callData": "0x" + core.encode_single_call(b"fact", CONTRACT).hex(),
        "callGasLimit": "0x10000",
        "verificationGasLimit": "0x10000",
        "preVerificationGas": "0x10000",
        "maxFeePerGas": "0x1",
        "maxPriorityFeePerGas": "0x1",
        "paymaster": PAYMASTER,
        "signature": "0x",
    }
    op.update(changes)
    return json.dumps(op)


def test_signature_is_over_the_userop_hash_itself():
    op = _op()
    expected = Account.unsafe_sign_hash(core.hash_userop(op, ENTRYPOINT, 100), PRIVATE_KEY)
    signature = core.sign_session_userop(op, ENTRYPOINT, 100, CONTRACT, PRIVATE_KEY)
    assert signature == bytes(expected.signature)


@pytest.mark.parametrize(
    "changes",
    [{"nonce": "0x0"}, {"paymaster": None}, {"callData": "0x1234"}, {"callGasLimit": "1_0"}],
)
def test_signing_refuses_what_the_account_would_refuse(changes):
    with pytest.raises(ValueError):
        core.sign_session_userop(_op(**changes), ENTRYPOINT, 100, CONTRACT, PRIVATE_KEY)


def test_signing_refuses_another_contract():
    with pytest.raises(ValueError):
        core.sign_session_userop(_op(), ENTRYPOINT, 100, PAYMASTER, PRIVATE_KEY)


def test_a_key_is_valid_while_listed_for_the_contract_and_not_ended():
    answer = b"".join(n.to_bytes(32, "big") for n in (int(CONTRACT, 16), 1_800_000_000, 0))
    assert core.session_key_is_valid(answer, CONTRACT, 1_799_999_999)
    assert not core.session_key_is_valid(answer, CONTRACT, 1_800_000_000)
    assert not core.session_key_is_valid(answer, PAYMASTER, 0)


def test_nonce_call_reads_the_keys_own_counter():
    data = core.encode_session_nonce_call(ACCOUNT, KEY)
    assert data[:4] == keccak(b"getNonce(address,uint192)")[:4]
    assert int.from_bytes(data[36:], "big") == int(KEY, 16)


def test_reads_the_entry_of_a_key():
    call = core.encode_get_session_key(KEY)
    assert call == keccak(b"getSessionKey(address)")[:4] + int(KEY, 16).to_bytes(32, "big")
    answer = b"".join(n.to_bytes(32, "big") for n in (int(PAYMASTER, 16), 1_800_000_000, 0))
    assert core.decode_session_key(answer) == {
        "target": PAYMASTER,
        "valid_until": 1_800_000_000,
        "revoked": False,
    }
    with pytest.raises(ValueError):
        core.decode_session_key(b"")


def test_session_key_bundle_from_vault_keys():
    owner = json.loads(core.derive_bundle_from_mnemonic(PHRASE, 100, "spa", ACCOUNT))
    keys = {k: v for k, v in owner.items() if k != "signing"}
    keys.update(version=1, schema="vault-keys-v1")

    bundle = core.parse_bundle_v1(core.session_key_bundle(json.dumps(keys), PRIVATE_KEY))
    assert bundle["signing"] == {"kind": "session-key", "private_key": PRIVATE_KEY, "address": KEY}
    assert bundle["vault"]["auth_key"].hex() == owner["vault"]["auth_key"]
    assert bundle["account"]["smart_account"] == ACCOUNT

    # A payload that still holds a signing key is refused.
    keys["signing"] = owner["signing"]
    with pytest.raises(ValueError):
        core.session_key_bundle(json.dumps(keys), PRIVATE_KEY)
