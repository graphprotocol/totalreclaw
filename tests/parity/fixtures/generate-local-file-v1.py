"""Generate local-file-v1.json (#945, sealed local state files).

INDEPENDENT of the Rust core: standard-library Python only. HKDF-SHA256,
ChaCha20, HChaCha20 and Poly1305 are written out here and checked against the
published vectors (RFC 8439, draft-irtf-cfrg-xchacha) before use. The Rust,
WASM and PyO3 legs must reproduce or open every value.

Format:
    file = 0x89 "TRL" || 0x01 || nonce(24) || ciphertext || tag(16)
    key  = HKDF-SHA256(ikm = encryption_key, salt = empty,
                       info = "totalreclaw-local-file-v1:" + role, 32 bytes)
    aad  = "totalreclaw-local-file-v1" 0x00 role 0x00 owner 0x00 0x01
    AEAD = XChaCha20-Poly1305; owner = lowercased 0x address (42 chars)

Inputs are fixed test values. No real secret.

Run from the repo root:  python3 tests/parity/fixtures/generate-local-file-v1.py
"""
from __future__ import annotations

import hashlib
import hmac
import json
import struct
from pathlib import Path

OUT = Path(__file__).with_name("local-file-v1.json")

MAGIC = b"\x89TRL"
VERSION = 1
DOMAIN = b"totalreclaw-local-file-v1"
ROLES = ("forget-ledger", "pending-store", "pending-extract")

M32 = 0xFFFFFFFF
SIGMA = (0x61707865, 0x3320646E, 0x79622D32, 0x6B206574)


def _rotl(v: int, n: int) -> int:
    return ((v << n) | (v >> (32 - n))) & M32


def _quarter(s: list, a: int, b: int, c: int, d: int) -> None:
    s[a] = (s[a] + s[b]) & M32
    s[d] = _rotl(s[d] ^ s[a], 16)
    s[c] = (s[c] + s[d]) & M32
    s[b] = _rotl(s[b] ^ s[c], 12)
    s[a] = (s[a] + s[b]) & M32
    s[d] = _rotl(s[d] ^ s[a], 8)
    s[c] = (s[c] + s[d]) & M32
    s[b] = _rotl(s[b] ^ s[c], 7)


def _rounds(state: list) -> list:
    s = list(state)
    for _ in range(10):
        _quarter(s, 0, 4, 8, 12)
        _quarter(s, 1, 5, 9, 13)
        _quarter(s, 2, 6, 10, 14)
        _quarter(s, 3, 7, 11, 15)
        _quarter(s, 0, 5, 10, 15)
        _quarter(s, 1, 6, 11, 12)
        _quarter(s, 2, 7, 8, 13)
        _quarter(s, 3, 4, 9, 14)
    return s


def hchacha20(key: bytes, nonce16: bytes) -> bytes:
    s = _rounds([*SIGMA, *struct.unpack("<8I", key), *struct.unpack("<4I", nonce16)])
    return struct.pack("<8I", *s[0:4], *s[12:16])


