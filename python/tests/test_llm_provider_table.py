"""Made-up Hermes homes and the provider, address and key each one gives.

The rule: what Hermes itself uses for the same files, or no call. Known and
wanted difference: for z.ai without an address we take its Coding endpoint.
Keys are made up.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

from totalreclaw.agent import llm_client as L

CASES = json.loads((Path(__file__).parent / "fixtures" / "hermes-provider-cases.json").read_text())


@pytest.fixture(autouse=True)
def _no_installed_hermes(monkeypatch):
    """The same result with and without Hermes in this Python."""
    monkeypatch.setitem(sys.modules, "agent.auxiliary_client", None)


@pytest.mark.parametrize("case", CASES, ids=[f"case{i:02d}" for i in range(len(CASES))])
def test_provider_choice(case, tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    config, dotenv = case.get("config"), case.get("dotenv")
    if config is not None:
        (home / "config.yaml").write_text(json.dumps(config))
    if isinstance(dotenv, str):
        (home / ".env").write_text(dotenv, encoding="utf-8")
        dotenv = {}
    elif dotenv is not None:
        (home / ".env").write_text("".join(f"{k}={v}\n" for k, v in dotenv.items()))
    if case.get("auth") is not None:
        (home / "auth.json").write_text(json.dumps(case["auth"]))
    for name in list(os.environ):
        if name.endswith(("_API_KEY", "_BASE_URL", "_MODEL", "_TOKEN")) or name.startswith("HERMES_"):
            monkeypatch.delenv(name)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("HERMES_HOME", str(home))
    for name, value in {**(case.get("env") or {}), **(dotenv or {})}.items():
        monkeypatch.setenv(name, value)

    config = L.detect_llm_config()
    assert (config and [config.base_url, config.api_key]) == case["expect"]
