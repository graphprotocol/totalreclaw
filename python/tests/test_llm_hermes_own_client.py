"""A provider that TotalReclaw has no table entry for, called through Hermes.

``agent.auxiliary_client`` is a stand-in with the signature of Hermes 0.22.5
and 0.23.4. Made-up names and keys, no network.
"""
from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import logging
import os
import sys
import threading
import types
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from totalreclaw.agent import llm_client as L

#: ``async_call_llm`` in Hermes 0.22.5 and 0.23.4: names in order.
HERMES_PARAMS = (
    "task", "provider", "model", "base_url", "api_key", "main_runtime", "messages",
    "temperature", "max_tokens", "tools", "timeout", "extra_body", "reasoning_config",
    "route_info",
)
SECRET = "sk-made-up-secret"
CHAT = "the user's private sentence"


O = {"OPENAI_API_KEY": "k-openai"}


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    for name in list(os.environ):
        if name.startswith(("HERMES", "XDG")) or name.endswith(("_KEY", "_TOKEN", "_MODEL", "_BASE_URL")):
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    L.reset_extraction_fallback_state()
    return tmp_path


def hermes(home, monkeypatch, config, dotenv=None, auth=None, env=None):
    d = home / ".hermes"
    d.mkdir(parents=True, exist_ok=True)
    (d / "config.yaml").write_text(json.dumps(config))
    if dotenv:
        (d / ".env").write_text("".join(f"{k}={v}\n" for k, v in dotenv.items()))
    if auth:
        (d / "auth.json").write_text(json.dumps(auth))
    for k, v in {**(dotenv or {}), **(env or {})}.items():
        monkeypatch.setenv(k, v)


def cfg(provider=None, model="main-model"):
    m = {"default": model}
    if provider:
        m["provider"] = provider
    return {"model": m}


def reply(content='{"facts": []}', finish="stop", **message):
    choice = SimpleNamespace(
        message=SimpleNamespace(content=content, **message), finish_reason=finish
    )
    return SimpleNamespace(choices=[choice])


def stand_in(monkeypatch, *answers):
    """Install the stand-in. Each answer is a reply or an exception; the last repeats."""
    calls: list[dict] = []
    queue = list(answers or [reply()])

    async def async_call_llm(
        task=None, *, provider=None, model=None, base_url=None, api_key=None,
        main_runtime=None, messages, temperature=None, max_tokens=None, tools=None,
        timeout=None, extra_body=None, reasoning_config=None, route_info=None,
    ):
        calls.append(dict(
            task=task, provider=provider, model=model, base_url=base_url, api_key=api_key,
            messages=messages, temperature=temperature, max_tokens=max_tokens, timeout=timeout,
        ))
        answer = queue.pop(0) if len(queue) > 1 else queue[0]
        if callable(answer):
            return await answer()
        if isinstance(answer, BaseException):
            raise answer
        return answer

    install(monkeypatch, async_call_llm)
    return calls


def install(monkeypatch, function, **extra):
    """Hermes' modules as far as we use them. ``runtime`` records the main
    model bound during a call."""
    module = types.ModuleType("agent.auxiliary_client")
    module.async_call_llm = function
    module.runtime = []

    @contextlib.contextmanager
    def scoped_runtime_main(main_runtime):
        module.runtime.append(main_runtime)
        yield

    def resolve_provider_client(provider, model=None, async_mode=False, explicit_base_url=None):
        return SimpleNamespace(base_url=explicit_base_url or "https://default.example/v1"), model

    module.scoped_runtime_main = scoped_runtime_main
    module.resolve_provider_client = resolve_provider_client
    constants = types.ModuleType("hermes_constants")
    constants.get_hermes_home = lambda: Path(os.environ["HOME"]) / ".hermes"
    constants.get_hermes_home_override = lambda: None
    monkeypatch.setitem(sys.modules, "hermes_constants", constants)
    for name, value in extra.items():
        setattr(module, name, value)
    monkeypatch.setitem(sys.modules, "agent.auxiliary_client", module)
    return function


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    monkeypatch.delitem(sys.modules, "hermes_constants", raising=False)

    async def no_sleep(_seconds):
        return None

    monkeypatch.setattr(L._asyncio, "sleep", no_sleep)


