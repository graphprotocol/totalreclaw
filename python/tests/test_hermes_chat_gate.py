"""The chat gate in the Hermes plugin: memory works in direct chats, groups
need to be allowed by the owner. Every tool, hook and provider method."""
from __future__ import annotations

import asyncio
import contextvars
import json
import os
import stat
import sys
import time
import types
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from totalreclaw import chat_groups
from totalreclaw.hermes import chat_gate, hooks, memory_provider as mp, register
from totalreclaw.hermes.state import PluginState

from tests.conftest import QUEUE_VAULT, queue_file

GROUP = {"platform": "telegram", "chat_type": "group", "chat_id": "-1001", "chat_name": "Family"}
DIRECT = {"platform": "telegram", "chat_type": "dm", "chat_id": "55"}
GID = "telegram:-1001"


class Host:
    """The parts of Hermes the gate reads."""

    def __init__(self, monkeypatch):
        self.vars: dict = {}
        self.engaged = True
        self.job = None
        self.targets: list = []
        self.failure_targets = None
        self.directory: dict = {}
        self.run: contextvars.ContextVar = contextvars.ContextVar("run", default=None)
        self.child = False

        def module(name, **attrs):
            mod = types.ModuleType(name)
            for key, value in attrs.items():
                setattr(mod, key, value)
            monkeypatch.setitem(sys.modules, name, mod)
            return mod

        module("gateway")
        module(
            "gateway.session_context",
            get_session_env=lambda name, default="": self.vars.get(name, default),
            session_context_engaged=lambda: self.engaged,
        )
        module("gateway.channel_directory",
               lookup_channel_type=lambda platform, chat_id: self.directory.get((platform, chat_id)))
        identity = types.SimpleNamespace(
            current_cron_execution=lambda: None if self.child else self.run.get(), _CURRENT=self.run)
        module("cron", execution_identity=identity)
        module("cron.jobs", get_job=lambda job_id: self.job if job_id == "job1" else None)
        module("cron.scheduler_delivery", _resolve_delivery_targets=lambda job, for_failure=False:
               self.targets if not for_failure or self.failure_targets is None else self.failure_targets)

    def chat(self, chat: dict, **extra) -> None:
        self.vars = {f"HERMES_SESSION_{k.upper()}": v for k, v in {**chat, **extra}.items()}

    def cron(self, origin=None, targets=(), **job) -> None:
        self.vars = {"HERMES_CRON_SESSION": "1"}
        self.job = {"id": "job1", "origin": origin, **job}
        self.targets = list(targets)
        self.run.set(types.SimpleNamespace(job_id="job1"))


@pytest.fixture
def host(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    monkeypatch.setattr(chat_gate, "_said_at", type(chat_gate._said_at)())
    monkeypatch.setattr(chat_gate, "_author", contextvars.ContextVar("author", default=None))
    monkeypatch.setattr(chat_gate, "_STARTED_BY", "")
    return Host(monkeypatch)


def allow(tmp_path, *ids, **fields) -> None:
    (tmp_path / "groups.json").write_text(json.dumps({"allowed": list(ids), **fields}))


def now() -> int:
    return int(time.time() * 1000)


@pytest.fixture
def state(monkeypatch):
    """A configured state whose client records every use."""
    st = PluginState()
    st._client = MagicMock(name="client")
    monkeypatch.setattr(hooks, "_is_duplicate_turn", lambda *a: False)
    monkeypatch.setattr(hooks, "_maybe_reconfigure_from_disk", lambda s: False)
    return st


# --- the decision -----------------------------------------------------------


def test_direct_and_group(host, tmp_path):
    host.chat(DIRECT)
    assert chat_gate.decide() == chat_gate.Decision(True, "direct")
    host.chat(GROUP)
    assert chat_gate.decide() == chat_gate.Decision(False, "group", GID)


def test_allow_then_block_without_a_restart(host, tmp_path):
    host.chat(GROUP)
    assert not chat_gate.decide().allowed
    allow(tmp_path, GID)
    assert chat_gate.decide() == chat_gate.Decision(True, "group", GID)
    allow(tmp_path)
    assert not chat_gate.decide().allowed


def test_provider_and_session_must_both_allow(host):
    host.chat(DIRECT)
    assert not chat_gate.decide(GROUP).allowed
    host.chat(GROUP)
    assert not chat_gate.decide(DIRECT).allowed
    host.chat(DIRECT)
    assert chat_gate.decide(DIRECT).allowed


def test_provider_alone_is_enough_outside_a_turn(host):
    host.vars = {}
    assert chat_gate.decide(DIRECT).allowed
    assert not chat_gate.decide(GROUP).allowed


def test_a_chat_platform_without_a_type_is_off(host):
    host.chat({"platform": "telegram", "chat_id": "55"})
    assert not chat_gate.decide().allowed
    host.vars = {}
    assert not chat_gate.decide({"platform": "telegram", "chat_id": "55"}).allowed


@pytest.mark.parametrize("session", [
    {"HERMES_SESSION_SOURCE": "desktop", "HERMES_SESSION_KEY": "abc"},
    {"HERMES_SESSION_SOURCE": "tui"},
    {"HERMES_SESSION_PLATFORM": "api_server", "HERMES_SESSION_CHAT_ID": "desk"},
    {"HERMES_SESSION_PLATFORM": "local", "HERMES_SESSION_CHAT_TYPE": "dm"},
])
def test_the_owners_own_surfaces_are_on(host, session):
    host.vars = session
    assert chat_gate.decide().allowed


def test_an_editor_is_on(host, monkeypatch):
    """It binds only its session id. In a gateway that says nothing."""
    host.vars = {"HERMES_SESSION_KEY": "editor-session"}
    assert not chat_gate.decide().allowed
    monkeypatch.setitem(sys.modules, "acp_adapter.server", types.ModuleType("acp_adapter.server"))
    assert chat_gate.decide().allowed
    assert chat_gate.decide({"platform": "acp"}).allowed


def test_an_unknown_source_beats_a_local_platform(host):
    host.vars = {"HERMES_SESSION_SOURCE": "my-label"}
    assert not chat_gate.decide(platform="local").allowed


def test_a_conversation_that_left_its_chat(host):
    """Opened in the app after the chat moved on: Hermes binds the app's values,
    and does not say whether that chat was a group."""
    host.chat({"platform": "local", "chat_type": "dm", "chat_id": "s1"}, key="agent:main:detached:s1")
    assert not chat_gate.decide().allowed
    host.vars = {"HERMES_SESSION_KEY": "agent:main:detached:s1"}
    assert not chat_gate.decide().allowed


def test_the_command_line_is_on(host):
    host.engaged = False
    host.vars = {"HERMES_SESSION_SOURCE": "my-label"}
    assert chat_gate.decide().allowed
    host.vars = {}
    assert chat_gate.decide().allowed
    assert chat_gate.decide({"platform": "cli"}).allowed


def test_the_session_key_counts_when_the_platform_is_missing(host):
    host.vars = {"HERMES_SESSION_KEY": "agent:main:telegram:group:-1001:77"}
    assert not chat_gate.decide().allowed
    host.vars = {"HERMES_SESSION_KEY": "agent:work:telegram:dm:55"}
    assert chat_gate.decide().allowed


def test_a_group_in_the_session_key_counts_also_with_a_type(host, tmp_path):
    host.chat({"platform": "discord", "chat_type": "dm", "chat_id": "99"},
              key="agent:main:discord:group:99")
    assert not chat_gate.decide().allowed
    chat_gate.note_group()
    assert [e["id"] for e in chat_groups.seen_groups()] == ["discord:99"]
    allow(tmp_path, "discord:99")
    assert chat_gate.decide().allowed
    host.vars = {}
    ident = {"platform": "discord", "chat_type": "dm", "chat_id": "98",
             "gateway_session_key": "agent:main:discord:group:98"}
    assert not chat_gate.decide(ident).allowed


@pytest.mark.parametrize("key, gid", [
    ("agent:main:telegram:group:-1001:77", GID),
    ("agent:main:slack:channel:T0AB:C0123", "slack:c0123"),
    ("agent:main:slack:channel:C0123:1.2", "slack:c0123"),
    ("agent:main:discord:thread:42:42", "discord:42"),
    ("agent:main:signal:group:group:aBc=:u", "signal:abc="),
    ("agent:main:matrix:room:!r:server.org:@u:server.org", "matrix:!r:server.org"),
])
def test_a_key_alone_names_the_group(host, tmp_path, key, gid):
    host.vars = {"HERMES_SESSION_KEY": key}
    assert chat_gate.decide() == chat_gate.Decision(False, "group", gid)
    allow(tmp_path, gid)
    assert chat_gate.decide().allowed


@pytest.mark.parametrize("session", [
    {"HERMES_SESSION_SOURCE": "kanban", "HERMES_SESSION_KEY": "s1"},
    {"HERMES_SESSION_SOURCE": "telegram"},
    {"HERMES_SESSION_SOURCE": "something-new", "HERMES_SESSION_KEY": "s1"},
    {"HERMES_SESSION_KEY": "agent:main:other"},
    {"HERMES_SESSION_PLATFORM": "kanban"},
])
def test_an_unknown_surface_is_off(host, session):
    host.vars = session
    assert not chat_gate.decide().allowed


def test_the_key_gives_the_type_that_is_missing(host):
    host.chat({"platform": "telegram", "chat_id": "55"}, key="agent:main:telegram:dm:55")
    assert chat_gate.decide().allowed


def test_a_key_that_says_nothing_beats_a_local_provider(host):
    host.vars = {"HERMES_SESSION_KEY": "20261223_1"}
    assert not chat_gate.decide({"platform": "cli"}).allowed


def test_the_key_names_another_chat(host, tmp_path):
    host.chat({"platform": "discord", "chat_type": "dm", "chat_id": "55"}, key="agent:main:discord:group:99")
    assert chat_gate.decide().group_id == "discord:99"


def test_a_direct_chat_with_its_key_is_on(host):
    for chat, key in ((DIRECT, "agent:main:telegram:dm:55"),
                      ({"platform": "slack", "chat_type": "dm", "chat_id": "D1"}, "agent:main:slack:dm:T0AB:D1:1.2"),
                      ({"platform": "whatsapp", "chat_type": "dm", "chat_id": "49151@lid"}, "agent:main:whatsapp:dm:49151")):
        host.chat(chat, key=key)
        assert chat_gate.decide().allowed, key


def test_a_sub_agent_follows_its_parent(host):
    child = {"platform": "subagent", "agent_context": "subagent"}
    host.chat(DIRECT)
    assert chat_gate.decide(child).allowed
    host.chat(GROUP)
    assert not chat_gate.decide(child).allowed
    host.vars = {}  # the parent cannot be found
    assert not chat_gate.decide(child).allowed


@pytest.mark.parametrize("origin, targets, on", [
    (None, [], False),  # nobody knows who made it
    (None, [DIRECT], False),
    ({"platform": "a2a", "chat_id": "c1"}, [DIRECT], False),
    (DIRECT, [], True),  # the answer stays on the computer
    (GROUP, [], False),
    (DIRECT, [DIRECT], True),
    (GROUP, [GROUP], False),
    (GROUP, [DIRECT], False),
    (DIRECT, [GROUP], False),
    (DIRECT, [DIRECT, GROUP], False),
    ({"platform": "slack", "chat_id": "D1"}, [{"platform": "slack", "chat_id": "G1"}], False),
    ({"platform": "discord", "chat_id": "7"}, [{"platform": "discord", "chat_id": "7"}], True),
    ({"platform": "discord", "chat_id": "8"}, [DIRECT], False),
    ({"platform": "discord", "chat_id": "9"}, [DIRECT], False),  # the host does not know it
    ({"platform": "api_server", "chat_id": "desk"}, [DIRECT], True),
])
@pytest.mark.parametrize("child", [False, True])
def test_a_scheduled_job(host, origin, targets, on, child):
    host.directory = {("discord", "7"): "dm", ("discord", "8"): "channel"}
    host.cron(origin, targets)
    host.child = child
    assert chat_gate.decide().allowed is on
    assert chat_gate.decide({"platform": "cron"}).allowed is on


@pytest.mark.parametrize("job, failure, on", [
    ({"deliver": "local"}, None, True),
    ({"deliver": ["local"]}, None, True),
    ({"deliver": "telegram"}, None, False),  # Hermes finds no chat for it
    ({"deliver": "local", "failure_deliver": "origin"}, [GROUP], False),
    ({"deliver": "local", "failure_deliver": "telegram"}, [], False),
    ({"deliver": "local", "failure_deliver": "local"}, [], True),
])
def test_where_a_job_of_a_direct_chat_delivers(host, job, failure, on):
    host.cron(DIRECT, [], **job)
    host.failure_targets = failure
    assert chat_gate.decide().allowed is on
    host.cron(GROUP, [], **job)  # made in a group: always off
    assert not chat_gate.decide().allowed


def test_the_switch_does_not_need_the_list_of_groups(host, tmp_path):
    (tmp_path / "groups.json").write_text('{"jobs": true}')
    host.cron(None)
    assert chat_gate.decide().allowed


def test_the_owners_switch_for_jobs(host, tmp_path):
    (tmp_path / "groups.json").write_text(json.dumps({"allowed": [], "jobs": True}))
    host.cron(None)
    assert chat_gate.decide().allowed
    for origin, targets in ((GROUP, [GROUP]), (GROUP, []), (None, [GROUP]), (DIRECT, [{"platform": "discord", "chat_id": "9"}]),
                            ({"platform": "a2a", "chat_id": "c1"}, [DIRECT])):
        host.cron(origin, targets)  # the switch never allows a group or an unknown target
        assert not chat_gate.decide().allowed
    (tmp_path / "groups.json").write_text(json.dumps({"allowed": [], "jobs": "yes"}))
    host.cron(None)
    assert not chat_gate.decide().allowed


def test_a_task_board_worker(host, monkeypatch, tmp_path):
    """Nothing says who made the task; a group can make one."""
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t1")
    host.vars = {"HERMES_SESSION_KEY": "s1"}
    assert not chat_gate.decide().allowed
    assert not chat_gate.decide({"platform": "cli"}).allowed
    host.vars, host.engaged = {}, False
    assert not chat_gate.decide().allowed
    (tmp_path / "groups.json").write_text(json.dumps({"allowed": [], "jobs": True}))
    assert chat_gate.decide().allowed
    host.vars, host.engaged = {"HERMES_SESSION_KEY": "s1"}, True
    assert chat_gate.decide({"platform": "cli"}).allowed
    for chat in (GROUP, {**GROUP, "chat_id": ""}):
        host.chat(chat)
        assert not chat_gate.decide().allowed


def test_a_scheduled_job_of_an_allowed_group(host, tmp_path):
    allow(tmp_path, GID)
    host.cron(GROUP, [GROUP])
    assert chat_gate.decide().allowed


def test_a_scheduled_job_that_cannot_be_found_is_off(host):
    host.cron(None)
    host.job = None
    assert not chat_gate.decide().allowed
    host.run.set(None)
    assert not chat_gate.decide().allowed


def test_a_failure_is_off_and_logs_no_id(host, monkeypatch, caplog):
    host.chat(DIRECT)
    monkeypatch.setattr(chat_gate, "classify", MagicMock(side_effect=RuntimeError("-1001 Family")))
    assert not chat_gate.decide().allowed
    assert "cannot tell what chat this is" in caplog.text
    assert "-1001" not in caplog.text and "Family" not in caplog.text


def test_a_missing_host_module_is_off_and_logged_once(host, monkeypatch, caplog):
    """After a Hermes update that renames it."""
    monkeypatch.setattr(chat_gate, "_host_missing_logged", False)
    for broken in (None, types.ModuleType("gateway.session_context")):
        monkeypatch.setitem(sys.modules, "gateway.session_context", broken)
        assert not chat_gate.decide().allowed
        assert not chat_gate.decide({"platform": "subagent"}).allowed
        assert not chat_gate.decide(platform="telegram").allowed
        assert chat_gate.decide(platform="cli").allowed
        assert chat_gate.decide(DIRECT).allowed and not chat_gate.decide(GROUP).allowed
    assert caplog.text.count("does not say which chat") == 1


def test_the_process_of_its_own_for_plugins_is_off(host, monkeypatch):
    """``plugins.isolation: host``: no session value reaches the plugin there."""
    monkeypatch.setenv("HERMES_PLUGIN_HOST_PROCESS", "1")
    host.vars, host.engaged = {}, False
    for args in ((), (DIRECT,), (None, "cli")):
        assert chat_gate.decide(*args) == chat_gate.Decision(False, "unknown")


def test_the_first_message_after_a_restart(host, monkeypatch):
    """A background task of a group binds nothing, and no turn ran yet."""
    host.engaged = False
    host.vars = {}
    assert chat_gate.decide().allowed  # the command line
    assert not chat_gate.decide(platform="telegram").allowed
    run = types.ModuleType("gateway.run")
    main = types.ModuleType("__main__")  # ``python -m gateway.run``
    for name, module in (("gateway.run", run), ("__main__", main)):
        with monkeypatch.context() as m:
            m.setitem(sys.modules, name, module)
            module._gateway_runner_ref = lambda: None  # the command line imports it too
            assert chat_gate.decide().allowed
            module._gateway_runner_ref = lambda: run
            assert not chat_gate.decide().allowed


def test_an_agent_without_a_platform_in_a_gateway_is_off(host):
    """Hermes then says ``cli``."""
    host.vars = {}
    assert not chat_gate.decide({"platform": "cli"}).allowed
    assert not chat_gate.decide(platform="cli").allowed
    host.chat(DIRECT)
    assert chat_gate.decide({"platform": "cli"}, platform="cli").allowed
    host.engaged, host.vars = False, {}
    assert chat_gate.decide({"platform": "cli"}, platform="cli").allowed


def test_a_gateway_started_from_a_job(host, monkeypatch):
    """The marks of the job and of the board stay in its environment."""
    ctx = sys.modules["gateway.session_context"]
    host.chat(DIRECT)
    bound, host.vars = host.vars, {"HERMES_CRON_SESSION": "1"}
    ctx.bound_session_env = lambda name: bound.get(name, "")
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t1")
    run = types.ModuleType("gateway.run")
    run._gateway_runner_ref = lambda: run
    monkeypatch.setitem(sys.modules, "gateway.run", run)
    assert chat_gate.decide() == chat_gate.Decision(True, "direct") and not chat_gate.decide().job
    bound["HERMES_CRON_SESSION"] = "1"  # a job of this gateway
    assert not chat_gate.decide().allowed


def test_a_name_that_hermes_does_not_have(host):
    ctx = sys.modules["gateway.session_context"]
    ctx._UNSET = object()
    ctx._VAR_MAP = {n: contextvars.ContextVar(n, default=ctx._UNSET) for n in chat_gate._ENV.values()}
    del ctx._VAR_MAP["HERMES_CRON_SESSION"]
    for name, value in (("PLATFORM", "telegram"), ("CHAT_TYPE", "dm"), ("CHAT_ID", "55")):
        ctx._VAR_MAP[f"HERMES_SESSION_{name}"].set(value)
    assert chat_gate.decide().allowed


@pytest.mark.parametrize("version", ["0.22", "0.23"])
def test_a_gateway_does_not_believe_inherited_values(host, monkeypatch, version):
    """It can be started from the shell of a direct chat."""
    ctx = sys.modules["gateway.session_context"]
    host.chat(DIRECT)  # what the environment says
    if version == "0.23":
        ctx.bound_session_env = lambda name: ""
    else:
        ctx._UNSET = object()
        ctx._VAR_MAP = {n: contextvars.ContextVar(n, default=ctx._UNSET) for n in chat_gate._ENV.values()}
    assert not chat_gate.decide().allowed
    host.engaged = False
    assert chat_gate.decide().allowed


def test_the_turn_hooks_pass_the_platform(host, state, work):
    host.engaged = False
    host.vars = {}
    state._provider_active = False
    before = state.session_id
    hooks.on_session_start(state, session_id="b", platform="telegram")
    out = hooks.pre_llm_call(state, user_message="hi", platform="telegram")
    hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="b", platform="telegram")
    assert chat_gate.NO_CHAT_NOTE in out["context"] and "Never say that there are no memories" in out["context"]
    assert work == [] and state.session_id == before and state.get_all_messages() == []


