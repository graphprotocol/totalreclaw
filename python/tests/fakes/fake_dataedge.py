"""In-memory DataEdge + subgraph, V1-shaped and V2-shaped.

V1 keys a fact by the payload id and takes the owner from the payload. V2 keys
it by ``compositeId`` (``subgraph/src/mapping.ts``) and takes the owner from the
UserOp sender. ``read`` and ``write`` choose the deployment separately, so a
test can model a switch in the middle of a session. Rows carry only the fields
the query selects, and ``owner`` is lowercase hex like the subgraph's ``Bytes``.
"""
from __future__ import annotations

import re
import struct
from typing import Any, Optional

ROW_FIELDS = re.compile(r"\)\s*\{([\w\s]+)\}")


def _decode(buf: bytes) -> dict[int, list]:
    out: dict[int, list] = {}
    pos = 0

    def varint() -> int:
        nonlocal pos
        shift = value = 0
        while True:
            b = buf[pos]
            pos += 1
            value |= (b & 0x7F) << shift
            if not b & 0x80:
                return value
            shift += 7

    while pos < len(buf):
        key = varint()
        field, wire = key >> 3, key & 7
        if wire == 0:
            value: Any = varint()
        elif wire == 1:
            value = struct.unpack("<d", buf[pos:pos + 8])[0]
            pos += 8
        else:
            size = varint()
            value = buf[pos:pos + size]
            pos += size
        out.setdefault(field, []).append(value)
    return out


def composite_id(sender: str, payload_id: str) -> str:
    """``compositeId`` of the V2 mapping: case-sensitive own prefix check."""
    prefix = sender.lower() + ":"
    return payload_id if payload_id.startswith(prefix) else prefix + payload_id


class FakeDataEdge:
    def __init__(self, version: str = "v1") -> None:
        self.read = self.write = version
        self.facts: dict[str, dict[str, dict]] = {"v1": {}, "v2": {}}
        self.indices: dict[str, list[dict]] = {"v1": [], "v2": []}
        self.payload_ids: list[str] = []  # id field of every write, in order
        self.tombstoned: list[str] = []  # id field of every tombstone, in order
        self.indexing = True  # False: writes land but are not indexed yet
        self._queued: list[tuple[str, str, bytes]] = []
        self.clock = 1_790_000_000

    # -- chain ---------------------------------------------------------------
    async def send(self, *, sender: str, protobuf_payload: bytes, **_: Any) -> str:
        self._emit(sender, protobuf_payload)
        return "0x" + "ab" * 32

    async def send_batch(self, *, sender: str, protobuf_payloads: list[bytes], **_: Any) -> str:
        for payload in protobuf_payloads:
            self._emit(sender, payload)
        return "0x" + "cd" * 32

    def _emit(self, sender: str, payload: bytes) -> None:
        fields = _decode(payload)
        fact_id = fields[1][0].decode()
        self.payload_ids.append(fact_id)
        if fields[6][0] < 0.3:
            self.tombstoned.append(fact_id)
        self._queued.append((self.write, sender, payload))
        if self.indexing:
            self.index()

    def index(self) -> None:
        queued, self._queued = self._queued, []
        for version, sender, payload in queued:
            self._handle(version, sender, payload)

    def _handle(self, version: str, sender: str, payload: bytes) -> None:
        f = _decode(payload)
        payload_id = f[1][0].decode()
        if version == "v1":
            key, owner = payload_id, f[3][0].decode().lower()
        else:
            key, owner = composite_id(sender, payload_id), sender.lower()
        self.clock += 1
        self.facts[version][key] = {
            "id": key,
            "owner": owner,
            "encryptedBlob": "0x" + f[4][0].hex(),
            "encryptedEmbedding": f[13][0].decode() if 13 in f else None,
            "decayScore": str(f[6][0]),
            "isActive": f[6][0] >= 0.3,
            "contentFp": f[10][0].decode() if 10 in f else "",
            "version": f[8][0] if 8 in f else 0,
            # Field 14 of the payload (internal#573): 1 = keyed tags, absent = the unkeyed scheme.
            "indexScheme": f[14][0] if 14 in f else 0,
            "timestamp": str(self.clock),
            "createdAt": str(self.clock),
            "blockNumber": str(self.clock),
        }
        for hash_ in f.get(5, []):
            self.indices[version].append(
                {"id": f"{key}-{hash_.decode()}", "hash": hash_.decode(), "fact": key, "owner": owner}
            )

    # -- test access ---------------------------------------------------------
    def row(self, owner: str, payload_id: str, version: Optional[str] = None) -> Optional[dict]:
        version = version or self.read
        key = payload_id if version == "v1" else composite_id(owner, payload_id)
        return self.facts[version].get(key)

    def active_ids(self, version: Optional[str] = None) -> set[str]:
        return {k for k, r in self.facts[version or self.read].items() if r["isActive"]}

    # -- subgraph ------------------------------------------------------------
    async def query(self, gql: str, variables: dict, chain: Any = None) -> dict:
        rows = self.facts[self.read]
        if "SearchByBlindIndexGroup" in gql:  # aliased c0.., each its own page
            data = {}
            for i in range(sum(1 for k in variables if re.fullmatch(r"t\d+", k))):
                one = await self.query(
                    "blindIndexes(", {**variables, "trapdoors": variables[f"t{i}"]}
                )
                data[f"c{i}"] = one["data"]["blindIndexes"]
            return {"data": data}
        if "blindIndexes(" in gql:
            hits = [
                e for e in self.indices[self.read]
                if e["hash"] in variables["trapdoors"]
                and e["owner"] == variables["owner"]
                and rows[e["fact"]]["isActive"]
                and e["id"] > variables.get("lastId", "")
            ]
            return {"data": {"blindIndexes": [
                {"id": e["id"], "fact": {"id": e["fact"]}} for e in hits[: variables["first"]]
            ]}}
        fields = ROW_FIELDS.search(gql).group(1).split()

        def project(row: dict) -> dict:
            return {k: row[k] for k in fields}

        if "fact(id:" in gql:  # the lookup of a client from before V2
            row = rows.get(variables["id"])
            return {"data": {"fact": project(row) if row else None}}
        # ``Bytes`` filters match the lowercase hex the subgraph stores.
        found = [r for r in rows.values() if r["owner"] == variables["owner"]]
        if "isActive: true" in gql:
            found = [r for r in found if r["isActive"]]
        if "id_in: $ids" in gql:
            found = [r for r in found if r["id"] in variables["ids"]]
        if "contentFp_in" in gql:
            found = [r for r in found if r["contentFp"] in variables["fps"]]
        if "id_gt: $lastId" in gql:  # the whole-vault read of a forget, by id
            found = sorted((r for r in found if r["id"] > variables["lastId"]), key=lambda r: r["id"])
            return {"data": {"facts": [project(r) for r in found[: variables["first"]]]}}
        found.sort(key=lambda r: r["timestamp"], reverse=True)
        skip = variables.get("skip", 0)
        return {"data": {"facts": [project(r) for r in found[skip: skip + variables.get("first", 1000)]]}}
