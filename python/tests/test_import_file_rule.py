"""Import tools do not read files from the TotalReclaw folder."""
from __future__ import annotations

import json
import os
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from totalreclaw.hermes import import_tools, tools
from totalreclaw.hermes.state import PluginState
from totalreclaw.import_engine import ImportEngine
from totalreclaw.imports.paths import import_path_refusal

REFUSED = "Import tools do not read files from the TotalReclaw folder."
NOT_A_FILE = "Import tools read normal files only."


@pytest.fixture
def home(tmp_path: Path, monkeypatch) -> Path:
    home = tmp_path / "home"
    (home / ".totalreclaw" / "sub").mkdir(parents=True)
    (tmp_path / "out").mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in (
        "TOTALRECLAW_STATE_DIR", "TOTALRECLAW_CREDENTIALS_PATH",
        "TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH",
    ):
        monkeypatch.delenv(name, raising=False)
    return home


@pytest.fixture
def engine_calls(monkeypatch) -> list:
    """Every path that reaches the engine, which is what opens files."""
    calls: list = []

    def estimate(self, **kwargs):
        calls.append(kwargs.get("file_path"))
        return {"total_chunks": 1, "total_facts": 0}

    async def process_batch(self, **kwargs):
        calls.append(kwargs.get("file_path"))
        raise ValueError("stop here")

    monkeypatch.setattr(ImportEngine, "estimate", estimate)
    monkeypatch.setattr(ImportEngine, "process_batch", process_batch)
    # Consent given, so that only the file rule stands between a call and the engine.
    monkeypatch.setattr(tools, "_disclosure_consent_ok", lambda *args: True)
    return calls


def _state() -> PluginState:
    state = PluginState()
    client = MagicMock()
    client.status = AsyncMock(return_value=MagicMock(tier="pro"))
    state._client = client
    return state


def _file(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("invented content")
    return path


def _link(make, target: Path, link: Path) -> str:
    try:
        make(target, link)
    except (OSError, NotImplementedError):
        pytest.skip("no links here")
    return str(link)


def _case(name: str, home: Path, monkeypatch) -> str:
    own = home / ".totalreclaw"
    out = home.parent / "out"
    stored = own / "credentials.json"
    if name == "in_the_folder":
        return str(_file(own / "a.json"))
    if name == "in_a_subfolder":
        return str(_file(own / "sub" / "a.json"))
    if name == "tilde":
        _file(stored)
        return "~/.totalreclaw/credentials.json"
    if name == "dot_dot":
        _file(stored)
        return str(own / "sub" / ".." / "credentials.json")
    if name == "symlink":
        return _link(os.symlink, _file(stored), out / "a.json")
    if name == "hard_link":
        return _link(os.link, _file(stored), out / "a.json")
    if name == "linked_folder":
        _file(own / "a.json")
        return _link(os.symlink, own, out / "folder") + "/a.json"
    if name == "state_folder":
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(out / "state"))
        return str(_file(out / "state" / "a.json"))
    if name.startswith("configured"):
        variable = (
            "TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH"
            if name == "configured_external"
            else "TOTALRECLAW_CREDENTIALS_PATH"
        )
        configured = _file(out / "keys.json")
        monkeypatch.setenv(variable, str(configured))
        if name == "configured_copy":
            return str(_file(out / "keys.json.bak"))
        if name == "configured_link":
            return _link(os.symlink, configured, out / "b.json")
        return str(configured)
    if name == "copy_hard_link":
        return _link(os.link, _file(own / "credentials.json.replaced-x"), out / "a.json")
    raise AssertionError(name)


CASES = [
    "in_the_folder", "in_a_subfolder", "tilde", "dot_dot", "symlink", "hard_link",
    "linked_folder", "state_folder", "configured", "configured_external",
    "configured_copy", "configured_link", "copy_hard_link",
]
TOOLS = ["import_from", "import_batch"]


async def _call(tool: str, **args) -> dict:
    args = {"source": "claude", **args}
    return json.loads(await getattr(import_tools, tool)(args, _state()))


@pytest.mark.parametrize("tool", TOOLS)
@pytest.mark.parametrize("case", CASES)
async def test_the_file_is_refused_before_it_is_opened(
    case, tool, home, engine_calls, monkeypatch
):
    path = _case(case, home, monkeypatch)
    for extra in ({}, {"dry_run": True}, {"content": "x"}):
        assert await _call(tool, file_path=path, **extra) == {"error": REFUSED}
    assert engine_calls == []


