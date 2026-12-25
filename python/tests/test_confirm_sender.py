"""A confirmation counts only from the person that was asked."""
from __future__ import annotations

import contextvars
import json
import sys
import types

import pytest

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.hermes import chat_gate, import_tools, tools
from totalreclaw.pii import note_turn_completed

from .test_forget_sticks_605 import env  # noqa: F401
from .test_forget_write_guards_934 import SECRET_FACT, _stored, fake_embedding
from .test_hermes_chat_gate import DIRECT, GID, GROUP, allow, host  # noqa: F401
from .test_pinned_confirm_778 import OPS, _setup

PLAIN = "User likes jazz"


def _own_key(user_id):
    return f"agent:main:telegram:group:-1001:{user_id}"


def _member(user_id):
    """A member of the group, with a session of their own."""
    return {"user_id": user_id, "key": _own_key(user_id)}


ANN = _member("1")
BEN = _member("2")


def _call(fn, state, args):
    handler = chat_gate.gated(lambda a, **k: fn(a, state, **k))
    return json.loads(run_sync(handler(args, session_id="s")))


def _say(host, chat, who):  # noqa: F811
    """A later message, from *who*."""
    host.chat(chat, **who)
    note_turn_completed("s")


@pytest.fixture
def group(host, tmp_path):  # noqa: F811
    allow(tmp_path, GID)
    host.chat(GROUP, **ANN)
    return host


@pytest.mark.parametrize("op", sorted(OPS))
def test_a_pinned_change_in_a_group(group, op):
    fn, _client, mutator, state, args, done_key = _setup(op)
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]

    _say(group, GROUP, BEN)
    out = _call(fn, state, args)
    assert out[done_key] is False and out["confirm_token"]
    mutator.assert_not_awaited()

    # Ben's try does not spend Ann's token.
    _say(group, GROUP, ANN)
    assert _call(fn, state, args)[done_key] is True
    mutator.assert_awaited_once()


def _sensitive():
    return SECRET_FACT, {"allow_sensitive": True}


def _forgotten(client):
    client.forget_ledger.record("c1", PLAIN, fake_embedding(PLAIN))
    return PLAIN, {}


@pytest.mark.parametrize("question", ["sensitive", "forgotten"])
def test_a_remember_question_in_a_group(env, group, question):  # noqa: F811
    state, client, vault = env
    text, extra = _sensitive() if question == "sensitive" else _forgotten(client)
    args = {"text": text, **extra}
    args["confirm_token"] = _call(tools.remember, state, args)["confirm_token"]

    _say(group, GROUP, BEN)
    assert _call(tools.remember, state, args)["stored"] is False
    assert _stored(vault) == []

    _say(group, GROUP, ANN)
    _call(tools.remember, state, args)
    assert _stored(vault) == [text]


def test_a_yes_carried_to_the_next_question(env, group):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("c1", SECRET_FACT, fake_embedding(SECRET_FACT))
    args = {"text": SECRET_FACT, "allow_sensitive": True}
    args["confirm_token"] = _call(tools.remember, state, args)["confirm_token"]
    _say(group, GROUP, ANN)
    second = _call(tools.remember, state, args)
    assert second["confirmation_required"] == "restates_forgotten"
    args["confirm_token"] = second["confirm_token"]

    # Ben's retry starts with the first question: Ann's yes is not Ben's.
    _say(group, GROUP, BEN)
    assert _call(tools.remember, state, args)["blocked"] == "sensitive"
    assert _stored(vault) == []

    _say(group, GROUP, ANN)
    _call(tools.remember, state, args)
    assert _stored(vault) == [SECRET_FACT]


@pytest.mark.parametrize("who", [{}, {"user_id": "1"}])
def test_a_direct_chat_without_a_later_sender_name(host, who):  # noqa: F811
    host.chat(DIRECT, **who)
    fn, _client, mutator, state, args, done_key = _setup("forget")
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]
    _say(host, DIRECT, {})
    assert _call(fn, state, args)[done_key] is True


