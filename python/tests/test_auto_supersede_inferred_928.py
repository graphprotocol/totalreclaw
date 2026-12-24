"""An inferred note never replaces a fact the user said (internal#928, Hermes 2.7.0rc8).

QA finding #2 of the rc8 run. The user had said "User is building Tidewater's
carbon-accounting dashboard." (stored with source ``user``). In a later turn the
user asked whether to prepare a rollback plan for that dashboard's migration; the
assistant answered, and the extractor filed the answer as two goals it inferred
about the user (source ``user-inferred``). The same-fact judge called the first
note a SUPERSET of the user's fact (cosine 0.72), which made it an UPDATE of that
fact. The second note then replaced the first inside the batch (cosine 0.74) and
inherited the update. So the user's fact was deleted by a text that no longer
says what the user does.

The user's fact and the second note are the stored records of that run. The first
note was never stored and its text is not in the run's records: ``FIRST_928`` is a
stand-in of the same shape. Verdicts and cosines are the ones in the run's log
(device A, 14:32:57). The rule is a fifth one of the protected target check.
No LLM and no relay: the judge is a scripted ``chat_completion``, the vault an
in-memory fake.
"""
from __future__ import annotations

import json
import logging
import math
from unittest.mock import AsyncMock, patch

import pytest

from totalreclaw import operations
from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.fact_ids import FactNotFoundError

from tests.test_auto_supersede_guards_rc3 import _extract, _summary
from tests.test_fact_pin_status import FACT_ID, KEY, OTHER_KEY, OWNER, _fact, _hex, _keys, _Relay
from tests.test_same_fact_judge_p1 import CFG, FakeJudge, _plugin_state, _v
from tests.test_write_gate import LaggyClient

# rc8 vault export: b5e69546-6bb4-40f1-95fd-dcda8d6c6c31, source ``user``.
EXISTING_928 = "User is building Tidewater's carbon-accounting dashboard."
# The note the judge saw first. It was never stored (see the module docstring):
# a stand-in of the same shape.
FIRST_928 = ("As of 23 December 2026, the rollout of the carbon-accounting dashboard User is building "
             "is deferred to January 2027, because the Tidewater office closes for the holidays.")
# rc8 vault export: a5ba36de-330b-4096-a863-a4c70f3ac3f1, source ``user-inferred``.
NOTE_928 = ("As of 23 December 2026, User plans to write and test a rollback plan for the dashboard's "
            "Postgres-to-ClickHouse migration before the Tidewater office closes for the holidays, with "
            "the rollout itself deferred to January 2027.")
# rc8 log, one cycle: ``Judge: supersede b5e69546-... (relation=SUPERSET, cosine=0.72, action=UPDATE)``
# and ``Judge: replace earlier batch fact pending-0 (relation=SUPERSET, cosine=0.74, action=UPDATE)``.
COSINE_FACT_FIRST_928 = 0.72
COSINE_FIRST_NOTE_928 = 0.74
# The two stored texts under the real embedder (2026-12-23): below the judge
# floor, so the stored note was never judged against the user's fact itself.
COSINE_FACT_NOTE_928 = 0.58
# A note of the same batch that updates the user's fact.
EARLIER_928 = "User is building Tidewater's carbon-accounting dashboard in Go."

#: ``source`` of a stored fact that says it is the user's own statement.
USER_SAID = "user"
#: Every other v1 source: an inference, the assistant's words, an import, a summary.
NOT_USER_SAID = ("user-inferred", "assistant", "external", "derived")


def _vec(x: float, y: float, z: float = 0.0) -> list[float]:
    """A unit vector on the first axes of the tests' 8-dim space."""
    out = [0.0] * 8
    out[0], out[1], out[2] = x, y, z
    n = math.sqrt(x * x + y * y + z * z)
    return [v / n for v in out]


