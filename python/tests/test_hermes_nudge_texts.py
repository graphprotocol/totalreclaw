"""The texts that Hermes gives the agent agree with the tools behind them."""

from pathlib import Path

import totalreclaw.hermes as hermes_pkg
from totalreclaw.hermes import hooks, schemas

SKILL = (Path(hermes_pkg.__file__).parent / "SKILL.md").read_text(encoding="utf-8")


def test_the_priority_nudge_leaves_ordinary_facts_to_automatic_extraction() -> None:
    nudge = hooks._TOOL_PRIORITY_NUDGE
    assert "ALWAYS call" not in nudge
    assert "asks you to remember" in nudge and "corrects a stored memory" in nudge
    assert "replaces=<old fact id>" in nudge
    assert "automatic extraction" in nudge
    assert "corrects a stored memory" in SKILL


def test_no_text_calls_the_built_in_memory_session_scoped() -> None:
    # Hermes loads USER.md / MEMORY.md in every session.
    texts = [hooks._TOOL_PRIORITY_NUDGE, SKILL]
    texts += [t["description"] for t in vars(schemas).values() if isinstance(t, dict) and "description" in t]
    assert not [t for t in texts if "session-scoped" in t]


def test_the_debrief_nudge_matches_what_the_tool_returns() -> None:
    nudge = hooks._DEBRIEF_NUDGE
    assert "MUST call" in nudge
    assert "returns its summary" not in nudge
    assert "not the summary text" in nudge
    assert "`stored`" in nudge and "`message`" in nudge


def test_import_from_declares_the_resume_id_that_import_status_asks_for() -> None:
    params = schemas.IMPORT_FROM["parameters"]
    assert params["properties"]["resume_id"]["type"] == "string"
    assert "resume_id" not in params["required"]


def test_llm_guided_dedup_is_not_named_as_a_pro_feature() -> None:
    # Every tier has it: no code limits it by plan.
    assert "dedup" not in schemas.UPGRADE["description"].lower()
    assert "LLM-guided dedup" not in SKILL