def test_a_group_where_hermes_gives_no_sender(group):
    group.chat(GROUP)
    fn, _client, mutator, state, args, done_key = _setup("forget")
    out = _call(fn, state, args)
    assert out[done_key] is False and "confirm_token" not in out
    assert out["next_step"] == chat_gate.NO_SENDER_NOTE
    assert "direct chat or in the terminal" in out["next_step"]


@pytest.mark.parametrize("key", [{"key": "agent:main:telegram:group:-1001"}, {}])
def test_a_shared_session_on_a_hermes_without_an_actor(group, key):
    group.chat(GROUP, user_id="1", **key)
    fn, _client, mutator, state, args, done_key = _setup("forget")
    out = _call(fn, state, args)
    assert out[done_key] is False and "confirm_token" not in out
    assert out["next_step"] == chat_gate.NO_SENDER_NOTE


def test_the_sender_is_gone_when_the_yes_comes(group):
    fn, _client, mutator, state, args, done_key = _setup("forget")
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]
    _say(group, GROUP, {})
    out = _call(fn, state, args)
    assert out["next_step"] == chat_gate.NO_SENDER_NOTE and "confirm_token" not in out
    mutator.assert_not_awaited()


def test_a_message_from_another_agent_is_not_the_yes(host, tmp_path, monkeypatch):  # noqa: F811
    allow(tmp_path, "bot:helper")
    host.chat(DIRECT, user_id="1")
    fn, _client, mutator, state, args, done_key = _setup("forget")
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]
    chat_gate.turn_author("bot:helper", "helper", True)
    note_turn_completed("s")
    assert _call(fn, state, args)[done_key] is False
    mutator.assert_not_awaited()


def _hermes_session():
    ctx = pytest.importorskip("gateway.session_context")
    if not hasattr(ctx, "set_session_vars"):  # a stand-in of another test
        pytest.skip("Hermes is not installed")
    return ctx


def test_with_the_session_classes_of_hermes(monkeypatch, tmp_path):
    """Runs where Hermes is installed."""
    ctx = _hermes_session()
    monkeypatch.setattr(chat_gate, "_author", contextvars.ContextVar("author", default=None))
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    allow(tmp_path, GID)
    fn, _client, mutator, state, args, done_key = _setup("forget")

    def turn(user_id):
        note_turn_completed("s")
        ctx.set_session_vars(**GROUP, user_id=user_id, session_key=_own_key(user_id))

    try:
        turn("1")
        args["confirm_token"] = _call(fn, state, args)["confirm_token"]
        turn("2")
        assert _call(fn, state, args)[done_key] is False
        turn("")
        assert _call(fn, state, args)["next_step"] == chat_gate.NO_SENDER_NOTE
        mutator.assert_not_awaited()
        turn("1")
        assert _call(fn, state, args)[done_key] is True
    finally:
        for var in ctx._VAR_MAP.values():
            var.set(ctx._UNSET)


def test_hermes_that_tells_the_actor_from_the_user_of_the_session(monkeypatch, tmp_path):
    """Runs where Hermes has the actor of a turn (not 0.22)."""
    ctx = _hermes_session()
    monkeypatch.setattr(chat_gate, "_author", contextvars.ContextVar("author", default=None))
    if "HERMES_SESSION_ACTOR_ID" not in ctx._VAR_MAP:
        pytest.skip("this Hermes has no actor")
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    allow(tmp_path, GID)
    fn, _client, mutator, state, args, done_key = _setup("forget")

    def turn(actor, **more):
        note_turn_completed("s")
        # A shared chat: the session has no user of its own.
        ctx.set_session_vars(**GROUP, actor_id=actor, **more)

    try:
        turn("1")
        args["confirm_token"] = _call(fn, state, args)["confirm_token"]
        turn("2")
        assert _call(fn, state, args)[done_key] is False
        # Another person's message joined this turn: nobody is its sender.
        turn("1", turn_event=types.SimpleNamespace(user_id=""))
        assert _call(fn, state, args)["next_step"] == chat_gate.NO_SENDER_NOTE
        mutator.assert_not_awaited()
        turn("1")
        assert _call(fn, state, args)[done_key] is True
    finally:
        for var in ctx._VAR_MAP.values():
            var.set(ctx._UNSET)
        ctx._SESSION_TURN_EVENT.set(None)