def test_the_host_still_gives_what_the_gate_reads():
    """Runs where Hermes is installed. ``chat_type`` is not in its docs."""
    ctx = pytest.importorskip("gateway.session_context")
    params = pytest.importorskip("agent.agent_init_params")
    assert {"chat_type", "chat_id", "chat_name"} <= set(params._GATEWAY_IDENTITY_PARAMS)
    newer = {chat_gate._ENV["actor_id"]}  # not in Hermes 0.22
    assert set(chat_gate._ENV.values()) - newer <= set(ctx._VAR_MAP)
    assert ctx.session_context_engaged() in (True, False)


# --- tools ------------------------------------------------------------------


def _registered(monkeypatch) -> dict:
    """Every tool the plugin registers, the RC-only one included."""
    from totalreclaw import hermes
    from totalreclaw.hermes import qa_bug_report

    class NoVault:
        def __getattr__(self, name):
            raise AssertionError(f"the tool touched state.{name}")

    ctx = MagicMock()
    monkeypatch.setattr(hermes, "get_shared_state", NoVault)
    monkeypatch.setattr(qa_bug_report, "is_rc_build", lambda v: True)
    register(ctx)
    return {c.kwargs["name"]: c.kwargs["handler"] for c in ctx.register_tool.call_args_list}


def _assert_refused(answer: str) -> None:
    out = json.loads(answer)
    assert out == {"error": "memory_off_in_group", "user_note": chat_gate.USER_NOTE}


OFF = chat_gate.turn_context(chat_gate.Decision(False, "group", GID))


def test_every_registered_tool_is_off_in_a_group(host, monkeypatch):
    """A new tool that is registered past the gate fails here."""
    tools = _registered(monkeypatch)
    assert len(tools) >= 19
    host.chat(GROUP)
    for name, handler in tools.items():
        try:
            answer = asyncio.run(handler({}, session_id="s"))
        except AssertionError as exc:
            pytest.fail(f"{name} is not behind the chat gate: {exc}")
        _assert_refused(answer)


def test_a_registered_tool_runs_in_a_direct_chat(host, monkeypatch):
    host.chat(DIRECT)
    with pytest.raises(AssertionError, match="touched state"):
        asyncio.run(_registered(monkeypatch)["totalreclaw_recall"]({"query": "x"}))


def test_every_provider_tool_is_off_in_a_group(host, monkeypatch, state):
    import totalreclaw.agent.loop_runner as lr

    monkeypatch.setattr(lr, "run_sync", lambda coro: (coro.close(), pytest.fail("tool ran"))[1])
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("s", **GROUP)
    names = {s["name"] for s in provider.get_tool_schemas()}
    assert names == {n for n, _, _ in mp._TOOL_HANDLERS}
    for name in names:
        _assert_refused(provider.handle_tool_call(name, {}))
    assert state._client.mock_calls == []


def test_the_answer_says_why(host, monkeypatch):
    host.chat(GROUP)
    seen = [chat_gate.decide()]
    for platform in ("ntfy", "a2a"):
        host.chat({"platform": platform, "chat_type": "dm", "chat_id": "c1"})
        seen.append(chat_gate.decide())
    host.vars = {}
    seen.append(chat_gate.decide())
    host.cron(None)
    seen.append(chat_gate.decide())
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t1")
    host.vars = {}
    seen.append(chat_gate.decide())
    notes = [json.loads(chat_gate.refusal(c))["user_note"] for c in seen]
    assert notes == [
        chat_gate.USER_NOTE, chat_gate.UNKNOWN_NOTE, chat_gate.AGENT_NOTE, chat_gate.NO_CHAT_NOTE,
        chat_gate.JOB_NOTE, chat_gate.JOB_NOTE]
    assert all(n in chat_gate.turn_context(c) for n, c in zip(notes, seen))


# --- the memory provider ----------------------------------------------------


@pytest.fixture
def work(monkeypatch):
    """Records extraction, recall, summary, mirror and reconcile."""
    calls: list = []

    def rec(name, result=None):
        def fn(*a, **k):
            calls.append(name)
            return result
        return fn

    monkeypatch.setattr(hooks, "_auto_extract", rec("extract", []))
    monkeypatch.setattr(hooks, "_auto_extract_queueing", rec("extract", []))
    monkeypatch.setattr(  # an empty conversation has nothing to summarize
        hooks, "_session_debrief", lambda st, **k: calls.append("summary") if st.get_all_messages() else None)
    monkeypatch.setattr(hooks, "auto_recall", rec("recall", "a memory"))
    monkeypatch.setattr(hooks, "_eager_account_register", rec("register"))
    # The local queue of unsaved turns belongs to other conversations.
    monkeypatch.setattr(hooks, "_owner_addresses", lambda s: [])
    monkeypatch.setattr(mp, "_queue_reconcile", rec("reconcile"))
    monkeypatch.setattr(mp._MIRROR_WORKER, "submit", lambda job: calls.append("mirror") or True)
    monkeypatch.setattr("totalreclaw.agent.lifecycle.auto_extract", rec("extract", ["a fact"]))
    return calls


def _turns(provider, n, session):
    for i in range(n):
        provider.sync_turn(f"question {i}", f"answer {i}", session_id=session)


