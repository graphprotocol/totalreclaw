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
from pathlib import Path
import logging
import math
import re
import threading
import uuid
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.crypto import decrypt, decrypt_embedding, encrypt, encrypt_embedding
from totalreclaw.pii import note_turn_completed
from totalreclaw.relay import RelayWriteQuotaExceeded
from totalreclaw import userop
from totalreclaw.userop import NothingSentError, UserOpAmbiguousError, UserOpRevertedError
from totalreclaw import write_gate
from totalreclaw.write_gate import RecentWriteLedger, register_writes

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


def _refusal(message):
    """A refusal as ``userop`` raises it: it gave up before any send."""
    error = RuntimeError(message)
    error.nothing_sent = True
    return error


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
        self.fail_states = False
        self.unlisted: set = set()  # rows the paged read misses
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
            "isActive": r["active"], "indexScheme": 1,
        }

    async def query_subgraph(self, query, variables, chain=None):
        if "ForgetStates" in query and self.fail_states:
            raise httpx.ConnectError("down")
        if "ids" in variables:
            return {"data": {"facts": [self._row(i) for i in variables["ids"] if i in self.rows]}}
        assert "id_gt" in query and "errors" not in variables
        self.reads += 1
        if self.fail_read is not None:
            if isinstance(self.fail_read, Exception):
                raise self.fail_read
            return self.fail_read
        ids = sorted(i for i, r in self.rows.items() if r["active"] and i > variables["lastId"]
                     and i not in self.unlisted)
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
        patch("totalreclaw.embedding.model_files_cached", return_value=True),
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
    assert len(vault.sends) == 1 and vault.reads == 2  # the last one is empty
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
    assert OWN_NOTES["own_notes"] not in json.dumps(first)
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


OWN_NOTES = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/forget-own-notes-v1.json").read_text()
)


def test_a_forget_names_the_agents_own_notes(seeded):
    state, client, vault, ids = seeded
    said = f"{OWN_NOTES['removed_only']} {OWN_NOTES['own_notes']}"
    assert said in _forget(state, ids["scuba"])["next_step"]
    assert said in _forget(state, ids["scuba"])["next_step"]  # a repeated one


def test_an_already_forgotten_id_names_the_agents_own_notes(seeded):
    state, client, vault, ids = seeded
    vault.rows[ids["scuba"]]["active"] = False  # forgotten elsewhere: no list entry here

    out = _forget(state, ids["scuba"])

    assert out["deleted"] is False and out["error"] == "Memory not found", out
    assert f"{OWN_NOTES['replaced']} {OWN_NOTES['own_notes']}" in out["next_step"]
    assert OWN_NOTES["removed_only"] not in out["next_step"]
    assert "Do not save a note about this request." in out["next_step"]


def test_nothing_removed_does_not_name_the_agents_own_notes(seeded):
    state, client, vault, ids = seeded
    assert "next_step" not in _forget(state, "no-such-id")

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
    assert out["user_note"] == "This memory cannot be read here and was not removed."


def test_a_ledger_that_cannot_be_written_is_never_complete(seeded, monkeypatch):
    state, client, vault, ids = seeded
    monkeypatch.setattr("totalreclaw.forget_guard.ForgetLedger.record", lambda *a, **k: False)
    out = _forget(state, ids["scuba"])
    assert out["deleted"] is True and out["complete"] is False and out["reason"] == "ledger"


# -- the batch -----------------------------------------------------------------