def embedding(text: str) -> list[float]:
    """The rc8 texts at their cosines; every other text is far away, so the
    judge (not the duplicate rule) decides each pair."""
    if text == EXISTING_928:
        return list(_v(0))
    a = COSINE_FACT_FIRST_928
    first = _vec(a, math.sqrt(1 - a * a))
    if text == FIRST_928:
        return first
    c = COSINE_FACT_NOTE_928
    y = (COSINE_FIRST_NOTE_928 - a * c) / math.sqrt(1 - a * a)
    # The stored note: 0.58 from the user's fact and 0.74 from the first note.
    first_note = _vec(c, y, math.sqrt(max(0.0, 1 - c * c - y * y)))
    if text == NOTE_928:
        return first_note
    if text == EARLIER_928:
        # Near the user's fact it updates, and 0.74 from the note.
        b = COSINE_FIRST_NOTE_928
        c = COSINE_FACT_NOTE_928
        k = math.sqrt(1 - b * b) / math.sqrt(1 - c * c)
        out = [b * n + k * e for e, n in zip(_v(0), first_note)]
        norm = math.sqrt(sum(v * v for v in out))
        return [v / norm for v in out]
    return list(_v(7, 6, 0.01, 1.0))


def test_issue_928_the_fixture_has_the_cosines_of_the_run():
    from totalreclaw.reranker import cosine_similarity

    cos = lambda a, b: round(float(cosine_similarity(embedding(a), embedding(b))), 2)  # noqa: E731
    assert cos(EXISTING_928, FIRST_928) == COSINE_FACT_FIRST_928
    assert cos(FIRST_928, NOTE_928) == COSINE_FIRST_NOTE_928
    assert cos(EXISTING_928, NOTE_928) == COSINE_FACT_NOTE_928 < 0.64


class SourceClient(LaggyClient):
    """Fake vault whose facts carry a v1 source, read by id as the real client does."""

    def __init__(self):
        super().__init__()
        self.source_reads: list[str] = []

    def seed(self, text, source=USER_SAID, pinned=False, indexed=True):
        fid = super().seed(text, pinned=pinned, indexed=indexed)
        self.facts[fid]["embedding"] = embedding(text)
        self.facts[fid]["source"] = source
        return fid

    async def get_fact_source(self, fact_id):
        self.source_reads.append(fact_id)
        f = self.facts.get(fact_id)
        if f is None:
            raise FactNotFoundError()
        return f.get("source")


class UnreadableSourceClient(SourceClient):
    """The relay answers, but the stored fact's source cannot be read."""

    async def get_fact_source(self, fact_id):
        self.source_reads.append(fact_id)
        raise RuntimeError("relay read refused")


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    with patch("totalreclaw.embedding.get_embedding", side_effect=embedding):
        yield


@pytest.fixture
def judge():
    j = FakeJudge()
    with patch.object(runner, "chat_completion", new=j):
        yield j


def _note(text, action="ADD", existing=None, source="user-inferred"):
    """One extracted fact. The default is a note the extractor inferred about
    the user, as the rc8 goal notes were."""
    return ExtractedFact(text=text, type="claim", importance=9, action=action,
                         existing_fact_id=existing, source=source)


def _guarded(client, fact, pending, in_batch, stored, judge_script):
    """``_apply_judged_write`` with the real ``judge_write_decision``."""
    budget = runner.JudgeBudget()
    j = FakeJudge(judge_script)
    with patch.object(runner, "chat_completion", new=j):
        action = lifecycle._apply_judged_write(
            client, fact, embedding(fact.text), stored, in_batch, pending, set(), CFG, budget, source_at="",
        )
    return action, budget


def _pending(fact):
    """A fact of the batch that is not stored yet (the gate's ``pending_store`` row)."""
    return [(fact, embedding(fact.text), {})]


def _in_batch(pending):
    return [
        {"id": f"pending-{i}", "text": pf.text, "embedding": pe, "pending": True}
        for i, (pf, pe, _) in enumerate(pending)
    ]


def _stored(client, fact_id):
    return [{"id": fact_id, "text": EXISTING_928, "embedding": embedding(EXISTING_928), "pinned": False}]


# ------------------------------------------------------------ the judged note