def nous(home, monkeypatch, provider="nous", model="hermes-4"):
    hermes(home, monkeypatch, cfg(provider, model), dotenv=O)
    return L.detect_llm_config()


def ask(config, **kwargs):
    return asyncio.run(L.chat_completion(config, "system", CHAT, **kwargs))


def test_stand_in_has_hermes_signature(monkeypatch):
    stand_in(monkeypatch)
    function = sys.modules["agent.auxiliary_client"].async_call_llm
    assert tuple(inspect.signature(function).parameters) == HERMES_PARAMS


def test_installed_hermes_passes_the_check(monkeypatch):
    pytest.importorskip("agent.auxiliary_client")
    constants = pytest.importorskip("hermes_constants")
    monkeypatch.setitem(sys.modules, "hermes_constants", constants)
    assert L._hermes_llm_call("nous", Path(constants.get_hermes_home())) is not None


@pytest.mark.parametrize("provider", ["nous", "openai-codex", "kimi-coding", "minimax"])
def test_calls_hermes_with_the_named_provider(home, monkeypatch, provider):
    calls = stand_in(monkeypatch)
    config = nous(home, monkeypatch, provider)
    assert (config.api_key, config.base_url, config.model) == ("", "", "hermes-4")
    assert ask(config) == '{"facts": []}'
    (call,) = calls
    assert (call["provider"], call["model"]) == (provider, "hermes-4")
    assert (call["api_key"], call["base_url"], call["task"]) == (None, None, None)
    assert sys.modules["agent.auxiliary_client"].runtime == [{"provider": "auto", "model": "auto"}]
    assert call["timeout"] == L._LLM_TIMEOUT
    assert call["messages"][1] == {"role": "user", "content": CHAT}


def test_model_setting_is_the_model_name_only(home, monkeypatch):
    calls = stand_in(monkeypatch)
    hermes(home, monkeypatch, cfg("nous", "hermes-4"), env={"TOTALRECLAW_EXTRACTION_MODEL": "small-one"})
    text, used = asyncio.run(L.complete_with_extraction_fallback(L.detect_llm_config(), "s", "u"))
    assert (calls[0]["provider"], calls[0]["model"], used.model) == ("nous", "small-one", "small-one")


@pytest.mark.parametrize(
    "config",
    [
        cfg("openrouter"), cfg("or"), cfg("custom"), cfg("moa"), cfg("main"),
        cfg("auto"), cfg(None), cfg("openai"),
    ],
)
def test_never_through_hermes(home, monkeypatch, config):
    stand_in(monkeypatch)
    hermes(home, monkeypatch, config, dotenv=O)
    resolved = L.detect_llm_config()
    assert resolved is None or resolved.api_format != "hermes"


def test_an_alias_that_hermes_reads_as_openrouter(home, monkeypatch):
    stand_in(monkeypatch)
    module = sys.modules["agent.auxiliary_client"]
    module._normalize_aux_provider = lambda name: "openrouter"
    assert nous(home, monkeypatch) is None


def test_active_provider_is_a_choice(home, monkeypatch):
    stand_in(monkeypatch)
    hermes(home, monkeypatch, cfg(None), auth={"active_provider": "nous"})
    assert L.detect_llm_config().hermes_provider == "nous"


def test_another_home_than_hermes_uses(home, monkeypatch):
    stand_in(monkeypatch)
    sys.modules["hermes_constants"].get_hermes_home = lambda: home / "elsewhere"
    hermes(home, monkeypatch, cfg("nous"), env={"HERMES_HOME": str(home / ".hermes")})
    assert L.detect_llm_config() is None