def test_a_tool_of_the_memory_provider(group, monkeypatch):
    from totalreclaw.hermes import memory_provider as mp

    _fn, _client, mutator, state, args, done_key = _setup("forget")
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("s", **GROUP)

    def call():
        return json.loads(provider.handle_tool_call("totalreclaw_forget", args, session_id="s"))

    args["confirm_token"] = call()["confirm_token"]
    _say(group, GROUP, BEN)
    assert call()[done_key] is False
    mutator.assert_not_awaited()
    _say(group, GROUP, ANN)
    assert call()[done_key] is True


def _import(args):
    """The consent step of an import, behind the gate."""
    async def handler(a, **_kw):
        if import_tools._disclosure_consent_ok("chatgpt", a):
            return json.dumps({"started": True})
        return import_tools._disclosure_required_response("chatgpt", "i1")

    return json.loads(run_sync(chat_gate.gated(handler)(args, session_id="s")))


def test_the_consent_for_an_import(group, monkeypatch, tmp_path):
    monkeypatch.setattr("totalreclaw.import_state.IMPORT_STATE_DIR", tmp_path)
    args = {"disclosure_confirmed": True, "disclosure_token": _import({})["disclosure_token"]}

    _say(group, GROUP, BEN)
    assert _import(args)["disclosure_required"] is True
    _say(group, GROUP, ANN)
    assert _import(args) == {"started": True}


def test_no_consent_for_an_import_without_a_sender(group, monkeypatch, tmp_path):
    monkeypatch.setattr("totalreclaw.import_state.IMPORT_STATE_DIR", tmp_path)
    group.chat(GROUP)
    out = _import({})
    assert "disclosure_token" not in out and out["message"] == chat_gate.NO_SENDER_NOTE


def test_the_actor_of_the_turn_stands_for_the_sender(group, monkeypatch):
    names = {"HERMES_SESSION_ACTOR_ID": None}
    monkeypatch.setattr(sys.modules["gateway.session_context"], "_VAR_MAP", names, raising=False)
    monkeypatch.setattr(sys.modules["gateway.session_context"], "bound_session_env",
                        lambda name: group.vars.get(name, ""), raising=False)
    fn, _client, mutator, state, args, done_key = _setup("forget")
    shared = {"key": "agent:main:telegram:group:-1001"}

    group.chat(GROUP, actor_id="1", **shared)
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]
    _say(group, GROUP, {"actor_id": "2", **shared})
    assert _call(fn, state, args)[done_key] is False
    mutator.assert_not_awaited()
    _say(group, GROUP, {"actor_id": "1", **shared})
    assert _call(fn, state, args)[done_key] is True


def test_the_author_of_an_earlier_turn_does_not_count(host, tmp_path):  # noqa: F811
    allow(tmp_path, "bot:helper")
    host.chat(DIRECT, user_id="1")
    fn, _client, mutator, state, args, done_key = _setup("forget")

    def bot_turn():
        note_turn_completed("s")
        chat_gate.turn_began("s")
        chat_gate.turn_author("bot:helper", "helper", True)

    bot_turn()
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]
    # The next turn begins and Hermes does not tell its author.
    note_turn_completed("s")
    chat_gate.turn_began("s")
    assert _call(fn, state, args)[done_key] is False
    mutator.assert_not_awaited()
    bot_turn()
    assert _call(fn, state, args)[done_key] is True


def test_an_id_with_a_colon_and_a_session_of_their_own(group):
    ann = {"user_id": "@ann:hs.org", "key": "agent:main:telegram:group:-1001:@ann:hs.org"}
    group.chat(GROUP, **ann)
    fn, _client, mutator, state, args, done_key = _setup("forget")
    args["confirm_token"] = _call(fn, state, args)["confirm_token"]
    _say(group, GROUP, ann)
    assert _call(fn, state, args)[done_key] is True
