"""The chat gate in the Hermes plugin: memory works in direct chats, groups
need to be allowed by the owner. Every tool, hook and provider method."""
from __future__ import annotations

import asyncio
import contextvars
import json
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
    (DIRECT, [DIRECT], True),
    (GROUP, [GROUP], False),
    (GROUP, [DIRECT], False),
    (DIRECT, [GROUP], False),
    (DIRECT, [DIRECT, GROUP], False),
    ({"platform": "slack", "chat_id": "D1"}, [{"platform": "slack", "chat_id": "G1"}], False),
    ({"platform": "discord", "chat_id": "7"}, [], True),
    ({"platform": "discord", "chat_id": "8"}, [], False),
    ({"platform": "discord", "chat_id": "9"}, [], False),  # the host does not know it
    ({"platform": "api_server", "chat_id": "desk"}, [], True),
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
    host.cron(GROUP, [GROUP])  # the switch does not allow a group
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


def test_the_answer_is_the_same_for_every_request_and_names_no_memory():
    assert json.loads(chat_gate.refusal())["user_note"] in chat_gate.TURN_CONTEXT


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
    monkeypatch.setattr(state, "add_message", lambda *a: pytest.fail("buffered"))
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


def test_a_new_conversation_does_not_inherit_the_group(state):
    state.activate_conversation("g")
    state._chat_group = GID
    state.add_message("user", "x")
    state.activate_conversation("d")
    assert state._chat_group is None
    state.activate_conversation("g")
    assert state._chat_group == GID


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
    assert out == {"context": chat_gate.TURN_CONTEXT}
    for _ in range(6):
        hooks.post_llm_call(state, user_message="u", assistant_response="a", session_id="g")
    hooks.on_session_finalize(state, session_id="g")
    assert work == [] and state._client.mock_calls == [] and state.session_id == before


def test_no_setup_hint_in_a_group(host, monkeypatch):
    state = PluginState()
    state._client = None
    host.chat(GROUP)
    assert hooks.pre_llm_call(state, user_message="hi", is_first_turn=True) == {"context": chat_gate.TURN_CONTEXT}
    provider = mp.TotalReclawMemoryProvider(state)
    provider._chat = GROUP
    assert provider.system_prompt_block() == ""


def test_hooks_work_in_a_direct_chat(host, state, work):
    state._provider_active = False
    host.chat(DIRECT)
    out = hooks.pre_llm_call(state, user_message="hi", is_first_turn=True)
    assert "a memory" in out["context"] and chat_gate.TURN_CONTEXT not in out["context"]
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
    assert state._chat_group is None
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
