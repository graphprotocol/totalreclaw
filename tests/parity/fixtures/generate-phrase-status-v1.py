#!/usr/bin/env python3
"""Write ``phrase-status-v1.json`` and ``phrase-canonical-v1.json`` (#926, #944).

Independent of the core under test: BIP-39 comes from the ``mnemonic`` package,
EOAs from ``eth_account``, NFKD from ``unicodedata`` and HKDF from the stdlib.
The one core input is ``phrase-derivation-frozen-v1.json``: the output of the
last core release before #926. ``t_core`` is copied from it, and this script
checks it against its own computation.

    pip install mnemonic==0.21 eth-account==0.14.0
    python3 tests/parity/fixtures/generate-phrase-status-v1.py

Only public BIP-39 test vectors (the all-zero entropy phrase of each length)
and forms of them. Never a real phrase.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import unicodedata
from pathlib import Path

from eth_account import Account
from eth_account.hdaccount import key_from_seed
from mnemonic import Mnemonic

HERE = Path(__file__).parent
ENGLISH = Mnemonic("english")
EOA_PATH = "m/44'/60'/0'/0/0"
Account.enable_unaudited_hdwallet_features()

# Rust's char::is_whitespace (Unicode White_Space). Python's str.isspace() and
# JavaScript's \s are both different sets, so it is spelled out.
WHITE_SPACE = (
    "\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)
# The ends that `valid` may have. Not U+0085: Rust and Python trim it, but
# JavaScript trim() keeps it and would derive another vault.
ORDINARY_ENDS = WHITE_SPACE.replace("\x85", "")


def canonical_phrase(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text)
    return " ".join(p for p in re.split(f"[{re.escape(WHITE_SPACE)}]+", nfkd) if p)


def phrase_status(text: str) -> str:
    canonical = canonical_phrase(text)
    words = canonical.split(" ")
    if len(words) not in (12, 15, 18, 21, 24) or any(w not in ENGLISH.wordlist for w in words):
        return "invalid"
    if not ENGLISH.check(canonical):
        return "bad_checksum"
    return "valid" if text.strip(ORDINARY_ENDS) == canonical else "non_canonical_whitespace"


def zero_entropy(n_words: int) -> str:
    """The BIP-39 phrase of all-zero entropy for this length."""
    return ENGLISH.to_mnemonic(bytes(n_words // 3 * 4))


W12 = zero_entropy(12).split(" ")
P12 = " ".join(W12)


def abandon(n: int, last: str = "abandon") -> str:
    return " ".join(["abandon"] * (n - 1) + [last])


def at(index: int, sep: str, words: list[str] = W12) -> str:
    """``words`` with ``sep`` instead of the space after word ``index``."""
    return " ".join(words[:index]) + sep + " ".join(words[index:])


# Checksum-valid: the first word that completes ten times "abandon" and "offer".
_OFFER = next(
    p
    for p in (" ".join(["abandon"] * 10 + ["offer", w]) for w in ENGLISH.wordlist)
    if ENGLISH.check(p)
)
LIGATURE = _OFFER.replace("offer", "o\ufb00er")

FORMS = {
    "a": " ".join(W12[:3]) + "  " + " ".join(W12[3:7]) + "\t" + " ".join(W12[7:]),
    "b": "\xa0".join(W12),
    "c": at(4, "\xa0"),
    "d": "\x85" + P12,
}

# (name, phrase, expected status). The expected value is written by hand; the
# independent implementation above must agree with it.
STATUS_CASES = [
    ("valid_12", P12, "valid"),
    ("valid_24", zero_entropy(24), "valid"),
    ("bad_checksum_12", abandon(12), "bad_checksum"),
    ("bad_checksum_24", abandon(24), "bad_checksum"),
    ("unknown_word", abandon(12, "notaword"), "invalid"),
    ("wrong_count_11", abandon(11), "invalid"),
    ("valid_15", zero_entropy(15), "valid"),
    ("extra_whitespace", FORMS["a"], "non_canonical_whitespace"),
    ("no_break_space", FORMS["c"], "non_canonical_whitespace"),
    ("next_line_character", at(4, "\x85"), "non_canonical_whitespace"),
    ("leading_and_trailing_whitespace", " " + P12 + "\n", "valid"),
    ("bad_checksum_extra_whitespace", at(3, "  ", ["abandon"] * 12), "bad_checksum"),
    ("bad_checksum_15", " ".join(zero_entropy(15).split(" ")[:-1] + ["about"]), "bad_checksum"),
    ("upper_case", P12.upper(), "invalid"),
    # Beyond the spec table.
    ("valid_18", zero_entropy(18), "valid"),
    ("valid_21", zero_entropy(21), "valid"),
    ("newline_between_words", at(6, "\n"), "non_canonical_whitespace"),
    ("crlf_between_words", at(6, "\r\n"), "non_canonical_whitespace"),
    ("no_break_space_everywhere", FORMS["b"], "non_canonical_whitespace"),
    ("line_separator", at(4, "\u2028"), "non_canonical_whitespace"),
    ("paragraph_separator", at(4, "\u2029"), "non_canonical_whitespace"),
    ("ideographic_space", at(4, "\u3000"), "non_canonical_whitespace"),
    ("leading_next_line", FORMS["d"], "non_canonical_whitespace"),
    ("trailing_next_line", P12 + "\x85", "non_canonical_whitespace"),
    ("leading_no_break_space", "\xa0" + P12, "valid"),
    # U+FEFF and U+200B are not White_Space: they stay part of a word.
    ("leading_byte_order_mark", "\ufeff" + P12, "invalid"),
    ("byte_order_mark_between_words", at(4, "\ufeff"), "invalid"),
    ("zero_width_space", at(4, "\u200b "), "invalid"),
    # NFKD also folds compatibility letters, not only whitespace.
    ("fullwidth_word", " ".join(W12[:-1] + ["\uff41\uff42\uff4f\uff55\uff54"]), "non_canonical_whitespace"),
    ("nfc_accented_word", " ".join(W12[:-1] + [unicodedata.normalize("NFC", "about\u00e9")]), "invalid"),
    ("nfd_accented_word", " ".join(W12[:-1] + [unicodedata.normalize("NFD", "about\u00e9")]), "invalid"),
    ("too_many_words_27", abandon(27), "invalid"),
    ("empty", "", "invalid"),
    ("whitespace_only", " \t\xa0\n", "invalid"),
    ("vertical_tab", at(4, "\x0b"), "non_canonical_whitespace"),
    ("form_feed", at(4, "\x0c"), "non_canonical_whitespace"),
    ("carriage_return", at(4, "\r"), "non_canonical_whitespace"),
    ("ogham_space", at(4, "\u1680"), "non_canonical_whitespace"),
    ("narrow_no_break_space", at(4, "\u202f"), "non_canonical_whitespace"),
    ("medium_mathematical_space", at(4, "\u205f"), "non_canonical_whitespace"),
    # Python's str.strip() removes U+001C to U+001F. Rust and JavaScript do not.
    ("file_separator", at(4, "\x1c"), "invalid"),
    ("group_separator", at(4, "\x1d"), "invalid"),
    ("record_separator", at(4, "\x1e"), "invalid"),
    ("unit_separator", at(4, "\x1f"), "invalid"),
    ("leading_file_separator", "\x1c" + P12, "invalid"),
    ("nul_between_words", at(4, "\x00"), "invalid"),
    ("zero_width_non_joiner", at(4, "\u200c "), "invalid"),
    ("zero_width_joiner", at(4, "\u200d "), "invalid"),
    ("mongolian_vowel_separator", "\u180e" + P12, "invalid"),
    ("mixed_case", "A" + P12[1:], "invalid"),
    # "offer" typed with the ff ligature; NFKD folds it.
    ("ligature", LIGATURE, "non_canonical_whitespace"),
    ("bad_checksum_18", abandon(18), "bad_checksum"),
    ("bad_checksum_21", abandon(21), "bad_checksum"),
    # A valid phrase of another BIP-39 language (all-zero entropy, Spanish).
    ("valid_spanish", Mnemonic("spanish").to_mnemonic(bytes(16)), "invalid"),
]


def hkdf(ikm: bytes, salt: bytes, info: bytes) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    return hmac.new(prk, info + b"\x01", hashlib.sha256).digest()


def derived(seed: bytes) -> dict:
    salt = seed[:32]
    return {
        "keys": {
            "salt": salt.hex(),
            "auth_key": hkdf(seed, salt, b"totalreclaw-auth-key-v1").hex(),
            "encryption_key": hkdf(seed, salt, b"totalreclaw-encryption-key-v1").hex(),
            "dedup_key": hkdf(seed, salt, b"openmemory-dedup-v1").hex(),
        },
        "lsh_seed": hkdf(seed, salt, b"openmemory-lsh-seed-v1").hex(),
    }


def t_core(phrase: str) -> dict:
    """Trim, then PBKDF2 over the raw text (what core does with a stored phrase)."""
    seed = hashlib.pbkdf2_hmac("sha512", phrase.strip(WHITE_SPACE).encode(), b"mnemonic", 2048)
    key = key_from_seed(seed, EOA_PATH)
    return derived(seed) | {
        "eoa": {"address": Account.from_key(key).address.lower(), "private_key": key.hex()}
    }


def t_nfkd_eoa(phrase: str):
    """eth_account on the stored string as is; None when it refuses."""
    try:
        return Account.from_mnemonic(phrase, account_path=EOA_PATH).address
    except Exception:  # eth_account raises its own ValidationError
        return None


def build_status() -> dict:
    cases = []
    for name, phrase, status in STATUS_CASES:
        got = phrase_status(phrase)
        assert got == status, f"{name}: independent implementation says {got}, expected {status}"
        cases.append(
            {"name": name, "phrase": phrase, "status": status, "canonical": canonical_phrase(phrase)}
        )
    return {
        "meta": {
            "description": "phrase_status and canonical_phrase (#926 spec section 4.1).",
            "generated_by": "generate-phrase-status-v1.py",
        },
        "cases": cases,
    }


def build_canonical() -> dict:
    frozen = {
        c["name"]: c
        for c in json.loads((HERE / "phrase-derivation-frozen-v1.json").read_text())["cases"]
    }
    frozen_names = {
        "a": "form_a_double_space_and_tab",
        "b": "form_b_nbsp_everywhere",
        "c": "form_c_one_nbsp",
        "d": "form_d_leading_nel",
    }
    seed = ENGLISH.to_seed(P12, passphrase="")
    account = Account.from_mnemonic(P12, account_path=EOA_PATH)
    canonical_input = {"phrase": P12, "seed": seed.hex()} | derived(seed) | {
        "eoa": {"address": account.address.lower(), "private_key": account.key.hex().removeprefix("0x")}
    }

    stored = []
    for form, phrase in FORMS.items():
        release = frozen[frozen_names[form]]
        assert release["phrase"] == phrase, f"form {form}: the frozen phrase differs"
        core_set = {
            "keys": release["strict"],
            "lsh_seed": release["lsh_seed"],
            "eoa": release["eoa"],
        }
        assert t_core(phrase) == core_set, f"form {form}: independent T-core differs from the release"
        assert canonical_phrase(phrase) == P12
        address = t_nfkd_eoa(phrase)
        # eth_account accepts b and c, and refuses a and d as stored.
        assert (address is not None) == (form in ("b", "c")), f"form {form}: unexpected eth_account result"
        entry = {
            "form": form,
            "phrase": phrase,
            "t_core": core_set,
            "t_nfkd": None if address is None else {"eoa_address": address},
        }
        if form == "d":
            # Python's str.strip() removes U+0085, so a caller that strips before
            # eth_account (the Hermes client does) does not see the refusal.
            assert phrase.strip() == P12
            entry["note"] = "t_nfkd is for the stored string as is; Python strip() removes U+0085"
        stored.append(entry)

    return {
        "meta": {
            "description": "Derivation parity (#926 spec section 5, #944).",
            "generated_by": "generate-phrase-status-v1.py",
            "t_core": "core before #926: trim, then PBKDF2 over the raw text",
            "t_nfkd": "eth_account 0.14.0: NFKD, then PBKDF2 (EOA only)",
        },
        "canonical_input": canonical_input,
        "stored_forms": stored,
    }


def write(name: str, data: dict) -> None:
    (HERE / name).write_text(json.dumps(data, indent=2, ensure_ascii=True) + "\n")
    print(f"wrote {name}")


if __name__ == "__main__":
    write("phrase-status-v1.json", build_status())
    write("phrase-canonical-v1.json", build_canonical())
