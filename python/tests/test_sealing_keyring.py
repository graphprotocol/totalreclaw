"""``totalreclaw_core.SealingKeyring`` (ENC-3) — PyO3 surface.

The enclave seals its SQLite columns and snapshots with XChaCha20-Poly1305
under HKDF-SHA256 keys derived from one 32-byte root that never leaves Rust.
These tests pin that the root is taken only as a ``bytearray`` and wiped in
place, that errors are coded and leak nothing, that the key derivations match
an independent HKDF/HMAC implementation (``cryptography`` + stdlib), that the
blob format matches the Rust known-answer vector, and that the handle cannot
be pickled, copied or introspected.

The root is synthetic (``bytes(range(32))``, the same value as the Rust
known-answer tests in ``src/enclave_seal.rs``).

Requires a ``totalreclaw_core`` built from this repo (CI's python-tests job
builds one). Locally: ``cd rust/totalreclaw-core && maturin develop --release
--features python-extension``.
"""
from __future__ import annotations

import copy
import hashlib
import hmac
import pickle

import pytest
import totalreclaw_core
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

ROOT = bytes(range(32))
OTHER_ROOT = bytes([0x42]) * 32
VAULT = "0x" + "a1" * 20
OTHER_VAULT = "0x" + "b2" * 20
AAD = b"vaults.sealed_bundle:" + VAULT.encode()
# Rust known-answer vector (src/enclave_seal.rs test_known_answer_sealed_blobs):
# seal_vault(VAULT, b"sealed bundle", AAD) with nonce 0x24 * 24.
KAT_VAULT_BLOB = bytes.fromhex(
    "01242424242424242424242424242424242424242424242424"
    "e4fb1c4f6431a2fff42e94821417fdc4cdd2328206fdd3d8ba311bbf2b"
)
KEYRING_METHODS = {
    "close",
    "is_closed",
    "open_instance",
    "open_snapshot",
    "open_vault",
    "root_id",
    "row_mac",
    "seal_instance",
    "seal_snapshot",
    "seal_vault",
    "token_mac",
    "vault_hash",
}


def keyring(root: bytes = ROOT):
    return totalreclaw_core.SealingKeyring(bytearray(root))


def hkdf(info: bytes, root: bytes = ROOT) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(root)


def code_of(exc: BaseException) -> str:
    return str(exc).split(":", 1)[0]


def test_root_must_be_a_bytearray_and_is_wiped_in_place() -> None:
    with pytest.raises(TypeError, match="bytearray"):
        totalreclaw_core.SealingKeyring(ROOT)
    buffer = bytearray(ROOT)
    totalreclaw_core.SealingKeyring(buffer)
    assert buffer == bytearray(32)


def test_a_subclass_that_could_skip_the_wipe_is_refused() -> None:
    class Sticky(bytearray):
        def __setitem__(self, *_args: object) -> None:
            return None

    with pytest.raises(TypeError, match="bytearray"):
        totalreclaw_core.SealingKeyring(Sticky(ROOT))


def test_a_vault_id_that_is_not_unicode_is_not_repeated() -> None:
    with pytest.raises(ValueError) as excinfo:
        totalreclaw_core.SealingKeyring(bytearray(ROOT)).vault_hash("0xSECRET\ud800")
    assert type(excinfo.value) is ValueError and code_of(excinfo.value) == "invalid_vault_id"
    assert "SECRET" not in str(excinfo.value)


@pytest.mark.parametrize("bad", [bytes(31), bytes([7]) * 31, bytes([7]) * 33, bytes(32)])
def test_invalid_roots_are_refused_and_still_wiped(bad: bytes) -> None:
    buffer = bytearray(bad)
    with pytest.raises(ValueError) as excinfo:
        totalreclaw_core.SealingKeyring(buffer)
    assert code_of(excinfo.value) == "invalid_root"
    assert buffer == bytearray(len(bad))


def test_round_trip_in_every_scope() -> None:
    k = keyring()
    sealed = k.seal_vault(VAULT, b"bundle json", AAD)
    assert isinstance(sealed, bytes) and len(sealed) == 41 + len(b"bundle json")
    assert k.open_vault(VAULT, sealed, AAD) == b"bundle json"
    assert k.open_instance(k.seal_instance(bytearray(b"tls key"), b"instance:tls"), b"instance:tls") == b"tls key"
    assert k.open_snapshot(k.seal_snapshot(b"chunk", b"snap:0"), b"snap:0") == b"chunk"
    assert k.seal_vault(VAULT, b"same", AAD) != k.seal_vault(VAULT, b"same", AAD)


def test_known_answer_blob_opens() -> None:
    assert keyring().open_vault(VAULT, KAT_VAULT_BLOB, AAD) == b"sealed bundle"


