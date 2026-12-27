"""No JSON function of the PyO3 core puts its input into an error (#1008).

Each case hands one argument a value of the wrong type that holds a marker.
"""

import json
import traceback
from pathlib import Path

import pytest

core = pytest.importorskip("totalreclaw_core")

MARKER = "zzmarkerzz"
WRONG = f'"{MARKER}"'
# Wrong inside a list, for readers that take any JSON value first.
WRONG_ITEM = f'["{MARKER}"]'

CLAIM = '{"t":"x","c":"fact","cf":0.9,"i":5,"sa":"a"}'
WEIGHTS = core.default_resolution_weights()
EMB = "[1.0]"
KEY = "00" * 32
DIGEST = '{"identity":"","top_claim_ids":[],"recent_decision_ids":[],"active_projects":[]}'

# (function, arguments, indexes of the arguments that are read as JSON)
CASES = [
    ("build_dedup_context", ["[]", "[]", "[]"], [0, 1, 2]),
    ("decide_write", ["x", EMB, "[]", "auto"], [1, 2]),
    ("plan_judged_write", ["x", EMB, "[]"], [1, 2]),
    ("resolve_judged_write", ["x", '{"kind":"none"}', "[]"], [1, 2]),
    ("plan_forget_judge", ["x", EMB, "[]"], [1, 2]),
    ("resolve_forget_judge", ['{"kind":"none"}', "[]"], [0, 1]),
    ("match_forgotten", ["x", EMB, "[]"], [1, 2]),
    ("forget_release_ids", ["x", EMB, "[]"], [1, 2]),
    ("canonicalize_claim", [CLAIM], [0]),
    ("build_template_digest", ["[]", 0], [0]),
    ("build_digest_prompt", ["[]"], [0]),
    ("parse_digest_response", [WRONG], [0]),
    ("assemble_digest_from_llm", [DIGEST, "[]", 0], [0, 1]),
    ("compute_score_components", [CLAIM, 0, WEIGHTS], [0, 2]),
    ("resolve_pair", [CLAIM, "a", CLAIM, "b", 0, WEIGHTS], [0, 2, 5]),
    ("detect_contradictions", [CLAIM, "a", EMB, "[]", 0.3, 0.85], [0, 2, 3]),
    ("apply_feedback", [WEIGHTS, "{}"], [0, 1]),
    ("serialize_weights_file", ["{}"], [0]),
    ("parse_weights_file", ["{}"], [0]),
    ("append_feedback_to_jsonl", ["", "{}"], [1]),
    ("feedback_to_counterexample", ["{}"], [0]),
    ("resolve_with_candidates", [CLAIM, "a", EMB, "[]", WEIGHTS, 0.3, 0.85, 0, 0.01], [0, 2, 3, 4]),
    ("build_decision_log_entries", ["[]", CLAIM, "{}", "active", 0], [0, 2]),
    ("filter_shadow_mode", ["[]", "active"], [0]),
    ("encode_fact_protobuf", ["{}"], [0]),
    ("encode_fact_protobuf_keyed", ["{}"], [0]),
    ("rerank", ["x", [1.0], "[]", 1], [2]),
    ("rerank_with_config", ["x", [1.0], "[]", 1, False], [2]),
    ("validate_memory_claim_v1", ["{}"], [0]),
    ("pin_boost", ['"unpinned"', 0, "{}"], [0, 2]),
    ("parse_search_response", ["{}"], [0]),
    ("parse_broadened_response", ["{}"], [0]),
    ("decrypt_and_rerank", ["[]", "x", [1.0], bytes(32), 1], [0]),
    ("merge_expansion_results", ["[]", 60.0], [0]),
    ("build_single_calldata_from_prepared", ["{}"], [0]),
    ("build_batch_calldata_from_prepared", ["[]"], [0]),
    ("hash_userop", ["{}", "0x" + "00" * 20, 100], [0]),
    ("find_near_duplicate", [[1.0], "[]", 0.85], [1]),
    ("find_best_near_duplicate", [EMB, "[]", 0.85], [0, 1]),
    ("cluster_facts", ["[]", 0.85], [0]),
    ("chunks_to_summaries", ["[]"], [0]),
    ("build_profile_batch_prompt", ["[]"], [0]),
    ("build_profile_merge_prompt", ["[]"], [0]),
    ("build_triage_prompt", ["{}", "[]"], [0, 1]),
    ("enrich_extraction_prompt", ["{}", "x"], [0]),
    ("confirm_indexed_parse", ["{}"], [0]),
]


def _printed(error):
    return "\n".join(
        [str(error), repr(error.args), "".join(traceback.format_exception(error))]
    )


@pytest.mark.parametrize(
    "name,args,index",
    [(name, args, i) for name, args, indexes in CASES for i in indexes],
)
@pytest.mark.parametrize("wrong", [WRONG, WRONG_ITEM], ids=["value", "item"])
def test_wrong_value_is_not_quoted(name, args, index, wrong):
    call = list(args)
    call[index] = wrong
    try:
        result = getattr(core, name)(*call)
    except Exception as error:  # noqa: BLE001
        assert not isinstance(error, TypeError), error  # the case itself is wrong
        assert MARKER not in _printed(error)
    else:
        assert MARKER not in str(result)


