"""Stop one vault, lift the stop, make an invitation code or take an invitation back,
with the key of the operator.

    python -m totalreclaw_enclave.operator_cli https://<this service> stop 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> resume 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> invite
    python -m totalreclaw_enclave.operator_cli https://<this service> uninvite 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> erase 0x<account>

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

from eth_account import Account
from eth_account.messages import encode_defunct

from totalreclaw_enclave.connections import (
    INVITATION_PATH,
    NONCE,
    OPERATOR_ACTIONS,
    OPERATOR_CHALLENGE_PATH,
    OPERATOR_PATH,
    invitation_order,
    order_text,
)

Post = Callable[[str, dict[str, Any]], dict[str, Any]]


def send(server: str, action: str, account: str, key: bytes, post: Post) -> dict[str, Any]:
    """Only the nonce in the signed text comes from the service."""
    nonce = _nonce(post)
    text = order_text(urlsplit(server).netloc, action, account.lower(), nonce)
    return post(
        OPERATOR_PATH,
        {
            "v": 1,
            "action": action,
            "account": account,
            "nonce": nonce,
            "signature": _signed(text, key),
        },
    )


def _nonce(post: Post) -> str:
    nonce = post(OPERATOR_CHALLENGE_PATH, {}).get("nonce")
    if not isinstance(nonce, str) or NONCE.fullmatch(nonce) is None:
        raise SystemExit("the service sent no usable nonce; nothing was signed")
    return nonce


def _signed(text: str, key: bytes) -> str:
    return "0x" + bytes(Account.sign_message(encode_defunct(text=text), key).signature).hex()


def invite(server: str, key: bytes, post: Post) -> dict[str, Any]:
    """A new invitation code."""
    nonce = _nonce(post)
    signature = _signed(invitation_order(urlsplit(server).netloc, nonce), key)
    return post(INVITATION_PATH, {"v": 1, "nonce": nonce, "signature": signature})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """An order goes to the address that was typed, or nowhere."""

    def redirect_request(self, *_args: Any) -> None:
        return None


def main() -> None:
    parser = argparse.ArgumentParser(description="Stop one vault, lift the stop, or make a code.")
    parser.add_argument("server")
    parser.add_argument("action", choices=sorted({*OPERATOR_ACTIONS, "invite"}))
    parser.add_argument("account", nargs="?", help="not with invite")
    args = parser.parse_args()
    if (args.account is None) != (args.action == "invite"):
        parser.error("only invite takes no account")
    if not args.server.startswith("https://"):
        parser.error("the address of the service must start with https://")
    server = args.server.rstrip("/")
    opener = urllib.request.build_opener(_NoRedirect)

    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(  # noqa: S310 - https only, checked above
            server + path, json.dumps(body).encode(), {"content-type": "application/json"}
        )
        try:
            with opener.open(request, timeout=30) as response:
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
