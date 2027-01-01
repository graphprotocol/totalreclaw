"""The file that the machine measures. Its hash is what the connect page trusts."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest
import totalreclaw_core
from totalreclaw import userop

from deploy.app_compose import PUBLIC_KEYS, WAYS_OUT, ComposeError, Inputs, check, main, render
from tests import connect_page, test_connections
from totalreclaw_enclave.settings import GNOSIS_CHAIN_ID, STAGING_RELAY_URL

EXAMPLE = Path(__file__).resolve().parents[1] / "deploy" / "staging.example.json"
INIT = EXAMPLE.with_name("init.sh")
EXAMPLE_HASH = "1ec98d34b11c56aae7e9284f73ef2cf450151e9af3df9302e8e7a3e58ed5706f"


def inputs(**change: Any) -> dict[str, Any]:
    made: dict[str, Any] = json.loads(EXAMPLE.read_text())
    made["environment"] |= change.pop("environment", {})
    return made | change


def made(**change: Any) -> bytes:
    return render(Inputs.of(inputs(**change)))


def test_the_file_of_the_example_has_a_known_hash() -> None:
    """A change of the file changes this number, and then the page's list needs a new entry."""
    assert hashlib.sha256(made()).hexdigest() == EXAMPLE_HASH


def test_the_bytes_are_the_ones_dstack_hashes() -> None:
    raw = made()
    document = json.loads(raw)
    assert raw == json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    assert document["allowed_envs"] == [] and document["public_logs"] is False
    assert (document["key_provider"], document["event_log_version"]) == ("kms", 1)
    assert "pre_launch_script" not in document
    assert document["init_script"] == INIT.read_text()
    services = json.loads(document["docker_compose_file"])["services"]
    assert [name for name, one in services.items() if "dstack.sock" in json.dumps(one)] == ["enclave"]
    assert all("@sha256:" in one["image"] for one in services.values())
    assert [(name, one["ports"]) for name, one in services.items() if "ports" in one] == [
        ("front", ["443:8443"])
    ]
    assert document["port_policy"] == {"restrict_mode": True, "ports": [{"port": 443, "pp": True}]}
    conf = services["front"]["environment"]["FRONT_CONF"]
    assert "server_name enclave-staging.example.org;" in conf and "@" not in conf.replace("@sha256", "")
    assert services["enclave"]["networks"].keys() == {"inner"}
    assert json.loads(document["docker_compose_file"])["networks"]["inner"]["internal"] is True
    assert re.search(r"(?<!\$)\$(?!\$)", conf.replace("$$", "")) is None  # nothing for compose to fill in


def test_the_ways_out_are_the_addresses_that_the_service_uses() -> None:
    used = (STAGING_RELAY_URL, userop._rpc_url_for_chain(GNOSIS_CHAIN_ID))
    assert tuple(urlsplit(url).netloc for url in used) == WAYS_OUT


def test_no_operator_whose_key_is_public() -> None:
    junk = " ".join(["test"] * 11 + ["junk"])
    phrases = {junk, *(text for module in (connect_page, test_connections) for text in _phrases(module))}
    assert {totalreclaw_core.derive_eoa_address(one).lower() for one in phrases} == PUBLIC_KEYS
    good = {"ENCLAVE_OPERATOR_ADDRESS": "0x" + "ab" * 20}
    assert check(made(environment=good))
    for address in PUBLIC_KEYS:
        for spelled in (address, "0x" + address[2:].upper()):
            with pytest.raises(ComposeError, match="ENCLAVE_OPERATOR_ADDRESS"):
                made(environment={"ENCLAVE_OPERATOR_ADDRESS": spelled})
            by_hand = made(environment=good).replace(
                good["ENCLAVE_OPERATOR_ADDRESS"].encode(), spelled.encode()
            )
            with pytest.raises(ComposeError):
                check(by_hand)


def test_a_key_per_sign_in_waits_for_the_account_contract(monkeypatch: pytest.MonkeyPatch) -> None:
    assert check(made(environment={"ENCLAVE_SESSION_KEYS": "0"}))
    for value in ("1", "yes", ""):
        with pytest.raises(ComposeError, match="ENCLAVE_SESSION_KEYS"):
            made(environment={"ENCLAVE_SESSION_KEYS": value})
    monkeypatch.setattr("deploy.app_compose.ACCOUNT_CODE", "0x" + "ab" * 20)
    assert check(made(environment={"ENCLAVE_SESSION_KEYS": "1"}))
    # The service asks the chain about each key.
    monkeypatch.setattr("deploy.app_compose.WAYS_OUT", ("api-staging.totalreclaw.xyz",))
    with pytest.raises(ComposeError, match="ENCLAVE_SESSION_KEYS"):
        made(environment={"ENCLAVE_SESSION_KEYS": "1"})


