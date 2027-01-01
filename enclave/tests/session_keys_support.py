"""A chain that knows the keys of the accounts, with a nonce counter for each key."""

from __future__ import annotations

import time
from typing import Any

import totalreclaw_core

from tests.connect_page import bundle_of
from tests.fake_relay import _client_fake

_GET_KEY = "0x" + bytes(totalreclaw_core.encode_get_session_key("0x" + "11" * 20))[:4].hex()
_FAR = 4_000_000_000


class KeyWorld:
    """Puts the keys of the accounts into a ``FakeRelay``."""

    def __init__(self, relay: Any, *phrases: str) -> None:
        for phrase in phrases:  # a session key signs no login: the vault's own key is shown
            bundle = bundle_of(phrase)
            account = str(bundle["account"]["smart_account"]).lower()
            relay._tokens[str(bundle["vault"]["auth_key"]).removeprefix("0x")] = account
        world = relay.world
        fake = _client_fake("fake_erc4337")
        self.world = world
        self.keys: dict[str, dict[str, Any]] = {}  # address -> until, revoked
        self.counters: dict[int, int] = {}
        self.used: list[str] = []  # the key of each write that was sent
        self.broken = False

        def nonce_of(key: int) -> int:
            return (key << 64) | self.counters.get(key, 0)

        def good(address: str) -> bool:
            entry = self.keys.get(address)
            return bool(entry) and not entry["revoked"] and entry["until"] > time.time()

        public = world.public_rpc

        def public_rpc(method: str, params: list[Any]) -> Any:
            if method != "eth_call":
                return public(method, params)
            data = params[0]["data"]
            if data.startswith(_GET_KEY):
                entry = self.keys.get(("0x" + data[34:74]).lower())
                words = (
                    (int(relay.data_edge, 16), entry["until"], int(entry["revoked"])) if entry else (0, 0, 0)
                )
                return {"result": "0x" + "".join(format(word, "064x") for word in words)}
            key = int(data[74:138], 16) if len(data) >= 138 else 0
            return {"result": "0x" + format(nonce_of(key), "064x")}

        sponsored = world.relay_rpc

        def relay_rpc(method: str, params: list[Any]) -> Any:
            if method in ("pm_sponsorUserOperation", "eth_sendUserOperation"):
                key = int(params[0]["nonce"], 16) >> 64
                if key and not good("0x%040x" % key):
                    return {"error": {"code": -32500, "message": "AA24 signature error"}}
                if method == "eth_sendUserOperation":
                    self.used.append("0x%040x" % key)
            return sponsored(method, params)

        def accept(sent: dict[str, Any], op_hash: str, billed: int) -> str:
            world.ops[op_hash] = fake.Op(
                hash=op_hash,
                sender=sent["sender"],
                nonce=int(sent["nonce"], 16),
                factory=False,
                call_data=sent["callData"],
                max_fee=1,
                prio=1,
                payloads=fake.decode_payloads(sent["callData"]),
                accepted_t=world.now(),
                billed=billed,
            )
            return op_hash

        def tick() -> None:
            for op in list(world.ops.values()):
                if op.status not in ("outstanding", "submitted"):
                    continue
                if world.now() < op.accepted_t + world.mine_delay:
                    continue
                if world.drop_next:
                    world.drop_next -= 1
                    op.status = "dropped"
                    continue
                key = op.nonce >> 64
                if op.nonce != nonce_of(key):
                    op.status = "dropped"
                    continue
                self.counters[key] = self.counters.get(key, 0) + 1
                op.status, op.success, op.mined_block = "included", True, world.block
                world.events.append(
                    {
                        "kind": "uop",
                        "hash": op.hash,
                        "sender": op.sender,
                        "nonce": op.nonce,
                        "success": True,
                        "block": world.block,
                    }
                )
                world.executed_payloads.extend(op.payloads)

        world.public_rpc, world.relay_rpc = public_rpc, relay_rpc
        world.simulate = lambda data: None
        world._mempool_accept, world.tick = accept, tick

    def add(self, pair: tuple[str, str] | str) -> None:
        """The owner adds a key: its address, or ``(account, address)``."""
        address = pair if isinstance(pair, str) else pair[1]
        self.keys[address.lower()] = {"until": _FAR, "revoked": False}

    def turn_off(self, address: str) -> None:
        self.keys[address.lower()]["revoked"] = True

    async def active(
        self, http: Any, account: str, key: str, chain_id: int, data_edge: str, **_: Any
    ) -> bool:
        """``session_key_active`` for the server's own checks."""
        if self.broken:
            raise RuntimeError("no answer")
        entry = self.keys.get(key.lower())
        return bool(entry) and not entry["revoked"]