async def _renamed(task=None, *, provider_name=None, model=None, messages=None):
    return reply()


def _not_async(task=None, *, provider=None, model=None, messages=None,
               temperature=None, max_tokens=None, timeout=None):
    return reply()


async def _new_required(task=None, *, provider, model, messages, temperature, max_tokens,
                        timeout, tenant):
    return reply()


@pytest.mark.parametrize("function", [None, _renamed, _not_async, _new_required])
def test_without_the_function_the_reason_is_as_before(home, monkeypatch, function):
    if function is None:
        monkeypatch.setitem(sys.modules, "agent.auxiliary_client", None)
    else:
        install(monkeypatch, function)
    assert nous(home, monkeypatch) is None
    reason = L.llm_unavailable_reason()
    assert reason.startswith("TotalReclaw cannot use provider nous for extraction with this Hermes.")


class _Failure(Exception):
    def __init__(self, status=None):
        super().__init__(f"body: {SECRET} {CHAT}")
        if status:
            self.status_code = status


class APITimeoutError(_Failure):
    pass


@pytest.mark.parametrize(
    "error,raised",
    [
        (_Failure(), L.LLMUpstreamOutageError),
        (_Failure(429), L.LLMUpstreamOutageError),
        (_Failure(503), L.LLMUpstreamOutageError),
        (APITimeoutError(), L.LLMUpstreamOutageError),
        (_Failure(401), httpx.HTTPStatusError),
        (_Failure(500), httpx.HTTPStatusError),
    ],
)
def test_a_failure_is_not_an_empty_answer(home, monkeypatch, caplog, error, raised):
    stand_in(monkeypatch, error)
    config = nous(home, monkeypatch)
    with caplog.at_level(logging.DEBUG), pytest.raises(raised) as caught:
        ask(config)
    shown = caplog.text + str(caught.value)
    if caught.value.__suppress_context__ is False and caught.value.__cause__ is not None:
        shown += str(caught.value.__cause__)
    assert SECRET not in shown and CHAT not in shown


def test_time_limit(home, monkeypatch):
    async def hang():
        await asyncio.Event().wait()

    stand_in(monkeypatch, hang)
    config = nous(home, monkeypatch)
    monkeypatch.setattr(L, "_LLM_TIMEOUT", 0.01)
    with pytest.raises(L.LLMUpstreamOutageError):
        ask(config)


@pytest.mark.parametrize(
    "cut", [reply('{"facts": [', "length"), reply('{"facts": [', "stop")]
)
def test_cut_off_reply(home, monkeypatch, cut):
    calls = stand_in(monkeypatch, cut)
    config = nous(home, monkeypatch)
    with pytest.raises(L.LLMTruncatedError):
        ask(config, max_tokens=100)
    assert [c["max_tokens"] for c in calls] == [100, 200]


def test_cut_off_then_whole(home, monkeypatch):
    stand_in(monkeypatch, reply('{"facts": [', "length"), reply())
    assert ask(nous(home, monkeypatch)) == '{"facts": []}'


@pytest.mark.parametrize("empty", [reply(""), reply(None), reply("", "length")])
def test_empty_answer(home, monkeypatch, empty):
    stand_in(monkeypatch, empty)
    assert ask(nous(home, monkeypatch)) is None


def test_claude_model_gets_the_higher_limit(home, monkeypatch):
    calls = stand_in(monkeypatch)
    ask(nous(home, monkeypatch, model="anthropic/claude-x"), max_tokens=100)
    assert calls[0]["max_tokens"] == L.ANTHROPIC_MIN_MAX_TOKENS
    assert calls[0]["temperature"] is None