def _phrases(module: Any) -> list[str]:
    return [value for name, value in vars(module).items() if name.startswith("PHRASE")]


def test_a_file_that_the_script_made_is_good() -> None:
    assert check(made()) == hashlib.sha256(made()).hexdigest()


def changed(path: str, value: Any) -> bytes:
    """The file with one value changed; ``compose.`` reaches into the inner file."""
    document = json.loads(made())
    inner = json.loads(document["docker_compose_file"])
    names = path.split(".")
    place: Any = inner if names[0] == "compose" else document
    for name in names[1 if place is inner else 0 : -1]:
        place = place[name]
    if value is None:
        del place[names[-1]]
    else:
        place[names[-1]] = value
    if names[-1] != "docker_compose_file":
        document["docker_compose_file"] = json.dumps(inner, sort_keys=True, indent=1)
    return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def test_the_helper_of_these_tests_changes_nothing_else() -> None:
    assert changed("public_logs", False) == made()


@pytest.mark.parametrize(
    ("path", "value"),
    [
        ("allowed_envs", ["ENCLAVE_OPERATOR_ADDRESS"]),
        ("public_logs", True),
        ("public_sysinfo", True),
        ("key_provider", "none"),
        ("key_provider_id", ""),
        ("event_log_version", 2),
        ("event_log_version", True),
        ("pre_launch_script", "echo"),
        ("init_script", "echo"),
        ("init_script", None),
        ("init_script", [INIT.read_text(), "echo"]),
        ("init_script", INIT.read_text() + "\n"),
        ("runner", "bash"),
        ("storage_discard", True),
        ("requirements", None),
        ("no_instance_id", True),
        ("docker_compose_file", "services: {}"),
        ("compose.services.enclave.image", "ghcr.io/example/enclave:latest"),
        ("compose.services.enclave.user", "0:0"),
        ("compose.services.enclave.ports", ["8080:8080"]),
        ("compose.services.front.image", "docker.io/library/nginx:latest"),
        ("compose.services.front.environment.FRONT_CONF", "set_real_ip_from 172.16.0.0/12;"),
        ("compose.services.front.volumes", ["/var/run/dstack.sock:/var/run/dstack.sock"]),
        ("port_policy", None),
        ("compose.services.enclave.read_only", False),
        ("compose.services.enclave.privileged", True),
        ("compose.services.enclave.ulimits", None),
        ("compose.services.enclave.networks.default", {}),
        ("compose.services.enclave.extra_hosts", []),
        ("compose.networks.inner.internal", False),
        ("compose.services.enclave.volumes", ["data:/data", "/var/run/dstack.sock:/var/run/dstack.sock"]),
        ("compose.services.enclave.env_file", ".env"),
        ("compose.services.enclave.environment.ENCLAVE_ENV", "dev"),
        ("compose.services.enclave.environment.ENCLAVE_ENV", None),
        ("compose.services.enclave.environment.ENCLAVE_MAX_VAULTS", "${MORE}"),
        ("compose.services.enclave.environment.TOTALRECLAW_SERVER_URL", "https://example.org"),
        (
            "compose.services.more",
            {
                "image": "ghcr.io/example/more@sha256:" + "0" * 64,
                "volumes": ["/var/run/dstack.sock:/var/run/dstack.sock"],
            },
        ),
    ],
)
def test_any_other_file_is_refused(path: str, value: Any) -> None:
    with pytest.raises(ComposeError):
        check(changed(path, value))


def test_the_same_content_in_other_bytes_is_refused() -> None:
    for raw in (json.dumps(json.loads(made())).encode(), made() + b"\n", b"{}", b"[]", b"\xff"):
        with pytest.raises(ComposeError):
            check(raw)