@pytest.mark.parametrize("error,reason", [
    (_refusal("Batch UserOp submission failed: -32500"), "write_failed"),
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
    vault.send_errors = [_refusal("no"), _refusal("no")]
    out = _forget(state, ids["scuba"])
    assert len(vault.sends) == 2 and out["deleted"] is False and out["reason"] == "write_failed"
    assert out["user_note"] == "Nothing was removed." and _ledger_ids(client) == []


def test_a_refused_target_only_batch_is_not_sent_twice(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.send_errors = [_refusal("no")]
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
    before the forget marks them: only the final check can see it. The list
    check, which would refuse it first, is switched off here."""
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

    with patch("totalreclaw.forget_op.plan_forget_sweep", new=plan_while_retyping), \
            patch("totalreclaw.operations._on_forgotten_list", return_value=False):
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
    assert retyped["error"] == REFUSED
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


async def _cancelled(**kw):
    """Cancelled after the send went out."""
    assert userop.may_send(kw.get("fact_ids"))
    raise asyncio.CancelledError


async def _refused(**kw):
    raise RuntimeError("refused")


def _write_once(client, how, send):
    """One write through the given path, with ``send`` in place of the relay."""
    from totalreclaw.client import TotalReclaw

    name = "build_and_send_userop" if how == "single" else "build_and_send_userop_batch"
    with patch(f"totalreclaw.operations.{name}", new=send):
        if how == "single":
            call = client.remember(SCUBA)
        else:
            call = client.remember_batch([{"text": SCUBA}])
        try:
            run_sync(call)
        except BaseException:  # CancelledError is not an Exception
            pass


def _pending_texts(client):
    from totalreclaw.write_gate import ledger_for

    return [json.loads(blob)["text"] for _, blob, _ in ledger_for(client).blobs()]


@pytest.mark.parametrize("how", ["single", "batch"])
@pytest.mark.parametrize("send,kept", [(_cancelled, [SCUBA]), (_refused, [])])
def test_a_cancelled_write_keeps_its_blob(env, how, send, kept):
    """It may be stored; a write that was refused certainly is not."""
    state, client, vault = env
    _write_once(client, how, send)
    assert _pending_texts(client) == kept


def test_a_cancelled_pin_keeps_the_blob_of_its_copy(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    with patch("totalreclaw.operations.build_and_send_userop_batch", new=_cancelled):
        with pytest.raises(BaseException):
            run_sync(client.pin_fact(target))
    assert _pending_texts(client) == [SCUBA]


@pytest.mark.parametrize("how", ["single", "batch"])
def test_a_write_of_unknown_fate_is_never_proof_of_complete(env, how):
    state, client, vault = env
    target = vault.add(SCUBA)
    _write_once(client, how, _cancelled)

    out = _forget(state, target)

    assert out["deleted"] is True and out["complete"] is False, out
    assert out["reason"] == "write_unknown"
    assert out["also_removed"] == [], "nothing is removed for a row that may not exist"
    assert len(out["remaining"]) == 1
    # it lands after all: the next forget sees it
    late = out["remaining"][0]["id"]
    vault.rows[late] = dict(vault.rows[target], active=True)
    again = _forget(state, target)
    assert again["also_removed"] == [late] and again["complete"] is True, again


def test_a_forget_during_a_running_remember_batch_stops_what_is_not_sent(env):
    """Fifteen facts in several groups; the forget runs while the first group is
    being sent. No group sent after it may hold the content."""
    state, client, vault = env
    target = vault.add(SCUBA)
    facts = [{"text": f"{PIZZA} number {i}"} for i in range(14)] + [{"text": SCUBA}]
    forgot: dict = {}
    sent_texts: list[str] = []

    async def send(**kw):
        if not forgot:
            worker = threading.Thread(target=lambda: forgot.update(asyncio.run(client.complete_forget(target))))
            worker.start()
            worker.join()
        if not userop.may_send(kw["fact_ids"]):
            raise userop.NothingSentError("stopped")
        for payload in kw["protobuf_payloads"]:
            f = _decode(payload)
            raw = f[4][0]
            sent_texts.append(json.loads(decrypt(
                base64.b64encode(raw).decode(), client.keys.encryption_key
            ))["text"])
        return "0x" + "ab" * 32

    with patch("totalreclaw.operations.build_and_send_userop_batch", new=send), \
         patch("totalreclaw.client.MAX_BATCH_GROUP_COUNT", 5):
        ids = run_sync(client.remember_batch(facts))
    assert len(ids) == 14 and ids.batch_results[-1] is None

    assert forgot["complete"] is True, forgot
    assert SCUBA not in sent_texts and len(sent_texts) == 14, "its neighbours are stored"


def test_a_forget_of_a_forgotten_summary_is_not_found(seeded):
    state, client, vault, ids = seeded
    _forget(state, ids["crystal"])
    sends = len(vault.sends)
    out = _forget(state, ids["crystal"])
    next_step = out.pop("next_step")
    assert out == {"deleted": False, "fact_id": ids["crystal"], "error": "Memory not found"}
    assert next_step.startswith("Nothing was changed: this memory was already forgotten")
    assert len(vault.sends) == sends


def test_two_forgets_of_one_account_run_one_after_the_other(seeded):
    state, client, vault, ids = seeded
    second: dict = {}
    workers: list = []

    async def start_second():
        workers.append(threading.Thread(
            target=lambda: second.update(asyncio.run(client.complete_forget(ids["scuba"])))
        ))
        workers[0].start()
        await asyncio.sleep(0.3)
        assert not second, "the second forget ran during the first"

    vault.before_apply = start_second
    first = _forget(state, ids["scuba"])
    workers[0].join()
    assert first["rewritten"] and second["rewritten"] == [] and second["writes_used"] == 0, second


@pytest.mark.parametrize("active", [True, False])
def test_an_unlisted_recent_write_is_asked_for_by_id(env, active):
    state, client, vault = env
    target = vault.add(SCUBA)
    with patch("totalreclaw.operations.build_and_send_userop", new=_accept):
        fresh = run_sync(client.remember(SCUBA))
    # a row the paged read misses, known to the by-id read
    vault.rows[fresh] = dict(vault.rows[target], active=active)
    vault.unlisted = {fresh}

    out = _forget(state, target)

    assert out["complete"] is True, out
    assert out["also_removed"] == ([fresh] if active else [])


def test_a_failed_state_read_cleans_no_unlisted_summary_and_is_not_complete(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    with patch("totalreclaw.operations.build_and_send_userop", new=_accept):
        fresh = run_sync(client.remember(
            f"Planned a trip budget. {SCUBA}.", fact_type="summary", provenance="derived",
            extra_metadata={"subtype": "session_crystal"},
        ))
    vault.fail_states = True

    out = _forget(state, target)

    assert out["complete"] is False and out["reason"] == "unreadable", out
    assert out["rewritten"] == [] and [r["id"] for r in out["remaining"]] == [fresh]


def test_a_repeat_after_an_unknown_outcome_writes_no_second_summary(seeded):
    state, client, vault, ids = seeded

    async def lands_without_an_answer(**kw):
        await vault.send_batch(**kw)
        raise UserOpAmbiguousError("no answer")

    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=lands_without_an_answer):
        assert _forget(state, ids["scuba"])["reason"] == "write_unknown"
    vault.rows[ids["crystal"]]["active"] = True  # the subgraph still lists the old one

    out = _forget(state, ids["scuba"])

    assert out["rewritten"] == [] and ids["crystal"] in out["also_removed"], out


def test_a_target_with_a_stub_blob_cannot_be_read(seeded):
    state, client, vault, ids = seeded
    vault.rows[ids["scuba"]]["blob"] = "0x00"
    out = _forget(state, ids["scuba"])
    assert out["deleted"] is False and out["reason"] == "unreadable" and not vault.sends
    assert out["user_note"] == "This memory cannot be read here and was not removed."


@pytest.mark.parametrize("how", ["forgetting", "forgotten", "blocked_when_sent"])
def test_a_removed_write_is_never_sent_again(how):
    """A write the bundler dropped is sent again later: not after its forget."""
    from totalreclaw.write_gate import RecentWriteLedger

    ledger = RecentWriteLedger()
    ledger.record_blob("a", '{"text": "x"}', pending=True)
    assert ledger.claim_send(["a"])
    ledger.lost("a")
    if how == "forgetting":
        ledger.start_forgetting(["a"])
    elif how == "forgotten":
        ledger.forget("a")
    else:
        ledger.claim_send(["a"])
        assert ledger.block(["a"]) == {"a"}  # sent already
    assert ledger.claim_send(["a"]) is False


@pytest.mark.parametrize("change", ["pin", "retype"])
def test_a_summary_forgotten_while_it_is_rewritten_is_not_complete(env, change):
    state, client, vault = env
    target = vault.crystal(f"Planned a trip. {SCUBA}.")
    lock = asyncio.Lock()

    async def serial(**kw):
        async with lock:
            if kw.get("fact_ids"):
                assert userop.may_send(kw["fact_ids"])
            await asyncio.sleep(0.3)
            return await vault.send_batch(**kw)

    async def both():
        call = client.pin_fact(target) if change == "pin" else client.retype(target, "episode")
        task = asyncio.create_task(call)
        await asyncio.sleep(0.1)
        out = await client.complete_forget(target)
        await task
        return out

    module = "operations" if change == "pin" else "retype_setscope"
    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=serial), \
         patch(f"totalreclaw.{module}.build_and_send_userop_batch", new=serial):
        out = run_sync(both())

    assert out["complete"] is False and out["remaining"], out


def test_a_repeat_keeps_the_old_summary_while_its_replacement_may_still_land(seeded):
    state, client, vault, ids = seeded

    async def no_answer(**kw):
        raise UserOpAmbiguousError("no answer")

    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=no_answer):
        _forget(state, ids["scuba"])

    out = _forget(state, ids["scuba"])

    assert out["complete"] is False and out["reason"] == "write_unknown", out
    assert out["rewritten"] == [] and vault.rows[ids["crystal"]]["active"] is True
    assert ids["crystal"] in [r["id"] for r in out["remaining"]]


def test_a_repeat_after_a_ledger_failure_still_sweeps(seeded, monkeypatch):
    state, client, vault, ids = seeded
    monkeypatch.setattr("totalreclaw.forget_guard.ForgetLedger.record", lambda *a, **k: False)
    assert _forget(state, ids["scuba"])["reason"] == "ledger"
    out = _forget(state, ids["scuba"])
    assert out["deleted"] is True and out["reason"] == "ledger", out


def test_one_id_with_two_contents_is_never_complete(seeded):
    state, client, vault, ids = seeded
    other = vault.add(BIRDS)
    key = f"{SA.lower()}:{ids['scuba']}"
    vault.rows[key] = vault.rows.pop(other)
    before = dict(vault.rows[key])

    out = _forget(state, ids["scuba"])

    assert out["complete"] is False and out["reason"] == "unreadable", out
    assert vault.rows[key] == before, "the other row under that id was touched"


def test_a_summary_is_rewritten_when_it_cannot_be_embedded(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    summary = vault.crystal(f"Planned a trip. {SCUBA}. Packed the bags.")

    with patch("totalreclaw.embedding.get_embedding", side_effect=RuntimeError("no model")):
        out = _forget(state, target)

    assert out["complete"] is True, out
    assert summary not in str(out.get("remaining", []))
    (left,) = vault.active_texts()
    assert "Packed the bags" in left and SCUBA not in left


def test_a_summary_left_in_remaining_can_be_forgotten_as_a_whole(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    summary = vault.crystal(f"Planned a trip. {SCUBA}.")
    vault.rows[summary]["blob"] = vault._seal(json.dumps(dict(vault.open(summary), pin_status="pinned")))
    out = _forget(state, target)
    assert [r["id"] for r in out["remaining"]] == [summary]
    assert "as a whole" in out["next_step"]


class _Boom(Exception):
    pass


@pytest.mark.parametrize("error,reason", [
    (_Boom("connection lost"), "write_unknown"),
    (RuntimeError("something else"), "write_unknown"),
    (userop.NothingSentError("busy"), "write_failed"),
])
def test_only_a_known_refusal_says_nothing_was_written(env, error, reason):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.send_errors = [error]
    out = _forget(state, target)
    assert out["deleted"] is False and out["reason"] == reason, out
    assert _ledger_ids(client) == ([target] if reason == "write_unknown" else [])


def test_a_cleaned_summary_is_remembered_with_the_old_public_date(seeded):
    state, client, vault, ids = seeded
    from totalreclaw.write_gate import ledger_for

    out = _forget(state, ids["scuba"])

    new_id = out["rewritten"][0]["new_id"]
    sent = next(op for op in vault.sends[0] if op["id"] == new_id)
    recorded = {i: ts for i, _, ts in ledger_for(client).blobs()}
    assert recorded[new_id] == sent["timestamp"]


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
        vault.send_errors = [_refusal("no")]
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


# -- one test for each behaviour a mutation could remove unnoticed -------------

def test_a_second_send_of_unknown_outcome_is_reported(seeded):
    state, client, vault, ids = seeded
    vault.send_errors = [_refusal("no"), UserOpAmbiguousError("unknown")]
    out = _forget(state, ids["scuba"])
    assert out["reason"] == "write_unknown" and _ledger_ids(client) == [ids["scuba"]], out


def test_a_repeat_that_fails_keeps_the_earlier_ledger_entry(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    _forget(state, target)
    vault.rows[target]["active"] = True
    vault.add(SCUBA)  # a copy from another device: the repeat has something to do
    vault.send_errors = [_refusal("no"), _refusal("no")]
    from totalreclaw.write_gate import ledger_for

    ledger_for(client)._forgotten.clear()  # as after a restart
    out = _forget(state, target)

    assert out["deleted"] is False and _ledger_ids(client) == [target], out


def test_a_planning_error_leaves_no_ledger_entry(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    with patch("totalreclaw.forget_op.plan_forget_sweep", side_effect=ValueError("x")):
        out = _forget(state, target)
    assert out["reason"] == "write_failed" and _ledger_ids(client) == [] and not vault.sends


def test_a_new_write_during_the_batch_that_states_it_is_listed(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    fresh: list = []

    async def remember():
        with patch("totalreclaw.operations.build_and_send_userop", new=_accept):
            fresh.append(await client.remember(f"{SCUBA} next summer"))

    vault.before_apply = remember
    out = _forget(state, target)

    assert out["complete"] is False and [r["id"] for r in out["remaining"]] == fresh, out


def test_a_cleaned_summary_is_searchable_and_can_be_forgotten_again(seeded):
    state, client, vault, ids = seeded
    from totalreclaw.write_gate import ledger_for

    old_vector = vault.rows[ids["crystal"]]["emb"]
    out = _forget(state, ids["scuba"])

    new_id = out["rewritten"][0]["new_id"]
    sent = next(op for op in vault.sends[0] if op["id"] == new_id)
    assert sent["tags"] and sent["fp"] and sent["emb"] and sent["emb"] != old_vector
    plain = decrypt(sent["emb"], client.keys.encryption_key)
    old_plain = decrypt(old_vector, client.keys.encryption_key)
    assert plain != old_plain, "the vector still carries the removed words"
    assert new_id in [i for i, _, _ in ledger_for(client).blobs()]


def test_a_target_with_no_content_word_is_not_complete(env):
    state, client, vault = env
    target = vault.add("User is 36.")
    out = _forget(state, target)
    assert out["deleted"] is True and out["complete"] is False, out


def test_the_old_pin_form_needs_the_users_yes(env):
    state, client, vault = env
    target = vault.add(SCUBA, extra={"st": "p"})
    out = _forget(state, target)
    assert out["deleted"] is False and not vault.sends, out


@pytest.mark.parametrize("change", ["pin", "retype"])
def test_a_refused_change_keeps_no_text_in_memory(env, change):
    state, client, vault = env
    target = vault.add(SCUBA)
    module = "operations" if change == "pin" else "retype_setscope"
    with patch(f"totalreclaw.{module}.build_and_send_userop_batch", new=_refused):
        call = client.pin_fact(target) if change == "pin" else client.retype(target, "episode")
        try:
            run_sync(call)
        except Exception:
            pass
    assert _pending_texts(client) == []


def test_similar_facts_are_listed_by_their_vector(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    other = vault.add("Deep sea breathing course next spring")
    vault.rows[other]["emb"] = vault.rows[target]["emb"]
    out = _forget(state, target)
    assert [r["id"] for r in out["similar"]] + [r["id"] for r in out["remaining"]] == [other], out


def test_a_failed_forget_does_not_block_a_later_pin(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.send_errors = [_refusal("no")]
    _forget(state, target)
    assert run_sync(client.pin_fact(target))["success"] is True


# -- the forgotten list, copies of a summary, earlier forgets -----------------

REFUSED = "This memory was forgotten or replaced. Nothing was changed."


@pytest.mark.parametrize("change", ["pin", "retype"])
@pytest.mark.parametrize("text", [SCUBA, f"Planned a trip. {SCUBA}."])
def test_a_row_that_holds_a_forgotten_fact_is_not_copied(env, change, text):
    """Left on chain (another device, the write limit): no rewrite copies it."""
    state, client, vault = env
    client.forget_ledger.record("earlier", SCUBA, fake_embedding(SCUBA))
    target = vault.add(text)
    call = client.pin_fact(target) if change == "pin" else client.retype(target, "episode")
    out = run_sync(call)
    assert out == {"success": False, "fact_id": target, "error": REFUSED}
    assert vault.sends == []


def test_a_rewrite_that_starts_during_the_vault_read_is_refused(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    seen: list = []

    async def pin_now():
        seen.append(await client.pin_fact(target))

    vault.after_read = pin_now
    out = _forget(state, target)
    assert seen[0]["success"] is False and out["complete"] is True, (seen, out)
    assert vault.active_texts() == []


@pytest.mark.parametrize("session,rewritten", [("s-2", True), ("s-1", False)])
def test_only_a_copy_of_the_same_session_counts_as_the_cleaned_summary(env, session, rewritten):
    state, client, vault = env
    target = vault.add(SCUBA)
    old = vault.crystal(f"Planned a trip budget. {SCUBA}.", session_id="s-1")
    vault.add("Talked about gardening.", kind="summary", metadata={"session_id": session},
              extra={"superseded_by": old})
    out = _forget(state, target)
    assert [r["id"] for r in out["rewritten"]] == ([old] if rewritten else []), out
    assert vault.rows[old]["active"] is False
    assert "Planned a trip budget." in vault.active_texts() or not rewritten


@pytest.mark.parametrize("pinned", [False, True])
def test_forgetting_a_summary_covers_a_finished_copy_of_it(env, pinned):
    state, client, vault = env
    summary = vault.crystal("Planned a trip.")
    copy = vault.add("Planned a trip.", kind="summary", pinned=pinned,
                     extra={"superseded_by": summary})
    out = _forget(state, summary)
    assert vault.rows[summary]["active"] is False
    assert vault.rows[copy]["active"] is pinned
    assert [r["id"] for r in out["remaining"]] == ([copy] if pinned else []), out
    assert out["complete"] is not pinned


@pytest.mark.parametrize("rest,left", [("Planned a trip budget. ", ["Planned a trip budget."]), ("", [])])
def test_a_cleaned_summary_loses_earlier_forgotten_facts_too(env, rest, left):
    state, client, vault = env
    client.forget_ledger.record("earlier", PIZZA, fake_embedding(PIZZA))
    target = vault.add(SCUBA)
    vault.crystal(f"{rest}{SCUBA}. {PIZZA}.")
    out = _forget(state, target)
    assert out["complete"] is True, out
    assert vault.active_texts() == left


# -- large registrations, and content outside the text ------------------------


def test_the_limit_counts_only_stored_writes():
    now = [0.0]
    led = RecentWriteLedger(clock=lambda: now[0])

    def tick():
        now[0] += 2  # the ledger cleans up at most once a second
        return {i for i, _, _ in led.blobs()}

    waiting = [f["_write_id"] for f in register_writes(led, [{"text": str(i)} for i in range(2500)])]
    led.claim_send(waiting[:15])
    assert tick() == set(waiting), "waiting or under way must stay"
    for i in range(write_gate.BLOB_MAX_ENTRIES + 40):
        led.record_blob(f"s{i}", "{}")
    left = tick()
    assert set(waiting) <= left and len(left) == 2500 + write_gate.BLOB_MAX_ENTRIES
    assert "s39" not in left and "s40" in left, "the oldest stored ones go first"
    # A stored write can be lost and sent again for a day: it stays as long as
    # one that waits.
    now[0] += write_gate.LEDGER_TTL_SECONDS + 1
    assert tick() == left
    now[0] += write_gate.UNSENT_TTL_SECONDS
    assert tick() == set()


@pytest.mark.parametrize("where", ["reasoning", "entities"])
def test_a_registered_write_keeps_its_reasoning_and_entities(env, where):
    """The content may be only there: the forget has to be able to stop it."""
    state, client, vault = env
    target = vault.add(SCUBA)
    out: dict = {}

    async def send(**kw):
        if not out:
            out.update(await client.complete_forget(target))
        if not userop.may_send(kw["fact_ids"]):
            raise NothingSentError("stopped")
        return await vault.send_batch(**kw)

    facts = [{"text": f"{PIZZA} number {i}"} for i in range(5)] + [
        {"text": "User booked a trip to Egypt", **(
            {"reasoning": SCUBA} if where == "reasoning"
            else {"entities": [{"name": SCUBA, "type": "place"}]})}]
    with patch("totalreclaw.operations.build_and_send_userop_batch", new=send), \
            patch("totalreclaw.client.MAX_BATCH_GROUP_COUNT", 5):
        run_sync(client.remember_batch(facts))
    assert out["complete"] is True, out
    assert not any("Egypt" in t for t in vault.active_texts())


def test_a_short_page_does_not_end_the_vault_read(env):
    state, client, vault = env
    ids = sorted([vault.add(SCUBA), vault.add(SCUBA + "."), vault.add(SCUBA + "!")])
    real = client._relay.query_subgraph

    async def cut(query, variables, chain=None):
        body = await real(query, variables, chain)
        if "ids" not in variables:
            body["data"]["facts"] = body["data"]["facts"][:1]  # the server cuts the page
        return body

    client._relay.query_subgraph = cut
    out = _forget(state, ids[0])
    assert out["complete"] is True and vault.active_texts() == [], out


@pytest.mark.parametrize("failure", [_refusal("no"), UserOpAmbiguousError("?")])
def test_a_failed_forget_says_which_waiting_memory_was_not_stored(env, failure):
    state, client, vault = env
    target = vault.add(SCUBA)
    other = f"{SCUBA} and User plays chess online"
    got: dict = {}

    async def send(**kw):
        if not got:
            vault.send_errors = [failure]
            got.update(await client.complete_forget(target))
        if not userop.may_send(kw["fact_ids"]):
            raise NothingSentError("stopped")
        return await vault.send_batch(**kw)

    with patch("totalreclaw.operations.build_and_send_userop_batch", new=send):
        run_sync(client.remember_batch([{"text": other}, {"text": PIZZA}]))
    assert got["not_stored"] == [other], got
    assert "was not stored" in got["next_step"]


def test_a_forget_that_works_names_a_mixed_memory_it_stopped(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    other = f"{SCUBA} and User plays chess online"
    got: dict = {}

    async def send(**kw):
        if not got:
            got.update(await client.complete_forget(target))
        if not userop.may_send(kw["fact_ids"]):
            raise NothingSentError("stopped")
        return await vault.send_batch(**kw)

    with patch("totalreclaw.operations.build_and_send_userop_batch", new=send):
        run_sync(client.remember_batch([{"text": other}, {"text": SCUBA}, {"text": PIZZA}]))
    assert got["complete"] is True, got
    assert got["not_stored"] == [other], got  # the plain copy is not worth telling
    assert "`not_stored`" in got["next_step"]


def test_a_server_that_repeats_a_page_ends_the_read(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    real, calls = client._relay.query_subgraph, []

    async def same(query, variables, chain=None):
        calls.append(1)
        assert len(calls) < 20, "endless read"
        if "lastId" in variables:
            variables = {**variables, "lastId": ""}
        return await real(query, variables, chain)

    client._relay.query_subgraph = same
    out = _forget(state, target)
    assert out["reason"] == "reads_unavailable" and out["deleted"] is False, out
    assert len(calls) <= 3, calls  # not "until something else broke"


# -- second review of #986 ----------------------------------------------------


@pytest.mark.parametrize("sent", [False, True], ids=["not sent yet", "sent, no answer"])
def test_forget_of_a_memory_that_is_only_a_pending_write(env, sent):
    """``totalreclaw_remember`` ended unconfirmed, then the user says forget it."""
    from totalreclaw.write_gate import ledger_for

    state, client, vault = env
    led = ledger_for(client)
    target = str(uuid.uuid4())
    led.record_blob(target, json.dumps({"id": target, "text": SCUBA, "type": "claim"}), pending=True)
    if sent:
        assert led.claim_send([target])

    out = _forget(state, target)

    assert "error" not in out, out
    assert [e["id"] for e in client.forget_ledger.entries()] == [target], out
    assert not led.claim_send([target]), "never sent from now on"
    if sent:
        assert out["deleted"] is False and out["reason"] == "write_unknown", out
        assert [r["id"] for r in out["remaining"]] == [target], out
    else:
        assert out["deleted"] is True and out["complete"] is True, out


@pytest.mark.parametrize("tool", ["pin", "unpin"])
def test_pin_and_unpin_report_a_refusal(env, tool):
    from totalreclaw.hermes import tools

    state, client, vault = env
    target = vault.add(SCUBA)
    refusal = {"success": False, "fact_id": target, "error": "This memory was forgotten or replaced."}
    with patch.object(client, f"{tool}_fact", new=AsyncMock(return_value=refusal)), \
         patch("totalreclaw.pin_confirm.pinned_change_notice", new=AsyncMock(return_value=None)):
        out = json.loads(run_sync(getattr(tools, tool)({"fact_id": target}, state)))
    assert "forgotten or replaced" in out.get("error", ""), out
    assert "pinned" not in out and "unpinned" not in out, out


def test_a_summary_forget_keeps_to_the_batch_limit(env):
    state, client, vault = env
    target = vault.crystal("Planned the diving trip.")
    for i in range(20):
        vault.add(f"digest {i}", kind="summary", extra={"c": "dig"}, embedding=False)

    out = _forget(state, target)

    assert len(vault.sends[0]) == 15 and vault.sends[0][0]["id"] == target, len(vault.sends[0])
    assert out["deleted"] is True and out["reason"] == "remaining", out
    assert out["remaining_count"] == 6, out


def test_a_forget_is_not_complete_with_an_unreadable_ledger(env, monkeypatch):
    from totalreclaw.forget_guard import ForgetLedger

    state, client, vault = env
    target = vault.crystal("Planned the diving trip.")
    monkeypatch.setattr(ForgetLedger, "unreadable", property(lambda self: True))

    out = _forget(state, target)

    assert out["complete"] is False and out["reason"] == "ledger", out


def test_a_full_forget_list_is_said(env, monkeypatch):
    from totalreclaw.forget_guard import ForgetLedger

    state, client, vault = env
    monkeypatch.setattr(ForgetLedger, "MAX_ENTRIES", 1)
    first, second = vault.add(SCUBA), vault.add(PIZZA)
    assert "forget list is full" not in _forget(state, first)["next_step"]
    assert "forget list is full" in _forget(state, second)["next_step"]


def test_a_retry_after_a_cancel_does_not_write_the_summary_twice(env):
    state, client, vault = env
    target = vault.add(SCUBA)
    vault.crystal("Trip budget was planned. User wants to get a scuba diving certification.")
    landed = []

    async def lands_then_cancelled(**kw):
        landed.append(kw["protobuf_payloads"])
        raise asyncio.CancelledError()

    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=lands_then_cancelled):
        with pytest.raises(BaseException):
            _forget(state, target)

    async def settle_then_send(**kw):  # the account gate settles the first op
        await vault.send_batch(protobuf_payloads=landed[0])
        return await vault.send_batch(**kw)

    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=settle_then_send):
        _forget(state, target)

    left = [vault.open(i)["text"] for i, r in vault.rows.items() if r["active"]]
    assert left == ["Trip budget was planned."], left
