"""The chat gate in the Hermes plugin: memory works in direct chats, groups
need to be allowed by the owner. Every tool, hook and provider method."""
from __future__ import annotations

import asyncio
import contextvars
import json
import stat
import sys
import types
from unittest.mock import MagicMock

import pytest

from totalreclaw import chat_groups
from totalreclaw.hermes import chat_gate, hooks, memory_provider as mp, register
from totalreclaw.hermes.state import PluginState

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
        module("cron.scheduler_delivery", _resolve_delivery_targets=lambda job: self.targets)

    def chat(self, chat: dict, **extra) -> None:
        self.vars = {f"HERMES_SESSION_{k.upper()}": v for k, v in {**chat, **extra}.items()}

    def cron(self, origin=None, targets=()) -> None:
        self.vars = {"HERMES_CRON_SESSION": "1"}
        self.job = {"id": "job1", "origin": origin}
        self.targets = list(targets)
        self.run.set(types.SimpleNamespace(job_id="job1"))


@pytest.fixture
def host(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    return Host(monkeypatch)


def allow(tmp_path, *ids) -> None:
    (tmp_path / "groups.json").write_text(json.dumps({"allowed": list(ids)}))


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


def test_a_conversation_that_left_its_chat(host):
    """Opened in the app after the chat moved on: Hermes binds the app's values."""
    host.chat({"platform": "local", "chat_type": "dm", "chat_id": "s1"}, key="agent:main:detached:s1")
    assert chat_gate.decide().allowed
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
    (DIRECT, [], False),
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


def test_the_owners_switch_for_jobs(host, tmp_path):
    (tmp_path / "groups.json").write_text(json.dumps({"allowed": [], "jobs": True}))
    host.cron(None)
    assert chat_gate.decide().allowed
    host.cron({"platform": "a2a", "chat_id": "c1"}, [DIRECT])
    assert chat_gate.decide().allowed
    for origin, targets in ((GROUP, [GROUP]), (GROUP, []), (None, [GROUP]), (DIRECT, [{"platform": "discord", "chat_id": "9"}])):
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


def test_the_first_message_after_a_restart(host, monkeypatch):
    """A background task of a group binds nothing, and no turn ran yet."""
    host.engaged = False
    host.vars = {}
    assert chat_gate.decide().allowed  # the command line
    assert not chat_gate.decide(platform="telegram").allowed
    run = types.ModuleType("gateway.run")
    monkeypatch.setitem(sys.modules, "gateway.run", run)
    run._gateway_runner_ref = lambda: None  # the command line imports it too
    assert chat_gate.decide().allowed
    run._gateway_runner_ref = lambda: run
    assert not chat_gate.decide().allowed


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
    assert chat_gate.UNKNOWN_NOTE in out["context"]
    assert work == [] and state.session_id == before and state.get_all_messages() == []


def test_the_host_still_gives_what_the_gate_reads():
    """Runs where Hermes is installed. ``chat_type`` is not in its docs."""
    ctx = pytest.importorskip("gateway.session_context")
    params = pytest.importorskip("agent.agent_init_params")
    assert {"chat_type", "chat_id", "chat_name"} <= set(params._GATEWAY_IDENTITY_PARAMS)
    assert set(chat_gate._ENV.values()) <= set(ctx._VAR_MAP)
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
    host.chat({"platform": "a2a", "chat_type": "dm", "chat_id": "c1"})
    seen.append(chat_gate.decide())
    host.cron(None)
    seen.append(chat_gate.decide())
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t1")
    host.vars = {}
    seen.append(chat_gate.decide())
    notes = [json.loads(chat_gate.refusal(c))["user_note"] for c in seen]
    assert notes == [chat_gate.USER_NOTE, chat_gate.UNKNOWN_NOTE, chat_gate.JOB_NOTE, chat_gate.JOB_NOTE]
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
        allow(tmp_path, GID)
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
    state.add_message("user", "from the group", group=GID)
    state.add_message("user", "direct, old")
    state.mark_messages_processed()
    state.add_message("user", "group again", group=GID)
    state.add_message("user", "direct, new")
    state.track_pending_extract("group again")
    assert len(state.get_all_messages()) == 4 and len(state.get_unprocessed_messages()) == 2
    allow(tmp_path)
    assert [m["content"] for m in state.get_unprocessed_messages()] == ["direct, new"]
    assert [m["content"] for m in state.get_all_messages()] == ["direct, old", "direct, new"]
    assert not state.manual_remember_is_dup_of_pending("group again")
    state.clear_messages()
    allow(tmp_path, GID)
    state.add_message("user", "x", group=GID)
    allow(tmp_path)
    assert not state.has_unprocessed_messages()
    allow(tmp_path, GID)
    state.add_message("user", "x", group=GID)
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
    assert not [m for m in state.get_all_messages() if "group" in m]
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
        [(m["content"], m.get("group")) for m in st.get_unprocessed_messages()]) or [])
    monkeypatch.setattr(hooks, "_journal_messages", lambda *a, **k: "t")
    dropped: list = []
    monkeypatch.setattr(hooks, "_discard_journal", lambda st, token: dropped.append(token))
    batch = {"messages": [{"role": "user", "content": "from the group", "group": GID}], "crystal": True}
    old = {"messages": [{"role": "user", "content": "from before the rule"}]}
    allow(tmp_path, GID)
    hooks._drain_batches(state, [batch])
    assert seen == [[("from the group", GID)]] and "summary" in work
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
    assert len(saved) == 4 and {m["group"] for m in saved} == {GID}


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
    state.add_message("user", "x", group=GID)
    lifecycle.auto_extract(state)
    assert chat_groups.GROUPS_IN_WORK.get() == ()
    lifecycle.session_debrief(state, gate_already_passed=True)
    assert chat_groups.GROUPS_IN_WORK.get() == ()
    state.clear_messages()
    state.add_message("user", "x")
    lifecycle.auto_extract(state)

    stored: list = []
    monkeypatch.setattr(lifecycle, "_drain_entries", lambda st, c, q, entries: stored.extend(
        (e["fact"]["text"], e.get("groups")) for e in entries) or len(entries))
    allow(tmp_path)
    assert lifecycle.drain_pending_stores(state) == 1
    assert stored == [("a", None)] and queue.count() == 0

    stored.clear()
    allow(tmp_path, GID)
    state.add_message("user", "x", group=GID)
    lifecycle.auto_extract(state)
    allow(tmp_path)
    assert lifecycle.drain_pending_stores(state) == 0 and queue.count() == 0
    allow(tmp_path, GID)
    lifecycle.auto_extract(state)
    assert lifecycle.drain_pending_stores(state) == 1 and stored == [("a", [GID])]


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
    assert "1. Family (Telegram): off." in command("")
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
    assert answer.startswith("Family (Telegram): on.") and chat_groups.is_allowed(GID)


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
    assert notes.gn.excluded() == notes.gn._keys(["Bob owes Ann money"])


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
    file = tmp_path / "hermes" / "memories" / "USER.md"
    file.parent.mkdir(parents=True)
    copied: list = []
    monkeypatch.setattr(mp, "_mirror_remember_many", lambda s, texts: copied.extend(texts) or [True] * len(texts))
    monkeypatch.setattr(mp, "_mirror_remember", lambda s, a, **k: copied.append(a["text"]) or True)

    class Notes:
        def write(self, text, *, replace=False, call="c1"):
            ids = {"session_id": "s", "tool_call_id": call}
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
    allow(tmp_path, GID)
    host.chat(GROUP)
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
    assert notes.gn.excluded() == notes.gn._keys(["one", "two"])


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


def test_a_note_from_an_unknown_chat_is_not_copied(host, notes):
    """The background review of a chat that cannot be found."""
    host.vars = {}
    notes.write("something")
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
    (tmp_path / "hermes-group-notes.json").write_text("broken")
    assert notes.copy() == "group_notes_unknown"
    host.chat(GROUP)
    notes.write("Bob owes Ann money")
    assert (tmp_path / "hermes-group-notes.json").read_text() == "broken"
    (tmp_path / "hermes-group-notes.json").unlink()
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