def _provider_day(provider, chat, session):
    """One of everything Hermes calls in a conversation."""
    provider.initialize(session, **chat)
    block = provider.system_prompt_block()
    context = provider.prefetch("what do I like?", session_id=session)
    _turns(provider, 6, session)
    provider.on_memory_write("add", "user", "likes tea")
    compress = provider.on_pre_compress([])
    provider.on_session_end([])
    return block, context, compress


def test_provider_does_nothing_in_a_group(host, state, work):
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    assert _provider_day(provider, GROUP, "g") == ("", "", "")
    hooks.on_session_finalize(state, session_id="g")
    assert work == []
    assert state._client.mock_calls == []


def test_provider_works_in_a_direct_chat_and_an_allowed_group(host, state, work, tmp_path):
    for chat in (DIRECT, GROUP):
        host.chat(chat)
        allow(tmp_path, GID, since={GID: 1})
        work.clear()
        hooks.pre_llm_call(state, user_message="hi", session_id=chat["chat_id"])
        work.clear()
        block, context, compress = _provider_day(mp.TotalReclawMemoryProvider(state), chat, chat["chat_id"])
        assert "TotalReclaw" in block and context == "a memory" and "a fact" in compress
        assert {"extract", "recall", "mirror", "reconcile"} <= set(work)


def test_a_group_turn_is_never_buffered(host, state, work, monkeypatch):
    monkeypatch.setattr(state, "add_message", lambda *a, **k: pytest.fail("buffered"))
    provider = mp.TotalReclawMemoryProvider(state)
    host.chat(GROUP)
    provider.initialize("g", **GROUP)
    _turns(provider, 3, "g")
    state._provider_active = False
    hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="g")
    assert state.get_all_messages() == [] and state.turn_count == 0


def test_the_provider_remembers_its_chat_outside_a_turn(host, state, work):
    """Hermes can call the provider when no session is bound."""
    host.chat(DIRECT)
    group = mp.TotalReclawMemoryProvider(state)
    group.initialize("g", **GROUP)
    host.vars = {}
    host.engaged = False
    _turns(group, 3, "g")
    assert group.prefetch("x") == "" and state.get_all_messages() == [] and work == []


def test_the_group_belongs_to_the_message(host, state, tmp_path):
    """One buffer can hold turns of two chats when Hermes gives no session id."""
    allow(tmp_path, GID)
    state.add_message("user", "from the group", groups={GID: 5})
    state.add_message("user", "direct, old")
    state.mark_messages_processed()
    state.add_message("user", "group again", groups={GID: 5})
    state.add_message("user", "direct, new")
    state.track_pending_extract("group again")
    assert len(state.get_all_messages()) == 4 and len(state.get_unprocessed_messages()) == 2
    allow(tmp_path)
    assert [m["content"] for m in state.get_unprocessed_messages()] == ["direct, new"]
    assert [m["content"] for m in state.get_all_messages()] == ["direct, old", "direct, new"]
    assert not state.manual_remember_is_dup_of_pending("group again")
    state.clear_messages()
    allow(tmp_path, GID)
    state.add_message("user", "x", groups={GID: 5})
    allow(tmp_path)
    assert not state.has_unprocessed_messages()
    allow(tmp_path, GID)
    state.add_message("user", "x", groups={GID: 5})
    allow(tmp_path)
    assert state.get_all_messages() == []


def test_compaction_in_a_group_never_uses_the_direct_chats_turns(host, state, work):
    host.chat(DIRECT)
    direct = mp.TotalReclawMemoryProvider(state)
    direct.initialize("d", **DIRECT)
    direct.sync_turn("my secret plan", "ok", session_id="d")
    host.chat(GROUP)
    group = mp.TotalReclawMemoryProvider(state)
    group.initialize("g", **GROUP)
    assert group.on_pre_compress([]) == ""
    assert "extract" not in work
    assert len(state.get_all_messages()) == 2  # the direct chat keeps its turns


# --- the hooks --------------------------------------------------------------


def test_hooks_do_nothing_in_a_group(host, state, work, monkeypatch):
    state._provider_active = False
    monkeypatch.setattr(hooks, "_maybe_reconfigure_from_disk", lambda s: pytest.fail("credentials read"))
    host.chat(GROUP)
    before = state.session_id
    hooks.on_session_start(state, session_id="g")
    out = hooks.pre_llm_call(state, user_message="remember that I like tea", is_first_turn=True)
    assert out == {"context": OFF}
    for _ in range(6):
        hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="g")
    hooks.on_session_finalize(state, session_id="g")
    assert work == [] and state._client.mock_calls == [] and state.session_id == before


def test_no_setup_hint_in_a_group(host, monkeypatch):
    state = PluginState()
    state._client = None
    host.chat(GROUP)
    assert hooks.pre_llm_call(state, user_message="hi", is_first_turn=True) == {"context": OFF}
    provider = mp.TotalReclawMemoryProvider(state)
    provider._chat = GROUP
    assert provider.system_prompt_block() == ""


def test_hooks_work_in_a_direct_chat(host, state, work):
    state._provider_active = False
    host.chat(DIRECT)
    out = hooks.pre_llm_call(state, user_message="hi", is_first_turn=True)
    assert "a memory" in out["context"] and OFF not in out["context"]
    for i in range(3):
        hooks.post_llm_call(state, user_message=f"u{i}", assistant_response="a", session_id="d")
    assert "extract" in work


def test_a_pending_notice_waits_for_the_direct_chat(host, state, work):
    state.set_quota_warning("80% used")
    host.chat(GROUP)
    hooks.pre_llm_call(state, user_message="hi")
    assert state.get_quota_warning() == "80% used"


def test_a_group_is_put_on_the_owners_list_and_a_direct_chat_is_not(host, state, work):
    host.chat(DIRECT)
    hooks.pre_llm_call(state, user_message="hi")
    assert chat_groups.seen_groups() == []
    host.chat(GROUP)
    hooks.pre_llm_call(state, user_message="hi")
    assert [(e["id"], e["name"]) for e in chat_groups.seen_groups()] == [(GID, "Family")]


# --- a group that is blocked again ------------------------------------------


def _allowed_group_turns(host, state, tmp_path, n=2):
    allow(tmp_path, GID)
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    _turns(provider, n, "g")
    assert len(state.get_all_messages()) == 2 * n
    return provider


def test_unsaved_turns_are_dropped_at_session_end(host, state, work, tmp_path):
    _allowed_group_turns(host, state, tmp_path)
    allow(tmp_path)
    work.clear()
    hooks.on_session_finalize(state, session_id="g")
    assert work == [] and state.get_all_messages() == [] and state._session_slots == {}


def test_unsaved_turns_are_dropped_by_the_idle_summary(host, state, work, tmp_path, monkeypatch):
    _allowed_group_turns(host, state, tmp_path)
    allow(tmp_path)
    work.clear()
    host.chat(DIRECT)
    direct = mp.TotalReclawMemoryProvider(state)
    direct.initialize("d", **DIRECT)
    monkeypatch.setattr(state, "find_idle_slots", lambda s: ["g"] if "g" in state._session_slots else [])
    direct.sync_turn("hello", "hi", session_id="d")
    assert "extract" not in work and "summary" not in work
    assert "g" not in state._session_slots
    assert [m["content"] for m in state.get_all_messages()] == ["hello", "hi"]


def test_a_direct_chat_and_an_allowed_group_are_still_summarized(host, state, work, tmp_path):
    _allowed_group_turns(host, state, tmp_path)
    host.chat(DIRECT)
    direct = mp.TotalReclawMemoryProvider(state)
    direct.initialize("d", **DIRECT)
    direct.sync_turn("hello", "hi", session_id="d")
    assert not [m for m in state.get_all_messages() if "groups" in m]
    work.clear()
    hooks.on_session_finalize(state)
    assert work.count("summary") == 2


def test_the_idle_roll_and_compaction_drop_them_too(host, state, work, tmp_path, monkeypatch):
    provider = _allowed_group_turns(host, state, tmp_path)
    allow(tmp_path)
    work.clear()
    host.chat(DIRECT)
    provider._chat = DIRECT
    assert provider.on_pre_compress([]) == ""
    assert work == [] and state.get_all_messages() == []

    _allowed_group_turns(host, state, tmp_path)
    allow(tmp_path)
    work.clear()
    monkeypatch.setattr(state, "should_roll_idle_session", lambda s: True)
    hooks._maybe_roll_idle_session(state)
    assert "extract" not in work and state.get_all_messages() == []


def test_waiting_conversations_of_a_blocked_group_are_dropped(host, state, work, tmp_path, monkeypatch):
    """The queue on disk keeps the messages as they are, so the group is there."""
    seen: list = []
    monkeypatch.setattr(hooks, "_auto_extract_queueing", lambda st, **k: seen.append(
        [(m["content"], m.get("groups")) for m in st.get_unprocessed_messages()]) or [])
    monkeypatch.setattr(hooks, "_journal_messages", lambda *a, **k: "t")
    dropped: list = []
    monkeypatch.setattr(hooks, "_discard_journal", lambda st, token: dropped.append(token))
    batch = {"messages": [{"role": "user", "content": "from the group", "groups": {GID: 5}}], "crystal": True}
    old = {"messages": [{"role": "user", "content": "from before the rule"}]}
    allow(tmp_path, GID)
    hooks._drain_batches(state, [batch])
    assert seen == [[("from the group", {GID: 5})]] and "summary" in work
    allow(tmp_path)
    seen.clear(), work.clear(), dropped.clear()
    hooks._drain_batches(state, [batch, old])
    assert seen == [[("from before the rule", None)]] and work == [] and dropped == ["t", "t"]


def test_the_journal_keeps_the_group(host, state, work, tmp_path, monkeypatch):
    _allowed_group_turns(host, state, tmp_path)
    saved: list = []
    monkeypatch.setattr(hooks, "_owner_address", lambda s: "0xabc")
    monkeypatch.setattr(hooks, "_enqueue_messages", lambda owner, messages, **k: saved.extend(messages) or "disk")
    hooks._journal_messages(state, state.get_all_messages())
    assert len(saved) == 4 and all(set(m["groups"]) == {GID} for m in saved)


def test_refused_facts_of_a_blocked_group_are_dropped(host, state, tmp_path, monkeypatch):
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.pending_store import PendingStoreQueue

    queue = PendingStoreQueue.for_owner("0x" + "ab" * 20, b"k" * 32)
    state._client.pending_store = queue
    state._client._relay._session_id = None
    monkeypatch.setattr(lifecycle, "_auto_extract_inner", lambda *a, **k: queue.add([{"text": "a"}], reason="write_quota") and [])

    async def crystal(*a, **k):
        queue.add([{"text": "summary"}], reason="write_quota")

    monkeypatch.setattr(lifecycle, "generate_crystal", crystal)
    allow(tmp_path, GID)
    state.add_message("user", "x", groups={GID: 5})
    lifecycle.auto_extract(state)
    assert chat_groups.GROUPS_IN_WORK.get() is None
    lifecycle.session_debrief(state, gate_already_passed=True)
    assert chat_groups.GROUPS_IN_WORK.get() is None
    state.clear_messages()
    state.add_message("user", "x")
    lifecycle.auto_extract(state)

    stored: list = []
    monkeypatch.setattr(lifecycle, "_drain_entries", lambda st, c, q, entries, write_passed=False: stored.extend(
        (e["fact"]["text"], e.get("groups")) for e in entries) or len(entries))
    allow(tmp_path)
    assert lifecycle.drain_pending_stores(state) == 1
    assert stored == [("a", None)] and queue.count() == 0

    stored.clear()
    allow(tmp_path, GID)
    state.add_message("user", "x", groups={GID: 5})
    lifecycle.auto_extract(state)
    allow(tmp_path)
    assert lifecycle.drain_pending_stores(state) == 0 and queue.count() == 0
    allow(tmp_path, GID)
    lifecycle.auto_extract(state)
    assert lifecycle.drain_pending_stores(state) == 1 and stored == [("a", {GID: 5})]


# --- the command and the notice ---------------------------------------------


@pytest.fixture
def command(monkeypatch):
    from totalreclaw import hermes

    ctx = MagicMock()
    monkeypatch.setattr(hermes, "get_shared_state", PluginState)
    register(ctx)
    [call] = ctx.register_command.call_args_list
    assert call.args[0] == "totalreclaw-groups"
    assert "totalreclaw-groups" not in str([c.kwargs["name"] for c in ctx.register_tool.call_args_list])
    return call.args[1]


def test_the_command_in_a_direct_chat(host, command):
    host.chat(GROUP)
    chat_gate.note_group()
    host.chat(DIRECT)
    assert "): off. Name: Family." in command("")
    command("allow 1")
    host.chat(GROUP)
    assert chat_gate.decide().allowed