def test_restart_opens_and_wrong_root_is_an_aead_failure() -> None:
    sealed = keyring().seal_vault(VAULT, b"bundle", AAD)
    assert keyring().open_vault(VAULT, sealed, AAD) == b"bundle"
    with pytest.raises(ValueError) as excinfo:
        keyring(OTHER_ROOT).open_vault(VAULT, sealed, AAD)
    assert code_of(excinfo.value) == "seal_open_failed"


@pytest.mark.parametrize(
    ("call", "code"),
    [
        (lambda k, s: k.open_vault(OTHER_VAULT, s, AAD), "seal_open_failed"),
        (lambda k, s: k.open_vault(VAULT, s, b"vaults.sealed_bundle:other"), "seal_open_failed"),
        (lambda k, s: k.open_instance(s, AAD), "seal_open_failed"),
        (lambda k, s: k.open_snapshot(s, AAD), "seal_open_failed"),
        (lambda k, s: k.open_vault(VAULT, s[:-1], AAD), "seal_open_failed"),
        (lambda k, s: k.open_vault(VAULT, b"\x02" + s[1:], AAD), "seal_malformed"),
        (lambda k, s: k.open_vault(VAULT, s[:40], AAD), "seal_malformed"),
        (lambda k, s: k.open_vault(VAULT, s, b""), "invalid_aad"),
        (lambda k, s: k.seal_vault(VAULT, b"x", b"a" * 1025), "invalid_aad"),
        (lambda k, s: k.seal_vault(VAULT.upper().replace("0X", "0x"), b"x", AAD), "invalid_vault_id"),
        (lambda k, s: k.seal_vault("instance", b"x", AAD), "invalid_vault_id"),
        (lambda k, s: k.vault_hash(VAULT[:-1]), "invalid_vault_id"),
    ],
    ids=[
        "other-vault",
        "other-aad",
        "vault-blob-as-instance",
        "vault-blob-as-snapshot",
        "truncated-tag",
        "unknown-version",
        "shorter-than-overhead",
        "empty-aad",
        "aad-over-1024",
        "mixed-case-vault-id",
        "label-as-vault-id",
        "short-vault-id",
    ],
)
def test_errors_are_coded_and_leak_nothing(call, code: str) -> None:
    k = keyring()
    sealed = k.seal_vault(VAULT, b"penicillin allergy", AAD)
    with pytest.raises(ValueError) as excinfo:
        call(k, sealed)
    message = str(excinfo.value)
    assert code_of(excinfo.value) == code
    for leaked in ("penicillin", VAULT[2:12], ROOT.hex()[:16], "vaults.sealed_bundle"):
        assert leaked not in message


def test_derivations_match_an_independent_hkdf_and_hmac() -> None:
    k = keyring()
    assert k.root_id() == hkdf(b"tr-enclave-root-id-v1")[:8].hex()
    expected_hash = hmac.new(hkdf(b"tr-enclave-audit-v1"), VAULT.encode(), hashlib.sha256).digest()[:8].hex()
    assert k.vault_hash(VAULT) == expected_hash
    assert k.row_mac(b"row") == hmac.new(hkdf(b"tr-enclave-row-mac-v1"), b"row", hashlib.sha256).digest()
    assert k.token_mac(b"row") == hmac.new(hkdf(b"tr-enclave-token-mac-v1"), b"row", hashlib.sha256).digest()
    assert keyring(OTHER_ROOT).vault_hash(VAULT) != expected_hash


def test_keyring_cannot_be_pickled_copied_or_introspected() -> None:
    k = keyring()
    for attempt in (pickle.dumps, copy.copy, copy.deepcopy):
        with pytest.raises(TypeError, match="cannot be pickled or copied"):
            attempt(k)
    assert {n for n in dir(k) if not n.startswith("_")} == KEYRING_METHODS
    assert not hasattr(k, "__dict__")
    assert repr(k) == "SealingKeyring(closed=False)"
    with pytest.raises(TypeError):
        k.seal_vault(VAULT, "a str is not bytes", AAD)


def test_closed_keyring_refuses_everything() -> None:
    k = keyring()
    sealed = k.seal_instance(b"x", b"aad")
    k.close()
    k.close()
    assert k.is_closed() and repr(k) == "SealingKeyring(closed=True)"
    for call in (
        lambda: k.root_id(),
        lambda: k.seal_vault(VAULT, b"x", AAD),
        lambda: k.open_vault(VAULT, sealed, AAD),
        lambda: k.seal_instance(b"x", b"aad"),
        lambda: k.open_instance(sealed, b"aad"),
        lambda: k.seal_snapshot(b"x", b"aad"),
        lambda: k.open_snapshot(sealed, b"aad"),
        lambda: k.vault_hash(VAULT),
        lambda: k.row_mac(b"x"),
        lambda: k.token_mac(b"x"),
    ):
        with pytest.raises(ValueError) as excinfo:
            call()
        assert code_of(excinfo.value) == "keyring_closed"
