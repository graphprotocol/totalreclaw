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
import ipaddress
import json
import re
import sys
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, Final, Self
from urllib.parse import urlsplit

from totalreclaw_enclave.settings import SettingsError, load_settings

NAME: Final = "totalreclaw-enclave-staging"
FRONT_IMAGE: Final = (
    "docker.io/library/nginx:1.30.9-trixie"
    "@sha256:3365b0811db5367912f2591c660ec6b4ec3795f3a9e02f675104d1bd25bbb652"
)
FRONT_CONF: Final = Path(__file__).with_name("front.conf")
# The relay, and the public node of the chain that the client library asks.
CHAIN_NODE: Final = "rpc.gnosischain.com"
WAYS_OUT: Final = ("api-staging.totalreclaw.xyz", CHAIN_NODE)
# The account contract with a list of keys (contracts/account/TotalReclawAccount), on the
# chain of the service. Until it is there no account can take a key of this service.
ACCOUNT_CODE: Final[str | None] = None
# The network between the two containers. It leads nowhere else.
_INNER: Final = {"internal": True, "ipam": {"config": [{"subnet": "172.31.250.0/29"}]}}
_ENCLAVE_ADDRESS: Final = "172.31.250.3"
_FRONT_ADDRESS: Final = "172.31.250.2"
_TRUSTED: Final = re.compile(r"set_real_ip_from ([0-9./]+);")
_IMAGE: Final = re.compile(r"[a-z0-9.-]+\.[a-z]+(/[a-z0-9._-]+)+@sha256:[0-9a-f]{64}")
_INIT: Final = Path(__file__).with_name("init.sh").read_text("utf-8")
_PUBLIC_URL: Final = re.compile(r"https://[a-z0-9-]+(\.[a-z0-9-]+)+")
_KEY_PROVIDER_ID: Final = re.compile(r"(?:[0-9a-f]{2}){16,1024}")
_LOGGING: Final = {"driver": "local", "options": {"max-size": "10m", "max-file": "3"}}
_FIXED: Final = {
    "ENCLAVE_BIND_HOST": "0.0.0.0",  # reachable from the other container only, no port is published
    "ENCLAVE_DB_PATH": "/data/enclave.sqlite3",
    "ENCLAVE_PORT": "8080",
}
# The keys of these addresses are public: the phrases of our tests, and the first
# account of the phrase that every Ethereum tool uses for tests.
PUBLIC_KEYS: Final = frozenset(
    {
        "0x3061750d3df69ef7b8d4407cb7f3f879fd9d2398",
        "0x58a57ed9d8d624cbd12e2c467d34787555bb1b25",
        "0x9858effd232b4033e47d90003d41ec34ecaeda94",
        "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
        "0xfc2077ca7f403cbeca41b1b0f62d91b5ea631b5e",
    }
)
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
        "ENCLAVE_SESSION_KEYS",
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
    gateway_network: (
        str  # from where the gateway of the machine connects; only it may name a client's address
    )
    key_provider_id: str  # of the key service; empty would accept any
    environment: dict[str, str]

    @classmethod
    def of(cls, given: Any) -> Self:
        if not isinstance(given, dict) or given.keys() != {field.name for field in fields(cls)}:
            raise ComposeError("the inputs are image, gateway_network, key_provider_id and environment")
        environment = given["environment"]
        if not isinstance(given["image"], str) or not _IMAGE.fullmatch(given["image"]):
            raise ComposeError("image must be a full name with its digest")
        if not isinstance(given["key_provider_id"], str) or not _KEY_PROVIDER_ID.fullmatch(
            given["key_provider_id"]
        ):
            raise ComposeError("key_provider_id must be hex and not empty")
        try:
            private = ipaddress.IPv4Network(given["gateway_network"]).is_private
        except ValueError:
            private = False
        if not private:
            raise ComposeError("gateway_network must be a private IPv4 network")
        if not isinstance(environment, dict) or not environment.keys() <= _CHOSEN:
            raise ComposeError("environment has a name that is not for this file")
        if not all(isinstance(value, str) and "$" not in value for value in environment.values()):
            raise ComposeError("environment values are text without $")
        if environment.get("ENCLAVE_ENV") != "staging":
            raise ComposeError("ENCLAVE_ENV must be staging")
        if not _PUBLIC_URL.fullmatch(environment.get("ENCLAVE_PUBLIC_URL", "")):
            raise ComposeError("ENCLAVE_PUBLIC_URL must be https:// and a host name, nothing more")
        if environment.get("ENCLAVE_LOG_LEVEL", "").strip().upper() == "DEBUG":
            raise ComposeError("ENCLAVE_LOG_LEVEL must not be DEBUG")
        if environment.get("ENCLAVE_OPERATOR_ADDRESS", "").strip().lower() in PUBLIC_KEYS:
            raise ComposeError(
                "everybody has the key of this ENCLAVE_OPERATOR_ADDRESS: it is one of our tests"
            )
        keys = environment.get("ENCLAVE_SESSION_KEYS", "0")
        if keys not in ("0", "1") or (keys == "1" and (ACCOUNT_CODE is None or CHAIN_NODE not in WAYS_OUT)):
            raise ComposeError(
                "ENCLAVE_SESSION_KEYS is 0, or 1 once ACCOUNT_CODE is known and the chain is a way out"
            )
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


