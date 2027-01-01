"""Stop one vault, or lift the stop, with the key of the operator.

    python -m totalreclaw_enclave.operator_cli https://<this service> stop 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> resume 0x<account>

It asks for the private key and keeps it nowhere. ``ENCLAVE_OPERATOR_ADDRESS`` of
the service must be the address of that key.
"""

from __future__ import annotations

import argparse
import getpass
import json
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

import totalreclaw_core

from totalreclaw_enclave.connections import OPERATOR_ACTIONS, OPERATOR_CHALLENGE_PATH, OPERATOR_PATH

Post = Callable[[str, dict[str, Any]], dict[str, Any]]


def send(server: str, action: str, account: str, key: bytes, post: Post) -> dict[str, Any]:
    """Core signs only a challenge that names the host of ``server``."""
    offered = post(OPERATOR_CHALLENGE_PATH, {"action": action, "account": account})
    signature = totalreclaw_core.sign_login(
        json.dumps(offered | {"smartAccount": account.lower()}), key, server
    )
    return post(
        OPERATOR_PATH,
        {
            "action": action,
            "account": account,
            "nonce": offered["nonce"],
            "expiry": offered["expiry"],
            "signature": "0x" + bytes(signature).hex(),
        },
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Stop one vault, or lift the stop.")
    parser.add_argument("server")
    parser.add_argument("action", choices=sorted(OPERATOR_ACTIONS))
    parser.add_argument("account")
    args = parser.parse_args()
    if not args.server.startswith("https://"):
        parser.error("the address of the service must start with https://")
    server = args.server.rstrip("/")

    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(  # noqa: S310 - https only, checked above
            server + path, json.dumps(body).encode(), {"content-type": "application/json"}
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
                return dict(json.load(response))
        except urllib.error.HTTPError as exc:
            raise SystemExit(f"refused ({exc.code}): {exc.read(200).decode('utf-8', 'replace')}") from None

    key = bytes.fromhex(getpass.getpass("Private key of the operator (hex): ").strip().removeprefix("0x"))
    print(json.dumps(send(server, args.action, args.account, key, post)))


if __name__ == "__main__":
    main()