def test_issue_928_inferred_note_does_not_delete_the_fact_the_user_said(judge, caplog):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    state = _plugin_state(client)
    judge.script = {(EXISTING_928, FIRST_928): "SUPERSET"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_note(FIRST_928)])
    assert judge.calls == [(EXISTING_928, FIRST_928)]
    # The inferred note is stored; the user's fact stays.
    assert stored == [FIRST_928]
    assert client.forgotten == []
    assert old in client.facts
    assert client.source_reads == [old]
    assert (
        "supersede of %s not applied (reason=inferred_source, relation=SUPERSET, cosine=0.72); storing as new" % old
        in caplog.text
    )
    assert "protected=1" in _summary(caplog)
    assert "tidewater" not in caplog.text.lower()


def test_issue_928_a_note_the_user_said_still_replaces_the_user_fact(judge):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    state = _plugin_state(client)
    judge.script = {(EXISTING_928, FIRST_928): "SUPERSET"}
    assert _extract(state, [_note(FIRST_928, source=USER_SAID)]) == [FIRST_928]
    assert client.forgotten == [old]
    # Nothing to look up for a note the user said.
    assert client.source_reads == []


@pytest.mark.parametrize("target_source", NOT_USER_SAID)
def test_issue_928_inferred_note_still_replaces_a_note_that_is_not_the_user_s_words(judge, target_source):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=target_source)
    state = _plugin_state(client)
    judge.script = {(EXISTING_928, FIRST_928): "SUPERSET"}
    assert _extract(state, [_note(FIRST_928)]) == [FIRST_928]
    assert client.forgotten == [old]


def test_issue_928_unreadable_source_keeps_the_stored_fact(judge, caplog):
    client = UnreadableSourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    state = _plugin_state(client)
    judge.script = {(EXISTING_928, FIRST_928): "SUPERSET"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_note(FIRST_928)])
    assert stored == [FIRST_928]
    assert client.forgotten == [] and old in client.facts
    assert "reason=target_source_unknown" in caplog.text
    assert "reason=inferred_source" not in caplog.text


def test_issue_928_no_read_for_a_target_an_earlier_rule_already_keeps(judge, caplog):
    from tests.test_auto_supersede_guards_rc3 import IBAN

    client = SourceClient()
    old = client.seed(IBAN, source=USER_SAID)
    client.facts[old]["embedding"] = embedding(EXISTING_928)  # close enough to be judged
    state = _plugin_state(client)
    judge.script = {(IBAN, FIRST_928): "UPDATE"}
    with caplog.at_level(logging.INFO):
        assert _extract(state, [_note(FIRST_928)]) == [FIRST_928]
    assert client.forgotten == []
    # The sensitive-target rule comes first, so the source is not looked up.
    assert "reason=sensitive_target" in caplog.text
    assert client.source_reads == []


@pytest.mark.parametrize("relation", ["SUPERSET", "UPDATE", "NEGATION"])
def test_issue_928_the_rule_holds_for_every_replacing_verdict(relation):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    fact = _note(FIRST_928)
    action, budget = _guarded(client, fact, [], [], _stored(client, old), {(EXISTING_928, FIRST_928): relation})
    assert action == "store" and fact.action == "ADD" and fact.existing_fact_id is None
    assert budget.protected_skipped == 1
    assert client.forgotten == []


def test_issue_928_without_the_rule_the_recorded_verdict_tombstones_the_user_fact():
    """What the rc8 build did, kept as the before-picture of the rule."""
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    fact = _note(FIRST_928)
    with patch.object(lifecycle, "_protected_target_reason", return_value=None):
        action, budget = _guarded(client, fact, [], [], _stored(client, old), {(EXISTING_928, FIRST_928): "SUPERSET"})
    assert action == "supersede" and fact.existing_fact_id == old
    assert budget.superseded == 1


# ------------------------------------------------------------ the rc8 batch


