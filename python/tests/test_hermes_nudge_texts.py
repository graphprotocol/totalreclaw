"""The texts that Hermes gives the agent agree with the tools behind them."""

import inspect
from pathlib import Path
from types import SimpleNamespace

import pytest

import totalreclaw.hermes as hermes_pkg
from totalreclaw import import_state
from totalreclaw.agent.state import DEFAULT_RECALL_TOP_K
from totalreclaw.hermes import hooks, import_tools, pair_tool, schemas, tools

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


GUIDE = (Path(__file__).parents[2] / "docs" / "guides" / "hermes-setup.md").read_text(encoding="utf-8")


def test_import_batch_declares_the_disclosure_token_that_it_asks_for() -> None:
    params = schemas.IMPORT_BATCH["parameters"]
    assert params["properties"]["disclosure_token"]["type"] == "string"
    assert "disclosure_token" not in params["required"]
    assert "asks for the privacy disclosure itself" in schemas.IMPORT_BATCH["description"]


def test_recall_names_the_real_default_result_count() -> None:
    top_k = schemas.RECALL["parameters"]["properties"]["top_k"]["description"]
    assert f"default {DEFAULT_RECALL_TOP_K}" in top_k


def test_the_background_import_message_does_not_ask_to_keep_the_session_open() -> None:
    source = inspect.getsource(import_tools)
    assert "keep the session running until" not in source


def test_pair_texts_match_the_sidecar_and_the_pasted_phrase_rule() -> None:
    assert "will exit before the user finishes" not in pair_tool.PAIR_SCHEMA["description"]
    replace = pair_tool.PAIR_SCHEMA["parameters"]["properties"]["replace"]["description"]
    assert "pasted" in replace


def test_the_guide_leaves_the_credentials_files_to_the_user() -> None:
    text = " ".join(GUIDE.split())
    rule = (
        "Only the user does this, in their own terminal, after they have checked their "
        "written copy. The agent never deletes or edits these files."
    )
    assert text.count(rule) == 2
    assert "the phrase cannot be recovered from this host" in text
    assert "The `.bak` file is the way back" in text


def test_the_skill_lists_only_export_hosts_that_the_code_trusts() -> None:
    line = next(line for line in SKILL.splitlines() if "Trusted export hosts (" in line)
    listed = line.split("Trusted export hosts (", 1)[1].split(")", 1)[0].split(", ")
    assert listed == list(import_tools._EXPORT_URL_ALLOWLIST)


def test_the_skill_does_not_restart_an_import_on_its_own() -> None:
    assert "run it again only if they want it" in SKILL
    assert "Never restart an import that the user stopped." in SKILL


def test_a_suppressed_remember_is_not_reported_as_saved() -> None:
    line = next(line for line in SKILL.splitlines() if line.startswith("**When nothing was written.**"))
    assert "Do not say that it is saved." in line


def test_the_skill_allows_replace_after_a_pasted_phrase_like_the_pair_tool() -> None:
    line = next(line for line in SKILL.splitlines() if "returns `already_configured`" in line)
    assert "pasted" in line and "replace=true" in line


def test_the_recap_hint_claims_a_save_only_when_something_was_stored() -> None:
    assert "Unless `stored` is 1 or more, do not say that a summary was saved" in hooks._DEBRIEF_NUDGE


@pytest.mark.parametrize("record_source, expected", [("chatgpt", True), ("gemini", False)])
def test_consent_of_another_source_is_not_reused_on_resume(monkeypatch, record_source, expected) -> None:
    record = SimpleNamespace(source=record_source, disclosure_confirmed=True, disclosure_provider="LLM")
    monkeypatch.setattr(tools, "_extraction_provider_label", lambda: "LLM")
    monkeypatch.setattr(import_state, "read_import_state", lambda import_id: record)
    assert import_tools._prior_disclosure_consent("chatgpt", "some-id") is expected