def chacha20(key: bytes, counter: int, nonce12: bytes, data: bytes) -> bytes:
    out = bytearray()
    for i in range(0, len(data), 64):
        state = [*SIGMA, *struct.unpack("<8I", key), (counter + i // 64) & M32,
                 *struct.unpack("<3I", nonce12)]
        block = struct.pack("<16I", *((x + y) & M32 for x, y in zip(_rounds(state), state)))
        out.extend(a ^ b for a, b in zip(data[i:i + 64], block))
    return bytes(out)


def poly1305(key: bytes, msg: bytes) -> bytes:
    r = int.from_bytes(key[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s = int.from_bytes(key[16:], "little")
    acc = 0
    for i in range(0, len(msg), 16):
        acc = (acc + int.from_bytes(msg[i:i + 16] + b"\x01", "little")) * r % ((1 << 130) - 5)
    return ((acc + s) & ((1 << 128) - 1)).to_bytes(16, "little")


def _pad16(b: bytes) -> bytes:
    return b"\x00" * (-len(b) % 16)


def _mac(key: bytes, nonce12: bytes, aad: bytes, ct: bytes) -> bytes:
    otk = chacha20(key, 0, nonce12, b"\x00" * 32)
    lengths = struct.pack("<QQ", len(aad), len(ct))
    return poly1305(otk, aad + _pad16(aad) + ct + _pad16(ct) + lengths)


def _subkey_nonce(key: bytes, nonce24: bytes) -> tuple[bytes, bytes]:
    return hchacha20(key, nonce24[:16]), b"\x00" * 4 + nonce24[16:]


def xchacha_seal(key: bytes, nonce24: bytes, aad: bytes, plaintext: bytes) -> bytes:
    k, n = _subkey_nonce(key, nonce24)
    ct = chacha20(k, 1, n, plaintext)
    return ct + _mac(k, n, aad, ct)


def xchacha_open(key: bytes, nonce24: bytes, aad: bytes, sealed: bytes) -> bytes:
    k, n = _subkey_nonce(key, nonce24)
    ct, tag = sealed[:-16], sealed[-16:]
    if not hmac.compare_digest(_mac(k, n, aad, ct), tag):
        raise ValueError("tag mismatch")
    return chacha20(k, 1, n, ct)


def self_test() -> None:
    # RFC 5869 appendix A.3 (empty salt and info), first 32 bytes
    assert hkdf32(b"\x0b" * 22, b"").hex() == (
        "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d"
    )
    # draft-irtf-cfrg-xchacha-03 section 2.2.1
    key = bytes(range(32))
    nonce = bytes.fromhex("000000090000004a0000000031415927")
    assert hchacha20(key, nonce).hex() == (
        "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc"
    )
    # RFC 8439 section 2.5.2
    k = bytes.fromhex("85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b")
    assert poly1305(k, b"Cryptographic Forum Research Group").hex() == (
        "a8061dc1305136c6c22b8baf0c0127a9"
    )
    # draft-irtf-cfrg-xchacha-03 appendix A.3.1 (tag only)
    pt = (b"Ladies and Gentlemen of the class of '99: If I could offer you only one "
          b"tip for the future, sunscreen would be it.")
    sealed = xchacha_seal(
        bytes(range(0x80, 0xA0)), bytes(range(0x40, 0x58)),
        bytes.fromhex("50515253c0c1c2c3c4c5c6c7"), pt,
    )
    assert sealed[-16:].hex() == "c0875924c1c7987947deafd8780acf49"


def hkdf32(ikm: bytes, info: bytes) -> bytes:
    """HKDF-SHA256 with an empty salt, first block."""
    prk = hmac.new(b"\x00" * 32, ikm, hashlib.sha256).digest()
    return hmac.new(prk, info + b"\x01", hashlib.sha256).digest()


def local_file_key(encryption_key: bytes, role: str) -> bytes:
    return hkdf32(encryption_key, DOMAIN + b":" + role.encode())


def aad(role: str, owner: str) -> bytes:
    return b"\x00".join([DOMAIN, role.encode(), owner.lower().encode(), bytes([VERSION])])


def seal(encryption_key: bytes, role: str, owner: str, plaintext: bytes, nonce: bytes) -> bytes:
    body = xchacha_seal(local_file_key(encryption_key, role), nonce, aad(role, owner), plaintext)
    return MAGIC + bytes([VERSION]) + nonce + body


def open_(encryption_key: bytes, role: str, owner: str, data: bytes) -> bytes:
    if data[:5] != MAGIC + bytes([VERSION]):
        raise ValueError("bad header")
    return xchacha_open(local_file_key(encryption_key, role), data[5:29], aad(role, owner), data[29:])


def main() -> None:
    self_test()
    key = hashlib.sha256(b"local-file-v1 test key").digest()
    owner = "0x" + "ab12" * 10
    plaintexts = [
        ("empty", b""),
        ("json-lines", b'{"kind":"example"}\n{"kind":"example-2"}\n'),
        ("unicode", "caf\u00e9 \u6771\u4eac".encode()),
        ("binary-multi-block", bytes(range(256)) * 2),
    ]
    cases = []
    for r, role in enumerate(ROLES):
        for p, (name, plaintext) in enumerate(plaintexts):
            nonce = hashlib.sha256(f"local-file-v1 nonce {r} {p}".encode()).digest()[:24]
            # One case per role passes a mixed-case owner: it must be lowercased.
            given = "0x" + "AB12" * 10 if name == "unicode" else owner
            data = seal(key, role, given, plaintext, nonce)
            assert open_(key, role, owner, data) == plaintext
            cases.append({
                "name": f"{role}/{name}",
                "role": role,
                "owner": given,
                "nonce_hex": nonce.hex(),
                "plaintext_hex": plaintext.hex(),
                "file_hex": data.hex(),
            })
    fixture = {
        "version": 1,
        "encryption_key_hex": key.hex(),
        "subkeys_hex": {role: local_file_key(key, role).hex() for role in ROLES},
        "cases": cases,
        "invalid_owners": [
            "", "ab12" * 10, "0x" + "ab12" * 9, owner + "0", "0x" + "zz12" * 10, " " + owner,
        ],
        "invalid_roles": ["", "Forget-Ledger", "forget_ledger", "credentials"],
    }
    OUT.write_text(json.dumps(fixture, indent=1, ensure_ascii=True) + "\n")
    print(f"wrote {OUT.name}: {len(cases)} cases")


if __name__ == "__main__":
    main()
