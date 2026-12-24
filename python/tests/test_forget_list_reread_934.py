"""The forgotten list is shared with programs that do not take Hermes's lock
(the MCP server, #1075). Hermes looks at the file again right before it replaces
it, so what another process saved meanwhile is kept (#934)."""
from __future__ import annotations

import subprocess
import sys
import textwrap

import pytest

from totalreclaw import forget_guard as fg
from totalreclaw import local_files

KEY = bytes(range(32))
OWNER = "0x" + "a1" * 20

_OTHER = textwrap.dedent("""
    import contextlib, sys
    from totalreclaw import forget_guard as fg, local_files

    local_files.file_lock = lambda path: contextlib.nullcontext()  # takes no lock
    ledger = fg.ForgetLedger(sys.argv[1], bytes(range(32)), sys.argv[2])
    if sys.argv[3] == "add":
        assert ledger.record(sys.argv[4], "User plays " + sys.argv[4])
    else:
        assert ledger.release_ids([sys.argv[4]]) == 1
""")


def _ledger(path):
    return fg.ForgetLedger(path, KEY, OWNER)


def _other_process(path, what, fact_id):
    subprocess.run([sys.executable, "-c", _OTHER, str(path), OWNER, what, fact_id], check=True, timeout=60)


@pytest.fixture
def meanwhile(monkeypatch):
    """Run another process once, between this process's read and its rename."""
    if not local_files.can_seal(OWNER):
        pytest.skip("core cannot seal")

    def _arm(action):
        real = local_files.write_atomic
        todo = [action]

        def write(path, data, *args):
            if todo:
                todo.pop()()
            return real(path, data, *args)

        monkeypatch.setattr(local_files, "write_atomic", write)

    return _arm


def _ids(path):
    return sorted(e["id"] for e in _ledger(path).entries())


@pytest.mark.parametrize("mine", ["add", "release"])
@pytest.mark.parametrize("theirs", ["add", "release"])
def test_no_change_of_either_process_is_lost(tmp_path, meanwhile, mine, theirs):
    path = tmp_path / "forget-ledger.sealed"
    ledger = _ledger(path)
    assert ledger.record("chess", "User plays chess")
    assert ledger.record("golf", "User plays golf")
    meanwhile(lambda: _other_process(path, theirs, "polo" if theirs == "add" else "golf"))

    if mine == "add":
        assert ledger.record("go", "User plays go")
    else:
        assert ledger.release_ids(["chess"]) == 1

    want = {"chess", "golf"}
    want = want | {"go"} if mine == "add" else want - {"chess"}
    want = want | {"polo"} if theirs == "add" else want - {"golf"}
    assert _ids(path) == sorted(want)
    assert not ledger.unsaved


def test_a_file_that_keeps_changing_is_not_overwritten(tmp_path, monkeypatch):
    path = tmp_path / "forget-ledger.sealed"
    ledger = _ledger(path)
    assert ledger.record("chess", "User plays chess")
    real = local_files.write_atomic
    n = []

    def write(target, data, *args):
        n.append(1)
        _other_process(path, "add", f"other{len(n)}")
        return real(target, data, *args)

    monkeypatch.setattr(local_files, "write_atomic", write)

    assert ledger.record("go", "User plays go") is False
    assert ledger.unsaved and "go" in [e["id"] for e in ledger.entries()]
    monkeypatch.setattr(local_files, "write_atomic", real)
    assert {"chess", "go", "other1"} <= set(_ids(path)) | {e["id"] for e in ledger.entries()}
    assert not ledger.unsaved


def test_a_save_right_after_ours_is_seen(tmp_path, monkeypatch):
    """Another program replaces the file between our rename and our next look."""
    path = tmp_path / "forget-ledger.sealed"
    ledger = _ledger(path)
    assert ledger.record("chess", "User plays chess")
    real = local_files.write_atomic
    todo = [1]

    def write(target, data, *args):
        real(target, data, *args)
        if todo and todo.pop():
            _other_process(path, "add", "polo")

    monkeypatch.setattr(local_files, "write_atomic", write)

    assert ledger.record("go", "User plays go")

    assert "polo" in [e["id"] for e in ledger.entries()]