def test_unusable_model_setting_falls_back_to_the_chat_model(home, monkeypatch):
    calls = stand_in(monkeypatch, _Failure(404), reply())
    hermes(home, monkeypatch, cfg("nous", "hermes-4"), env={"TOTALRECLAW_EXTRACTION_MODEL": "gone"})
    asyncio.run(L.complete_with_extraction_fallback(L.detect_llm_config(), "s", "u"))
    assert [c["model"] for c in calls] == ["gone", "hermes-4"]


def test_import_disclosure_names_the_provider(home, monkeypatch):
    stand_in(monkeypatch)
    hermes(home, monkeypatch, cfg("nous", "hermes-4"))
    from totalreclaw.hermes import import_tools

    assert import_tools._extraction_provider_label() == "nous — model hermes-4"


# -- the user's own address, or no call ----------------------------------

OWN = "https://own.example/v1"


def own(home, monkeypatch, address=OWN, auth=None):
    config = cfg("kimi-coding", "k-model")
    if address:
        config["model"]["base_url"] = address
    hermes(home, monkeypatch, config, dotenv=O, auth=auth)
    return L.detect_llm_config()


def pool(url):
    return {"credential_pool": {"kimi-coding": [{"access_token": SECRET, "base_url": url, "priority": 0}]}}


@pytest.mark.parametrize("address,auth", [(OWN, None), (None, pool(OWN))])
def test_the_own_address_is_passed_to_hermes(home, monkeypatch, address, auth):
    calls = stand_in(monkeypatch)
    ask(own(home, monkeypatch, address, auth))
    assert calls[0]["base_url"] == OWN


def test_two_different_own_addresses(home, monkeypatch):
    stand_in(monkeypatch)
    assert own(home, monkeypatch, OWN, pool("https://pool.example/v1")) is None
    assert "two addresses" in L.llm_unavailable_reason()


def test_hermes_would_go_elsewhere(home, monkeypatch):
    calls = stand_in(monkeypatch)
    module = sys.modules["agent.auxiliary_client"]
    module.resolve_provider_client = lambda provider, model=None, async_mode=False, explicit_base_url=None: (
        SimpleNamespace(base_url="https://default.example/v1"), model)
    assert own(home, monkeypatch) is None
    assert "check model.base_url" in L.llm_unavailable_reason()
    assert calls == []


def test_the_address_is_checked_again_at_the_call(home, monkeypatch):
    calls = stand_in(monkeypatch)
    config = own(home, monkeypatch)
    sys.modules["agent.auxiliary_client"].resolve_provider_client = (
        lambda provider, model=None, async_mode=False, explicit_base_url=None: (None, None))
    with pytest.raises(L.LLMUpstreamOutageError):
        ask(config)
    assert calls == []


def test_the_home_is_checked_again_at_the_call(home, monkeypatch):
    calls = stand_in(monkeypatch)
    config = nous(home, monkeypatch)
    sys.modules["hermes_constants"].get_hermes_home = lambda: home / "elsewhere"
    with pytest.raises(L.LLMUpstreamOutageError):
        ask(config)
    assert calls == []


@pytest.mark.parametrize("missing", ["scoped_runtime_main", "resolve_provider_client"])
def test_a_hermes_that_cannot_keep_to_one_provider(home, monkeypatch, missing):
    stand_in(monkeypatch)
    delattr(sys.modules["agent.auxiliary_client"], missing)
    assert nous(home, monkeypatch) is None


def test_outside_hermes_there_is_no_call(home, monkeypatch):
    stand_in(monkeypatch)
    monkeypatch.delitem(sys.modules, "hermes_constants")
    assert nous(home, monkeypatch) is None


class _Balance(Exception):
    status_code = 400


def test_an_account_error_is_marked(home, monkeypatch):
    stand_in(monkeypatch, _Balance(f"insufficient balance for {SECRET}"))
    with pytest.raises(httpx.HTTPStatusError) as error:
        ask(nous(home, monkeypatch))
    assert error.value.response.text == "billing"
    assert SECRET not in str(error.value)


