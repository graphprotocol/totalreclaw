"""Writes decision-log-v1.json (#1020): the row format of decisions.jsonl and
which rows a forget removes. Run with a totalreclaw_core installed:

    python tests/parity/fixtures/generate-decision-log-v1.py

The ciphertexts change on each run (random nonce); every client must read them.
"""
import json
from pathlib import Path

import totalreclaw_core

KEY = "07" * 32
OTHER_KEY = "09" * 32
OWNER = "0x1234567890abcdef1234567890abcdef12345678"


def claim(text: str) -> str:
    return json.dumps({"t": text, "c": "pref"}, separators=(",", ":"))


def seal(text: str, key: str = KEY) -> str:
    return totalreclaw_core.encrypt(claim(text), bytes.fromhex(key))


def row(loser: str, winner: str, **extra) -> str:
    fields = {
        "ts": 1777000000, "entity_id": "e", "new_claim_id": winner, "existing_claim_id": loser,
        "similarity": 0.5, "action": "supersede_existing", "mode": "active",
    }
    return json.dumps({**fields, **extra}, separators=(",", ":"))


EDITOR = "I use Neovim as my editor"
lines = {
    "loser_is_l": row("l", "w", loser_claim_enc=seal(EDITOR)),
    "same_text_other_id": row("older", "l", loser_claim_enc=seal("i use  neovim as my editor")),
    "same_text_readable": row("plain", "w2", loser_claim_json=claim(EDITOR)),
    "winner_is_l": row("kept", "l", loser_claim_enc=seal("My dog is called Rex")),
    "other_account": row("theirs", "w3", loser_claim_enc=seal(EDITOR, OTHER_KEY)),
    "v2_loser": row(f"{OWNER}:l", "w4"),
    "not_an_object": '...editor","mode":"active"}',
}
fixture = {
    "key_hex": KEY,
    "owner": OWNER,
    "claim_json": claim(EDITOR),
    "loser_claim_enc": seal(EDITOR),
    "lines": lines,
    "forget_cases": [
        {
            "name": "by id and by text; the winner's id does not count",
            "ids": ["l"],
            "text": EDITOR,
            "kept": ["winner_is_l", "other_account"],
            "unopened": 1,
        },
        {
            "name": "by id only, the text being unknown",
            "ids": ["l"],
            "text": None,
            "kept": ["same_text_other_id", "same_text_readable", "winner_is_l", "other_account"],
            "unopened": 0,
        },
    ],
}
path = Path(__file__).with_name("decision-log-v1.json")
path.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