def test_issue_928_the_two_inferred_notes_of_the_rc8_turn_delete_nothing():
    """The batch of the run. The first note is judged a SUPERSET of the user's
    fact and would update it; the second replaces the first and would inherit
    that update."""
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    first, note = _note(FIRST_928), _note(NOTE_928)
    verdicts = {(EXISTING_928, FIRST_928): "SUPERSET", (FIRST_928, NOTE_928): "SUPERSET",
                (EXISTING_928, NOTE_928): "RELATED"}
    pending = _pending(first)

    def run(fact, batch):
        return _guarded(client, fact, batch, _in_batch(batch), _stored(client, old), verdicts)[0]

    assert run(first, []) == "store" and first.action == "ADD"
    # The stored note takes the first note's place and inherits nothing.
    assert run(note, pending) == "replace_pending" and pending == []
    assert note.action == "ADD" and note.existing_fact_id is None
    assert client.forgotten == [] and client.source_reads == [old]


def test_issue_928_inferred_note_does_not_replace_a_user_fact_of_the_same_batch():
    client = SourceClient()
    pending = _pending(_note(FIRST_928, source=USER_SAID))
    fact = _note(NOTE_928)
    action, budget = _guarded(client, fact, pending, _in_batch(pending), [],
                              {(FIRST_928, NOTE_928): "SUPERSET"})
    assert action == "store"
    assert len(pending) == 1  # the user's fact of this batch is still stored
    assert fact.action == "ADD" and fact.existing_fact_id is None
    assert budget.protected_skipped == 1


def test_issue_928_inferred_note_does_not_inherit_the_user_fact_a_pending_update_targets(caplog):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    earlier = _note(EARLIER_928, "UPDATE", old)
    pending = _pending(earlier)
    fact = _note(NOTE_928)
    with caplog.at_level(logging.INFO):
        action, budget = _guarded(client, fact, pending, _in_batch(pending), [], {(EARLIER_928, NOTE_928): "SUPERSET"})
    # The inferred note takes the pending note's place, but does not tombstone
    # the user's fact that note was updating.
    assert action == "replace_pending" and pending == []
    assert fact.action == "ADD" and fact.existing_fact_id is None
    assert budget.protected_skipped == 1
    assert client.forgotten == []
    assert "supersede of %s not applied (reason=inferred_source" % old in caplog.text


# ------------------------------------- extractor UPDATE / DELETE, queued


def test_issue_928_extractor_update_or_delete_by_an_inferred_note_leaves_the_user_fact(caplog):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    state = _plugin_state(client)
    with caplog.at_level(logging.INFO):
        # An UPDATE the extractor proposes becomes an ADD; a DELETE a NOOP.
        assert _extract(state, [_note(NOTE_928, "UPDATE", old)]) == [NOTE_928]
        assert _extract(state, [_note("", "DELETE", old)]) == []
    assert client.forgotten == [] and old in client.facts
    assert caplog.text.count("UPDATE of %s not applied (reason=inferred_source); the stored fact stays" % old) == 1
    assert "DELETE of %s not applied (reason=inferred_source); the stored fact stays" % old in caplog.text


def test_issue_928_extractor_update_the_user_said_still_replaces_the_user_fact():
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    state = _plugin_state(client)
    assert _extract(state, [_note(NOTE_928, "UPDATE", old, source=USER_SAID)]) == [NOTE_928]
    assert client.forgotten == [old]
    assert client.source_reads == []


def test_issue_928_queued_update_by_an_inferred_note_does_not_tombstone_on_drain(caplog):
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    with caplog.at_level(logging.INFO):
        assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user-inferred") is False
    assert client.forgotten == [] and old in client.facts
    assert "UPDATE of %s not applied (reason=inferred_source); the stored fact stays" % old in caplog.text
    assert client.source_reads == [old]
    # A queued UPDATE the user said still tombstones its target.
    assert lifecycle._tombstone_replaced_fact(client, old, "new2", "user") is True
    assert client.forgotten == [old]


def test_issue_928_queued_update_by_an_inferred_note_of_an_inferred_target_tombstones_on_drain():
    client = SourceClient()
    old = client.seed(EXISTING_928, source="user-inferred")
    assert lifecycle._tombstone_replaced_fact(client, old, "new1", "user-inferred") is True
    assert client.forgotten == [old]