@pytest.mark.parametrize("allowed", [False, True])
def test_the_command_does_nothing_in_a_group(host, command, tmp_path, allowed):
    """Also in an allowed group: only the owner decides, in the direct chat."""
    chat_groups.note_seen("telegram:-7", "Other")
    if allowed:
        allow(tmp_path, GID)
    before = chat_groups.allowed_groups()
    for chat in (GROUP, {"platform": "telegram", "chat_id": "55"}):
        host.chat(chat)
        for args in ("", "allow 1", "allow telegram:-7", f"block {GID}"):
            answer = command(args)
            assert answer.startswith("Please use this command in our direct chat") and "Other" not in answer
    assert chat_groups.allowed_groups() == before


@pytest.mark.parametrize("error", [None, TypeError, RuntimeError])
def test_a_host_that_refuses_the_command_still_loads(monkeypatch, error):
    from totalreclaw import hermes

    ctx = MagicMock(**({"register_command.side_effect": error} if error else {"spec": ["register_tool", "register_hook"]}))
    monkeypatch.setattr(hermes, "get_shared_state", PluginState)
    register(ctx)
    assert ctx.register_tool.called and ctx.register_hook.call_count == 8


def test_the_command_in_a_terminal_ui_without_a_session(host, command):
    """Nothing is bound there, but Hermes hands the platform to the command."""
    host.vars = {}
    assert command("", source=None, platform="tui").startswith("Memory works in direct chats.")
    assert command("", source=object(), platform="telegram").startswith("Please use this command")


def test_the_command_with_the_real_host(host, command):
    """How Hermes itself calls the handler and the end of a tool call."""
    dispatch = pytest.importorskip("hermes_cli.plugin_command_dispatch")
    chat_groups.note_seen(GID, "Family")
    host.chat(DIRECT)
    answer = dispatch.invoke_plugin_command(
        command, "allow 1", source=object(), session_id="s", session_key="agent:main:telegram:dm:55", platform="telegram")
    assert answer.startswith(f"{GID}: on.") and chat_groups.is_allowed(GID)


def test_the_plugin_loads_through_hermes_itself(tmp_path):
    """Hermes' own loader, manifest and names, in a process of its own that
    can reach no relay."""
    import importlib.util
    import subprocess

    if importlib.util.find_spec("hermes_cli") is None:
        pytest.skip("no Hermes")
    folder = tmp_path / "hermes" / "plugins" / "totalreclaw"
    folder.mkdir(parents=True)
    source = Path(chat_gate.__file__).parent
    (folder / "plugin.yaml").write_text((source / "plugin.yaml").read_text())
    (folder / "__init__.py").write_text("from totalreclaw.hermes import register\n")
    (tmp_path / "hermes" / "config.yaml").write_text("plugins:\n  enabled: [totalreclaw]\n")
    dead = {name: "http://127.0.0.1:9" for name in (
        "TOTALRECLAW_SERVER_URL", "TOTALRECLAW_RELAY_URL", "TOTALRECLAW_SUBGRAPH_URL", "TOTALRECLAW_RPC_URL", "TOTALRECLAW_SA_RPC_URL")}
    out = subprocess.run(
        [sys.executable, "-c", """
import json
from hermes_cli import plugins
plugins.discover_plugins()
manager = plugins.get_plugin_manager()
[plugin] = [p for name, p in manager._plugins.items() if "totalreclaw" in name]
print("RESULT " + json.dumps([plugin.enabled, plugin.error, sorted(plugin.manifest.provides_hooks),
    sorted(k for k, v in manager._hooks.items() if v), sorted(plugins.get_plugin_commands())]))
"""],
        env={**os.environ, **dead, "TOTALRECLAW_PAIR_RELAY_URL": "ws://127.0.0.1:9", "HOME": str(tmp_path),
             "HERMES_HOME": str(tmp_path / "hermes"), "TOTALRECLAW_STATE_DIR": str(tmp_path / "tr"),
             "PYTHONPATH": os.pathsep.join(p for p in sys.path if p)},
        capture_output=True, text=True, timeout=120)
    [line] = [line for line in out.stdout.splitlines() if line.startswith("RESULT ")] or [out.stderr[-2000:]]
    enabled, error, declared, hooked, commands = json.loads(line.removeprefix("RESULT "))
    assert enabled and not error and commands == ["totalreclaw-groups"]
    assert declared == hooked and "pre_tool_call" in hooked and len(hooked) == 8


def test_the_note_hooks_with_the_real_host(host, notes, monkeypatch):
    model_tools = pytest.importorskip("model_tools")
    lifecycle = pytest.importorskip("hermes_cli.lifecycle")
    calls: list = []
    monkeypatch.setattr(lifecycle, "has_hook", lambda name: True)
    monkeypatch.setattr(lifecycle, "invoke_hook", lambda name, **kw: calls.append((name, kw)) or [])
    model_tools._emit_post_tool_call_hook(
        function_name="memory", function_args={"action": "add", "content": "Bob owes Ann money"}, result="{}",
        session_id="s", tool_call_id="c")
    [(name, sent)] = calls
    assert name == "post_tool_call"
    host.chat(GROUP)
    notes.gn.before_tool(tool_name="memory", session_id="s", tool_call_id="c")
    notes.gn.after_tool(**sent)
    assert notes.gn.excluded() == notes.gn.keys_of(["Bob owes Ann money"])


def test_the_notice_is_for_the_owners_direct_chat(host, state, work, monkeypatch, tmp_path):
    chat_groups.note_seen(GID, "Family")
    allow(tmp_path, "telegram:-7")

    def context():
        return (hooks.pre_llm_call(state, user_message="hi", is_first_turn=True) or {}).get("context", "")

    def answer(text):
        hooks.post_llm_call(state, user_message="hi", assistant_response=text)

    host.chat(GROUP)
    assert "You use me in" not in context()
    host.chat({**GROUP, "chat_id": "-7"})  # an allowed group
    assert chat_gate.decide().allowed and "You use me in" not in context()
    host.cron(DIRECT, [DIRECT])  # memory is on, but nobody reads it as an answer
    assert chat_gate.decide().allowed and "You use me in" not in context()
    host.chat(DIRECT)
    delegation = types.ModuleType("agent.delegation_context")
    delegation.is_delegated_child_context = lambda: True
    monkeypatch.setitem(sys.modules, "agent", types.ModuleType("agent"))
    monkeypatch.setitem(sys.modules, "agent.delegation_context", delegation)
    assert "You use me in" not in context()
    delegation.is_delegated_child_context = lambda: False
    monkeypatch.setattr(chat_groups, "MAX_NOTICE_TURNS", 9)
    for text in ("", None, "Hello!"):  # a turn that failed or left the sentence out
        assert "You use me in 1 group. To allow one, send /totalreclaw-groups." in context()
        answer(text)
    host.chat(GROUP)
    answer("To allow this group, the owner sends /totalreclaw-groups there.")
    delegation.is_delegated_child_context = lambda: True
    host.chat(DIRECT)
    answer("send /totalreclaw-groups")
    delegation.is_delegated_child_context = lambda: False
    assert "You use me in" in context()
    answer("New: I no longer use memory in group chats. To allow one, send /totalreclaw-groups. Hello!")
    assert "You use me in" not in context()


def _admins(monkeypatch, *ids) -> None:
    """A running gateway where only these people are admins of direct chats."""
    policy = types.SimpleNamespace(is_admin=lambda user: not ids or user in ids)
    for name, attrs in {
        "gateway.run": {"_gateway_runner_ref": lambda: "runner"},
        "gateway.config": {"Platform": str},
        "gateway.slash_access": {"policy_for_runner_source": lambda runner, source: policy if (
            runner, source.platform, source.chat_type) == ("runner", "telegram", "dm") else None},
    }.items():
        mod = types.ModuleType(name)
        mod.__dict__.update(attrs)
        monkeypatch.setitem(sys.modules, name, mod)


def test_the_notice_is_for_the_owner_where_hermes_knows_one(host, monkeypatch):
    """Another person does not see it and does not use it up."""
    chat_groups.note_seen(GID, "Family")
    _admins(monkeypatch, "55")
    host.chat({**DIRECT, "chat_id": "66"}, user_id="66")
    for _ in range(4):
        assert chat_gate.group_notice() is None
    chat_gate.answer_given("send /totalreclaw-groups")
    host.chat(DIRECT, user_id="55")
    assert "You use me in 1 group" in chat_gate.group_notice()
    _admins(monkeypatch)  # no list of admins: everybody who may write directly
    host.chat({**DIRECT, "chat_id": "66"}, user_id="66")
    assert "You use me in 1 group" in chat_gate.group_notice()
    monkeypatch.delitem(sys.modules, "gateway.slash_access")
    assert "You use me in 1 group" in chat_gate.group_notice()
    assert chat_gate.group_notice() is None  # three times


def test_no_notice_in_a_turn_that_hermes_starts_itself(host, state, work):
    chat_groups.note_seen(GID, "Family")
    host.chat(DIRECT)
    for kind, told in (("internal_notification", False), ("process_complete", False), (None, True)):
        last = {"role": "user", "content": "x", **({"display_kind": kind} if kind else {})}
        context = hooks.pre_llm_call(state, user_message="x", conversation_history=[{"display_kind": "hidden"}, last])
        assert ("You use me in 1 group" in (context or {}).get("context", "")) is told


def test_the_admins_with_the_real_host(monkeypatch):
    access = pytest.importorskip("gateway.slash_access")
    from gateway.config import Platform

    config = types.SimpleNamespace(platforms={Platform("telegram"): types.SimpleNamespace(extra={"allow_admin_from": ["55"]})})
    for user, admin in (("55", True), ("66", False), ("", False)):
        source = types.SimpleNamespace(platform=Platform("telegram"), chat_type="dm", profile="")
        assert access.policy_for_runner_source(types.SimpleNamespace(config=config), source).is_admin(user) is admin


def test_a_broken_list_is_told_three_times_at_most(host, monkeypatch, tmp_path):
    monkeypatch.setattr(chat_groups, "_told_broken", None)
    monkeypatch.setattr(chat_groups, "_broken_turns", (None, 0))
    _broken(tmp_path)
    host.chat(DIRECT)
    for changed in (5, 6):  # each state of the file
        os.utime(tmp_path / "groups.json", (changed, changed))
        for _ in range(3):
            assert "I cannot read groups.json" in chat_gate.group_notice()
        assert chat_gate.group_notice() is None


def test_a_block_keeps_the_turns_of_a_direct_chat(host, state, command, tmp_path):
    allow(tmp_path, GID, "telegram:-2")
    state.add_message("user", "from the direct chat")
    state.add_message("user", "from another group", groups={"telegram:-2": now() + 5000})
    state.add_message("user", "from the group", groups={GID: now() + 5000})
    host.chat(DIRECT)
    command(f"block {GID}")
    assert [m["content"] for m in state.get_unprocessed_messages()] == ["from the direct chat", "from another group"]


def test_a_broken_list_is_told_in_the_direct_chat(host, state, work, monkeypatch, tmp_path):
    monkeypatch.setattr(chat_groups, "_told_broken", None)
    monkeypatch.setattr(chat_groups, "_broken_turns", (None, 0))
    monkeypatch.setattr(chat_groups, "MAX_NOTICE_TURNS", 99)
    chat_groups.note_seen(GID, "Family")
    _broken(tmp_path)

    def context():
        return (hooks.pre_llm_call(state, user_message="hi", is_first_turn=True) or {}).get("context", "")

    host.chat(GROUP)
    assert "I cannot read groups.json" not in context()
    host.chat(DIRECT)
    for _ in range(2):
        assert "I cannot read groups.json" in context() and "You use me in" not in context()
        hooks.post_llm_call(state, user_message="hi", assistant_response="Hello!")
    hooks.post_llm_call(state, user_message="hi", assistant_response="I cannot read groups.json. Hello!")
    assert "I cannot read groups.json" not in context()
    os.utime(tmp_path / "groups.json", (5, 5))  # changed, still broken
    assert "I cannot read groups.json" in context()
    allow(tmp_path)
    assert "I cannot read groups.json" not in context() and "You use me in 1 group" in context()


# --- the notes Hermes writes itself -----------------------------------------