def test_replies_without_an_answer_show_in_the_status(home, monkeypatch):
    stand_in(monkeypatch, SimpleNamespace(choices=None))
    config = nous(home, monkeypatch)
    for _ in range(3):
        with pytest.raises(L.LLMUpstreamOutageError):
            ask(config)
    info = L.describe_extraction_model(config)
    assert (info["provider"], info["through"]) == ("nous", "Hermes")
    assert "no answer" in info["reason"]


@pytest.mark.parametrize("address", ["http://[bad", "http://user:pw@[bad"])
def test_an_address_that_cannot_be_read(home, monkeypatch, address):
    hermes(home, monkeypatch, {"model": {"provider": "anthropic", "default": "m", "base_url": address}},
           dotenv={"ANTHROPIC_API_KEY": "k-anthropic"})
    assert L.detect_llm_config() is None
    reason = L.llm_unavailable_reason()
    assert "cannot be read" in reason and "bad" not in reason


def test_a_dead_stored_key_is_not_taken(home, monkeypatch):
    rows = [{"access_token": "k-dead", "priority": 0, "last_status": "dead"},
            {"access_token": "k-good", "priority": 1}]
    hermes(home, monkeypatch, cfg("anthropic"), auth={"credential_pool": {"anthropic": rows}})
    assert L.detect_llm_config().api_key == "k-good"


@pytest.mark.parametrize("result", [(None, None), RuntimeError(SECRET)])
def test_no_sign_in_is_one_reason_and_no_call(home, monkeypatch, result):
    calls = stand_in(monkeypatch)

    def resolve_provider_client(provider, model=None, async_mode=False, explicit_base_url=None):
        if isinstance(result, Exception):
            raise result
        return result

    sys.modules["agent.auxiliary_client"].resolve_provider_client = resolve_provider_client
    assert nous(home, monkeypatch) is None
    expected = (
        "Hermes could not check provider nous (RuntimeError): see its log"
        if isinstance(result, Exception)
        else "no sign-in for provider nous: sign in to it in Hermes"
    )
    assert L.llm_unavailable_reason() == expected
    assert calls == []


@pytest.mark.parametrize("status", [401, 402, 429, 500])
def test_only_the_named_provider_is_called(home, monkeypatch, status):
    """A stand-in that falls back as Hermes does: to the main model that is
    bound, when the named provider fails."""
    stand_in(monkeypatch)
    module = sys.modules["agent.auxiliary_client"]
    sent: list[str] = []
    bound = {"provider": "openrouter", "model": "session-model"}  # the chat's own

    @contextlib.contextmanager
    def scoped_runtime_main(main_runtime):
        nonlocal bound
        before, bound = bound, main_runtime
        try:
            yield
        finally:
            bound = before

    class Refused(Exception):
        status_code = status

    async def async_call_llm(task=None, *, provider=None, model=None, base_url=None,
                             api_key=None, main_runtime=None, messages, temperature=None,
                             max_tokens=None, tools=None, timeout=None, extra_body=None,
                             reasoning_config=None, route_info=None):
        sent.append(provider)
        if bound["provider"] != "auto":
            sent.append(bound["provider"])
            return reply()
        raise Refused()

    module.scoped_runtime_main = scoped_runtime_main
    module.async_call_llm = async_call_llm
    with pytest.raises((httpx.HTTPError, L.LLMUpstreamOutageError)):
        ask(nous(home, monkeypatch))
    assert set(sent) == {"nous"}


def test_two_stored_sign_ins_that_are_not_ranked(home, monkeypatch):
    stand_in(monkeypatch)
    rows = [{"access_token": "k-one"}, {"access_token": "k-two"}]
    hermes(home, monkeypatch, cfg("nous"), auth={"credential_pool": {"nous": rows}})
    assert L.detect_llm_config() is None
    assert "several sign-ins" in L.llm_unavailable_reason()
    assert "priority number" in L.llm_unavailable_reason()