# ------------------------------------------- reading a stored fact's source


def _blob(source=None, **fields) -> str:
    """A v1 claim as Hermes stores it, with or without a ``source``."""
    claim = {"id": FACT_ID, "text": EXISTING_928, "type": "claim",
             "created_at": "2026-12-23T13:51:21Z", "schema_version": "1.0", "importance": 8}
    if source is not None:
        claim["source"] = source
    claim.update(fields)
    return json.dumps(claim)


@pytest.mark.parametrize("source", ["user", "user-inferred", "assistant", "external", "derived"])
async def test_issue_928_source_of_a_v1_fact(source):
    relay = _Relay(_fact(_hex(_blob(source))))
    assert await operations.get_fact_source(FACT_ID, _keys(), OWNER, relay) == source
    assert relay.calls == [{"ids": [FACT_ID, f"{OWNER}:{FACT_ID}"], "owner": OWNER}]


@pytest.mark.parametrize(
    "plaintext",
    [
        _blob(),  # no source
        _blob("openclaw-plugin"),  # not a v1 provenance
        json.dumps({"t": EXISTING_928, "c": "fact", "cf": 0.9, "i": 8, "sa": "hermes"}),  # before v1
        json.dumps({"text": EXISTING_928, "metadata": {"importance": 0.8}}),  # old plugin doc
        EXISTING_928,  # not JSON
    ],
)
async def test_issue_928_fact_without_a_v1_source_reads_as_inferred(plaintext):
    relay = _Relay(_fact(_hex(plaintext)))
    assert await operations.get_fact_source(FACT_ID, _keys(), OWNER, relay) == "user-inferred"


@pytest.mark.parametrize("version", [None, "1.0", "1.1"])
async def test_issue_928_source_is_read_whatever_the_v1_version(version):
    claim = json.loads(_blob("user"))
    if version is None:
        claim.pop("schema_version")  # core leaves "1.0" out
    else:
        claim["schema_version"] = version
    relay = _Relay(_fact(_hex(json.dumps(claim))))
    assert await operations.get_fact_source(FACT_ID, _keys(), OWNER, relay) == "user"


async def test_issue_928_missing_fact_is_unknown():
    with pytest.raises(LookupError):
        await operations.get_fact_source(FACT_ID, _keys(), OWNER, _Relay(None))


async def test_issue_928_tombstone_is_unknown():
    with pytest.raises(ValueError):
        await operations.get_fact_source(FACT_ID, _keys(), OWNER, _Relay(_fact("0x00")))


async def test_issue_928_relay_error_propagates():
    with pytest.raises(RuntimeError):
        await operations.get_fact_source(FACT_ID, _keys(), OWNER, _Relay(exc=RuntimeError("503")))


async def test_issue_928_error_body_propagates():
    with pytest.raises(RuntimeError):
        await operations.get_fact_source(
            FACT_ID, _keys(), OWNER, _Relay(body={"errors": [{"message": "indexer error"}]}),
        )


async def test_issue_928_wrong_key_is_unknown():
    relay = _Relay(_fact(_hex(_blob("user"))))
    with pytest.raises(ValueError):
        await operations.get_fact_source(FACT_ID, _keys(OTHER_KEY), OWNER, relay)


async def test_issue_928_foreign_owner_raises():
    relay = _Relay(_fact(_hex(_blob("user"))))
    with pytest.raises(LookupError):
        await operations.get_fact_source(FACT_ID, _keys(), "0x" + "cd" * 20, relay)


async def test_issue_928_empty_fact_id_rejected():
    with pytest.raises(ValueError):
        await operations.get_fact_source("   ", _keys(), OWNER, _Relay(None))


async def test_issue_928_client_delegates(monkeypatch):
    from totalreclaw import client as client_mod
    from totalreclaw.client import TotalReclaw

    c = TotalReclaw.__new__(TotalReclaw)
    c._ensure_address = AsyncMock()
    c._ensure_registered = AsyncMock()
    c._keys = object()
    c._wallet_address = OWNER
    c._relay = object()
    spy = AsyncMock(return_value="user")
    monkeypatch.setattr(client_mod, "get_fact_source", spy)
    assert await c.get_fact_source("f1") == "user"
    spy.assert_awaited_once_with(fact_id="f1", keys=c._keys, owner=OWNER, relay=c._relay)


