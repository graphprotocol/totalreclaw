"""A padded restatement of a forgotten fact gets past the forget check
(internal#833): the check now also covers each sentence of a compound, on the
explicit remember path (rules + judge) and the auto-extraction path (judge,
rules as fallback), and a confirmed restatement releases the matched entry."""
from __future__ import annotations

import json
import logging
from unittest.mock import patch

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.agent.same_fact_judge_runner import JudgeBudget

from tests.test_forget_sticks_605 import (  # noqa: F401  (env is a fixture)
    PGB,
    VEG,
    _at,
    _embed_from,
    _forget,
    _remember_confirmed,
    env,
    fake_embedding,
)

CLAUSE = "User doesn't eat meat."
REST = "At their usual Indian restaurant near Bolhão (Porto), they order the lentil curry."
COMPOUND = f"{CLAUSE} {REST}"


def _table(clause_cos=0.9):
    return {
        CLAUSE: _at(clause_cos, 100),
        REST: _at(0.1, 102),
        COMPOUND: _at(0.5, 101),
    }


# -- check_units / match_forgotten_units -------------------------------------


def test_check_units_splits_sentences_and_dashes():
    from totalreclaw.forget_guard import check_units

    assert check_units(COMPOUND) == [CLAUSE, REST]
    assert check_units("Lentil curry is my order — no meat for me") == [
        "Lentil curry is my order",
        "no meat for me",
    ]
    assert check_units("One sentence only.") == []
    assert check_units("Lentil curry is great. ok. No meat for me!") == [
        "Lentil curry is great.",
        "No meat for me!",
    ]
    assert len(check_units(" ".join(f"Sentence number{c} about curry." for c in "abcdefg"))) == 4


def test_single_sentence_never_embeds_units():
    from totalreclaw.forget_guard import match_forgotten_units

    calls = []
    entries = [{"id": "f2", "text": VEG, "embedding": fake_embedding(VEG)}]
    assert match_forgotten_units("User likes jazz.", fake_embedding("jazz"), entries, lambda t: calls.append(t)) is None
    assert calls == []


def test_empty_ledger_never_embeds():
    from totalreclaw.forget_guard import match_forgotten_units

    calls = []
    assert match_forgotten_units(COMPOUND, None, [], lambda t: calls.append(t)) is None
    assert calls == []


def test_whole_text_match_skips_unit_embedding():
    from totalreclaw.forget_guard import match_forgotten_units

    calls = []
    entries = [{"id": "f2", "text": VEG, "embedding": fake_embedding(VEG)}]
    m = match_forgotten_units(VEG, fake_embedding(VEG), entries, lambda t: calls.append(t))
    assert m and m["id"] == "f2" and "unit" not in m
    assert calls == []


def test_compound_of_unrelated_sentences_does_not_match():
    from totalreclaw.forget_guard import match_forgotten_units

    entries = [{"id": "f2", "text": VEG, "embedding": fake_embedding(VEG)}]
    text = "User likes jazz. Inês proposed PgBouncer for the Postgres database."
    assert match_forgotten_units(text, fake_embedding(text), entries, fake_embedding) is None


def test_unit_match_is_flagged():
    from totalreclaw.forget_guard import match_forgotten_units

    entries = [{"id": "f2", "text": VEG, "embedding": fake_embedding(VEG)}]
    t = _table()
    m = match_forgotten_units(COMPOUND, t[COMPOUND], entries, _embed_from(t))
    assert m and m["id"] == "f2" and m["unit"] is True


def test_release_ids_drops_only_named_entries(env):
    state, client, vault = env
    _forget(state, "f1")
    _forget(state, "f2")
    ledger = client.forget_ledger
    assert ledger.release_ids([]) == 0
    assert ledger.release_ids(["nope"]) == 0
    assert ledger.release_ids(["f2"]) == 1
    assert [e["id"] for e in ledger.entries()] == ["f1"]


# -- explicit path -----------------------------------------------------------


def test_833_explicit_compound_asks_for_confirmation(env):
    from totalreclaw.hermes import tools

    state, client, vault = env
    _forget(state, "f2")
    before = vault.active_texts()
    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(_table())):
        out = json.loads(run_sync(tools.remember({"text": COMPOUND}, state)))
    assert out["stored"] is False
    assert out["confirmation_required"] == "restates_forgotten"
    assert out["fact_id"] == "f2"
    assert vault.active_texts() == before


