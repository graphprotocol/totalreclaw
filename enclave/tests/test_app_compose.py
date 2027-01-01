"""The file that the machine measures. Its hash is what the connect page trusts."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any

import pytest

from deploy.app_compose import ComposeError, Inputs, check, main, render

EXAMPLE = Path(__file__).resolve().parents[1] / "deploy" / "staging.example.json"
EXAMPLE_HASH = "5f161a01456fda9b5b21691c2f5225082c4a5ff9b16fe399cea7d7eaf613dff0"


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
    assert "pre_launch_script" not in document and "init_script" not in document
    services = json.loads(document["docker_compose_file"])["services"]
    assert [name for name, one in services.items() if "dstack.sock" in json.dumps(one)] == ["enclave"]
    assert all("@sha256:" in one["image"] for one in services.values())
    assert [(name, one["ports"]) for name, one in services.items() if "ports" in one] == [
        ("front", ["443:8443"])
    ]
    assert document["port_policy"] == {"restrict_mode": True, "ports": [{"port": 443, "pp": True}]}
    conf = services["front"]["environment"]["FRONT_CONF"]
    assert "server_name enclave-staging.example.org;" in conf and "@" not in conf.replace("@sha256", "")
    assert re.search(r"(?<!\$)\$(?!\$)", conf.replace("$$", "")) is None  # nothing for compose to fill in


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
        ("runner", "bash"),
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
        {"environment": {"ENCLAVE_MAX_VAULTS": "5000"}},
        {"environment": {"ENCLAVE_MAX_VAULTS": 5}},
        {"environment": {"ENCLAVE_PUBLIC_URL": "http://enclave-staging.example.org"}},
        {"environment": {"ENCLAVE_MEASUREMENT_ID": "$X"}},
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
