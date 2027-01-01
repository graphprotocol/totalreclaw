"""One table of cases for an explicit save, run against the Hermes tool and the tool of this service."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable, Iterator
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest
from starlette.testclient import TestClient
from totalreclaw import TotalReclaw, pii
from totalreclaw.bundle import parse_bundle_v1
from totalreclaw.hermes import tools as hermes

from tests.connect_page import PHRASE_A, bundle_of
from tests.fake_relay import FakeRelay, account_of
from tests.memory_support import Host
from totalreclaw_enclave.settings import STAGING_DATA_EDGE

TABLE = Path(__file__).parents[2] / "tests/parity/fixtures/remember-cases-v1.json"
CASES = json.loads(TABLE.read_text(encoding="utf-8"))["cases"]
UNKNOWN = "11111111-1111-4111-8111-111111111111"
every_case = pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])


def arguments(case: dict[str, Any], ids: list[str]) -> dict[str, Any]:
    call = dict(case["call"])
    if "replaces" in call:
        call["replaces"] = UNKNOWN if call["replaces"] == "unknown" else ids[call["replaces"]]
    return call


def outcome(answer: dict[str, Any]) -> str:
    for name in ("stored", "already_stored", "possible_duplicate"):
        if answer.get(name) is True:
            return name
    if answer.get("blocked") == "agent_self_directive" or "instruction of the assistant" in answer.get(
        "error", ""
    ):
        return "self_directive"
    if "confirm_token" in answer or "refused" in answer:
        return "asks"
    return "error" if "error" in answer else json.dumps(answer)


@every_case
def test_the_hosted_tool(case: dict[str, Any], server: TestClient, relay: FakeRelay) -> None:
    host, ids = Host(server, PHRASE_A), []
    for memory in case["before"]:
        memory_id = host.save(memory["text"], force=memory.get("force", False))["memory_id"]
        if "then" in memory:
            done = host.call(memory["then"], memory_id=memory_id)
            memory_id = done.get("memory_id", memory_id)
        ids.append(memory_id)
    answer = host.save(**arguments(case, ids))
    assert outcome(answer) == case["expect"], answer
    assert relay.active(account_of(PHRASE_A)) == case["active"]


@pytest.fixture
def questions(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[None]:
    """Hermes asks; the service in the same test process had turned that off."""
    monkeypatch.setattr(pii, "_refuse_questions", False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(hermes, "_read_hermes_llm_config", lambda: None)
    yield


@every_case
async def test_the_hermes_tool(
    case: dict[str, Any],
    relay: FakeRelay,
    questions: None,
    tmp_path: Path,
) -> None:
    client = TotalReclaw.from_bundle(
        parse_bundle_v1(json.dumps(bundle_of(PHRASE_A))),
        strict=True,
        server_url=relay.url,
        chain_id=100,
        data_edge_address=STAGING_DATA_EDGE,
        state_dir=tmp_path / "state",
    )
    state = MagicMock()
    state.get_client.return_value = client
    state.extraction_works.return_value = False

    async def call(tool: Callable[..., Awaitable[str]], **args: Any) -> dict[str, Any]:
        answer: dict[str, Any] = json.loads(await tool(args, state, session_id="s-1"))
        return answer

    ids: list[str] = []
    for memory in case["before"]:
        saved = await call(hermes.remember, text=memory["text"], force=memory.get("force", False))
        memory_id = saved["fact_id"]
        if "then" in memory:
            done = await call(getattr(hermes, memory["then"]), fact_id=memory_id)
            memory_id = done.get("new_fact_id") or memory_id
        ids.append(memory_id)
    answer = await call(hermes.remember, **arguments(case, ids))
    await client.close()
    assert outcome(answer) == case["expect"], answer
    assert relay.active(account_of(PHRASE_A)) == case["active"]
