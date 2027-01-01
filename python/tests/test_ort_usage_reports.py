"""The embedding library's usage reports are switched off before it loads."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parents[1] / "src"

# A stand-in for onnxruntime that says what it found when it was loaded.
FAKE = 'import os\nprint("at load:", os.environ.get("ORT_DISABLE_TELEMETRY"))\nraise SystemExit(0)\n'


def _at_load(tmp_path, way_in, env_value=None):
    (tmp_path / "onnxruntime.py").write_text(FAKE)
    env = {k: v for k, v in os.environ.items() if k != "ORT_DISABLE_TELEMETRY"}
    env["PYTHONPATH"] = os.pathsep.join([str(tmp_path), str(SRC), env.get("PYTHONPATH", "")])
    if env_value is not None:
        env["ORT_DISABLE_TELEMETRY"] = env_value
    code = f"import {way_in}\nfrom totalreclaw import embedding\nembedding.get_embedding('x')\n"
    out = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=120)
    return out.stdout.strip(), out.stderr


@pytest.mark.parametrize("way_in", ["totalreclaw", "totalreclaw.embedding", "totalreclaw.cli", "totalreclaw.hermes"])
def test_set_before_the_library_loads(tmp_path, way_in):
    out, err = _at_load(tmp_path, way_in)
    assert out.endswith("at load: 1"), err


def test_a_value_of_the_host_is_kept(tmp_path):
    out, err = _at_load(tmp_path, "totalreclaw", env_value="true")
    assert out.endswith("at load: true"), err


def test_an_empty_value_counts_as_unset(tmp_path):
    out, err = _at_load(tmp_path, "totalreclaw", env_value="")
    assert out.endswith("at load: 1"), err


@pytest.mark.parametrize("first, env_value, warns", [(True, None, True), (True, "1", False), (False, None, False)])
def test_doctor_says_when_the_library_was_loaded_first(tmp_path, first, env_value, warns):
    (tmp_path / "onnxruntime.py").write_text("")
    env = {k: v for k, v in os.environ.items() if k != "ORT_DISABLE_TELEMETRY"}
    env["PYTHONPATH"] = os.pathsep.join([str(tmp_path), str(SRC), env.get("PYTHONPATH", "")])
    if env_value is not None:
        env["ORT_DISABLE_TELEMETRY"] = env_value
    code = ("import onnxruntime\n" if first else "") + "from totalreclaw import cli\ncli._check_embedding_library()\n"
    out = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert ("usage reports" in out.stdout) is warns, out.stdout
