"""
TotalReclaw E2EE crypto primitives.

Delegates to the totalreclaw_core Rust/PyO3 module for all crypto operations.
Maintains the same Python API for backward compatibility.
"""
from __future__ import annotations

import base64
import json
import math
import re
import struct
from dataclasses import dataclass, field
from typing import Callable, Optional

import totalreclaw_core

# Fixed production embedding dim — used to infer dtype on read (see
# decrypt_embedding). Imported here rather than re-declared so there is a
# single source of truth.
from totalreclaw.phrase_account import call_core
from totalreclaw.embedding import EMBEDDING_DIMS

# ---------------------------------------------------------------------------
# Key Derivation
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class DerivedKeys:
    salt: bytes = field(repr=False)
    auth_key: bytes = field(repr=False)
    encryption_key: bytes = field(repr=False)
    dedup_key: bytes = field(repr=False)


def derive_keys_from_mnemonic(mnemonic: str) -> DerivedKeys:
    """Derive all crypto keys from a BIP-39 mnemonic.

    Delegates to totalreclaw_core (Rust/PyO3).
    """
    result = call_core(totalreclaw_core.derive_keys_from_mnemonic, mnemonic)
    return DerivedKeys(
        salt=result["salt"],
        auth_key=result["auth_key"],
        encryption_key=result["encryption_key"],
        dedup_key=result["dedup_key"],
    )


def compute_auth_key_hash(auth_key: bytes) -> str:
    """SHA-256(authKey) as hex string."""
    return totalreclaw_core.compute_auth_key_hash(auth_key)


def derive_lsh_seed(mnemonic: str, salt: bytes) -> bytes:
    """Derive the 32-byte LSH seed."""
    return call_core(totalreclaw_core.derive_lsh_seed, mnemonic, salt)


# ---------------------------------------------------------------------------
# XChaCha20-Poly1305 Encryption / Decryption
# ---------------------------------------------------------------------------


def encrypt(plaintext: str, encryption_key: bytes) -> str:
    """Encrypt with XChaCha20-Poly1305.

    Wire format: nonce(24) || tag(16) || ciphertext -> base64.
    """
    return totalreclaw_core.encrypt(plaintext, encryption_key)


def decrypt(encrypted_base64: str, encryption_key: bytes) -> str:
    """Decrypt XChaCha20-Poly1305.

    Expects wire format: nonce(24) || tag(16) || ciphertext.
    """
    return totalreclaw_core.decrypt(encrypted_base64, encryption_key)


# ---------------------------------------------------------------------------
# Embedding Encryption
# ---------------------------------------------------------------------------


def encrypt_embedding(embedding: list[float], encryption_key: bytes) -> str:
    """Encrypt embedding: pack as LE half-precision (f16) array -> base64 -> encrypt.

    Production embeddings are unit-normalized floats in ~[-1, 1] (Harrier
    640-dim), all representable in IEEE-754 half precision. struct's ``'e'``
    format code packs IEEE-754 half, halving the embedding portion of the
    stored blob (2560B -> 1280B for a 640-dim vector) at no retrieval-quality
    cost (round-trip cosine p99 = 1.0; see research/2026-07-06-f16-...-poc.md).
    """
    # #479 Part B: prefer the core codec when the installed totalreclaw_core
    # wheel exposes it (canonical rules + fail-closed NaN/inf/overflow guard —
    # deliberately stricter than this struct fallback, see core's
    # embedding_codec.rs). Same prefer-core-with-fallback pattern as
    # segment_sessions: no release-order dependency on the core wheel.
    core_encode = getattr(totalreclaw_core, "encode_embedding_canonical", None)
    if core_encode is not None:
        return encrypt(core_encode(list(embedding)), encryption_key)
    buf = struct.pack(f"<{len(embedding)}e", *embedding)
    return encrypt(base64.b64encode(buf).decode("ascii"), encryption_key)


