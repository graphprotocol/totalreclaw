"""Stop one vault, lift the stop, make an invitation code or take an invitation back,
with the key of the operator.

    python -m totalreclaw_enclave.operator_cli https://<this service> stop 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> resume 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> invite
    python -m totalreclaw_enclave.operator_cli https://<this service> uninvite 0x<account>
    python -m totalreclaw_enclave.operator_cli https://<this service> erase 0x<account>

When the service is busy or does not answer, it tries again for two minutes.
It asks for the private key and keeps it nowhere. ``ENCLAVE_OPERATOR_ADDRESS`` of
the service must be the address of that key.

Every stop, resume, erase and uninvite is written first to a file on this
computer (``--orders-file``, readable by its owner only), so that it can be given
again if the service loses it. The line holds the account address itself: an
order cannot be repeated from a hash. Lines older than 180 days go at the next order,
as the audit log's rows do. A second line, with ``done``, follows when the service
did it. A ``stop`` stays until a later ``resume`` or ``erase`` of that account that
was done. After the order it looks at the service as ``watch.py`` does, so
that the newest number is known outside. Run it on the computer of the watch job,
with the same ``--watch-file``.
"""

from __future__ import annotations

import argparse
import getpass
import json
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

from eth_account import Account
from eth_account.messages import encode_defunct

from totalreclaw_enclave import watch
from totalreclaw_enclave.audit import KEEP_S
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
TRY_AGAIN: Final = frozenset({429, 502, 503, 504})
WAIT_S: Final = 3.0
TRIES: Final = 40
GONE: Final = "nothing is there now; an earlier try may have deleted it"


def note_order(path: Path, server: str, action: str, account: str, now: float, *, done: bool = False) -> None:
    """One line for each order before it is sent, and one with ``done`` after it was done.

    Older lines than ``KEEP_S`` go, but not a stop that nothing has lifted.
    """
    line = {"at": _date(now), "server": server, "action": action, "account": account.lower()}
    if done:
        line["done"] = True
    oldest = _date(now - KEEP_S)
    with watch.locked(path):
        try:
            texts = [*path.read_text("utf-8").splitlines(), json.dumps(line)]
        except FileNotFoundError:
            texts = [json.dumps(line)]
        kept: list[str] = []
        lifted: set[tuple[Any, Any]] = set()
        for text in reversed(texts):  # newest first
            order = _order(text)
            if order is None:  # not ours to drop
                kept.append(text)
                continue
            vault = (order.get("server"), order.get("account"))
            if order.get("done") is True and order.get("action") in ("resume", "erase"):
                lifted.add(vault)
            if order["at"] >= oldest or (order.get("action") == "stop" and vault not in lifted):
                kept.append(text)
        watch.write_private(path, "".join(text + "\n" for text in reversed(kept)))


def _date(seconds: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


def _order(text: str) -> dict[str, Any] | None:
    try:
        order = json.loads(text)
        return order if isinstance(order["at"], str) else None
    except (ValueError, KeyError, TypeError):
        return None


class Busy(Exception):
    """No answer now. The same order with a new nonce does no harm; an erase that
    was done all the same then finds nothing."""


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


def patiently(
    order: Callable[[], dict[str, Any]], sleep: Callable[[float], None] = time.sleep
) -> dict[str, Any]:
    unanswered = False
    for left in reversed(range(TRIES)):
        try:
            return order()
        except SystemExit as exc:
            if unanswered and "unknown_account" in str(exc):
                raise SystemExit(GONE) from None
            raise
        except Busy as exc:
            unanswered = True
            if not left:
                raise SystemExit(str(exc)) from None
        sleep(WAIT_S)
    raise AssertionError


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """An order goes to the address that was typed, or nowhere."""

    def redirect_request(self, *_args: Any) -> None:
        return None


def poster(server: str) -> Post:
    opener = urllib.request.build_opener(_NoRedirect)

    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(  # noqa: S310 - main accepts https only
            server + path, json.dumps(body).encode(), {"content-type": "application/json"}
        )
        try:
            with opener.open(request, timeout=30) as response:
                return dict(json.load(response))
        except urllib.error.HTTPError as exc:
            text = f"refused ({exc.code}): {exc.read(200).decode('utf-8', 'replace')}"
            raise (Busy if exc.code in TRY_AGAIN else SystemExit)(text) from None
        except OSError as exc:
            raise Busy(f"no answer: {exc}") from None

    return post


def main() -> None:
    parser = argparse.ArgumentParser(description="Stop one vault, lift the stop, or make a code.")
    parser.add_argument("server")
    parser.add_argument("action", choices=sorted({*OPERATOR_ACTIONS, "invite"}))
    parser.add_argument(
        "account",
        nargs="?",
        help="the account address, not the owner's; not with invite. erase also lifts a stop",
    )
    parser.add_argument("--orders-file", type=Path, default=watch.DEFAULT_FOLDER / "orders.jsonl")
    parser.add_argument("--watch-file", type=Path, default=watch.DEFAULT_FOLDER / "watch.json")
    args = parser.parse_args()
    if (args.account is None) != (args.action == "invite"):
        parser.error("only invite takes no account")
    if not args.server.startswith("https://"):
        parser.error("the address of the service must start with https://")
    server = args.server.rstrip("/")
    post = poster(server)
    key = bytes.fromhex(getpass.getpass("Private key of the operator (hex): ").strip().removeprefix("0x"))
    if args.action == "invite":
        print(json.dumps(patiently(lambda: invite(server, key, post))))
        return
    note_order(args.orders_file, server, args.action, args.account, time.time())
    try:
        try:
            answer = patiently(lambda: send(server, args.action, args.account, key, post))
        except SystemExit as exc:
            # An erase that finds nothing is done, also when its answer was lost.
            if args.action == "erase" and (str(exc) == GONE or "unknown_account" in str(exc)):
                note_order(args.orders_file, server, args.action, args.account, time.time(), done=True)
            raise
        note_order(args.orders_file, server, args.action, args.account, time.time(), done=True)
        print(json.dumps(answer))
    finally:  # also after no answer: the order may have been done
        print(watch.look(server, args.watch_file)[1], file=sys.stderr)


if __name__ == "__main__":
    main()
