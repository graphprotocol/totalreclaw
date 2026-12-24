"""The extraction uses only the model provider that the user chose.

Temporary HOME, made-up keys, no network.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys

import pytest

from totalreclaw.agent import llm_client as L

ZAI_CODING = "https://api.z.ai/api/coding/paas/v4"
ANTHROPIC = "https://api.anthropic.com/v1"
OPENAI = "https://api.openai.com/v1"
OPENROUTER = "https://openrouter.ai/api/v1"
LOCAL = "http://localhost:11434/v1"


@pytest.fixture(autouse=True)
def _no_installed_hermes(monkeypatch):
    """The same result with and without Hermes in this Python."""
    monkeypatch.setitem(sys.modules, "agent.auxiliary_client", None)


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    for name in list(os.environ):
        if name.startswith(("HERMES", "XDG")) or name.endswith(("_KEY", "_TOKEN", "_MODEL", "_BASE_URL")):
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    L.reset_extraction_fallback_state()
    return tmp_path


def hermes(home, monkeypatch, config=None, dotenv=None, auth=None, env=None, sub=".hermes"):
    """Write a Hermes home. ``.env`` is also loaded into the process, as Hermes does."""
    d = home / sub
    d.mkdir(parents=True, exist_ok=True)
    if config is not None:
        (d / "config.yaml").write_text(config if isinstance(config, str) else json.dumps(config))
    if dotenv is not None:
        (d / ".env").write_text("".join(f"{k}={v}\n" for k, v in dotenv.items()))
    if auth is not None:
        (d / "auth.json").write_text(json.dumps(auth))
    for k, v in {**(dotenv or {}), **(env or {})}.items():
        monkeypatch.setenv(k, v)
    return d


def cfg(provider=None, model="main-model", **extra):
    m = {"default": model, **extra}
    if provider:
        m["provider"] = provider
    return {"model": m}


def got():
    c = L.detect_llm_config()
    return None if c is None else (c.base_url, c.api_key, c.model)


def pool(active=None, **providers):
    auth = {"credential_pool": {p: [{"access_token": t}] for p, t in providers.items()}}
    if active:
        auth["active_provider"] = active
    return auth


A = {"ANTHROPIC_API_KEY": "k-anthropic"}
Z = {"ZAI_API_KEY": "k-zai"}
O = {"OPENAI_API_KEY": "k-openai"}
R = {"OPENROUTER_API_KEY": "k-openrouter"}


# -- one provider, one key: nothing changes ----------------------------------

@pytest.mark.parametrize(
    "provider,env,url,key",
    [
        ("anthropic", A, ANTHROPIC, "k-anthropic"),
        ("openai", O, OPENAI, "k-openai"),
        ("openai-api", O, OPENAI, "k-openai"),
        ("openrouter", R, OPENROUTER, "k-openrouter"),
        ("zai", Z, ZAI_CODING, "k-zai"),
        ("glm", {"GLM_API_KEY": "k-glm"}, ZAI_CODING, "k-glm"),
        ("groq", {"GROQ_API_KEY": "k-groq"}, "https://api.groq.com/openai/v1", "k-groq"),
        ("deepseek", {"DEEPSEEK_API_KEY": "k-ds"}, "https://api.deepseek.com/v1", "k-ds"),
        ("mistral", {"MISTRAL_API_KEY": "k-mi"}, "https://api.mistral.ai/v1", "k-mi"),
        ("gemini", {"GOOGLE_API_KEY": "k-go"}, "https://generativelanguage.googleapis.com/v1beta/openai", "k-go"),
        ("xai", {"XAI_API_KEY": "k-xai"}, "https://api.x.ai/v1", "k-xai"),
        ("together", {"TOGETHER_API_KEY": "k-to"}, "https://api.together.xyz/v1", "k-to"),
    ],
)
def test_normal_setup(home, monkeypatch, provider, env, url, key):
    hermes(home, monkeypatch, cfg(provider), env)
    assert got() == (url, key, "main-model")


def test_top_level_shape(home, monkeypatch):
    hermes(home, monkeypatch, "provider: zai\nmodel: glm-main\n", Z)
    assert got() == (ZAI_CODING, "k-zai", "glm-main")


def test_model_from_env_when_config_has_none(home, monkeypatch):
    hermes(home, monkeypatch, {"model": {"provider": "openai"}}, {**O, "OPENAI_MODEL": "gpt-x"})
    assert got() == (OPENAI, "k-openai", "gpt-x")


@pytest.mark.parametrize("provider", ["anthropic", "openai", "zai"])
def test_key_from_auth_json(home, monkeypatch, provider):
    hermes(home, monkeypatch, cfg(provider), auth=pool(**{provider: "k-pool", "openrouter": "k-other"}))
    assert got()[1] == "k-pool"


@pytest.mark.parametrize(
    "value,url",
    [
        ("https://api.anthropic.com", ANTHROPIC),
        ("https://api.anthropic.com/", ANTHROPIC),
        (ANTHROPIC, ANTHROPIC),
    ],
)
def test_anthropic_address_without_v1(home, monkeypatch, value, url):
    hermes(home, monkeypatch, cfg("anthropic", base_url=value), A)
    assert got()[0] == url


def test_native_gemini_address(home, monkeypatch):
    native = "https://generativelanguage.googleapis.com/v1beta"
    hermes(home, monkeypatch, cfg("gemini", base_url=native), {"GEMINI_API_KEY": "k-g"})
    assert got()[0] == native + "/openai"


# -- the reported cases ------------------------------------------------------

@pytest.mark.parametrize(
    "env",
    [
        {**A, "GLM_BASE_URL": ZAI_CODING},
        {**A, "OPENAI_BASE_URL": "https://other.example/v1"},
        {**A, **Z, "HERMES_MODEL": "main-model"},
        {**A, **Z, "LLM_MODEL": "main-model"},
    ],
    ids=["a", "b", "c-hermes-model", "c-llm-model"],
)
def test_other_providers_settings_are_ignored(home, monkeypatch, env):
    hermes(home, monkeypatch, cfg("anthropic"), env)
    assert got() == (ANTHROPIC, "k-anthropic", "main-model")


def test_d_second_key_for_another_tool(home, monkeypatch):
    hermes(home, monkeypatch, cfg("openrouter", "x/y"), {**R, "GROQ_API_KEY": "k-groq", "GROQ_MODEL": "g"})
    assert got() == (OPENROUTER, "k-openrouter", "x/y")


@pytest.mark.parametrize(
    "env",
    [{**Z, "HERMES_MODEL": "local-model"}, Z, {**O, "OPENAI_MODEL": "gpt-x"}],
    ids=["e-zai-model", "e-zai", "e-openai"],
)
def test_e_local_server_stays_local(home, monkeypatch, env):
    hermes(home, monkeypatch, cfg("custom", "local-model", base_url=LOCAL), env)
    assert got() == (LOCAL, "no-key-required", "local-model")


def test_f_own_address_of_the_provider(home, monkeypatch):
    hermes(home, monkeypatch, cfg("openai-api", base_url="http://localhost:8000/v1"), O)
    assert got() == ("http://localhost:8000/v1", "k-openai", "main-model")


def test_openai_with_an_address_hermes_does_not_use(home, monkeypatch):
    hermes(home, monkeypatch, cfg("openai", base_url="http://localhost:8000/v1"), O)
    assert got() is None
    assert "openai-api" in L.llm_unavailable_reason()


def test_g_hermes_home(home, monkeypatch):
    hermes(home, monkeypatch, cfg("zai"), Z)
    profile = hermes(home, monkeypatch, cfg("anthropic"), A, sub=".hermes/profiles/work")
    monkeypatch.setenv("HERMES_HOME", str(profile))
    assert got() == (ANTHROPIC, "k-anthropic", "main-model")


def test_g_active_profile(home, monkeypatch):
    hermes(home, monkeypatch, cfg("zai"), Z)
    hermes(home, monkeypatch, cfg("anthropic"), sub=".hermes/profiles/work",
           auth=pool(anthropic="k-profile"))
    (home / ".hermes" / "active_profile").write_text("work\n")
    assert got() == (ANTHROPIC, "k-profile", "main-model")


def test_profile_reads_the_shared_auth_json(home, monkeypatch):
    hermes(home, monkeypatch, auth=pool(anthropic="k-shared"))
    profile = hermes(home, monkeypatch, cfg("anthropic"), sub=".hermes/profiles/work")
    monkeypatch.setenv("HERMES_HOME", str(profile))
    assert got() == (ANTHROPIC, "k-shared", "main-model")


def test_h_active_provider(home, monkeypatch):
    hermes(home, monkeypatch, "x: 1\n", env={"HERMES_MODEL": "claude-main"},
           auth=pool("anthropic", zai="k-zai", anthropic="k-anthropic"))
    assert got() == (ANTHROPIC, "k-anthropic", "claude-main")


def test_no_provider_named_one_key(home, monkeypatch):
    hermes(home, monkeypatch, {"model": "main-model"}, A)
    assert got() == (ANTHROPIC, "k-anthropic", "main-model")


def test_no_provider_named_openrouter_first(home, monkeypatch):
    # Hermes itself picks OpenRouter first when the config names no provider.
    hermes(home, monkeypatch, {"model": "main-model"}, {**O, **R})
    assert got() == (OPENROUTER, "k-openrouter", "main-model")


def test_no_provider_named_local_address(home, monkeypatch):
    hermes(home, monkeypatch, {"model": {"default": "m", "base_url": LOCAL}}, A)
    assert got() == (LOCAL, "no-key-required", "m")


# -- custom endpoints --------------------------------------------------------

def test_custom_key_from_config(home, monkeypatch):
    hermes(home, monkeypatch, cfg("custom", base_url="https://llm.example/v1", api_key="${MY_KEY}"),
           {"MY_KEY": "k-mine", **O})
    assert got() == ("https://llm.example/v1", "k-mine", "main-model")


@pytest.mark.parametrize("name", ["custom:box", "box"])
def test_named_provider(home, monkeypatch, name):
    config = cfg(name)
    config["providers"] = {"box": {"base_url": "https://box.example/v1", "key_env": "BOX_KEY"}}
    hermes(home, monkeypatch, config, {"BOX_KEY": "k-box", **Z})
    assert got() == ("https://box.example/v1", "k-box", "main-model")


def test_custom_providers_list(home, monkeypatch):
    config = cfg("custom:Box")
    config["custom_providers"] = [{"name": "Box", "base_url": "https://box.example/anthropic", "api_key": "k-box"}]
    hermes(home, monkeypatch, config, Z)
    c = L.detect_llm_config()
    assert (c.base_url, c.api_key, c.api_format) == ("https://box.example/anthropic/v1", "k-box", "anthropic")


def test_custom_key_of_the_entry_at_that_address(home, monkeypatch):
    config = cfg("custom", base_url="https://box.example/v1/")
    config["custom_providers"] = [{"name": "Box", "base_url": "https://box.example/v1", "api_key": "k-box"}]
    hermes(home, monkeypatch, config, Z)
    assert got() == ("https://box.example/v1", "k-box", "main-model")


def test_own_address_entry_for_a_built_in_provider(home, monkeypatch):
    config = cfg("anthropic")
    config["providers"] = {"anthropic": {"base_url": "https://proxy.example"}}
    hermes(home, monkeypatch, config, A)
    assert got() is None  # Hermes sends no key there
    assert "providers.anthropic.api_key" in L.llm_unavailable_reason()


def test_leftover_config_key_is_not_sent_to_a_built_in_provider(home, monkeypatch):
    hermes(home, monkeypatch, cfg("anthropic", api_key="k-leftover"), A)
    assert got() == (ANTHROPIC, "k-anthropic", "main-model")


# -- cannot be resolved: no extraction, and say why --------------------------

@pytest.mark.parametrize(
    "config,env,word",
    [
        (cfg("anthropic"), Z, "ANTHROPIC_API_KEY"),
        (cfg("custom"), {}, "model.base_url"),
        (cfg("openai-codex"), O, "openai-codex"),
        ({"model": {"provider": "openai"}}, {**O}, "model.default"),
        ({"model": "m"}, {**A, **Z}, "model.provider"),
        ("model: [unclosed\n", Z, "config.yaml"),
    ],
    ids=["no-key", "no-address", "unsupported", "no-model", "two-keys", "unreadable"],
)
def test_no_extraction_with_reason(home, monkeypatch, config, env, word):
    hermes(home, monkeypatch, config, env)
    assert got() is None
    status = L.describe_extraction_model(L.detect_llm_config())
    assert status["source"] == "unavailable"
    assert word in status["reason"]
    assert not any(v in status["reason"] for v in env.values())


def test_status_tool_says_why(home, monkeypatch):
    from totalreclaw.hermes import tools

    hermes(home, monkeypatch, cfg("anthropic"), Z)
    assert "ANTHROPIC_API_KEY" in tools._extraction_model_info()["reason"]


def test_cli_says_why(home, monkeypatch, capsys):
    from totalreclaw import cli

    hermes(home, monkeypatch, cfg("anthropic"), Z)
    assert cli.run_extraction_model(None) == 0
    out = capsys.readouterr().out
    assert "ANTHROPIC_API_KEY" in json.loads(out)["reason"]
    assert "k-zai" not in out


def test_model_setting_changes_only_the_model(home, monkeypatch):
    hermes(home, monkeypatch, cfg("anthropic"), A, env={"TOTALRECLAW_EXTRACTION_MODEL": "my-pick"})
    c = L.derive_extraction_config(L.detect_llm_config())
    assert (c.base_url, c.api_key, c.model) == (ANTHROPIC, "k-anthropic", "my-pick")


# -- library use, no Hermes --------------------------------------------------

def test_no_hermes_config_uses_the_environment(monkeypatch):
    for k, v in {**Z, **A, "LLM_MODEL": "m"}.items():
        monkeypatch.setenv(k, v)
    assert got() == (ZAI_CODING, "k-zai", "m")


def test_no_hermes_config_and_nothing_set():
    assert got() is None
    assert L.describe_extraction_model(None)["reason"]


# -- review follow-ups ---------------------------------------------------------

G = {"GROQ_API_KEY": "k-groq"}


def test_a_speech_key_does_not_decide(home, monkeypatch):
    hermes(home, monkeypatch, cfg(None), dotenv=G, auth=pool("anthropic", anthropic="k-login"))
    assert got() == (ANTHROPIC, "k-login", "main-model")


@pytest.mark.parametrize(
    "env", [G, {"MISTRAL_API_KEY": "k"}, {**O, "KIMI_API_KEY": "k"}, {**A, "MINIMAX_API_KEY": "k"}]
)
def test_no_guess_from_a_key_hermes_would_not_pick(home, monkeypatch, env):
    hermes(home, monkeypatch, cfg(None), dotenv=env)
    assert got() is None


def test_active_provider_with_two_keys(home, monkeypatch):
    hermes(home, monkeypatch, cfg(None), dotenv={**O, **A}, auth={"active_provider": "anthropic"})
    assert got() == (ANTHROPIC, "k-anthropic", "main-model")


@pytest.mark.parametrize("name", ["claude-oauth", "claude-code"])
def test_a_sign_in_name_is_not_the_api_key_provider(home, monkeypatch, name):
    hermes(home, monkeypatch, cfg(name), dotenv=A)
    assert got() is None


def test_custom_key_variable(home, monkeypatch):
    hermes(home, monkeypatch, cfg("custom"), dotenv={
        "CUSTOM_BASE_URL": "https://box.example/v1", "CUSTOM_API_KEY": "k-box", **O})
    assert got() == ("https://box.example/v1", "k-box", "main-model")


@pytest.mark.parametrize(
    "config",
    [
        cfg("openai", base_url="${COMPANY_PROXY}"),
        cfg("custom", base_url="https://${COMPANY_HOST}/v1"),
        {**cfg("box"), "providers": {"box": {"base_url": "${COMPANY_PROXY}"}}},
    ],
)
def test_an_address_variable_that_is_not_set(home, monkeypatch, config):
    hermes(home, monkeypatch, config, dotenv=O)
    assert got() is None
    assert "COMPANY_" in L.llm_unavailable_reason()


def test_a_malformed_address_is_a_reason_not_an_error(home, monkeypatch):
    hermes(home, monkeypatch, cfg("custom", base_url="http://[broken"), dotenv=O)
    assert got() is None
    assert L.llm_unavailable_reason()


def test_set_model_reply_says_why_extraction_is_off(home, monkeypatch):
    from totalreclaw.hermes import tools

    hermes(home, monkeypatch, cfg("openai"))
    reply = asyncio.run(tools.set_extraction_model({"model": "small-one"}, None))
    assert "OPENAI_API_KEY" in json.loads(reply)["message"]


def test_ollama_has_its_default_address(home, monkeypatch):
    hermes(home, monkeypatch, cfg("ollama"))
    assert got() == ("http://127.0.0.1:11434/v1", "no-key-required", "main-model")


@pytest.mark.parametrize("url", ["https://box.example/v1", "http://192.168.1.5:8000/v1", "http://localhost.example/v1"])
def test_no_key_is_only_for_this_machine(home, monkeypatch, url):
    hermes(home, monkeypatch, cfg("custom", base_url=url), O)
    assert got() is None
    assert "CUSTOM_API_KEY" in L.llm_unavailable_reason()


def test_a_custom_address_is_never_swapped(home, monkeypatch):
    hermes(home, monkeypatch, cfg("custom", base_url=ZAI_CODING, api_key="k"))
    assert L.detect_llm_config().endpoint_pinned


def test_several_sign_ins_and_none_marked(home, monkeypatch):
    two = {"credential_pool": {"openai": [{"access_token": "one"}, {"access_token": "two"}]}}
    hermes(home, monkeypatch, cfg("openai"), auth=two)
    assert got() is None
    assert "several sign-ins" in L.llm_unavailable_reason()


def test_a_key_in_the_address_is_not_shown(home, monkeypatch):
    hermes(home, monkeypatch, cfg("custom", base_url="http://u:secret@localhost:1/v1?key=secret"))
    info = L.describe_extraction_model(L.detect_llm_config())
    assert "secret" not in json.dumps(info)


def test_bare_env_file_outside_hermes_is_not_a_hermes_config(home, monkeypatch):
    monkeypatch.delitem(sys.modules, "hermes_constants", raising=False)
    (home / ".hermes").mkdir()
    (home / ".hermes" / ".env").write_text("X=1\n")
    monkeypatch.setenv("OPENAI_API_KEY", "k-openai")
    monkeypatch.setenv("OPENAI_MODEL", "m")
    assert got() == (OPENAI, "k-openai", "m")