def _front(inputs: Inputs) -> dict[str, Any]:
    """TLS, the limits and the ways out. It has no socket of the machine and none of its keys."""
    host = urlsplit(inputs.environment["ENCLAVE_PUBLIC_URL"]).hostname
    conf = FRONT_CONF.read_text("utf-8")
    for name, value in {
        "@HOST@": str(host),
        "@GATEWAY_NETWORK@": inputs.gateway_network,
        "@FRONT_ADDRESS@": _FRONT_ADDRESS,
        "@WAYS_OUT@": " ".join(f"{name} {name}:443;" for name in WAYS_OUT),
    }.items():
        conf = conf.replace(name, value)
    return {
        "image": FRONT_IMAGE,
        "depends_on": ["enclave"],
        "entrypoint": [
            "sh",
            "-c",
            "printf '%s' \"$$FRONT_CONF\" > /tmp/nginx.conf && exec nginx -c /tmp/nginx.conf -g 'daemon off;'",
        ],
        "environment": {"FRONT_CONF": conf.replace("$", "$$")},  # compose reads $$ as $
        "networks": {"default": {}, "inner": {"ipv4_address": _FRONT_ADDRESS}},
        "ports": ["443:8443"],
        "restart": "unless-stopped",
        "read_only": True,
        "tmpfs": ["/tmp:size=16m"],  # its configuration and two sockets; no body waits here
        "cap_drop": ["ALL"],
        # For the main process, which reads no traffic; the worker is user nginx and has none.
        "cap_add": ["CHOWN", "DAC_OVERRIDE", "SETGID", "SETUID"],
        "security_opt": ["no-new-privileges:true"],
        "pids_limit": 64,
        "logging": _LOGGING,
        "ulimits": {"core": 0},
        # The certificate. The authority would soon refuse a new one at each start.
        "volumes": [_kept("front", "/state")],
    }


def render(inputs: Inputs) -> bytes:
    services = {
        "enclave": {
            "image": inputs.image,
            "environment": {**inputs.environment, **_FIXED},
            "networks": {"inner": {"ipv4_address": _ENCLAVE_ADDRESS}},
            "extra_hosts": [f"{name}:{_FRONT_ADDRESS}" for name in WAYS_OUT],
            "restart": "unless-stopped",
            "user": "10001:10001",
            "read_only": True,
            "tmpfs": ["/tmp"],
            "cap_drop": ["ALL"],
            "security_opt": ["no-new-privileges:true"],
            "pids_limit": 512,
            "logging": _LOGGING,
            "ulimits": {"core": 0},  # a crash writes no memory to the disk
            "volumes": [_kept("enclave", "/data"), "/var/run/dstack.sock:/var/run/dstack.sock"],
        },
        "front": _front(inputs),
    }
    document = {
        "manifest_version": "3",  # an older machine would ignore "requirements"; with "3" it does not start
        "requirements": {"platforms": ["dstack-tdx"]},
        "name": NAME,
        "runner": "docker-compose",
        # JSON is YAML too, and has one way to write each value.
        "docker_compose_file": json.dumps(
            {"services": services, "networks": {"default": {}, "inner": _INNER}}, sort_keys=True, indent=1
        ),
        "init_script": _INIT,
        "allowed_envs": [],
        "event_log_version": 1,
        "gateway_enabled": True,
        # Only the front door is reachable, and it is told the address of each client.
        "port_policy": {"restrict_mode": True, "ports": [{"port": 443, "pp": True}]},
        "key_provider": "kms",
        "key_provider_id": inputs.key_provider_id,
        "kms_enabled": True,
        "local_key_provider_enabled": False,
        "no_instance_id": False,
        "public_logs": False,
        "public_sysinfo": False,
        "public_tcbinfo": True,  # nothing in this file is a secret
        "secure_time": True,
        "storage_discard": False,  # the host does not learn which parts of the disk are free
        "storage_fs": "zfs",
    }
    return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def check(raw: bytes) -> str:
    """The hash of a file that ``render`` made. Raises ``ComposeError`` for any other."""
    try:
        document = json.loads(raw)
        services = json.loads(document["docker_compose_file"])["services"]
        service = services["enclave"]
        trusted = _TRUSTED.search(services["front"]["environment"]["FRONT_CONF"])
        environment = {name: value for name, value in service["environment"].items() if name not in _FIXED}
        given = {
            "image": service["image"],
            "gateway_network": trusted and trusted[1],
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