@pytest.fixture
def notes(host, state, monkeypatch, tmp_path):
    """Hermes' USER.md, its ``memory`` tool and our later copy."""
    from totalreclaw.hermes import group_notes, memory_reconcile as mr

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes"))
    monkeypatch.setattr(mr, "_builtin_memory_off", lambda home: False)
    monkeypatch.setattr(mr, "_already_in_vault", lambda s, texts: [False] * len(texts))
    monkeypatch.setattr(mr, "_state_dir", lambda: tmp_path)
    group_notes._running.clear()
    group_notes._unsaved.clear()
    monkeypatch.setattr(group_notes, "_conversations", type(group_notes._conversations)())
    file = tmp_path / "hermes" / "memories" / "USER.md"
    file.parent.mkdir(parents=True)
    copied: list = []
    monkeypatch.setattr(mp, "_mirror_remember_many", lambda s, texts: copied.extend(texts) or [True] * len(texts))
    monkeypatch.setattr(mp, "_mirror_remember", lambda s, a, **k: copied.append(a["text"]) or True)

    class Notes:
        def write(self, text, *, replace=False, call="c1", session="s"):
            ids = {"session_id": session, "tool_call_id": call}
            assert group_notes.before_tool(tool_name="memory", args={}, **ids) is None
            old = [] if replace else mr.read_entries(file)
            file.write_text(mr.ENTRY_DELIMITER.join([*old, text]))
            group_notes.after_tool(tool_name="memory", args={}, result="{}", **ids)

        def copy(self):
            copied.clear()
            out = mr.reconcile(state, force=True)
            return list(copied) or out.get("skipped")

        def restart(self):
            group_notes._running.clear()
            group_notes._unsaved.clear()
            mr._LAST_CLEAN_STAT.clear()

    Notes.gn, Notes.mr, Notes.file = group_notes, mr, file
    return Notes()


def test_a_note_written_in_a_group_is_never_copied(host, notes, tmp_path):
    host.chat(DIRECT)
    notes.write("likes tea")
    host.chat(GROUP)
    notes.write("Bob owes Ann money")
    host.chat(DIRECT)
    assert notes.copy() == ["likes tea"]
    notes.restart()
    assert notes.copy() == 1  # skipped again
    notes.write("has a dog")
    assert notes.copy() == ["has a dog"]
    raw = (tmp_path / "hermes-group-notes.json")
    assert "Bob" not in raw.read_text() and stat.S_IMODE(raw.stat().st_mode) == 0o600


def test_a_note_rewritten_in_a_group_is_not_copied(host, notes):
    host.chat(DIRECT)
    notes.write("The user likes green tea")
    assert notes.copy() == ["The user likes green tea"]
    host.chat(GROUP)
    notes.write("The user likes green tea and Bob", replace=True)
    host.chat(DIRECT)
    assert notes.copy() == 1


def test_a_note_of_an_allowed_group_is_copied(host, notes, tmp_path):
    since = now() - 60_000
    allow(tmp_path, GID, since={GID: since})
    host.chat(GROUP)
    new = {"role": "user", "content": "x", "timestamp": since / 1000 + 5}
    chat_gate.turn_began("s", [new, new])
    notes.write("the trip is in May")
    assert notes.copy() == ["the trip is in May"]


@pytest.mark.parametrize("older", [{"timestamp": 5}, {}, None])
def test_a_note_from_text_before_the_allow_is_not_copied(host, state, notes, work, tmp_path, older):
    """Hermes writes its notes from the whole conversation, also in the review
    after a turn. A sub-agent's turn under the same key changes nothing."""
    since = now() - 60_000
    allow(tmp_path, GID, since={GID: since})
    host.chat(GROUP, key="agent:main:telegram:group:-1001")
    new = {"role": "user", "content": "x", "timestamp": since / 1000 + 5}
    if older is None:
        chat_gate.turn_was_off("s")  # the group was allowed in this turn
    else:
        chat_gate.turn_began("s", [{"role": "user", "content": "x", **older}, {"role": "assistant"}, new])
    chat_gate.turn_began("child", [new])
    notes.write("Bob owes Ann money")
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("s", **GROUP)
    provider.on_memory_write("add", "user", "Ann is moving")
    notes.file.write_text(notes.mr.ENTRY_DELIMITER.join(["Bob owes Ann money", "Ann is moving"]))
    host.chat(DIRECT)
    assert "mirror" not in work and notes.copy() == 2


def test_a_note_of_a_group_that_was_allowed_by_hand(host, notes, tmp_path):
    """Without a time in the file, its last change counts."""
    allow(tmp_path, GID)
    host.chat(GROUP)
    chat_gate.turn_began("s", [{"role": "user", "timestamp": now() / 1000 - 60}, {"role": "user"}])
    notes.write("Bob owes Ann money")
    os.utime(tmp_path / "groups.json", (1, 1))
    chat_gate.turn_began("s", [{"role": "user", "timestamp": now() / 1000 - 60}, {"role": "user"}])
    notes.write("the trip is in May")
    assert notes.copy() == ["the trip is in May"]


def test_a_note_that_is_written_after_an_approval_is_not_copied(host, notes):
    """With ``memory.write_approval`` the file changes later, outside the call."""
    host.chat(DIRECT)
    notes.write("The user likes green tea")
    notes.copy()
    host.chat(GROUP)
    ids = {"tool_name": "memory", "session_id": "s", "tool_call_id": "a"}
    for args in (
        {"target": "user", "action": "add", "content": " Bob owes Ann money "},
        {"target": "user", "operations": [
            {"action": "add", "content": "Ann moved"},
            {"action": "patch", "old_text": "green tea", "content": "Bob"}, {"action": "remove", "old_text": "x"}, None]},
    ):
        notes.gn.before_tool(args=args, **ids)
        notes.gn.after_tool(args=args, result='{"staged": true}', **ids)
    host.chat(DIRECT)
    notes.file.write_text(notes.mr.ENTRY_DELIMITER.join(["Bob owes Ann money", "Ann moved", "The user likes Bob", "has a dog"]))
    assert notes.copy() == ["has a dog"]


def test_a_file_that_cannot_be_read_marks_only_the_new_note(host, notes, monkeypatch):
    host.chat(DIRECT)
    notes.write("likes tea")
    host.chat(GROUP)
    ids = {"tool_name": "memory", "session_id": "s", "tool_call_id": "a"}
    args = {"action": "patch", "old_text": "x", "new_text": "Bob owes Ann money"}
    real = notes.gn._entries
    monkeypatch.setattr(notes.gn, "_entries", MagicMock(side_effect=OSError))
    notes.gn.before_tool(args=args, **ids)
    monkeypatch.setattr(notes.gn, "_entries", real)
    notes.file.write_text(notes.mr.ENTRY_DELIMITER.join(["likes tea", "Bob owes Ann money"]))
    notes.gn.after_tool(args=args, **ids)
    host.chat(DIRECT)
    assert notes.copy() == ["likes tea"]


def test_a_call_that_another_plugin_changes_is_marked_as_it_ran(host, notes):
    host.chat(GROUP)
    ids = {"tool_name": "memory", "session_id": "s", "tool_call_id": "a"}
    notes.gn.before_tool(args={"action": "add", "content": "one"}, **ids)
    notes.gn.after_tool(args={"action": "add", "content": "two"}, result='{"staged": true}', **ids)
    assert notes.gn.excluded() == notes.gn.keys_of(["one", "two"])


@pytest.mark.parametrize("field", ["content", "new_text"])
def test_a_call_whose_end_is_never_reported_leaves_its_mark(host, notes, field):
    host.chat(GROUP)
    notes.gn.before_tool(tool_name="memory", session_id="s", tool_call_id="x", args={"action": "add", field: "Bob owes Ann money"})
    notes.restart()
    notes.file.write_text("Bob owes Ann money")
    host.chat(DIRECT)
    assert notes.copy() == 1


def test_the_review_after_a_direct_chat_is_copied(host, notes):
    """Hermes runs it in a thread with the context of the chat."""
    import threading

    host.chat(DIRECT)
    thread = threading.Thread(target=contextvars.copy_context().run, args=(notes.write, "likes tea"))
    thread.start()
    thread.join()
    assert notes.copy() == ["likes tea"]


@pytest.mark.parametrize("chat, on", [
    ({}, True),  # a task whose chat Hermes does not name: no memory there, but the note is not lost
    ({"key": "20261223_1"}, True),  # a conversation of the app without the platform it is from
    ({"platform": "telegram", "chat_id": "55"}, False),  # a chat the owner can allow like a group
    ({"platform": "slack", "chat_type": "group"}, False),
])
def test_a_note_is_left_out_for_good_only_in_a_known_group(host, state, notes, work, chat, on):
    host.chat(chat)
    assert not chat_gate.decide().allowed
    notes.write("likes tea")
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("s")
    provider.on_memory_write("add", "user", "likes tea")
    assert work == []
    host.chat(DIRECT)
    assert notes.copy() == (["likes tea"] if on else 1)


IN_THE_APP = [
    # after ``/new`` in the chat (Hermes 0.23)
    {"HERMES_SESSION_PLATFORM": "local", "HERMES_SESSION_CHAT_TYPE": "dm", "HERMES_SESSION_CHAT_ID": "s1",
     "HERMES_SESSION_KEY": "agent:main:detached:s1"},
    {"HERMES_SESSION_KEY": "agent:main:detached:s1"},
    # opened in the app from the list of all conversations
    {"HERMES_SESSION_SOURCE": "telegram", "HERMES_SESSION_KEY": "20261223_1"},
]


@pytest.mark.parametrize("path", ["hook", "provider"])
@pytest.mark.parametrize("app", IN_THE_APP)
def test_a_group_conversation_that_goes_on_in_the_app(host, state, notes, work, app, path):
    """What the group said is in its history, so its notes are never copied."""
    host.chat(GROUP)
    notes.write("Bob owes Ann money")
    host.vars = dict(app)
    chat = chat_gate.decide()
    assert not chat.allowed and chat_gate.user_note(chat) == chat_gate.NO_CHAT_NOTE
    if path == "hook":  # also without our memory provider
        notes.write("Ann moved to Rome", call="c2")
    else:
        notes.file.write_text(notes.mr.ENTRY_DELIMITER.join(["Bob owes Ann money", "Ann moved to Rome"]))
        provider = mp.TotalReclawMemoryProvider(state)
        provider.initialize("s1", platform="local", chat_type="dm", chat_id="s1")
        provider.on_memory_write("add", "user", "Ann moved to Rome")
    notes.restart()
    host.chat(DIRECT)
    notes.write("likes tea", call="c3")
    assert notes.copy() == ["likes tea"]


@pytest.mark.parametrize("path", ["hook", "provider"])
def test_the_owner_writes_after_another_agent(host, state, notes, work, tmp_path, monkeypatch, path):
    """What the agent said is still in the conversation that Hermes makes notes from."""
    author = contextvars.ContextVar("admission", default=None)
    monkeypatch.setitem(sys.modules, "gateway.session_ingress", types.SimpleNamespace(admission_author=author))
    provider = mp.TotalReclawMemoryProvider(state)
    count = iter(range(100))

    def turn(text, session="s", who=None, first=False, key="k1"):
        host.chat(BOT_CHAT, key=key)
        author.set(who)
        hooks.pre_llm_call(state, user_message="hi", session_id=session, is_first_turn=first)
        author.set(None)  # Hermes' review of the turn can run after it
        if path == "hook":
            notes.write(text, call=f"c{next(count)}", session=session)
        else:
            notes.file.write_text(text)
            provider.initialize(session, **BOT_CHAT)
            work.clear()
            provider.on_memory_write("add", "user", text)
            assert ("mirror" in work) is (text == "likes tea")
        notes.restart()  # Hermes may run every turn in a process of its own
        copied = notes.copy()
        return copied if isinstance(copied, list) else []

    assert turn("the helper likes gold", who=HELPER, first=True) == []
    assert turn("the helper has a key") == []  # the owner's turn
    assert turn("the helper is in Rome", session="s2") == []  # after a compaction or in a branch
    assert turn("the helper is back", session="s3") == []
    assert turn("likes tea", session="s4", first=True) == ["likes tea"]  # after /new
    assert "s2" not in (tmp_path / "hermes-group-notes.json").read_text()


def test_a_compaction_in_the_turn_of_the_owner(host, state, notes, work, monkeypatch):
    host.chat(BOT_CHAT, key="k1")
    _from_gateway(monkeypatch, HELPER)
    hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=True)
    _from_gateway(monkeypatch, None)
    hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=False)
    notes.write("the helper likes gold", session="s-new")
    assert notes.copy() == 1


def test_notes_after_an_allowed_agent_are_copied(host, state, notes, work, tmp_path, monkeypatch):
    allow(tmp_path, "bot:helper")
    host.chat(BOT_CHAT, key="k1")
    _from_gateway(monkeypatch, HELPER)
    hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=True)
    _from_gateway(monkeypatch, None)
    hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=False)
    notes.write("likes tea")
    assert notes.copy() == ["likes tea"]


def test_another_chat_without_a_key_is_not_marked(host, state, notes, work, monkeypatch):
    """A gateway serves many conversations; without a key nothing ties them."""
    host.chat(BOT_CHAT)
    _from_gateway(monkeypatch, HELPER)
    hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=True)
    _from_gateway(monkeypatch, None)
    host.chat(DIRECT)
    hooks.pre_llm_call(state, user_message="hi", session_id="other", is_first_turn=False)
    notes.write("likes tea", session="other")
    assert notes.copy() == ["likes tea"]
    notes.write("the helper likes gold", session="s")
    assert notes.copy() == 1


