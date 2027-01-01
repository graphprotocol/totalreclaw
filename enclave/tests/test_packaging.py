from __future__ import annotations

import importlib
import re
import tomllib
from pathlib import Path
from typing import Any

import pytest
import yaml

import totalreclaw_enclave

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"
PYTHON_PYPROJECT = PYPROJECT.parents[1] / "python" / "pyproject.toml"


def test_version_matches_pyproject() -> None:
    data = tomllib.loads(PYPROJECT.read_text())
    assert data["project"]["version"] == totalreclaw_enclave.__version__


def test_dependency_pins() -> None:
    deps = tomllib.loads(PYPROJECT.read_text())["project"]["dependencies"]
    assert "mcp>=2.4.1,<3" in deps
    assert "totalreclaw>=2.7.0,<3" in deps


def test_core_range_matches_the_python_client() -> None:
    # A wider range here could resolve a core that the client does not accept.
    def core(path: Path) -> list[str]:
        deps = tomllib.loads(path.read_text())["project"]["dependencies"]
        return [d for d in deps if d.startswith("totalreclaw-core")]

    assert core(PYPROJECT) == core(PYTHON_PYPROJECT)
    assert len(core(PYPROJECT)) == 1


def test_never_uploadable_to_pypi() -> None:
    classifiers = tomllib.loads(PYPROJECT.read_text())["project"]["classifiers"]
    assert "Private :: Do Not Upload" in classifiers


@pytest.mark.parametrize("module", ["mcp.server", "starlette", "uvicorn", "totalreclaw", "totalreclaw_core"])
def test_runtime_dependencies_import(module: str) -> None:
    importlib.import_module(module)


def _image_workflow() -> dict[str, Any]:
    text = (PYPROJECT.parents[1] / ".github/workflows/enclave-image.yml").read_text()
    return yaml.load(text, Loader=yaml.BaseLoader)  # noqa: S506 - strings only; "on" stays "on"


def test_the_image_workflow_runs_known_actions_only() -> None:
    jobs = _image_workflow()["jobs"].values()
    used = [step["uses"] for job in jobs for step in job["steps"] if "uses" in step]
    assert used
    for action in used:
        assert re.fullmatch(r"actions/[a-z-]+@[0-9a-f]{40}", action), f"{action}: name its commit"


def test_only_the_upload_by_hand_may_write() -> None:
    workflow = _image_workflow()
    assert workflow["permissions"] == {}
    assert "pull_request_target" not in workflow["on"] and "workflow_run" not in workflow["on"]
    jobs = workflow["jobs"]
    assert {name: job["permissions"] for name, job in jobs.items()} == {
        "build": {"contents": "read"},
        "same-digest": {},
        "upload": {"contents": "read", "packages": "write"},
    }
    upload = jobs["upload"]
    assert sorted(upload["needs"]) == ["build", "same-digest"]
    assert upload["if"].split(" && ") == [
        "github.event_name == 'workflow_dispatch'",
        "github.ref == 'refs/heads/hosted'",
        "vars.ENCLAVE_IMAGE != ''",  # not set: nothing is uploaded
    ]
    # The image leaves the build job in the same case only.
    (kept,) = [step for step in jobs["build"]["steps"] if "upload-artifact" in step.get("uses", "")]
    assert kept["if"] == "matrix.copy == 'first' && " + upload["if"]
    # The token is in one step, and that job builds nothing.
    assert [step["name"] for step in upload["steps"] if "github.token" in str(step)] == ["Upload"]
    assert "build.sh" not in str(upload)