def test_the_cases_reach_a_parser():
    """A case that fails on an earlier argument would prove nothing."""
    for name, args, indexes in CASES:
        for index in indexes:
            call = list(args)
            call[index] = "{"
            with pytest.raises(Exception) as caught:
                getattr(core, name)(*call)
            assert "line 1" in str(caught.value), (name, index, str(caught.value))


# (function, arguments, indexes of the arguments that hold memory text)
TEXT = [
    ("encrypt", ["x", KEY], [0]),
    ("generate_blind_indices", ["x"], [0]),
    ("generate_query_blind_indices", ["x"], [0]),
    ("generate_content_fingerprint", ["x", KEY], [0]),
    ("normalize_text", ["x"], [0]),
    ("normalize_fact_text", ["x"], [0]),
    ("pii_filter", ["x"], [0]),
    ("classify_pin_intent", ["x"], [0]),
    ("judge_prompt", ["x", "x"], [0, 1]),
    ("parse_judge_answer", ["x"], [0]),
    ("parse_debrief_response", ["x"], [0]),
    ("normalize_entity_name", ["x"], [0]),
    ("deterministic_entity_id", ["x"], [0]),
    ("parse_claim_or_legacy", ["x"], [0]),
    ("decide_write", ["x", EMB, "[]", "auto"], [0]),
    ("neutralize_recall_tags", ["x"], [0]),
    ("format_recall_context", ["[]", 0], [0]),
    ("wrap_recall_context", ["[]", 0], [0]),
    ("format_recall_block", ["[]", 0], [0]),
]


@pytest.mark.parametrize(
    "name,args,index", [(n, a, i) for n, a, ix in TEXT + CASES for i in ix]
)
def test_half_an_emoji_does_not_put_the_text_in_an_error(name, args, index):
    call = list(args)
    call[index] = f"{MARKER} \ud83d"
    try:
        getattr(core, name)(*call)
    except Exception as error:  # noqa: BLE001
        assert not isinstance(error, UnicodeEncodeError), "the exception holds the text"
        assert MARKER not in _printed(error)


HALF = json.loads(
    (Path(__file__).parent / "fixtures" / "half-emoji-v1.json").read_text(encoding="ascii")
)


def _present(value):
    """Without the empty fields: JavaScript leaves them out."""
    if isinstance(value, dict):
        return {k: _present(v) for k, v in value.items() if v is not None}
    return [_present(v) for v in value] if isinstance(value, list) else value


@pytest.mark.parametrize("case", HALF["cases"], ids=[c["name"] for c in HALF["cases"]])
def test_half_an_emoji_reads_as_in_wasm(case):
    text, key, entries = case["text"], bytes.fromhex(HALF["dedup_key"]), HALF["forgotten_entries"]
    # JSON reads an escaped pair as one character; JavaScript kept two halves.
    if case["name"] == "two halves of one emoji":
        text = text.replace("\U0001F600", "\ud83d" + "\ude00")
    assert core.generate_content_fingerprint(text, key) == case["fingerprint"]
    assert core.generate_content_fingerprint_v2(text, key) == case["fingerprint_v2"]
    assert core.normalize_text(text) == case["normalized"]
    assert core.generate_blind_indices(text) == case["blind_indices"]
    assert core.match_forgotten(text, "null", entries) == case["match_forgotten"]
    assert core.forget_release_ids(text, "null", entries) == case["forget_release_ids"]
    indexer = core.BlindIndexer(key)
    assert indexer.stem_tags(text) == case["stem_tags"]
    assert indexer.entity_tag(text) == case["entity_tag"]
    assert _present(json.loads(core.parse_gemini(text))) == _present(case["parse_gemini"])


@pytest.mark.parametrize("text", ["{", WRONG, WRONG_ITEM])
def test_the_export_reader_answers_with_a_code_only(text):
    """It does not raise: a refusal is {"error": <fixed code>}."""
    result = json.loads(core.read_export_file(text))
    assert list(result) == ["error"]
    assert MARKER not in result["error"]


# The same billing values as in json-error-text.test.ts, with the same answers.
NOT_A_COUNT = [float("nan"), "5", {}, -1, 1.5, None, True, 2**32, 10**400]


@pytest.mark.parametrize("bad", NOT_A_COUNT)
def test_a_billing_number_that_is_not_a_count_is_unknown(bad):
    for limit, used in [(bad, 0), (250, bad)]:
        got = json.loads(core.own_export_gate(True, "free", limit, used, 1))
        assert got == {"allowed": False, "reason": "limit_unknown"}


def test_a_whole_float_counts_as_in_javascript():
    assert json.loads(core.own_export_gate(True, "free", 250.0, 0.0, 1))["allowed"] is True


def test_the_export_reader_has_the_same_entry_limit_as_in_javascript():
    content = '{"format":"totalreclaw-export","version":1,"facts":[' + '{"a":0},' * 200_000 + "0]}"
    assert json.loads(core.read_export_file(content)) == {"error": "too_many_entries", "max_entries": 200000}