@pytest.mark.parametrize(
    "change",
    [
        {"image": "ghcr.io/example/enclave:1"},
        {"image": "enclave@sha256:" + "0" * 64},
        {"key_provider_id": ""},
        {"key_provider_id": "xyz"},
        {"more": 1},
        {"gateway_network": "0.0.0.0/0"},
        {"gateway_network": "8.8.8.0/24"},
        {"gateway_network": "10.0.0.1/8"},
        {"gateway_network": None},
        {"environment": {"ENCLAVE_ENV": "prod"}},
        {"environment": {"ENCLAVE_COMPOSE_HASH": "0" * 64}},
        {"environment": {"ENCLAVE_DB_PATH": "/tmp/x"}},
        {"environment": {"ENCLAVE_LOG_LEVEL": "DEBUG"}},
        {"environment": {"ENCLAVE_LOG_LEVEL": " debug"}},
        {"environment": {"ENCLAVE_MAX_VAULTS": "5000"}},
        {"environment": {"ENCLAVE_MAX_VAULTS": 5}},
        {"environment": {"ENCLAVE_PUBLIC_URL": "http://enclave-staging.example.org"}},
        {"environment": {"ENCLAVE_PUBLIC_URL": "https://enclave-staging.example.org:8443"}},
        {"environment": {"ENCLAVE_PUBLIC_URL": "https://enclave-staging.exam\nple.org"}},
        {"environment": {"ENCLAVE_MEASUREMENT_ID": "$X"}},
        {"environment": {"ENCLAVE_TRANSPARENCY_URL": "https://example.org/$X"}},
        {"environment": {"PATH": "/"}},
    ],
)
def test_wrong_inputs_make_no_file(change: dict[str, Any]) -> None:
    with pytest.raises(ComposeError):
        made(**change)


def test_the_command(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    out = tmp_path / "app-compose.json"
    assert main(["make", str(EXAMPLE), str(out)]) == 0
    assert main(["check", str(out)]) == 0
    assert capsys.readouterr().out.split() == [EXAMPLE_HASH] * 2
    out.write_bytes(out.read_bytes() + b" ")
    assert main(["check", str(out)]) == 1


FOLDERS = ("docker", "containerd", "containerd-stargz-grpc", "nerdctl", "sysbox")
STUBS = """
chown() { echo "chown $*"; }
systemctl() { echo "systemctl $*"; }
sleep() { echo "sleep $*"; exit 97; }
"""


def start(root: Path) -> subprocess.CompletedProcess[str]:
    """``init.sh`` with other folders, sourced with ``set -e`` as dstack does."""
    for folder in FOLDERS:
        (root / "lib" / folder).mkdir(parents=True, exist_ok=True)
    (root / "persistent").mkdir(exist_ok=True)
    script = INIT.read_text()
    for path, here in (("/var/lib", "lib"), ("/dstack/persistent", "persistent")):
        assert path in script
        script = script.replace(path, str(root / here))
    return subprocess.run(
        ["bash", "-c", f'set -e\n{STUBS}\nsource <(printf %s "$SCRIPT")\necho next'],
        env={"PATH": os.environ["PATH"], "SCRIPT": script},
        capture_output=True,
        text=True,
        timeout=20,
    )


def test_nothing_of_docker_outlives_a_start_and_our_data_does(tmp_path: Path) -> None:
    assert start(tmp_path).returncode == 0
    for folder in FOLDERS:
        (tmp_path / "lib" / folder / ".hidden" / "deep er").mkdir(parents=True)
        (tmp_path / "lib" / folder / "-rf").write_text("x")
        (tmp_path / "lib" / folder / "link").symlink_to(tmp_path / "persistent")
    data = tmp_path / "persistent" / "enclave"
    (data / "enclave.sqlite3").write_text("rows")
    done = start(tmp_path)
    owners = [f"chown 10001:10001 {data}", f"chown 0:0 {data.with_name('front')}"]
    assert done.stdout.splitlines() == [*owners, "next"], done.stderr
    assert [list((tmp_path / "lib" / folder).iterdir()) for folder in FOLDERS] == [[]] * 5
    assert (data / "enclave.sqlite3").read_text() == "rows" and data.stat().st_mode & 0o777 == 0o700


def test_a_start_that_cannot_empty_the_folders_goes_no_further(tmp_path: Path) -> None:
    start(tmp_path)
    stuck = tmp_path / "lib" / "docker" / "stuck"
    (stuck / "file").mkdir(parents=True)
    stuck.chmod(0o500)
    done = start(tmp_path)
    stuck.chmod(0o700)
    assert done.returncode == 97
    assert done.stdout.splitlines() == ["systemctl reboot --force --force", "sleep infinity"]


@pytest.mark.parametrize("folder", ["enclave", "front"])
def test_a_link_in_the_place_of_our_folder_stops_the_start(tmp_path: Path, folder: str) -> None:
    (tmp_path / "persistent").mkdir()
    (tmp_path / "persistent" / folder).symlink_to(tmp_path)
    assert start(tmp_path).returncode == 97