# -- a kept fact must not be lost as its own target's near duplicate -----------


def _near_pair():
    return [{"id": "old", "text": EXISTING_928, "embedding": _vec(1.0, 0.0), "pinned": False}]


def test_a_demoted_note_is_not_dropped_as_the_target_s_near_duplicate():
    fact = _note(FIRST_928)
    assert not lifecycle._rules_for(fact, _vec(1.0, 0.1), _near_pair()).store
    fact._kept_target = "old"
    assert lifecycle._rules_for(fact, _vec(1.0, 0.1), _near_pair()).store


def test_a_demoted_note_is_still_dropped_as_an_exact_or_another_fact_s_duplicate():
    fact = _note(EXISTING_928)
    fact._kept_target = "old"
    assert not lifecycle._rules_for(fact, _vec(1.0, 0.0), _near_pair()).store
    other = _note(FIRST_928)
    other._kept_target = "old"
    twin = {"id": "new", "text": "another note", "embedding": _vec(1.0, 0.1), "pinned": False}
    assert not lifecycle._rules_for(other, _vec(1.0, 0.1), [*_near_pair(), twin]).store


@pytest.mark.parametrize("fails", ["no verdict", "judge raises"])
def test_a_demoted_note_is_stored_when_the_judge_gives_no_answer(monkeypatch, fails):
    client = SourceClient()
    old = client.seed(EXISTING_928)
    client.facts[old]["embedding"] = _vec(1.0, 0.0)

    async def nothing(*a, **k):
        if fails == "judge raises":
            raise RuntimeError("x")
        return [None] * len(a[1])

    monkeypatch.setattr(runner, "judge_pairs", nothing)
    fact = _note(FIRST_928)
    fact._kept_target = old
    stored = [dict(client.facts[old], id=old)]
    action = lifecycle._apply_judged_write(
        client, fact, _vec(1.0, 0.1), stored, [], [], set(), CFG, lifecycle.JudgeBudget())
    assert action == "store"


def test_a_demoted_update_is_stored_with_the_judge_off(monkeypatch):
    monkeypatch.setenv(runner.KILL_SWITCH_ENV, "off")
    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    client.facts[old]["embedding"] = _vec(1.0, 0.0)
    state = _plugin_state(client)
    with patch("totalreclaw.embedding.get_embedding", return_value=_vec(1.0, 0.1)):
        assert _extract(state, [_note(NOTE_928, "UPDATE", old)]) == [NOTE_928]
    assert client.forgotten == [] and old in client.facts


def test_a_kept_note_refused_for_quota_is_stored_by_the_drain(tmp_path, judge):
    from totalreclaw.agent.pending_store import PendingStoreQueue

    from tests.test_write_quota_747 import _quota_error

    client = SourceClient()
    old = client.seed(EXISTING_928, source=USER_SAID)
    client.facts[old]["embedding"] = _vec(1.0, 0.0)
    client.pending_store = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))

    async def recent(**k):
        return [{"id": old, "text": EXISTING_928, "embedding": _vec(1.0, 0.0), "pinned": False}]

    client.fetch_recent_facts = recent
    real = client.remember_batch

    async def refused(*a, **k):
        raise _quota_error()

    client.remember_batch = refused
    judge.script = {(EXISTING_928, FIRST_928): "UPDATE"}
    state = _plugin_state(client)
    with patch("totalreclaw.embedding.get_embedding", return_value=_vec(1.0, 0.1)):
        _extract(state, [_note(FIRST_928)])
        assert client.pending_store.count() == 1
        client.remember_batch = real
        assert lifecycle.drain_pending_stores(state, client) == 1
    assert client.forgotten == [] and old in client.facts
    assert FIRST_928 in [f["text"] for f in client.facts.values()]
