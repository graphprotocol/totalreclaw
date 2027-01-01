"""Stop one vault, lift the stop, or make an invitation code, with the key of the operator.

    python -m totalreclaw_enclave.operator_cli https://<this service> stop 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> resume 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> invite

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
from urllib.parse import urlsplit

import totalreclaw_core
from eth_account import Account
from eth_account.messages import encode_defunct

from totalreclaw_enclave.connections import (
    INVITATION_CHALLENGE_PATH,
    INVITATION_PATH,
    OPERATOR_ACTIONS,
    OPERATOR_CHALLENGE_PATH,
    OPERATOR_PATH,
    invitation_order,
)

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


def invite(server: str, key: bytes, post: Post) -> dict[str, Any]:
    """A new invitation code. The signed lines name the host of ``server``."""
    nonce = post(INVITATION_CHALLENGE_PATH, {})["nonce"]
    lines = invitation_order(urlsplit(server).netloc, nonce)
    signature = Account.sign_message(encode_defunct(text=lines), key).signature
    return post(INVITATION_PATH, {"nonce": nonce, "signature": "0x" + bytes(signature).hex()})


def main() -> None:
    parser = argparse.ArgumentParser(description="Stop one vault, lift the stop, or make a code.")
    parser.add_argument("server")
    parser.add_argument("action", choices=sorted({*OPERATOR_ACTIONS, "invite"}))
    parser.add_argument("account", nargs="?", help="not with invite")
    args = parser.parse_args()
    if (args.account is None) != (args.action == "invite"):
        parser.error("stop and resume take an account, invite takes none")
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
    if args.action == "invite":
        print(json.dumps(invite(server, key, post)))
    else:
        print(json.dumps(send(server, args.action, args.account, key, post)))


if __name__ == "__main__":
    main()