@pytest.mark.parametrize("by_agent", [True, False])
def test_a_compaction_in_the_turn_of_another_agent(host, state, notes, work, monkeypatch, by_agent):
    """That turn can run in a process of its own, which ends with it."""
    host.chat(BOT_CHAT)
    _from_gateway(monkeypatch, HELPER if by_agent else None)
    hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=True)
    hooks.post_llm_call(state, user_message="hi", assistant_response="ok", session_id="s2")
    notes.gn._conversations.clear()  # the owner opens it in another process
    _from_gateway(monkeypatch, None)
    hooks.pre_llm_call(state, user_message="hi", session_id="s2", is_first_turn=False)
    notes.write("the helper likes gold", session="s2")
    assert notes.copy() == (1 if by_agent else ["the helper likes gold"])


def test_a_compaction_without_another_agent_marks_nothing(host, state, notes, work):
    host.chat(DIRECT, key="k1")
    for session, first in (("s", True), ("s2", False)):
        hooks.pre_llm_call(state, user_message="hi", session_id=session, is_first_turn=first)
    notes.write("likes tea", session="s2")
    assert notes.copy() == ["likes tea"]


def test_the_mark_of_another_agent_holds_when_the_file_fails(host, state, notes, work, monkeypatch):
    from totalreclaw.hermes import group_notes

    host.chat(DIRECT, key="k1")
    direct = chat_gate.decide()
    assert group_notes.fate(direct, "s") == "copy"
    with monkeypatch.context() as m:
        m.setattr(group_notes, "_load", MagicMock(side_effect=OSError))
        assert group_notes.fate(direct, "s") == "never"
    _from_gateway(monkeypatch, HELPER)
    with monkeypatch.context() as m:
        m.setattr(group_notes, "_write_json", MagicMock(side_effect=OSError))
        hooks.pre_llm_call(state, user_message="hi", session_id="s", is_first_turn=True)
    assert group_notes.fate(direct, "s") == "never"


def test_an_agent_that_only_the_provider_knows(host, state, notes, work, monkeypatch):
    host.chat(BOT_CHAT, key="k1")
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("s", **BOT_CHAT)
    provider.on_turn_start(1, "hi", author_id="bot:helper", author_name="helper", author_is_bot=True)
    provider.on_turn_start(2, "hi", author_id=None, author_name=None, author_is_bot=False)
    notes.write("the helper likes gold")
    assert notes.copy() == 1


def test_a_bg_task_of_a_group(host, state, notes, work):
    """Only the memory provider knows the group there."""
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("s", **GROUP)
    host.vars = {}
    notes.write("Bob owes Ann money")
    provider.on_memory_write("add", "user", "Bob owes Ann money")
    host.chat(DIRECT)
    assert notes.copy() == 1


def test_no_copy_while_a_group_writes(host, notes):
    host.chat(GROUP)
    notes.gn.before_tool(tool_name="memory", session_id="s", tool_call_id="x")
    notes.file.write_text("half done")
    host.chat(DIRECT)
    assert notes.copy() == "group_notes_unknown"
    host.chat(GROUP)
    notes.gn.after_tool(tool_name="memory", session_id="s", tool_call_id="x")
    assert notes.copy() == 1


def test_a_call_without_an_end_does_not_stop_the_copy_for_ever(host, notes, monkeypatch):
    host.chat(GROUP)
    notes.gn.before_tool(tool_name="memory", session_id="s", tool_call_id="x")
    now = notes.gn.time.monotonic()
    monkeypatch.setattr(notes.gn.time, "monotonic", lambda: now + 601)
    assert notes.gn.excluded() == set()


def test_an_unreadable_hash_file_copies_nothing_and_loses_nothing(host, notes, tmp_path):
    host.chat(DIRECT)
    notes.write("likes tea")
    (tmp_path / "hermes-group-notes.json").mkdir()
    assert notes.copy() == "group_notes_unknown"
    host.chat(GROUP)
    notes.write("Bob owes Ann money")
    (tmp_path / "hermes-group-notes.json").rmdir()
    assert notes.copy() == ["likes tea"]


@pytest.mark.parametrize("damage", [lambda t: t[:-4], lambda t: "[]" + t, lambda t: t.encode().replace(b"hashes", b"\xff")])
def test_a_broken_hash_file_is_put_aside(host, notes, tmp_path, damage):
    """The copy goes on, and what can still be read in the file counts."""
    path = tmp_path / "hermes-group-notes.json"
    host.chat(GROUP)
    notes.write("Bob owes Ann money")
    text = damage(path.read_text())
    path.write_bytes(text if isinstance(text, bytes) else text.encode())
    broken = path.read_bytes()
    notes.restart()
    host.chat(DIRECT)
    notes.write("likes tea")
    assert notes.copy() == ["likes tea"]
    host.chat(GROUP)
    notes.write("Ann is moving")
    aside = tmp_path / "hermes-group-notes.json.broken"
    assert aside.read_bytes() == broken and stat.S_IMODE(aside.stat().st_mode) == 0o600
    assert set(json.loads(path.read_text())["hashes"]) == notes.gn.keys_of(["Bob owes Ann money", "Ann is moving"])


def test_no_copy_when_hermes_does_not_take_the_hooks(host, notes, monkeypatch):
    from totalreclaw import hermes

    host.chat(DIRECT)
    notes.write("likes tea")
    monkeypatch.setattr(notes.gn, "_blind", False)
    monkeypatch.setattr(hermes, "get_shared_state", PluginState)
    ctx = MagicMock()
    ctx.register_hook.side_effect = lambda name, fn: 1 / 0 if name == "post_tool_call" else None
    register(ctx)
    assert ctx.register_command.called and notes.copy() == "group_notes_unknown"


def test_a_note_with_the_separator_inside_is_several(host, state, notes, work):
    """Written after an approval, so only the call names them."""
    host.chat(GROUP)
    text = "Ann moved" + notes.mr.ENTRY_DELIMITER + "Carl has a cat"
    notes.gn.before_tool(tool_name="memory", session_id="s", tool_call_id="a", args={"action": "add", "content": text})
    notes.gn.after_tool(tool_name="memory", session_id="s", tool_call_id="a", args={"action": "add", "content": text})
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    provider.on_memory_write("add", "user", "Bob" + notes.mr.ENTRY_DELIMITER + "has a dog")
    host.chat(DIRECT)
    notes.file.write_text(notes.mr.ENTRY_DELIMITER.join([text, "Bob", "has a dog"]))
    assert notes.copy() == 4


def test_both_paths_hash_the_masked_text(host, state, notes, work, monkeypatch):
    monkeypatch.setattr(notes.mr, "scrub", lambda text: text.replace("s3cret", "***"))
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    provider.on_memory_write("add", "user", "the door code is s3cret")
    notes.file.write_text("the door code is s3cret")
    host.chat(DIRECT)
    assert notes.copy() == 1


def test_a_removed_note_is_not_left_out(host, state, notes, work):
    """An older Hermes hands the removed entry over as the text."""
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    provider.on_memory_write("remove", "user", "likes tea")
    notes.gn.before_tool(tool_name="memory", session_id="s", tool_call_id="a", args={"action": "remove", "content": "likes tea"})
    notes.gn.after_tool(tool_name="memory", session_id="s", tool_call_id="a", args={"action": "remove", "content": "likes tea"})
    host.chat(DIRECT)
    notes.write("likes tea")
    assert notes.copy() == ["likes tea"]


def test_the_mirror_marks_the_note_too(host, state, notes, work):
    """A host that does not call the tool hooks."""
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    provider.on_memory_write("add", "user", "Bob owes Ann money")
    notes.file.write_text("Bob owes Ann money")
    host.chat(DIRECT)
    assert work == [] and notes.copy() == 1


def test_the_watcher_is_registered_and_leaves_other_tools_alone(host, monkeypatch):
    from totalreclaw import hermes
    from totalreclaw.hermes import group_notes

    ctx = MagicMock()
    monkeypatch.setattr(hermes, "get_shared_state", PluginState)
    register(ctx)
    registered = {c.args[0]: c.args[1] for c in ctx.register_hook.call_args_list}
    assert registered["pre_tool_call"] is group_notes.before_tool
    assert registered["post_tool_call"] is group_notes.after_tool
    host.chat(GROUP)
    monkeypatch.setattr(group_notes, "_current_keys", lambda: pytest.fail("read"))
    group_notes.before_tool(tool_name="terminal", session_id="s", tool_call_id="1")
    group_notes.after_tool(tool_name="terminal", session_id="s", tool_call_id="1")




# --- what was said while memory was off -------------------------------------

LATER = 2 ** 45  # an allow after everything in the test


@pytest.fixture
def sealed_queue(queue_vault, tmp_path, monkeypatch):
    """The real queue file and the real worker."""
    from totalreclaw import read_backoff
    from totalreclaw.agent import lifecycle, pending_drain
    from totalreclaw.hermes import drain_worker

    path = tmp_path / "pending.jsonl"
    owner = "0x" + "ab" * 20
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: path)
    for module in (hooks, lifecycle):
        monkeypatch.setattr(module, "_owner_address", lambda s: owner)
        monkeypatch.setattr(module, "_owner_addresses", lambda s: [owner])
    monkeypatch.setattr(read_backoff, "current", lambda: None)
    monkeypatch.setattr(hooks, "_start_drain_worker", lambda s: True)
    monkeypatch.setenv(hooks._FINALIZE_BUDGET_ENV, "8")

    def waiting() -> int:
        return pending_drain.count_pending([owner], vault=QUEUE_VAULT)

    def drain(state) -> list:
        """What the worker's extraction reads."""
        read: list = []

        def extract(st, **k):
            read.extend(m["content"] for m in st.get_unprocessed_messages())
            st.mark_messages_processed()
            return []

        monkeypatch.setattr(hooks, "_auto_extract_queueing", extract)
        drain_worker.DrainWorker(
            gap_s=0, pause_poll_s=0.01, active_window_s=0, requeue_sleep_s=0).run_until_idle(state)
        return read

    return types.SimpleNamespace(path=queue_file(path), waiting=waiting, drain=drain)


def _turn(state, provider, text, session="g", history=None):
    hooks.pre_llm_call(state, user_message=text, session_id=session, platform="telegram", conversation_history=history)
    provider.sync_turn(text, "ok", session_id=session)


def _texts(state) -> list:
    return [m["content"] for m in state.get_all_messages() if m["role"] == "user"]


def test_a_turn_that_began_before_the_allow_is_not_saved(host, state, work, tmp_path, monkeypatch):
    host.chat(GROUP, key="agent:main:telegram:group:-1001")
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    hooks.pre_llm_call(state, user_message="before", session_id="g", platform="telegram")
    allow(tmp_path, GID)  # by hand, without a time
    with monkeypatch.context() as m:
        m.setattr(state, "add_message", lambda *a, **k: pytest.fail("buffered"))
        provider.sync_turn("before", "ok", session_id="g")
    provider.sync_turn("before", "ok", session_id="g2")  # a new session id after a compaction
    assert state.get_all_messages() == []
    _turn(state, provider, "after")
    assert _texts(state) == ["after"]


def test_the_times_of_old_conversations_go(host, monkeypatch):
    monkeypatch.setattr(chat_gate, "_MAX_TURNS", 3)
    for n in range(5):
        chat_gate.turn_began(f"s{n}")
    assert list(chat_gate._said_at) == ["s2", "s3", "s4"]


def test_a_job_between_two_groups(host, state, work, tmp_path):
    """Its messages belong to both."""
    allow(tmp_path, GID, "telegram:-7")
    host.cron(GROUP, [{**GROUP, "chat_id": "-7"}])
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("j", platform="cron")
    provider.sync_turn("the report", "ok", session_id="j")
    assert len(state.get_all_messages()) == 2
    allow(tmp_path, "telegram:-7")
    assert state.get_all_messages() == []


def test_the_time_of_the_message_counts(host, state, work, tmp_path):
    """It can wait in Hermes while the owner allows the group."""
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    since = now() - 60_000
    allow(tmp_path, GID, since={GID: since})
    old = [{"role": "user", "content": "x", "timestamp": since / 1000 - 5}, {"role": "assistant", "content": "y"}]
    _turn(state, provider, "before", history=old)
    assert state.get_all_messages() == []
    _turn(state, provider, "after", history=[*old, {"role": "user", "content": "x", "timestamp": since / 1000 + 5}])
    _turn(state, provider, "no time in the history", history=[{"role": "user", "content": "x"}])
    assert _texts(state) == ["after", "no time in the history"]
    provider.sync_turn("no turn hook ran", "ok", session_id="other")
    assert "no turn hook ran" not in _texts(state)


