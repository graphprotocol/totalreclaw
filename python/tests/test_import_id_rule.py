"""Import tools accept only a plain import id. Import state is private."""
from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

import totalreclaw.import_state as ist
from totalreclaw.hermes import import_tools
from totalreclaw.hermes.state import PluginState
from totalreclaw.import_state import ImportState

MESSAGE = "Invalid import id. Import tools accept only a plain import id."


@pytest.fixture
def state_dir(tmp_path, monkeypatch) -> Path:
    directory = tmp_path / "data" / "import-state"
    directory.mkdir(parents=True)
    monkeypatch.setattr(ist, "IMPORT_STATE_DIR", directory)
    return directory


def _files(root: Path) -> dict:
    return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def _not_plain(tmp_path: Path) -> list:
    return [
        "../x", "../../x", str(tmp_path / "x"), "a/b", "a\\b", "..", "a.b", "a b",
        "x\n", "x\x00", 5,
    ]


def _record(import_id: str, **changes) -> ImportState:
    values = dict(
        import_id=import_id, source="gemini", status="running",
        started_at="2030-01-01T00:00:00+00:00", last_updated="2030-01-01T00:00:00+00:00",
    )
    return ImportState(**{**values, **changes})


def _state() -> PluginState:
    state = PluginState()
    client = MagicMock()
    client.status = AsyncMock(return_value=MagicMock(tier="free"))
    state._client = client
    return state


@pytest.mark.parametrize("import_id", ["a", "A_b-9", "0b6f0c1e-7d1a-4a2b-9c3d-1e2f3a4b5c6d"])
def test_a_plain_id_is_written_and_read(state_dir, import_id):
    ist.write_import_state(_record(import_id))
    assert ist.read_import_state(import_id).import_id == import_id


def test_the_state_functions_refuse_an_id_that_is_not_plain(tmp_path, state_dir):
    before = _files(tmp_path)
    for import_id in _not_plain(tmp_path):
        with pytest.raises(ValueError, match="only a plain import id"):
            ist.write_import_state(_record(import_id))
        assert ist.read_import_state(import_id) is None
    assert _files(tmp_path) == before


@pytest.mark.parametrize(
    "tool, key",
    [
        ("import_from", "resume_id"),
        ("import_batch", "import_id"),
        ("import_status", "import_id"),
        ("import_abort", "import_id"),
    ],
)
async def test_the_tools_refuse_before_anything_is_written(tmp_path, state_dir, tool, key):
    state = _state()
    before = _files(tmp_path)
    for import_id in _not_plain(tmp_path):
        args = {"source": "gemini", "content": "{}", key: import_id}
        answer = json.loads(await getattr(import_tools, tool)(args, state))
        assert answer == {"error": MESSAGE}
    assert _files(tmp_path) == before


def test_a_source_name_that_is_not_plain_writes_nothing(tmp_path, state_dir):
    before = _files(tmp_path)
    for source in ("x/../../../x", str(tmp_path / "x"), "a.b"):
        ist.record_imported_conversations(source, ["1"])
        assert ist.load_imported_conversations(source) == set()
    assert _files(tmp_path) == before


def test_a_record_with_an_id_that_is_not_plain_is_ignored(state_dir):
    (state_dir / "old.json").write_text(
        json.dumps({**_record("a").__dict__, "import_id": "../x"})
    )
    assert list(ist.iter_import_state_records()) == []


@pytest.mark.skipif(os.name != "posix", reason="POSIX permissions")
def test_the_folder_and_the_files_are_private(state_dir):
    state_dir.chmod(0o755)
    ist.write_import_state(_record("a"))
    ist.record_imported_conversations("gemini", ["1"])
    ist.mark_import_nudge_shown()
    assert stat.S_IMODE(state_dir.stat().st_mode) == 0o700
    written = list(state_dir.iterdir())
    assert len(written) == 3
    assert {stat.S_IMODE(p.stat().st_mode) for p in written} == {0o600}


def test_a_failed_write_leaves_the_record_as_it_was(tmp_path, state_dir, monkeypatch):
    ist.write_import_state(_record("a"))
    before = _files(tmp_path)

    def fail(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError):
        ist.write_import_state(_record("a", status="completed"))
    assert _files(tmp_path) == before
