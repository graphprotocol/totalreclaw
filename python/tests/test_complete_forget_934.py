"""Complete forget on Hermes (#934, spec docs/specs/totalreclaw/complete-forget.md
section 4): one vault read, one atomic batch, and an honest result.

A real ``TotalReclaw`` client runs against an in-memory vault: rows hold real
ciphertext, writes are decoded from the protobuf the client built.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import math
import re
import threading
import uuid
from unittest.mock import patch

import httpx
import pytest

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.crypto import decrypt, decrypt_embedding, encrypt, encrypt_embedding
from totalreclaw.pii import note_turn_completed
from totalreclaw.relay import RelayWriteQuotaExceeded
from totalreclaw.userop import UserOpAmbiguousError, UserOpRevertedError

from .fakes.fake_dataedge import _decode
from .test_forget_sticks_605 import SA, TEST_MNEMONIC, _extract_returning

SCUBA = "User wants to get a scuba diving certification"
BIRDS = "User enjoys birdwatching on weekends"
MIXED = "User enjoys birdwatching on weekends, plays chess online and bakes sourdough bread"
PIZZA = "User's favourite pizza topping is mushroom"
SECRET_WORDS = ("scuba", "birdwatching")

#: ``createdAt`` of a row is public and differs from the date inside the blob.
BLOB_DATE = "2026-03-01T10:00:00.000Z"
PUBLIC_SECONDS = 1_780_000_000


def fake_embedding(text: str) -> list[float]:
    """640-d stand-in for Harrier: one axis per word of the text, so texts that
    share few words are far apart."""
    v = [0.0] * 640
    for word in re.findall(r"[a-z]+", text.lower()):
        v[int(hashlib.sha256(word.encode()).hexdigest(), 16) % 640] += 1.0
    v[639] += 0.1
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v]


class Vault:
    def __init__(self, client):
        self.keys = client.keys
        self.rows: dict[str, dict] = {}
        self.sends: list[list[dict]] = []  # decoded payloads of each batch
        self.reads = 0
        self.profiles: list = []
        self.fail_read = None  # exception or error body for the next sweep read
        self.send_errors: list = []  # one per send; None = the write lands
        self.after_read = None  # async hook, once, after the first sweep page
        self.before_apply = None  # async hook, once, inside the first send

    # -- content -------------------------------------------------------------
    def add(self, text, *, kind="claim", pinned=False, metadata=None, extra=None,
            embedding=True, created=PUBLIC_SECONDS, fact_id=None):
        fact_id = fact_id or str(uuid.uuid4())
        blob = {
            "id": fact_id, "text": text, "type": kind,
            "source": "derived" if kind == "summary" else "user",
            "created_at": BLOB_DATE, "schema_version": "1.0",
        }
        if pinned:
            blob["pin_status"] = "pinned"
        if metadata:
            blob["metadata"] = metadata
        blob.update(extra or {})
        self.rows[fact_id] = {
            "blob": self._seal(json.dumps(blob)),
            "emb": encrypt_embedding(fake_embedding(text), self.keys.encryption_key) if embedding else None,
            "active": True, "createdAt": created,
        }
        return fact_id

    def crystal(self, text, **meta):
        return self.add(text, kind="summary", metadata={"subtype": "session_crystal", **meta})

    def _seal(self, plaintext):
        return "0x" + base64.b64decode(encrypt(plaintext, self.keys.encryption_key)).hex()

    def open(self, fact_id):
        raw = bytes.fromhex(self.rows[fact_id]["blob"][2:])
        return json.loads(decrypt(base64.b64encode(raw).decode(), self.keys.encryption_key))

    def active_texts(self):
        return sorted(self.open(i)["text"] for i, r in self.rows.items() if r["active"])

    # -- subgraph ------------------------------------------------------------
    def _row(self, fact_id):
        r = self.rows[fact_id]
        return {
            "id": fact_id, "owner": SA, "encryptedBlob": r["blob"], "encryptedEmbedding": r["emb"],
            "createdAt": str(r["createdAt"]), "timestamp": str(r["createdAt"] + 50),
            "isActive": r["active"],
        }

    async def query_subgraph(self, query, variables, chain=None):
        if "ids" in variables:
            return {"data": {"facts": [self._row(i) for i in variables["ids"] if i in self.rows]}}
        assert "id_gt" in query and "errors" not in variables
        self.reads += 1
        if self.fail_read is not None:
            if isinstance(self.fail_read, Exception):
                raise self.fail_read
            return self.fail_read
        ids = sorted(i for i, r in self.rows.items() if r["active"] and i > variables["lastId"])
        page = {"data": {"facts": [self._row(i) for i in ids[: variables["first"]]]}}
        hook, self.after_read = self.after_read, None
        if hook:
            await hook()
        return page

    # -- chain ---------------------------------------------------------------
    async def send_batch(self, *, protobuf_payloads, **kw):
        self.profiles.append(kw.get("profile"))
        ops = []
        for payload in protobuf_payloads:
            f = _decode(payload)
            tombstone = f[6][0] < 0.3
            ops.append({
                "id": f[1][0].decode(), "tombstone": tombstone, "timestamp": f[2][0].decode(),
                "blob": None if tombstone else "0x" + f[4][0].hex(),
                "tags": [t.decode() for t in f.get(5, [])],
                "fp": f[10][0].decode() if 10 in f else "",
                "emb": f[13][0].decode() if 13 in f else None,
            })
        self.sends.append(ops)
        error = self.send_errors.pop(0) if self.send_errors else None
        if error is not None:
            raise error
        hook, self.before_apply = self.before_apply, None
        if hook:
            await hook()
        for op in ops:
            if op["tombstone"]:
                if op["id"] in self.rows:
                    self.rows[op["id"]]["active"] = False
            else:
                self.rows[op["id"]] = {
                    "blob": op["blob"], "emb": op["emb"], "active": True,
                    "createdAt": PUBLIC_SECONDS + 10_000,
                }
        return "0x" + "cd" * 32


async def _indexed(*a, **kw):
    return True


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    from totalreclaw.client import TotalReclaw
    from totalreclaw.hermes.state import PluginState

    client = TotalReclaw(recovery_phrase=TEST_MNEMONIC, wallet_address=SA)
    client._registered = True
    client._chain_id_resolved = True
    client._chain_id = 100
    state = PluginState()
    state._client = client
    vault = Vault(client)
    client._relay.query_subgraph = vault.query_subgraph
    patches = [
        patch("totalreclaw.forget_op.build_and_send_userop_batch", new=vault.send_batch),
        patch("totalreclaw.retype_setscope.build_and_send_userop_batch", new=vault.send_batch),
        patch("totalreclaw.operations.build_and_send_userop_batch", new=vault.send_batch),
        patch("totalreclaw.confirm_indexed.confirm_indexed", new=_indexed),
        patch("totalreclaw.embedding.get_embedding", new=fake_embedding),
        patch("totalreclaw.retype_setscope.get_embedding", new=fake_embedding),
        patch("totalreclaw.operations.get_embedding", new=fake_embedding, create=True),
    ]
    for p in patches:
        p.start()
    yield state, client, vault
    for p in patches:
        p.stop()


@pytest.fixture
def seeded(env):
    state, client, vault = env
    ids = {
        "scuba": vault.add(SCUBA),
        "copy": vault.add(SCUBA + "."),
        "birds": vault.add(BIRDS),
        "mixed": vault.add(MIXED),
        "pizza": vault.add(PIZZA),
        "crystal": vault.add(
            "Planned a trip budget. The user wants to get a scuba diving certification.",
            kind="summary",
            metadata={
                "subtype": "session_crystal", "session_id": "s-1",
                "topics_discussed": ["scuba diving certification", "trip budget"],
            },
            extra={"scope": "personal", "importance": 8, "confidence": 0.8,
                   "volatility": "stable", "agent_name": "John", "embedding_model_id": "m1",
                   "expires_at": "2027-01-01T00:00:00.000Z"},
        ),
    }
    return state, client, vault, ids


def _forget(state, fact_id, **args):
    from totalreclaw.hermes import tools

    return json.loads(run_sync(tools.forget({"fact_id": fact_id, **args}, state)))


def _ledger_ids(client):
    return [e["id"] for e in client.forget_ledger.entries()]


# -- the forget itself -------------------------------------------------------


def test_forget_removes_copies_and_cleans_summaries(seeded):
    state, client, vault, ids = seeded
    old = vault.open(ids["crystal"])

    out = _forget(state, ids["scuba"])

    assert out["deleted"] is True and out["complete"] is True, out
    assert "reason" not in out or out["reason"] is None
    assert out["also_removed"] == [ids["copy"]]
    assert not any("scuba" in t.lower() for t in vault.active_texts())
    assert vault.rows[ids["pizza"]]["active"] and vault.rows[ids["birds"]]["active"]
    # One batch: two tombstones, then the summary pair.
    assert len(vault.sends) == 1 and vault.reads == 1
    assert out["writes_used"] == len(vault.sends[0]) == 4
    assert vault.profiles == ["interactive"]
    assert out["user_note"].startswith("Removed from your memories.")
    assert "public blockchain" in out["user_note"]

    [item] = out["rewritten"]
    assert item["id"] == ids["crystal"] and item["dropped"]
    new = vault.open(item["new_id"])
    assert new["id"] == item["new_id"] and new["superseded_by"] == ids["crystal"]
    for key in ("type", "source", "scope", "volatility", "importance", "confidence",
                "created_at", "expires_at", "agent_name", "embedding_model_id", "schema_version"):
        assert new[key] == old[key], key
    assert new["metadata"]["session_id"] == "s-1"
    assert new["metadata"]["topics_discussed"] == ["trip budget"]
    [written] = [o for o in vault.sends[0] if not o["tombstone"]]
    assert written["timestamp"] == "2026-05-28T20:26:40.000Z"  # createdAt, not the blob date
    assert written["fp"] and written["tags"] and written["emb"]
    emb = decrypt_embedding(written["emb"], client.keys.encryption_key)
    assert len(emb) == len(fake_embedding(new["text"]))
    assert _ledger_ids(client) == [ids["scuba"]]
    assert "scuba" in out["next_step"] or "removed from session summaries" in out["next_step"]


def test_mixed_fact_stays_in_remaining_and_a_second_forget_finishes(seeded):
    state, client, vault, ids = seeded

    out = _forget(state, ids["birds"])

    assert out["deleted"] is True and out["complete"] is False and out["reason"] == "remaining"
    assert [r["id"] for r in out["remaining"]] == [ids["mixed"]]
    assert out["remaining"][0]["text"] == MIXED and out["remaining_count"] == 1
    assert "Forget the same id again" in out["next_step"]

    vault.rows[ids["mixed"]]["active"] = False  # saved again without it
    vault.add("User plays chess online and bakes sourdough bread")
    again = _forget(state, ids["birds"])

    assert again["deleted"] is True and again["complete"] is True, again
    assert again["writes_used"] == 0 and len(vault.sends) == 1


def test_a_repeated_forget_writes_nothing(seeded):
    state, client, vault, ids = seeded
    _forget(state, ids["scuba"])
    again = _forget(state, ids["scuba"])
    assert again["deleted"] is True and again["writes_used"] == 0 and again["complete"] is True, again
    assert len(vault.sends) == 1


def test_an_emptied_summary_is_reported(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    crystal = vault.crystal("The user wants to get a scuba diving certification.")

    out = _forget(state, target)

    [item] = out["rewritten"]
    assert item == {"id": crystal, "new_id": None, "dropped": item["dropped"]} and item["dropped"]
    assert vault.rows[crystal]["active"] is False and out["complete"] is True


def test_paging_reads_every_row(seeded, monkeypatch):
    state, client, vault, ids = seeded
    monkeypatch.setattr("totalreclaw.forget_op.PAGE_SIZE", 2)
    out = _forget(state, ids["scuba"])
    assert out["complete"] is True and vault.reads == 4
    assert not any("scuba" in t.lower() for t in vault.active_texts())


@pytest.mark.parametrize("failure", [
    httpx.ConnectError("no network"),
    {"errors": [{"message": "indexing error"}]},
    {"data": None},
])
def test_a_failed_read_changes_nothing(seeded, failure):
    state, client, vault, ids = seeded
    vault.fail_read = failure

    out = _forget(state, ids["scuba"])

    assert out["deleted"] is False and out["complete"] is False
    assert out["reason"] == "reads_unavailable" and out["user_note"] == "Nothing was removed."
    assert not vault.sends and _ledger_ids(client) == []


def test_a_paused_read_passes_retry_after_on(seeded):
    state, client, vault, ids = seeded
    error = RuntimeError("paused")
    error.retry_after_s = 90.0
    vault.fail_read = error
    assert _forget(state, ids["scuba"])["retry_after"] == 90


# -- pinned, summary and unknown targets --------------------------------------


def test_a_pinned_target_needs_the_users_yes(env):
    state, client, vault = env
    target = vault.add(SCUBA, pinned=True)

    first = _forget(state, target)
    assert first["confirmation_required"] == "pinned_forget" and not vault.sends
    assert _ledger_ids(client) == []

    note_turn_completed()
    out = _forget(state, target, confirm_token=first["confirm_token"])
    assert out["deleted"] is True and out["was_pinned"] is True


def test_a_pinned_copy_is_not_removed(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    pinned = vault.add(SCUBA, pinned=True)
    out = _forget(state, target)
    assert out["complete"] is False and [r["id"] for r in out["remaining"]] == [pinned]
    assert out["remaining"][0]["pinned"] is True and vault.rows[pinned]["active"]


def test_forgetting_a_summary_covers_only_the_summary(seeded):
    state, client, vault, ids = seeded
    digest = vault.add("User profile: wants to get a scuba diving certification",
                       kind="summary", extra={"c": "dig"}, embedding=False)

    out = _forget(state, ids["crystal"])

    assert out["deleted"] is True and out["complete"] is True
    assert vault.rows[ids["scuba"]]["active"] and not vault.rows[ids["crystal"]]["active"]
    assert not vault.rows[digest]["active"]
    assert "Facts from that session are still stored" in out["next_step"]
    assert _ledger_ids(client) == []


def test_unknown_and_foreign_ids(seeded):
    state, client, vault, ids = seeded
    out = _forget(state, "no-such-id")
    assert out == {"deleted": False, "fact_id": "no-such-id", "error": "Memory not found"}
    foreign = "0x" + "11" * 20 + ":" + ids["scuba"]
    assert "error" in _forget(state, foreign)
    assert not vault.sends


def test_the_composite_id_is_accepted(seeded):
    state, client, vault, ids = seeded
    out = _forget(state, f"{SA}:{ids['scuba']}")
    assert out["deleted"] is True and out["fact_id"] == ids["scuba"]


# -- unreadable rows and the ledger -------------------------------------------


def test_an_unreadable_row_means_not_fully_checked(seeded):
    state, client, vault, ids = seeded
    vault.rows["zz-bad"] = {"blob": "0x" + "ab" * 40, "emb": None, "active": True, "createdAt": 1}
    vault.rows["zz-stub"] = {"blob": "0x00", "emb": None, "active": True, "createdAt": 1}

    out = _forget(state, ids["scuba"])

    assert out["complete"] is False and out["reason"] == "unreadable" and out["unreadable"] == 1
    assert out["deleted"] is True


def test_an_unreadable_target_changes_nothing(seeded):
    state, client, vault, ids = seeded
    vault.rows[ids["scuba"]]["blob"] = "0x" + "ab" * 40
    out = _forget(state, ids["scuba"])
    assert out["deleted"] is False and out["reason"] == "unreadable" and not vault.sends


def test_a_ledger_that_cannot_be_written_is_never_complete(seeded, monkeypatch):
    state, client, vault, ids = seeded
    monkeypatch.setattr("totalreclaw.forget_guard.ForgetLedger.record", lambda *a, **k: False)
    out = _forget(state, ids["scuba"])
    assert out["deleted"] is True and out["complete"] is False and out["reason"] == "ledger"


# -- the batch -----------------------------------------------------------------


@pytest.mark.parametrize("error,reason", [
    (RuntimeError("Batch UserOp submission failed: -32500"), "write_failed"),
    (UserOpRevertedError("reverted"), "write_failed"),
    (RelayWriteQuotaExceeded(
        httpx.Response(403, request=httpx.Request("POST", "https://x"))), "quota"),
])
def test_a_refused_batch_gives_one_more_send_with_the_target_alone(seeded, error, reason):
    state, client, vault, ids = seeded
    vault.send_errors = [error]

    out = _forget(state, ids["scuba"])

    assert len(vault.sends) == 2
    assert [o["id"] for o in vault.sends[1]] == [ids["scuba"]] and vault.sends[1][0]["tombstone"]
    assert out["deleted"] is True and out["complete"] is False and out["reason"] == reason
    assert {r["id"] for r in out["remaining"]} == {ids["copy"], ids["crystal"]}
    assert out["writes_used"] == 1 and out["rewritten"] == [] and out["also_removed"] == []
    assert vault.rows[ids["copy"]]["active"]


def test_nothing_removed_when_the_target_alone_is_refused(seeded):
    state, client, vault, ids = seeded
    vault.send_errors = [RuntimeError("no"), RuntimeError("no")]
    out = _forget(state, ids["scuba"])
    assert len(vault.sends) == 2 and out["deleted"] is False and out["reason"] == "write_failed"
    assert out["user_note"] == "Nothing was removed." and _ledger_ids(client) == []


def test_a_refused_target_only_batch_is_not_sent_twice(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.send_errors = [RuntimeError("no")]
    out = _forget(state, target)
    assert len(vault.sends) == 1 and out["deleted"] is False and _ledger_ids(client) == []


@pytest.mark.parametrize("error", [
    UserOpAmbiguousError("unknown"), httpx.ReadTimeout("timeout"),
])
def test_an_unknown_outcome_sends_nothing_more(seeded, error):
    state, client, vault, ids = seeded
    vault.send_errors = [error]
    out = _forget(state, ids["scuba"])
    assert len(vault.sends) == 1
    assert out["deleted"] is False and out["reason"] == "write_unknown"
    assert out["writes_used"] == 0
    assert _ledger_ids(client) == [ids["scuba"]]


# -- races and recent writes ---------------------------------------------------


def test_a_row_retyped_during_the_read_is_swept_too(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    other = vault.add(SCUBA)
    retyped = {}

    async def retype():
        retyped.update(await client.retype(other, "preference"))

    vault.after_read = retype
    out = _forget(state, target)

    assert retyped["success"] is True
    assert vault.rows[retyped["new_fact_id"]]["active"] is False
    assert out["complete"] is True and vault.active_texts() == [], out


def test_a_retype_that_copies_a_row_while_the_forget_plans_is_listed(env):
    """The retype registers its copy after the forget has taken its rows and
    before the forget marks them: only the final check can see it."""
    state, client, vault = env
    target = vault.add(SCUBA)
    other = vault.add(SCUBA)
    retyped = {}
    from totalreclaw import forget_op

    real_plan = forget_op.plan_forget_sweep

    def plan_while_retyping(*args):
        worker = threading.Thread(
            target=lambda: retyped.update(asyncio.run(client.retype(other, "preference")))
        )
        worker.start()
        worker.join()
        return real_plan(*args)

    with patch("totalreclaw.forget_op.plan_forget_sweep", new=plan_while_retyping):
        out = _forget(state, target)

    assert retyped["success"] is True
    assert vault.rows[retyped["new_fact_id"]]["active"] is True
    assert out["complete"] is False and out["reason"] == "remaining", out
    assert [r["id"] for r in out["remaining"]] == [retyped["new_fact_id"]]


def test_a_retype_that_starts_during_the_batch_is_refused(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    retyped = {}

    async def retype():
        retyped.update(await client.retype(target, "preference"))

    vault.before_apply = retype
    out = _forget(state, target)

    assert retyped["success"] is False
    assert out["complete"] is True and vault.active_texts() == []


def test_a_pin_of_a_forgotten_row_is_refused_while_the_subgraph_lags(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    _forget(state, target)
    vault.rows[target]["active"] = True  # the subgraph still lists it
    result = run_sync(client.pin_fact(target))
    assert result["success"] is False and len(vault.sends) == 1


def test_a_write_the_subgraph_does_not_list_yet_is_swept(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    with patch("totalreclaw.operations.build_and_send_userop", new=_accept):
        fresh = run_sync(client.remember(SCUBA))

    out = _forget(state, target)

    assert out["also_removed"] == [fresh], out


async def _accept(**kw):
    return "0x" + "ee" * 32


# -- it does not come back -----------------------------------------------------


def test_a_later_extraction_does_not_bring_it_back(seeded):
    from totalreclaw.agent.lifecycle import auto_extract

    state, client, vault, ids = seeded
    _forget(state, ids["scuba"])
    stored: list = []

    async def remember_batch(facts, **kw):
        stored.extend(f["text"] for f in facts)
        return [str(uuid.uuid4()) for _ in facts]

    async def passthrough(facts, *a, **kw):
        return facts

    client.remember_batch = remember_batch
    state.add_message("user", "What did we plan for the trip?")
    state.add_message("assistant", "You want to get a scuba diving certification.")
    with _extract_returning([(SCUBA, "claim")]), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough), \
         patch("totalreclaw.agent.lifecycle._fetch_recent_memories", new=lambda *a, **k: []):
        assert auto_extract(state) == []
    assert stored == []


def test_logs_carry_no_memory_text(seeded, caplog):
    state, client, vault, ids = seeded
    with caplog.at_level(logging.DEBUG):
        _forget(state, ids["scuba"])
        vault.send_errors = [RuntimeError("no")]
        _forget(state, ids["birds"])
    for word in SECRET_WORDS:
        assert word not in caplog.text.lower()


def test_the_built_in_memory_mirror_forget_stays_single_row(seeded):
    from totalreclaw.hermes import tools

    state, client, vault, ids = seeded
    with patch.object(client, "complete_forget", side_effect=AssertionError("no sweep")), \
         patch("totalreclaw.client.forget_fact", new=_forget_ok):
        out = json.loads(run_sync(tools.forget({"fact_id": ids["scuba"]}, state, _from_mirror=True)))
    assert out["deleted"] is True and _ledger_ids(client) == []


async def _forget_ok(*a, **kw):
    return True