def vector_for_rewrite(
    stored: Optional[str], encryption_key: bytes, embed: Callable[[], list[float]]
) -> tuple[Optional[list[float]], Optional[str]]:
    """The vector of a memory that is written again with the same text.

    The stored one is kept as it is; the model (``embed``) is only asked when
    there is none, or when it cannot be read. ``(None, None)``: there never was
    one and there is no model. Raises ``ValueError`` when a stored one would be
    lost.
    """
    if stored:
        try:
            vector = decrypt_embedding(stored, encryption_key)
            if len(vector) == EMBEDDING_DIMS:
                return vector, stored
        except Exception:
            pass  # unreadable: the model makes a new one
    try:
        vector = embed()
        return vector, encrypt_embedding(vector, encryption_key)
    except Exception:
        if stored:
            raise ValueError(
                "its stored search vector cannot be read and the search model is not available"
            ) from None
        return None, None


def decrypt_embedding(
    encrypted_embedding: str, encryption_key: bytes
) -> list[float]:
    """Decrypt embedding back to float array, inferring dtype from byte length.

    The dtype is keyed on the fixed production dim rather than a wire marker
    (a header byte would break legacy f32 decode):

      - ``len(buf) == EMBEDDING_DIMS * 2`` -> f16 (new 640-dim writes, 1280B).
        Production embeddings are ALWAYS 640-dim, so a 1280B buffer can only be
        a new f16 write — the length alone is unambiguous here.
      - otherwise -> f32 (legacy 640-dim blobs written before this change at
        2560B, AND any non-640-dim vector such as the 1024-dim test fixture).

    This guarantees every pre-existing f32 embedding on-chain still decodes
    (2560B -> f32) while new 640-dim writes are f16 (1280B).

    Raises ``ValueError`` for a vector with a number that is not finite: core
    refuses such a value in its input, so one stored row would fail every
    forget and write. Callers go on without a vector.
    """
    vector = _decode_embedding(encrypted_embedding, encryption_key)
    if not all(math.isfinite(v) for v in vector):
        raise ValueError("embedding holds a number that is not finite")
    return vector


def _decode_embedding(encrypted_embedding: str, encryption_key: bytes) -> list[float]:
    """The stored numbers, in any of the formats above."""
    # The OpenClaw plugin stores the sealed vector as hex, the others as
    # base64. Base64 of sealed bytes is never made of hex digits only.
    hex_part = encrypted_embedding.removeprefix("0x")
    if re.fullmatch(r"[0-9a-fA-F]+", hex_part) and len(hex_part) % 2 == 0:
        encrypted_embedding = base64.b64encode(bytes.fromhex(hex_part)).decode("ascii")
    decrypted_payload = decrypt(encrypted_embedding, encryption_key)

    # #479 Part B: universal decode. Prefer the core decoder when available;
    # the local fallback implements the same dispatch, INCLUDING the legacy
    # TS-plugin JSON-array format this client previously could not read at
    # all (base64.b64decode choked on "[0.1, ...]" — the Hermes-reading-
    # plugin-facts half of the parity bug).
    core_decode = getattr(totalreclaw_core, "decode_embedding_universal", None)
    if core_decode is not None:
        return [float(v) for v in core_decode(decrypted_payload)]

    trimmed = decrypted_payload.strip()
    if trimmed.startswith("["):
        # Legacy TS plugin format: JSON float array.
        parsed = json.loads(trimmed)
        if not isinstance(parsed, list) or not all(
            isinstance(v, (int, float)) and not isinstance(v, bool) for v in parsed
        ):
            raise ValueError("JSON embedding payload is not an array of numbers")
        return [float(v) for v in parsed]

    buf = base64.b64decode(trimmed, validate=True)
    if len(buf) == EMBEDDING_DIMS * 2:
        # Canonical f16 write (640-dim). Upcast half -> Python float.
        return list(struct.unpack(f"<{len(buf) // 2}e", buf))
    if len(buf) % 4 == 0:
        # Legacy f32 blob (any dim, incl. pre-change 640-dim + non-production dims).
        count = len(buf) // 4
        return list(struct.unpack(f"<{count}f", buf))
    raise ValueError(
        f"decoded embedding buffer has length {len(buf)} (expected "
        f"{EMBEDDING_DIMS * 2} for f16, or a multiple of 4 for f32)"
    )
