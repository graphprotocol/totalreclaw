"""``python -m totalreclaw_enclave`` wires sealing (ENC-3).

The entry point refuses to boot without its machine (staging) or a root provider
(prod, until ENC-11), registers the sealing subsystem first, and keys the audit
``vault_hash`` from the root. ``uvicorn.run`` is replaced so no server starts.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from starlette.applications import Starlette
from starlette.testclient import TestClient

from tests.support import VAULT_A, staging_env
from totalreclaw_enclave import __main__ as entry
from totalreclaw_enclave import machine
from totalreclaw_enclave.audit import unkeyed_vault_hash
from totalreclaw_enclave.deps import Deps
from totalreclaw_enclave.sealing import DevRootProvider, EnclaveSealer


@pytest.fixture(autouse=True)
def _no_client_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TOTALRECLAW_SERVER_URL")  # set by conftest.py; the service refuses it


def test_main_refuses_to_boot_with_a_client_setting(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("TOTALRECLAW_RECOVERY_PHRASE", "SENTINELVALUE")
    monkeypatch.setattr(entry.uvicorn, "run", lambda *a, **k: pytest.fail("uvicorn must not start"))
    assert entry.main() == 2
    err = capsys.readouterr().err
    assert "TOTALRECLAW_RECOVERY_PHRASE" in err and "SENTINELVALUE" not in err


def test_main_refuses_to_boot_without_the_machine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    for name, value in staging_env(tmp_path).items():
        monkeypatch.setenv(name, value)
    for name in ("ENCLAVE_COMPOSE_HASH", "ENCLAVE_OS_IMAGE_HASH"):
        monkeypatch.delenv(name)
    monkeypatch.setattr(machine, "SOCKET", tmp_path / "no.sock")
    said: list[tuple[str, str, int]] = []
    monkeypatch.setattr(entry, "say_why", lambda *what: said.append(what))
    monkeypatch.setattr(entry.uvicorn, "run", lambda *a, **k: pytest.fail("uvicorn must not start"))
    assert entry.main() == 2
    assert "dstack socket" in capsys.readouterr().err
    for port in ("x", "0", "65536", "9" * 5000):
        monkeypatch.setenv("ENCLAVE_PORT", port)
        assert entry.main() == 2
    assert said == [("machine", "127.0.0.1", 8080)] * 5
    assert not (tmp_path / "staging.sqlite3").exists()


def test_main_wires_the_sealer_and_keys_the_audit_hash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], restore_logging: None
) -> None:
    monkeypatch.setenv("ENCLAVE_DB_PATH", str(tmp_path / "main.sqlite3"))
    started: list[Starlette] = []
    monkeypatch.setattr(entry.uvicorn, "run", lambda app, **_kwargs: started.append(app))
    assert entry.main() == 0
    (app,) = started
    deps: Deps = app.state.deps
    sealer = deps.require_sealer()
    assert isinstance(sealer, EnclaveSealer) and sealer.root_kind == "dev"
    assert isinstance(deps.require_root_provider(), DevRootProvider)
    with TestClient(app):
        assert sealer.ready
        root_id = sealer.root_id()
        assert deps.audit.vault_hash(VAULT_A) == sealer.vault_hash(VAULT_A) != unkeyed_vault_hash(VAULT_A)
    assert not sealer.ready
    lines = [json.loads(line) for line in capsys.readouterr().err.splitlines() if line.startswith("{")]
    (ready,) = [line for line in lines if line["msg"] == "sealing.ready"]
    assert ready["fields"] == {"root_kind": "dev", "root_id": root_id}


def test_the_start_switches_the_reports_of_onnxruntime_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ORT_DISABLE_TELEMETRY", "0")
    monkeypatch.setenv("ENCLAVE_ENV", "nowhere")
    assert entry.main() == 2 and os.environ["ORT_DISABLE_TELEMETRY"] == "1"


def test_onnxruntime_is_not_loaded_before_the_start() -> None:
    code = "import sys, totalreclaw_enclave.__main__; sys.exit('onnxruntime' in sys.modules)"
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0
