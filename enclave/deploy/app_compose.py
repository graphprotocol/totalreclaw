"""Make ``app-compose.json``, the file that a dstack machine measures, and check one.

    python -m deploy.app_compose make deploy/staging.example.json app-compose.json
    python -m deploy.app_compose check app-compose.json

Both print the SHA-256 of the bytes: the ``compose_hash`` of the connect page's
list. Everything that runs in the machine is fixed by this file, so nothing may come
from outside: no variable, no start script but ``init.sh``, every image by digest.
``check`` accepts only the exact bytes that ``make`` makes. Staging only.

Fields: ``docs/security/cvm-boundaries.md`` of dstack 0.6.9.
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Self

from totalreclaw_enclave.settings import SettingsError, load_settings

NAME: Final = "totalreclaw-enclave-staging"
_IMAGE: Final = re.compile(r"[a-z0-9.-]+\.[a-z]+(/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}")
_INIT: Final = Path(__file__).with_name("init.sh").read_text("utf-8")
_KEY_PROVIDER_ID: Final = re.compile(r"(?:[0-9a-f]{2}){16,1024}")
_FIXED: Final = {
    "ENCLAVE_BIND_HOST": "0.0.0.0",  # reachable from the other container only, no port is published
    "ENCLAVE_DB_PATH": "/data/enclave.sqlite3",
    "ENCLAVE_PORT": "8080",
}
_CHOSEN: Final = frozenset(
    {
        "ENCLAVE_ALLOW_OWNER_EOA",
        "ENCLAVE_ENV",
        "ENCLAVE_GRANT_MAX_AGE_DAYS",
        "ENCLAVE_INFERENCE_POLICY_VERSION",
        "ENCLAVE_LOG_LEVEL",
        "ENCLAVE_MAX_VAULTS",
        "ENCLAVE_MEASUREMENT_ID",
        "ENCLAVE_NEAR_CONTRACT",
        "ENCLAVE_OPERATOR_ADDRESS",
        "ENCLAVE_PUBLIC_URL",
        "ENCLAVE_REQUIRE_INVITATION",
        "ENCLAVE_SPA_ORIGIN",
        "ENCLAVE_TRANSPARENCY_URL",
    }
)


class ComposeError(Exception):
    pass


@dataclass(frozen=True)
class Inputs:
    """What may differ between two versions. All of it is public."""

    image: str
    key_provider_id: str  # of the key service; empty would accept any
    environment: dict[str, str]

    @classmethod
    def of(cls, given: Any) -> Self:
        if not isinstance(given, dict) or given.keys() != {"image", "key_provider_id", "environment"}:
            raise ComposeError("the inputs are image, key_provider_id and environment")
        environment = given["environment"]
        if not isinstance(given["image"], str) or not _IMAGE.fullmatch(given["image"]):
            raise ComposeError("image must be a full name with its digest")
        if not isinstance(given["key_provider_id"], str) or not _KEY_PROVIDER_ID.fullmatch(
            given["key_provider_id"]
        ):
            raise ComposeError("key_provider_id must be hex and not empty")
        if not isinstance(environment, dict) or not environment.keys() <= _CHOSEN:
            raise ComposeError("environment has a name that is not for this file")
        if not all(isinstance(value, str) and "$" not in value for value in environment.values()):
            raise ComposeError("environment values are text without $")
        if environment.get("ENCLAVE_ENV") != "staging":
            raise ComposeError("ENCLAVE_ENV must be staging")
        if environment.get("ENCLAVE_LOG_LEVEL", "").strip().upper() == "DEBUG":
            raise ComposeError("ENCLAVE_LOG_LEVEL must not be DEBUG")
        measured = {
            "ENCLAVE_COMPOSE_HASH": "1" * 64,
            "ENCLAVE_OS_IMAGE_HASH": "1" * 64,
        }  # the machine says them
        try:
            load_settings({**environment, **_FIXED, **measured})
        except SettingsError as exc:
            raise ComposeError(f"the service would not start: {exc}") from None
        return cls(**given)


def _kept(folder: str, target: str) -> dict[str, Any]:
    """A folder of the encrypted disk. ``init.sh`` makes it; Docker's own folders do not outlive a start."""
    return {
        "type": "bind",
        "source": f"/dstack/persistent/{folder}",
        "target": target,
        "bind": {"create_host_path": False},
    }


def render(inputs: Inputs) -> bytes:
    services = {
        "enclave": {
            "image": inputs.image,
            "environment": {**inputs.environment, **_FIXED},
            "restart": "unless-stopped",
            "user": "10001:10001",
            "read_only": True,
            "tmpfs": ["/tmp"],
            "cap_drop": ["ALL"],
            "security_opt": ["no-new-privileges:true"],
            "pids_limit": 512,
            "logging": {"driver": "local", "options": {"max-size": "10m", "max-file": "3"}},
            "ulimits": {"core": 0},  # a crash writes no memory to the disk
            "volumes": [_kept("enclave", "/data"), "/var/run/dstack.sock:/var/run/dstack.sock"],
        }
    }
    document = {
        "manifest_version": "3",  # an older machine would ignore "requirements"; with "3" it does not start
        "requirements": {"platforms": ["dstack-tdx"]},
        "name": NAME,
        "runner": "docker-compose",
        # JSON is YAML too, and has one way to write each value.
        "docker_compose_file": json.dumps({"services": services}, sort_keys=True, indent=1),
        "init_script": _INIT,
        "allowed_envs": [],
        "event_log_version": 1,
        "gateway_enabled": True,
        "key_provider": "kms",
        "key_provider_id": inputs.key_provider_id,
        "kms_enabled": True,
        "local_key_provider_enabled": False,
        "no_instance_id": False,
        "public_logs": False,
        "public_sysinfo": False,
        "public_tcbinfo": True,  # so that anybody can read this file from the machine
        "secure_time": True,
        "storage_discard": False,  # the host does not learn which parts of the disk are free
        "storage_fs": "zfs",
    }
    return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def check(raw: bytes) -> str:
    """The hash of a file that ``render`` made. Raises ``ComposeError`` for any other."""
    try:
        document = json.loads(raw)
        service = json.loads(document["docker_compose_file"])["services"]["enclave"]
        environment = {name: value for name, value in service["environment"].items() if name not in _FIXED}
        given = {
            "image": service["image"],
            "key_provider_id": document["key_provider_id"],
            "environment": environment,
        }
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ComposeError("not a file of this script") from None
    if render(Inputs.of(given)) != raw:
        raise ComposeError("this script makes another file from the same inputs")
    return hashlib.sha256(raw).hexdigest()


def main(args: list[str]) -> int:
    match args:
        case ["make", source, target]:
            action = "make"
        case ["check", target]:
            action = "check"
        case _:
            print(__doc__, file=sys.stderr)
            return 2
    try:
        if action == "make":
            raw = render(Inputs.of(json.loads(Path(source).read_text("utf-8"))))
            check(raw)
            Path(target).write_bytes(raw)
        print(check(Path(target).read_bytes()))
    except (ComposeError, ValueError) as exc:
        print(f"refused: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