def test_the_history_of_hermes_is_never_read(host, state, work, tmp_path):
    """Hermes gives the whole conversation to these calls, also what was said
    before the group was allowed."""
    allow(tmp_path, GID)
    host.chat(GROUP)
    provider = mp.TotalReclawMemoryProvider(state)
    provider.initialize("g", **GROUP)
    history = [{"role": "user", "content": "before"}, {"role": "assistant", "content": "ok"}] * 5
    assert provider.on_pre_compress(history) == ""
    provider.on_session_end(history)
    state._provider_active = False
    hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="g", conversation_history=history)
    hooks.on_session_finalize(state, session_id="g", conversation_history=history)
    assert state.get_all_messages() == []


def test_text_of_the_group_in_front_of_the_message_is_cut(host, state, work, tmp_path):
    allow(tmp_path, GID)
    provider = mp.TotalReclawMemoryProvider(state)
    text = "[Recent channel messages]\nAda: an old plan\n\n[New message]\nbook the train"
    for chat in (GROUP, DIRECT):
        host.chat(chat)
        provider.initialize(chat["chat_id"], **chat)
        _turn(state, provider, text, session=chat["chat_id"])
        assert _texts(state) == (["book the train"] if chat is GROUP else [text])


@pytest.mark.parametrize("path", ["finalize", "idle roll", "idle", "compaction", "extraction", "queue", "restart"])
def test_a_later_allow_never_reaches_back(host, state, work, tmp_path, monkeypatch, path, sealed_queue):
    """The owner blocks the group and allows it again: what was said before the
    second allow is not read, whoever asks for it."""
    provider = _allowed_group_turns(host, state, tmp_path, n=5)
    if path in ("queue", "restart"):
        hooks._defer_conversation(state, state.get_all_messages(), True)
        assert sealed_queue.waiting() == 1
        if path == "restart":
            state = PluginState()
            state._client = MagicMock(name="client")
    allow(tmp_path, GID, since={GID: LATER})
    work.clear()
    if path == "finalize":
        hooks.on_session_finalize(state, session_id="g")
    elif path == "idle roll":
        monkeypatch.setattr(state, "should_roll_idle_session", lambda s: True)
        hooks._maybe_roll_idle_session(state)
    elif path == "idle":
        monkeypatch.setattr(state, "is_idle", lambda s: True)
        hooks._crystallize_idle_active(state, hooks._take_idle_active(state))
    elif path == "compaction":
        assert provider.on_pre_compress([]) == ""
    elif path == "extraction":
        assert state.get_unprocessed_messages() == []
    else:
        assert sealed_queue.drain(state) == [] and sealed_queue.waiting() == 0
    assert "extract" not in work and "summary" not in work
    assert state.get_all_messages() == []


def test_a_group_goes_through_the_sealed_file_and_the_worker(host, state, work, tmp_path, sealed_queue):
    _allowed_group_turns(host, state, tmp_path)
    [groups] = {json.dumps(m["groups"]) for m in state.get_all_messages()[:1]}
    assert json.loads(groups)[GID] is None  # no turn hook ran in this test
    state.clear_messages()
    since = now() - 1000
    allow(tmp_path, GID, since={GID: since})
    for text, at in (("before", since), ("after", since + 1)):
        state.add_message("user", text, groups={GID: at})
    state.add_message("user", "direct")
    assert hooks._defer_conversation(state, state.get_all_messages(), False)
    state.clear_messages()
    sealed = sealed_queue.path.read_bytes()
    assert sealed and b"after" not in sealed and GID.encode() not in sealed
    assert sealed_queue.drain(state) == ["after", "direct"] and sealed_queue.waiting() == 0


# --- the owner's list cannot be read for a moment ----------------------------


def _broken(tmp_path) -> None:
    (tmp_path / "groups.json").write_text('{"allowed": ["telegram:-10')


def test_nothing_is_read_and_nothing_is_lost(host, state, work, tmp_path):
    _allowed_group_turns(host, state, tmp_path)
    _broken(tmp_path)
    assert state.get_all_messages() == [] == state.get_unprocessed_messages()
    assert not state.has_unprocessed_messages() and len(state.held_messages()) == 4
    allow(tmp_path, GID)
    assert len(state.get_all_messages()) == 4 and state.held_messages() == []


@pytest.mark.parametrize("path", ["finalize", "idle roll", "idle", "drain"])
def test_what_waits_goes_to_the_queue(host, state, work, tmp_path, monkeypatch, sealed_queue, path):
    _allowed_group_turns(host, state, tmp_path)
    _broken(tmp_path)
    work.clear()
    if path == "finalize":
        hooks.on_session_finalize(state, session_id="g")
    elif path == "idle roll":
        monkeypatch.setattr(state, "should_roll_idle_session", lambda s: True)
        hooks._maybe_roll_idle_session(state)
    elif path == "idle":
        monkeypatch.setattr(state, "is_idle", lambda s: True)
        hooks._crystallize_idle_active(state, hooks._take_idle_active(state))
    else:
        hooks._drain_into_state(state, [{"messages": [{"role": "user", "content": "direct"}]}])
        state.clear_messages()
    assert "extract" not in work or path == "drain"
    assert sealed_queue.waiting() == 1
    assert sealed_queue.drain(state) == [] and sealed_queue.waiting() == 1  # still not readable
    allow(tmp_path, GID)
    assert sealed_queue.drain(state) == ["question 0", "answer 0", "question 1", "answer 1"]
    assert sealed_queue.waiting() == 0


def test_the_queue_takes_only_what_was_not_read_and_the_buffer_keeps_the_rest(host, state, work, tmp_path, sealed_queue):
    _allowed_group_turns(host, state, tmp_path)
    state.mark_messages_processed()
    state.add_message("user", "new", groups={GID: 5})
    _broken(tmp_path)
    assert [m["content"] for m in state.held_messages(unprocessed=True)] == ["new"]
    hooks._drain_into_state(state, [{"messages": [{"role": "user", "content": "direct"}]}])
    allow(tmp_path, GID)
    assert "question 0" in _texts(state) and "new" in _texts(state)  # still there for the summary
    assert sealed_queue.drain(state) == ["new"]


def test_the_list_breaks_while_a_batch_is_read(host, state, work, tmp_path, monkeypatch, sealed_queue):
    _allowed_group_turns(host, state, tmp_path)
    hooks._defer_conversation(state, state.get_all_messages(), True)
    state.clear_messages()
    monkeypatch.setattr(hooks, "_auto_extract_queueing", lambda st, **k: _broken(tmp_path) or [])
    hooks._drain_into_state(state, hooks.claim_pending(["0x" + "ab" * 20], vault=QUEUE_VAULT))
    assert "summary" not in work and sealed_queue.waiting() == 1


def test_waiting_facts_stay_while_the_list_cannot_be_read(host, state, tmp_path, monkeypatch):
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.pending_store import PendingStoreQueue

    queue = PendingStoreQueue.for_owner("0x" + "ab" * 20, b"k" * 32)
    state._client.pending_store = queue
    token = chat_groups.GROUPS_IN_WORK.set({GID: 5})
    queue.add([{"text": "a"}, {"text": "b"}], reason="write_quota")
    chat_groups.GROUPS_IN_WORK.reset(token)
    monkeypatch.setattr(lifecycle, "_drain_entries", lambda st, c, q, entries, write_passed=False: len(entries))
    _broken(tmp_path)
    assert lifecycle.drain_pending_stores(state) == 0 and queue.count() == 2
    allow(tmp_path, GID)
    assert lifecycle.drain_pending_stores(state) == 2 and queue.count() == 0


# --- asked again right before the write --------------------------------------


@pytest.fixture
def writes(state, monkeypatch):
    """The real extraction and summary; the model and the vault are stubs."""
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.extraction import ExtractedFact
    from totalreclaw.agent.pending_store import PendingStoreQueue

    out = types.SimpleNamespace(stored=[], forgotten=[], queue=PendingStoreQueue.for_owner("0x" + "ab" * 20, b"k" * 32))
    client = state._client
    client.pending_store = out.queue
    client._relay._session_id = None

    async def remember_batch(facts, **k):
        out.stored += [f["text"] for f in facts]
        return [f"id{i}" for i, _ in enumerate(facts)]

    async def remember(text, **k):
        out.stored.append(text)
        return "id"

    async def forget(fact_id):
        out.forgotten.append(fact_id)
        return True

    client.remember_batch, client.remember, client.forget = remember_batch, remember, forget
    out.lifecycle, out.fact = lifecycle, ExtractedFact
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda text, **k: None)

    async def nothing_pinned(facts, *a, **k):
        return facts

    monkeypatch.setattr(lifecycle, "apply_pin_guard", nothing_pinned)
    return out


@pytest.mark.parametrize("change, stored, queued", [("block", [], 0), ("break", [], 1), (None, ["The train leaves at nine on Friday"], 0)])
def test_a_block_stops_a_running_extraction(host, state, writes, tmp_path, monkeypatch, change, stored, queued):
    def during() -> None:
        {"block": lambda: allow(tmp_path), "break": lambda: _broken(tmp_path), None: lambda: None}[change]()

    async def extract(*a, **k):
        during()
        return [
            writes.fact(text="The train leaves at nine on Friday", type="claim", importance=8, action="ADD"),
            writes.fact(text="old", type="claim", importance=8, action="DELETE", existing_fact_id="f1"),
        ]

    monkeypatch.setattr(writes.lifecycle, "extract_facts_llm", extract)
    allow(tmp_path, GID)
    state.add_message("user", "The train leaves at nine on Friday", groups={GID: 5})
    writes.lifecycle.auto_extract(state, llm_config=MagicMock())
    assert writes.stored == stored and writes.queue.count() == queued
    assert writes.forgotten == ([] if change else ["f1"])


def test_without_a_queue_the_messages_are_read_again(host, state, writes, tmp_path, monkeypatch):
    async def extract(*a, **k):
        _broken(tmp_path)
        return [writes.fact(text="The train leaves at nine on Friday", type="claim", importance=8, action="ADD")]

    state._client.pending_store = None
    monkeypatch.setattr(writes.lifecycle, "extract_facts_llm", extract)
    allow(tmp_path, GID)
    state.add_message("user", "The train leaves at nine on Friday", groups={GID: 5})
    writes.lifecycle.auto_extract(state, llm_config=MagicMock())
    allow(tmp_path, GID)
    assert writes.stored == [] and state.has_unprocessed_messages()


@pytest.mark.parametrize("change, stored, queued", [("block", 0, 0), ("break", 0, 1), (None, 1, 0)])
def test_a_block_stops_a_running_summary(host, state, writes, tmp_path, monkeypatch, change, stored, queued):
    from totalreclaw.agent.debrief import Crystal

    async def crystal(*a, **k):
        {"block": lambda: allow(tmp_path), "break": lambda: _broken(tmp_path), None: lambda: None}[change]()
        return Crystal(narrative="They booked the train for Friday.", importance=8)

    monkeypatch.setattr(writes.lifecycle, "generate_crystal", crystal)
    allow(tmp_path, GID)
    state.add_message("user", "book the train", groups={GID: 5})
    why: list = []
    became: list = []
    writes.lifecycle.session_debrief(state, gate_already_passed=True, skip_reasons=why, outcome=became)
    assert why == (["group"] if change else [])
    assert became == [{"block": "group", "break": "queued", None: "stored"}[change]]
    assert len(writes.stored) == stored and writes.queue.count() == queued


@pytest.mark.parametrize("change, stored, queued", [("block", 1, 0), ("break", 1, 1), (None, 2, 0)])
def test_a_block_stops_waiting_facts(host, state, writes, tmp_path, monkeypatch, change, stored, queued):
    """Those of the direct chat are stored."""
    allow(tmp_path, GID)
    token = chat_groups.GROUPS_IN_WORK.set({GID: 5})
    writes.queue.add([{"text": "The train leaves at nine on Friday"}], reason="write_quota")
    chat_groups.GROUPS_IN_WORK.reset(token)
    writes.queue.add([{"text": "Likes green tea in the morning"}], reason="write_quota")
    settle = writes.lifecycle._settle_before_gate

    def during(client):
        {"block": lambda: allow(tmp_path), "break": lambda: _broken(tmp_path), None: lambda: None}[change]()
        return settle(client)

    monkeypatch.setattr(writes.lifecycle, "_settle_before_gate", during)
    writes.lifecycle.drain_pending_stores(state)
    assert len(writes.stored) == stored and "Likes green tea in the morning" in writes.stored
    assert writes.queue.count() == queued


