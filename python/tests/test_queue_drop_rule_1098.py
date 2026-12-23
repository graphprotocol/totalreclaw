"""#1098: the drop rule of waiting conversations: no conversation or explicit save is
lost, and nothing is stored twice."""
import json, time
from unittest.mock import patch, AsyncMock
import pytest
from tests.conftest import QUEUE_VAULT, queue_text  # noqa
from totalreclaw.agent import pending_drain as pd
from totalreclaw.hermes import hooks, drain_worker
from .test_queue_model_1063 import env, _queue, _work, _queued, _notice, USER4, ASSIST4  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")


def put(text, sid, **kw):
    pd.enqueue_messages("0xabc", [{"role": "user", "content": text}], session_id=sid, vault=QUEUE_VAULT, **kw)


def model(env, rule):
    real = env.fake_llm
    calls = []

    async def llm(messages, *a, outcome=None, **k):
        first = messages[0]["content"].split()[0]
        calls.append(first)
        env.answer = rule(first)
        return await real(messages, *a, outcome=outcome, **k)  # the fake marks a refusal
    p = patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=llm)
    p.calls = calls
    return p


def _sessions(env):
    return list(refused_counts(env))


def refused_counts(env):
    if not pd.has_pending('0xabc', vault=QUEUE_VAULT):
        return {}
    return {json.loads(l).get("session_id"): json.loads(l).get("refused") for l in queue_text(env.path).splitlines()}


def inline(env, monkeypatch):
    """The real session-start path without a worker."""
    owners = "0xabc"
    waiting = pd.count_pending(owners, vault=QUEUE_VAULT)
    batches = pd.claim_pending(owners, limit=1, vault=QUEUE_VAULT)
    box = [waiting - len(batches)]

    def more(limit):
        got = pd.claim_pending(owners, limit=min(limit, box[0]), vault=QUEUE_VAULT) if box[0] else []
        box[0] -= len(got)
        return got
    return hooks._drain_into_state(env.state, batches, more=more)


@pytest.mark.parametrize("how", ["worker", "inline"])
def test_one_run_counts_once(env, monkeypatch, how):
    put(f"bad {USER4}", "bad"); put(f"good {USER4}", "g1"); put(f"good {USER4}", "g2"); put(f"good {USER4}", "g3")
    with model(env, lambda w: "error" if w == "bad" else "ok") as _:
        _work(env) if how == "worker" else inline(env, monkeypatch)
    print(refused_counts(env)); assert refused_counts(env) == {"bad": 1}


def test_short_conversation_is_no_proof_that_the_model_works(env):
    """The key is refused for weeks. A too short conversation lands without a model call."""
    put(f"long {USER4}", "long")
    for i in range(3):
        put("hi", f"short{i}")
        with model(env, lambda w: "skipped" if w == "hi" else "error"):
            _work(env)
    assert "long" in _sessions(env)


def test_a_batch_with_an_open_claim_count_is_reached_behind_a_refused_one(env):
    put(f"killed {USER4}", "killed")
    pd.claim_pending("0xabc", limit=1, vault=QUEUE_VAULT)  # that process was killed
    old = time.time
    with patch.object(pd.time, "time", lambda: old() + 700):
        put(f"bad {USER4}", "bad")
        p = model(env, lambda w: "error" if w == "bad" else "ok")
        with p:
            for _ in range(5):
                _work(env)
        print(p.calls, refused_counts(env)); assert "killed" in p.calls


def test_bad_ones_at_the_front_do_not_hide_a_good_one_for_good(env):
    for i in range(7):
        put(f"bad {USER4}", f"bad{i}")
    put(f"good {USER4}", "good")
    with model(env, lambda w: "error" if w == "bad" else "ok"):
        for run in range(1, 9):
            _work(env)
            if "good" not in _sessions(env):
                break
    print("good read in run", run, refused_counts(env)); assert "good" not in _sessions(env)


def test_low_credit_long_ones_are_dropped_while_short_ones_work(env):
    """402: enough credit for a small call only. How fast is the long one gone?"""
    put(f"long {USER4}", "long"); t = time.time()
    with model(env, lambda w: "error" if w == "long" else "ok"):
        for i in range(3):
            put(f"small {USER4}", f"s{i}"); _work(env)
    print("dropped after", round(time.time() - t, 2), "s:", "long" not in _sessions(env), "|", _notice(env))


def test_an_error_that_is_not_the_model(env):
    """The vault or the store fails for one conversation; the model was never asked or answered well."""
    real = hooks._auto_extract

    def boom(state, **k):
        if state.get_all_messages()[0]["content"].startswith("odd"):
            raise RuntimeError("a store bug")
        return real(state, **k)
    put(f"odd {USER4}", "odd")
    with patch.object(hooks, "_auto_extract", new=boom), model(env, lambda w: "ok"):
        for i in range(3):
            put(f"good {USER4}", f"g{i}"); _work(env)
    print(refused_counts(env), _notice(env)); assert "odd" in _sessions(env)


def test_two_runs_at_once_drop_no_batch_that_another_one_is_reading(env):
    put(f"bad {USER4}", "bad"); b, = pd.claim_pending("0xabc", vault=QUEUE_VAULT)
    pd.release_record(b["token"], vault=QUEUE_VAULT)
    pd.count_refusal(b["token"], vault=QUEUE_VAULT); pd.count_refusal(b["token"], vault=QUEUE_VAULT)
    again, = pd.claim_pending("0xabc", vault=QUEUE_VAULT)
    dropped = pd.count_refusal(b["token"], vault=QUEUE_VAULT)
    print("dropped while another process reads it:", dropped)


@pytest.mark.parametrize("end", ["error", "empty", "outage"])
def test_explicit_save_left_to_a_refused_turn(env, end):
    env.turn(); env.run(); assert env.state._extraction_works is True
    env.answer = end
    for i in range(4):
        env.turn(user=f"turn{i} please remember that my locker is number {i}"); env.run()
    texts = json.dumps([b["messages"] for b in _queued(env)]) + json.dumps(env.state.get_unprocessed_messages())
    assert all(f"turn{i} " in texts for i in range(4)), texts
    assert all(texts.count(f"turn{i} ") == 1 for i in range(4))


def test_inline_while_another_process_takes_the_good_ones(env):
    """Three wait when the pass starts; another process takes one meanwhile."""
    put(f"bad {USER4}", "bad"); put(f"good {USER4}", "g1"); put(f"good {USER4}", "g2"); put(f"good {USER4}", "g3")
    taken = []

    def rule(w):
        if w == "good" and not taken:
            taken.extend(pd.claim_pending("0xabc", limit=1, vault=QUEUE_VAULT)); taken.extend(pd.claim_pending("0xabc", limit=1, vault=QUEUE_VAULT))
        return "error" if w == "bad" else "ok"
    p = model(env, rule)
    with p:
        inline(env, None)
    print(p.calls, refused_counts(env), _notice(env)); assert refused_counts(env).get("bad") == 1