@pytest.mark.parametrize("tool", TOOLS)
@pytest.mark.parametrize("case", ["folder", "pipe", "device", "process", "not_text"])
async def test_only_a_normal_file_is_read(case, tool, home, engine_calls):
    out = home.parent / "out"
    if case == "folder":
        path = str(out)
    elif case == "pipe":
        if not hasattr(os, "mkfifo"):
            pytest.skip("no pipes here")
        os.mkfifo(out / "p")
        path = str(out / "p")
    elif case == "device":
        path = os.devnull
    elif case == "process":
        if not os.path.exists("/proc/self/environ"):
            pytest.skip("no /proc here")
        path = _link(os.symlink, Path("/proc/self/environ"), out / "a.json")
    else:
        path = 5
    assert await _call(tool, file_path=path) == {"error": NOT_A_FILE}
    assert engine_calls == []


@pytest.mark.parametrize("tool", TOOLS)
async def test_another_file_still_reaches_the_engine(tool, home, engine_calls):
    path = str(_file(home / "exports" / "credentials.json.export"))
    await _call(tool, file_path=path, dry_run=True)
    assert engine_calls == [path]


def _no_inodes(monkeypatch) -> None:
    """A file system that gives every file the inode 0."""
    real = os.stat

    def stat_without_inode(path, *args, **kwargs):
        found = list(real(path, *args, **kwargs))
        found[1] = 0
        return os.stat_result(found)

    monkeypatch.setattr(os, "stat", stat_without_inode)


@pytest.mark.parametrize("case", ["in_the_folder", "symlink", "configured", "configured_copy"])
def test_without_inodes_paths_are_compared(case, home, monkeypatch):
    path = _case(case, home, monkeypatch)
    other = str(_file(home / "exports" / "a.json"))
    _no_inodes(monkeypatch)
    assert import_path_refusal(path) == REFUSED
    assert import_path_refusal(other) is None


@pytest.mark.parametrize("tool", TOOLS)
@pytest.mark.parametrize("folder", ["export", "export [1] *"])
async def test_an_unpacked_chatgpt_export_folder_still_imports(
    tool, folder, home, engine_calls
):
    path = home.parent / "out" / folder
    _file(path / "conversations-000.json").write_text("[]")
    await _call(tool, source="chatgpt", file_path=str(path), dry_run=True)
    assert engine_calls == [str(path)]


def test_the_adapter_reads_only_the_folder_it_was_given(home):
    from totalreclaw.imports.adapters.chatgpt_adapter import ChatGPTAdapter

    out = home.parent / "out"
    _file(out / "a1" / "conversations.json").write_text("[]")
    (out / "a[1]").mkdir()
    documents, errors = ChatGPTAdapter()._read_export_documents(str(out / "a[1]"))
    assert documents == [] and errors


@pytest.mark.parametrize("tool", TOOLS)
@pytest.mark.parametrize("member", ["symlink", "hard_link", "pipe", "folder"])
@pytest.mark.parametrize("position", [0, 1])
@pytest.mark.parametrize("name", ["export", "export [1]"])
async def test_every_file_of_a_folder_passes_the_rule(
    tool, member, name, position, home, engine_calls
):
    folder = home.parent / "out" / name
    folder.mkdir()
    # One ordinary file next to the other one: each file is checked, not the first.
    _file(folder / f"conversations-00{1 - position}.json").write_text("[]")
    inside = folder / f"conversations-00{position}.json"
    stored = _file(home / ".totalreclaw" / "credentials.json")
    if member == "symlink":
        _link(os.symlink, stored, inside)
    elif member == "hard_link":
        _link(os.link, stored, inside)
    elif member == "pipe":
        if not hasattr(os, "mkfifo"):
            pytest.skip("no pipes here")
        os.mkfifo(inside)
    else:
        inside.mkdir()
    answer = await _call(tool, source="chatgpt", file_path=str(folder))
    assert answer in ({"error": REFUSED}, {"error": NOT_A_FILE})
    assert engine_calls == []


@pytest.mark.parametrize("tool", TOOLS)
async def test_a_totalreclaw_folder_is_not_an_export_folder(tool, home, engine_calls):
    path = str(home / ".totalreclaw")
    assert await _call(tool, source="chatgpt", file_path=path) == {"error": REFUSED}
    assert engine_calls == []


@pytest.mark.parametrize("url", ["file://{}", "FILE://{}"])
async def test_a_download_takes_web_addresses_only(url, home, engine_calls):
    path = _file(home / ".totalreclaw" / "a.json")
    answer = await _call(
        "import_from", url=url.format(path), url_confirmed=True, dry_run=True
    )
    assert "http" in answer["error"]
    assert engine_calls == []
