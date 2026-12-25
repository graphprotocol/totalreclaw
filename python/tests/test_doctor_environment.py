"""`totalreclaw doctor` names the environment it checks, and the import preview
of a small import does not count the profiling time of a large one."""
import sys

import pytest

from totalreclaw import cli

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the fake hermes is a shell script")


def _hermes(tmp_path, monkeypatch, body: str):
    """A ``hermes`` command on PATH that runs ``body``."""
    script = tmp_path / "hermes"
    script.write_text(f"#!/bin/sh\n{body}\n")
    script.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))


def _says(venv) -> str:
    return f"""echo "    '{venv}/lib/python3.14/site-packages',\""""


@pytest.mark.parametrize("lib", ["lib", "lib64"])
def test_another_environment_with_totalreclaw_is_only_a_warning(tmp_path, monkeypatch, capsys, lib):
    venv = tmp_path / "venv"
    (venv / lib / "python3.14/site-packages/totalreclaw-2.7.0.dist-info").mkdir(parents=True)
    (venv / "pyvenv.cfg").write_text("home = /x\n")
    _hermes(tmp_path, monkeypatch, _says(venv).replace("/lib/", f"/{lib}/"))
    assert cli._check_environment() == 0
    assert f"`{venv}/bin/totalreclaw doctor`" in capsys.readouterr().out


def test_another_environment_without_totalreclaw_is_an_issue(tmp_path, monkeypatch, capsys):
    venv = tmp_path / "venv"
    venv.mkdir()
    (venv / "pyvenv.cfg").write_text("home = /x\n")
    _hermes(tmp_path, monkeypatch, _says(venv))
    assert cli._check_environment() == 1
    out = capsys.readouterr().out
    assert sys.executable in out and f"without TotalReclaw: {venv}" in out


def test_the_same_environment(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(sys, "prefix", str(tmp_path / "venv"))
    (tmp_path / "venv").mkdir()
    (tmp_path / "venv" / "pyvenv.cfg").write_text("home = /x\n")
    _hermes(tmp_path, monkeypatch, _says(tmp_path / "venv"))
    assert cli._check_environment() == 0
    assert "the environment that Hermes runs" in capsys.readouterr().out


@pytest.mark.parametrize("managed", [False, True])
def test_hermes_cannot_say(tmp_path, monkeypatch, capsys, managed):
    _hermes(tmp_path, monkeypatch, "echo \"'site' is not a hermes command\" >&2; exit 2")
    if managed:
        (tmp_path / "home/installs/a/environments/b/venv").mkdir(parents=True)
    assert cli._check_environment() == 0
    out = capsys.readouterr().out
    assert sys.executable in out
    assert ("may not be the one that Hermes runs" in out) is managed


def test_preview_time_of_a_small_import():
    from totalreclaw.imports.engine import ImportEngine

    small = ImportEngine(client=None).estimate(
        "chatgpt", content="Ann drinks tea.\nAnn rides a bicycle to work."
    )
    assert small["total_chunks"] == 1
    assert small["estimated_minutes"] < 5