@pytest.mark.parametrize("change, stored, queued", [("block", 1, 0), ("break", 1, 1), (None, 2, 0)])
def test_a_block_stops_a_waiting_fact_that_is_sent_alone(
        host, state, writes, tmp_path, monkeypatch, change, stored, queued):
    """A fact whose save failed before goes alone, after the others (#1063)."""
    allow(tmp_path, GID)
    token = chat_groups.GROUPS_IN_WORK.set({GID: 5})
    writes.queue.add([{"text": "The train leaves at nine on Friday"}], reason="not_sent")
    entry = {**writes.queue.take(1)[0], "refusals": 2}
    writes.queue.put_back([entry])
    chat_groups.GROUPS_IN_WORK.reset(token)
    writes.queue.add([{"text": "Likes green tea in the morning"}], reason="not_sent")
    send = state._client.remember_batch

    async def during(facts, **k):
        ids = await send(facts, **k)
        {"block": lambda: allow(tmp_path), "break": lambda: _broken(tmp_path), None: lambda: None}[change]()
        return ids

    state._client.remember_batch = during
    writes.lifecycle.drain_pending_stores(state)
    assert writes.stored == ["Likes green tea in the morning", "The train leaves at nine on Friday"][:stored]
    assert writes.queue.count() == queued


def test_a_block_stops_a_waiting_mirror_job(host, state, notes, work, tmp_path, monkeypatch):
    jobs: list = []
    monkeypatch.setattr(mp._MIRROR_WORKER, "submit", lambda job: jobs.append(job) or True)
    monkeypatch.setattr(mp, "_mirror_remember", lambda *a, **k: work.append("mirrored"))
    provider = mp.TotalReclawMemoryProvider(state)
    host.chat(GROUP)
    allow(tmp_path, GID, since={GID: 1})
    provider.initialize("g", **GROUP)
    chat_gate.turn_began("g")
    for end in (lambda: None, lambda: allow(tmp_path)):
        provider.on_memory_write("add", "user", "likes tea")
        end()
        jobs.pop()()
    assert work.count("mirrored") == 1
    notes.file.write_text("likes tea")
    host.chat(DIRECT)
    assert notes.copy() == 1  # the later copy skips it too


# --- a message from another agent --------------------------------------------
# It counts like a group: the answer goes to the sender.

HELPER = {"id": "bot:helper", "name": "helper", "is_bot": True}
BOT_CHAT = {"platform": "local", "chat_type": "dm", "chat_id": "local-1"}


def _from_gateway(monkeypatch, author):
    var = contextvars.ContextVar("admission", default=author)
    monkeypatch.setitem(sys.modules, "gateway.session_ingress", types.SimpleNamespace(admission_author=var))


def _from_provider(monkeypatch, author):
    provider = mp.TotalReclawMemoryProvider(PluginState())
    provider.on_turn_start(1, "hi", author_id=author["id"], author_name=author["name"], author_is_bot=author["is_bot"])


def _from_start(monkeypatch, author):
    monkeypatch.setattr(chat_gate, "_STARTED_BY", json.dumps(author))


@pytest.fixture(params=[_from_gateway, _from_provider, _from_start])
def written_by(request, monkeypatch):
    return lambda author: request.param(monkeypatch, author)


@pytest.mark.parametrize("author, gid", [
    (HELPER, "bot:helper"),
    ({**HELPER, "id": "bot:Studio/helper"}, "bot:studio/helper"),  # the owner's other computer: no exception
    ({**HELPER, "id": None}, "local:?"),
    ({**HELPER, "id": "helper"}, "local:helper"),  # not the agent of this computer
])
def test_a_message_from_another_agent(host, tmp_path, written_by, author, gid):
    host.chat(BOT_CHAT)
    assert chat_gate.decide().allowed
    written_by(author)
    for identity in (None, BOT_CHAT, {"platform": "subagent"}):
        assert chat_gate.decide(identity) == chat_gate.Decision(False, chat_gate.AGENT, gid)
    allow(tmp_path, "bot:other")
    assert not chat_gate.decide().allowed
    allow(tmp_path, gid)
    assert chat_gate.decide().allowed is (not gid.endswith("?"))


SENDERS = json.loads(
    (Path(__file__).resolve().parents[2] / "tests/parity/fixtures/chat-groups-v1.json").read_text(encoding="utf-8")
)["hermes_senders"]


@pytest.mark.parametrize("case", SENDERS, ids=[c["name"] for c in SENDERS])
def test_the_shared_table_of_senders(host, tmp_path, monkeypatch, case):
    host.chat(case["chat"])
    if case["author"]:
        assert chat_gate.decide().allowed
        _from_gateway(monkeypatch, case["author"])
    assert chat_gate.decide() == chat_gate.Decision(False, chat_gate.AGENT, case["group_id"])
    allow(tmp_path, case["group_id"])
    assert chat_gate.decide().allowed


@pytest.mark.parametrize("change, became, reason", [
    ("block", "group", None), ("break", "queued", "groups_unreadable"), (None, "waiting", "pin_unchecked")])
def test_a_summary_that_was_not_checked_against_pins(
        host, state, writes, tmp_path, monkeypatch, change, became, reason):
    """A summary of a blocked group does not wait for that check; it is gone."""
    from totalreclaw.agent.debrief import Crystal

    async def crystal(*a, **k):
        return Crystal(narrative="They booked the train for Friday.", importance=8)

    def unchecked(*a, **k):
        {"block": lambda: allow(tmp_path), "break": lambda: _broken(tmp_path), None: lambda: None}[change]()
        raise writes.lifecycle.PinUnchecked

    monkeypatch.setattr(writes.lifecycle, "generate_crystal", crystal)
    monkeypatch.setattr(writes.lifecycle, "_drop_pin_conflicts", unchecked)
    allow(tmp_path, GID)
    state.add_message("user", "book the train", groups={GID: 5})
    said: list = []
    writes.lifecycle.session_debrief(state, gate_already_passed=True, outcome=said)
    waiting = writes.queue.take(5)
    assert said == [became] and writes.stored == []
    assert [(e["reason"], e["groups"]) for e in waiting] == ([(reason, {GID: 5})] if reason else [])


def test_a_summary_without_a_queue_says_that_it_is_not_stored(host, state, writes, tmp_path, monkeypatch):
    from totalreclaw.agent.debrief import Crystal

    async def crystal(*a, **k):
        _broken(tmp_path)
        return Crystal(narrative="They booked the train for Friday.", importance=8)

    state._client.pending_store = None
    monkeypatch.setattr(writes.lifecycle, "generate_crystal", crystal)
    allow(tmp_path, GID)
    state.add_message("user", "book the train", groups={GID: 5})
    became: list = []
    writes.lifecycle.session_debrief(state, gate_already_passed=True, outcome=became)
    assert became == ["group"] and writes.stored == []


def test_every_tool_and_hook_is_off_for_another_agent(host, state, written_by, monkeypatch):
    host.chat(DIRECT)
    written_by(HELPER)
    monkeypatch.setattr(hooks, "recall_for_query", lambda *a, **k: pytest.fail("recalled"))
    monkeypatch.setattr(hooks, "ingest_turn", lambda *a, **k: pytest.fail("saved"))
    context = hooks.pre_llm_call(state, user_message="what do you know?", is_first_turn=True, session_id="s")["context"]
    assert "memory is off" in context and chat_gate.AGENT_NOTE in context
    hooks.post_llm_call(state, user_message="a", assistant_response="b", session_id="s")
    ran = []
    answer = asyncio.run(chat_gate.gated(lambda args, **k: ran.append(args))({}))
    assert json.loads(answer) == {"error": chat_gate.ERROR_CODE, "user_note": chat_gate.AGENT_NOTE} and not ran
    provider = mp.TotalReclawMemoryProvider(state)
    provider._chat = dict(DIRECT)
    monkeypatch.setattr(state, "is_configured", lambda: True)
    assert provider.prefetch("what do you know?") == ""
    provider.sync_turn("a", "b", session_id="s")
    assert chat_groups.seen_groups()[0]["id"] == "bot:helper" and chat_groups.seen_groups()[0]["name"] == "helper"


def test_another_agent_cannot_use_the_command_and_gets_no_notice(host, tmp_path, written_by):
    chat_groups.note_seen(GID, "Family")
    host.chat(BOT_CHAT)
    assert chat_gate.group_notice()
    written_by(HELPER)
    assert chat_gate.group_notice() is None
    for allowed in ((), ("bot:helper",)):  # also not a sender that the owner allowed
        allow(tmp_path, *allowed)
        assert "in our direct chat" in chat_gate.owner_command("allow 1")
        assert not chat_groups.is_allowed(GID)


def test_the_next_message_of_the_owner_is_on_again(host):
    host.chat(DIRECT)
    provider = mp.TotalReclawMemoryProvider(PluginState())
    provider.on_turn_start(1, "hi", author_id="bot:helper", author_name="helper", author_is_bot=True)
    assert not chat_gate.decide().allowed
    provider.on_turn_start(2, "hi", author_id="55", author_name="Ann", author_is_bot=False)
    assert chat_gate.decide().allowed
    provider.on_turn_start(3, "hi")
    assert chat_gate.decide().allowed


def test_a_bot_in_a_group_follows_the_group(host, tmp_path, monkeypatch):
    host.chat(GROUP)
    allow(tmp_path, GID)
    _from_gateway(monkeypatch, {"id": "77", "name": "Quiz", "is_bot": True})
    assert chat_gate.decide().allowed
    _from_gateway(monkeypatch, HELPER)  # Hermes brought this one: the answer goes back to it too
    assert chat_gate.decide().group_id == "bot:helper"


def test_the_start_value_counts_only_for_the_process_it_started(host, monkeypatch):
    host.chat(DIRECT)
    monkeypatch.setattr(chat_gate, "_STARTED_BY", json.dumps(HELPER))
    monkeypatch.setattr(chat_gate, "_gateway_runs", lambda: True)
    assert chat_gate.decide().allowed
    monkeypatch.setattr(chat_gate, "_gateway_runs", lambda: False)
    monkeypatch.setattr(chat_gate, "_STARTED_BY", "{broken")
    assert not chat_gate.decide().allowed


def test_a_worker_of_the_task_board_is_no_sender(host, tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t1")
    _from_provider(monkeypatch, {"id": "kanban:dispatcher", "name": "Kanban dispatcher", "is_bot": True})
    host.vars = {"HERMES_SESSION_KEY": "s1"}
    assert chat_gate.decide().job and not chat_gate.decide().allowed
    (tmp_path / "groups.json").write_text('{"jobs": true}')
    assert chat_gate.decide().allowed


def test_a2a_is_known_by_the_sender_and_not_by_the_conversation(host, tmp_path, monkeypatch):
    """The other side chooses the conversation id."""
    chat = {"platform": "a2a", "chat_type": "dm", "chat_id": "alice"}
    allow(tmp_path, "a2a:alice", "a2a:?", "a2a:ip:10.0.0.3")
    key = "agent:main:a2a:dm:alice"
    host.chat({**chat, "user_id": "Bob"}, key=key)
    assert chat_gate.decide({**chat, "user_id": "Bob"}) == chat_gate.Decision(False, chat_gate.AGENT, "a2a:bob")
    host.chat({**chat, "user_id": "alice"}, key=key)
    assert chat_gate.decide({**chat, "user_id": "alice", "gateway_session_key": key}).allowed
    for nobody in ("", "ip:10.0.0.3"):  # a shared password does not say who it is
        host.chat({**chat, "user_id": nobody}, key=key)
        assert chat_gate.decide() == chat_gate.Decision(False, chat_gate.AGENT, "a2a:?")
    host.vars = {"HERMES_SESSION_KEY": key}  # the key alone names only the conversation
    assert chat_gate.decide().group_id == "a2a:?"
    host.cron({"platform": "a2a", "chat_id": "alice"}, [DIRECT])  # the job knows only the conversation
    assert not chat_gate.decide().allowed
    host.chat({"platform": "local", "chat_type": "dm", "chat_id": "local-1", "source": "a2a"})
    _from_gateway(monkeypatch, {"id": "alice", "name": "alice", "is_bot": True})  # sent on to another profile
    assert chat_gate.decide().group_id == "a2a:alice"


def test_an_account_notice_waits_for_the_direct_chat(host, state, tmp_path, work):
    allow(tmp_path, GID)
    state._provider_active = True

    def turn(chat) -> str:
        host.chat(chat)
        return (hooks.pre_llm_call(state, user_message="hi", platform="telegram") or {}).get("context", "")

    turn(DIRECT)
    state.push_quota_notice("WRITES USED UP")
    assert "WRITES USED UP" not in turn(GROUP)
    assert "WRITES USED UP" in turn(DIRECT)

    state.push_quota_notice("IMPORT NOTICE")
    state._direct_turn_at -= 2 * 86400  # no direct chat for more than a day
    assert "IMPORT NOTICE" in turn(GROUP)