def test_833_confirmed_compound_stores_and_releases_the_entry(env, caplog):
    state, client, vault = env
    _forget(state, "f2")
    with caplog.at_level(logging.INFO), \
         patch("totalreclaw.embedding.get_embedding", new=_embed_from(_table())):
        out = _remember_confirmed(state, {"text": COMPOUND})
    assert out["stored"] is True, out
    assert len(client.forget_ledger) == 0
    assert any("released 1 of 1 entries" in r.getMessage() for r in caplog.records)


def test_833_explicit_unrelated_compound_stores_without_prompt(env):
    from totalreclaw.hermes import tools

    state, client, vault = env
    _forget(state, "f2")
    text = "User likes jazz. Inês proposed PgBouncer for the Postgres database."
    with patch("totalreclaw.embedding.get_embedding", new=fake_embedding):
        out = json.loads(run_sync(tools.remember({"text": text}, state)))
    assert out["stored"] is True, out
    assert len(client.forget_ledger) == 1


def test_833_explicit_judge_catches_a_unit_the_rules_miss(env, monkeypatch):
    from totalreclaw.hermes import tools

    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")

    state, client, vault = env
    _forget(state, "f2")
    table = {CLAUSE: _at(0.7, 100), REST: _at(0.1, 102), COMPOUND: _at(0.5, 101)}

    async def same(llm_config, existing, candidate, timeout, gate):
        return "SAME"

    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(table)), \
         patch.object(tools, "_read_hermes_llm_config", return_value=object()), \
         patch("totalreclaw.agent.same_fact_judge_runner._judge_one", new=same):
        out = json.loads(run_sync(tools.remember({"text": COMPOUND}, state)))
    assert out["confirmation_required"] == "restates_forgotten" and out["fact_id"] == "f2"


def test_833_explicit_judge_makes_at_most_two_calls_and_fails_open(env, monkeypatch):
    from totalreclaw.hermes import tools

    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")

    state, client, vault = env
    _forget(state, "f2")
    text = "User likes it. Lentil curry is great. Their dessert is tiramisu."
    table = {text: _at(0.7, 101), "User likes it.": _at(0.7, 102),
             "Lentil curry is great.": _at(0.7, 103), "Their dessert is tiramisu.": _at(0.7, 104)}
    calls = []

    async def unrelated(llm_config, existing, candidate, timeout, gate):
        calls.append(candidate)
        return "UNRELATED"

    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(table)), \
         patch.object(tools, "_read_hermes_llm_config", return_value=object()), \
         patch("totalreclaw.agent.same_fact_judge_runner._judge_one", new=unrelated):
        out = json.loads(run_sync(tools.remember({"text": text}, state)))
    assert out["stored"] is True, out
    assert len(calls) == 2



def test_833_explicit_judge_error_fails_open(env, monkeypatch):
    from totalreclaw.hermes import tools

    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    state, client, vault = env
    _forget(state, "f2")

    async def boom(*a, **k):
        raise RuntimeError("llm down")

    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(_table(0.7))), \
         patch.object(tools, "_read_hermes_llm_config", return_value=object()), \
         patch("totalreclaw.agent.same_fact_judge_runner._judge_one", new=boom):
        out = json.loads(run_sync(tools.remember({"text": COMPOUND}, state)))
    assert out["stored"] is True, out


# -- auto path ---------------------------------------------------------------


def _ledger_entries_and_ledger(env_tuple):
    state, client, vault = env_tuple
    _forget(state, "f2")
    return client.forget_ledger


def test_833_auto_judge_blocks_compound_on_unit_same(env):
    from totalreclaw.agent.lifecycle import _judged_restates_forgotten

    ledger = _ledger_entries_and_ledger(env)
    table = {CLAUSE: _at(0.7, 100), REST: _at(0.1, 102), COMPOUND: _at(0.5, 101)}
    seen = []

    async def same(llm_config, pairs, budget):
        seen.extend(c for _, c in pairs)
        return ["SAME"] * len(pairs)

    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(table)), \
         patch("totalreclaw.agent.same_fact_judge_runner.judge_pairs", new=same):
        why = _judged_restates_forgotten(COMPOUND, table[COMPOUND], ledger, object(), JudgeBudget())
    assert why and "restates forgotten fact f2" in why and "unit" in why
    assert seen == [CLAUSE]


def test_833_auto_unrelated_compound_is_not_blocked(env):
    from totalreclaw.agent.lifecycle import _judged_restates_forgotten

    ledger = _ledger_entries_and_ledger(env)
    text = "User likes jazz. Inês proposed PgBouncer for the Postgres database."

    async def unrelated(llm_config, pairs, budget):
        return ["UNRELATED"] * len(pairs)

    with patch("totalreclaw.embedding.get_embedding", new=fake_embedding), \
         patch("totalreclaw.agent.same_fact_judge_runner.judge_pairs", new=unrelated):
        assert _judged_restates_forgotten(text, fake_embedding(text), ledger, object(), JudgeBudget()) is None