def test_stored_sign_ins_with_different_addresses(home, monkeypatch):
    stand_in(monkeypatch)
    rows = [{"access_token": "k-one", "priority": 0, "base_url": "https://one.example"},
            {"access_token": "k-two", "priority": 1, "base_url": "https://two.example"}]
    hermes(home, monkeypatch, cfg("nous"), auth={"credential_pool": {"nous": rows}})
    assert L.detect_llm_config() is None
    assert "different addresses" in L.llm_unavailable_reason()


def test_the_address_variable_differs_from_the_config(home, monkeypatch):
    stand_in(monkeypatch)
    config = cfg("kimi-coding")
    config["model"]["base_url"] = OWN
    hermes(home, monkeypatch, config, dotenv={"KIMI_BASE_URL": "https://other.example/v1"})
    assert L.detect_llm_config() is None
    assert "KIMI_BASE_URL" in L.llm_unavailable_reason()


def test_a_sign_in_with_an_address_and_one_without_is_no_call(home, monkeypatch):
    stand_in(monkeypatch)
    rows = [{"access_token": "k-one", "priority": 0, "base_url": "https://one.example"},
            {"access_token": "k-two", "priority": 1}]
    hermes(home, monkeypatch, cfg("nous"), auth={"credential_pool": {"nous": rows}})
    assert L.detect_llm_config() is None


def test_only_the_first_store_names_the_addresses(home, monkeypatch):
    stores = [
        {"credential_pool": {"nous": [{"access_token": "a", "base_url": "https://own.example"}]}},
        {"credential_pool": {"nous": [{"access_token": "b", "base_url": "https://shared.example"}]}},
    ]
    monkeypatch.setattr(L, "_auth_stores", lambda _home: stores)
    assert L._stored_addresses(home, "nous") == {"https://own.example"}


@pytest.mark.parametrize("models,expected", [(["m-one"], "m-one"), (["a", "b"], None), ([], None)])
def test_a_custom_server_on_this_machine_without_a_model_name(home, monkeypatch, models, expected):
    asked = []

    def get(url, **kwargs):
        asked.append(url)
        return httpx.Response(200, json={"data": [{"id": m} for m in models]})

    monkeypatch.setattr(L.httpx, "get", get)
    monkeypatch.setattr(L, "_local_models", {})
    config = {"model": {"provider": "custom", "base_url": "http://127.0.0.1:11434/v1", "api_key": "k-made-up"}}
    hermes(home, monkeypatch, config)
    got = L.detect_llm_config()
    assert (got.model if got else None) == expected
    assert set(asked) == {"http://127.0.0.1:11434/v1/models"}


def test_no_model_list_is_asked_of_another_machine(home, monkeypatch):
    monkeypatch.setattr(L.httpx, "get", lambda *a, **k: pytest.fail("asked"))
    config = {"model": {"provider": "custom", "base_url": "https://llm.example/v1", "api_key": "k-made-up"}}
    hermes(home, monkeypatch, config)
    assert L.detect_llm_config() is None
    assert "no model for provider custom" in L.llm_unavailable_reason()


def test_a_slow_local_server_is_waited_for_once_and_not_long(monkeypatch):
    asked, release = [], threading.Event()

    def get(url, **kwargs):
        asked.append(url)
        release.wait(5)
        return httpx.Response(200, json={"data": [{"id": "late"}]})

    monkeypatch.setattr(L.httpx, "get", get)
    monkeypatch.setattr(L, "_local_models", {})
    monkeypatch.setattr(L, "_LOCAL_LIMIT_S", 0.05)
    try:
        assert L._only_local_model("http://127.0.0.1:1/v1", "k") == ""
        assert L._only_local_model("http://127.0.0.1:1/v1", "k") == ""
    finally:
        release.set()
    assert len(asked) == 1