def test_833_auto_unit_judge_failure_falls_back_to_the_rules(env):
    from totalreclaw.agent.lifecycle import _judged_restates_forgotten

    ledger = _ledger_entries_and_ledger(env)
    table = _table(0.9)
    real = {"n": 0}

    async def flaky(llm_config, text, embedding, entries, budget):
        real["n"] += 1
        if text == COMPOUND:
            return None
        raise RuntimeError("judge down")

    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(table)), \
         patch("totalreclaw.agent.lifecycle.judge_forget_decision", new=flaky):
        why = _judged_restates_forgotten(COMPOUND, table[COMPOUND], ledger, object(), JudgeBudget())
    assert why and "restates forgotten fact f2" in why and "unit" in why


# -- review nits (R166) --------------------------------------------------------


def test_check_units_keeps_abbreviations_inside_a_unit():
    from totalreclaw.forget_guard import check_units

    units = check_units("We met Dr. Smith at 5 p.m. yesterday. It was sunny. User doesn't eat meat.")
    assert units == ["We met Dr. Smith at 5 p.m. yesterday.", "It was sunny.", "User doesn't eat meat."]
    assert check_units("Mr. J. Smith likes jazz. User doesn't eat meat.") == [
        "Mr. J. Smith likes jazz.",
        "User doesn't eat meat.",
    ]


def test_833_explicit_judge_does_not_starve_the_units(env, monkeypatch):
    """Two related ledger entries must not use both judge calls on the whole text."""
    import math

    from totalreclaw.hermes import tools

    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    state, client, vault = env
    _forget(state, "f1")
    _forget(state, "f2")
    pgb_text = client.forget_ledger.entries()[0]["text"]
    v, p = fake_embedding(VEG), fake_embedding(pgb_text)
    whole = [a + b for a, b in zip(v, p)]
    n = math.sqrt(sum(x * x for x in whole))
    table = {
        COMPOUND: [x / n for x in whole],  # ~0.73 to both entries: both are judge candidates
        CLAUSE: _at(0.7, 100),
        REST: _at(0.1, 102),
    }
    calls = []

    async def judge(llm_config, existing, candidate, timeout, gate):
        calls.append((existing, candidate))
        return "SAME" if (existing == VEG and candidate == CLAUSE) else "UNRELATED"

    with patch("totalreclaw.embedding.get_embedding", new=_embed_from(table)), \
         patch.object(tools, "_read_hermes_llm_config", return_value=object()), \
         patch("totalreclaw.agent.same_fact_judge_runner._judge_one", new=judge):
        out = json.loads(run_sync(tools.remember({"text": COMPOUND}, state)))
    assert out["confirmation_required"] == "restates_forgotten" and out["fact_id"] == "f2"
    assert len(calls) == 2


def test_833_explicit_units_are_embedded_lazily(env, monkeypatch):
    from totalreclaw.forgotten_confirm import _judged_match

    entries = [{"id": "f2", "text": VEG, "embedding": fake_embedding(VEG)}]
    embedded = []

    async def judge(llm_config, existing, candidate, timeout, gate):
        return "UNRELATED"

    text = "Sentence one is about jazz. Sentence two is about jazz. Sentence three is about jazz. Sentence four is about jazz."

    def embed(t):
        embedded.append(t)
        return _at(0.7, 100)

    with patch("totalreclaw.agent.same_fact_judge_runner._judge_one", new=judge):
        assert run_sync(_judged_match(text, _at(0.7, 101), entries, embed, object())) is None
    assert len(embedded) == 1  # whole text used 1 call, 1 call left: one unit judged


def test_833_auto_path_checks_units_with_the_judge_off(env, caplog):
    import logging

    from totalreclaw.agent.lifecycle import auto_extract
    from tests.test_forget_sticks_605 import _extract_returning

    state, client, vault = env  # conftest sets TOTALRECLAW_SAME_FACT_JUDGE=off
    _forget(state, "f2")
    state.add_message("user", "I order the lentil curry there, no meat.")
    state.add_message("assistant", "Noted.")
    with caplog.at_level(logging.INFO), \
         patch("totalreclaw.embedding.get_embedding", new=_embed_from(_table())), \
         _extract_returning([(COMPOUND, "claim")]):
        assert auto_extract(state) == []
    assert any(
        "Skipping extracted ADD: restates forgotten fact f2 (paraphrase, unit)" in r.getMessage()
        for r in caplog.records
    )
    assert vault.active_texts() == [PGB]
