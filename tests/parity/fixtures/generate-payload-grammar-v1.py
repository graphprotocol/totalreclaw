"""Generate payload-grammar-v1.json: which outer payloads count under index scheme 1.

The programs that apply the scheme rule to a DataEdge payload (the relay's write
check and the indexer) are to load this file, so that two parsers do not disagree
on the same bytes. It does not describe the narrower owner reader in core
(`fact_owner`), which only reads records the client built itself. Standard library
only; no keys and no real data.

The rules:
- A payload is a sequence of protobuf fields. It must end exactly at the last byte.
- A key is a varint of at most 10 bytes. The field number (key >> 3) is at least 1.
- Wire types 0 (varint, at most 10 bytes), 1 (8 bytes), 2 (length, then that many
  bytes) and 5 (4 bytes) are read. Wire types 3, 4, 6 and 7 are refused.
- A field that runs past the end is refused.
- Field 14 (index_scheme) appears exactly once, as a varint with the value 1.
- Other field numbers are skipped.
- Numbers are compared in full. A value or field number that only becomes 1 or 14
  after it is cut to 32 or 64 bits does not count.

`parses` says whether the bytes are a sequence of fields. `counts` says whether
the payload counts: it parses and field 14 follows its rule. `counts` says
nothing about the other fields: the marker is the writer's claim, so a marked
payload with an unkeyed tag in field 5 counts.

Run from the repo root:  python3 tests/parity/fixtures/generate-payload-grammar-v1.py
Check without writing:   add --check
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

OUT = Path(__file__).with_name("payload-grammar-v1.json")


def read_varint(buf: bytes, pos: int) -> tuple[int, int] | None:
    value = 0
    for i in range(10):
        if pos + i >= len(buf):
            return None
        byte = buf[pos + i]
        value |= (byte & 0x7F) << (7 * i)
        if not byte & 0x80:
            return value, pos + i + 1
    return None


def parse(buf: bytes) -> list[tuple[int, int, int | None]] | None:
    """The fields as (number, wire type, varint value or None), or None."""
    fields, pos = [], 0
    while pos < len(buf):
        key = read_varint(buf, pos)
        if key is None:
            return None
        number, wire_type, pos = key[0] >> 3, key[0] & 7, key[1]
        if number < 1:
            return None
        value = None
        if wire_type == 0:
            got = read_varint(buf, pos)
            if got is None:
                return None
            value, pos = got
        elif wire_type == 1:
            pos += 8
        elif wire_type == 2:
            got = read_varint(buf, pos)
            if got is None:
                return None
            pos = got[1] + got[0]
        elif wire_type == 5:
            pos += 4
        else:
            return None
        if pos > len(buf):
            return None
        fields.append((number, wire_type, value))
    return fields


def counts(buf: bytes) -> bool:
    fields = parse(buf)
    if fields is None:
        return False
    marker = [(wire_type, value) for number, wire_type, value in fields if number == 14]
    return marker == [(0, 1)]


def varint(n: int) -> bytes:
    out = b""
    while n > 0x7F:
        out += bytes([(n & 0x7F) | 0x80])
        n >>= 7
    return out + bytes([n])


def key(number: int, wire_type: int) -> bytes:
    return varint((number << 3) | wire_type)


def ld(number: int, data: bytes) -> bytes:
    return key(number, 2) + varint(len(data)) + data


def vf(number: int, value: int) -> bytes:
    return key(number, 0) + varint(value)


BODY = ld(1, b"fact-1") + ld(4, b"\xde\xad\xbe\xef") + ld(5, b"a" * 64)
MARK = vf(14, 1)
TOMBSTONE = ld(1, b"fact-1") + ld(4, b"") + key(6, 1) + bytes(8) + vf(7, 0) + MARK

# (name, bytes, parses, counts). The two verdicts are written by hand; main()
# checks them against the parser above.
CASES = [
    ("marked_fact", BODY + MARK, True, True),
    ("marked_tombstone", TOMBSTONE, True, True),
    ("marker_first", MARK + BODY, True, True),
    ("marker_only", MARK, True, True),
    ("empty", b"", True, False),
    ("no_marker", BODY, True, False),
    # Each accepted wire type, whole and cut short.
    ("unknown_varint", BODY + MARK + vf(20, 300), True, True),
    ("unknown_varint_cut", BODY + MARK + key(20, 0) + b"\xac", False, False),
    ("unknown_varint_no_value", BODY + MARK + key(20, 0), False, False),
    ("unknown_fixed64", BODY + MARK + key(20, 1) + bytes(8), True, True),
    ("unknown_fixed64_cut", BODY + MARK + key(20, 1) + bytes(7), False, False),
    ("unknown_bytes", BODY + MARK + ld(20, b"xyz"), True, True),
    ("unknown_bytes_empty", BODY + MARK + ld(20, b""), True, True),
    ("unknown_bytes_cut", BODY + MARK + key(20, 2) + varint(4) + b"xyz", False, False),
    ("unknown_bytes_no_length", BODY + MARK + key(20, 2), False, False),
    ("unknown_bytes_huge_length", BODY + MARK + key(20, 2) + varint(2**64 - 1), False, False),
    # A length that would fit after a cut to 32 or 64 bits, and one written too long.
    ("unknown_bytes_length_3_plus_2_pow_32", BODY + MARK + key(20, 2) + varint(2**32 + 3) + b"xyz", False, False),
    ("unknown_bytes_length_3_plus_2_pow_64", BODY + MARK + key(20, 2) + varint(2**64 + 3) + b"xyz", False, False),
    ("unknown_bytes_length_of_11_bytes", BODY + MARK + key(20, 2) + b"\x83" + b"\x80" * 9 + b"\x00xyz", False, False),
    ("unknown_fixed32", BODY + MARK + key(20, 5) + bytes(4), True, True),
    ("unknown_fixed32_cut", BODY + MARK + key(20, 5) + bytes(3), False, False),
    ("marker_cut", BODY + key(14, 0), False, False),
    # Wire types that are never read.
    ("wire_type_3", BODY + MARK + key(20, 3), False, False),
    ("wire_type_4", BODY + MARK + key(20, 4), False, False),
    ("wire_type_6", BODY + MARK + key(20, 6), False, False),
    ("wire_type_7", BODY + MARK + key(20, 7), False, False),
    ("closed_group", BODY + MARK + key(20, 3) + key(20, 4), False, False),
    # Field numbers and varint length.
    ("field_number_0", BODY + MARK + vf(0, 0), False, False),
    ("field_number_0_as_bytes", BODY + MARK + ld(0, b""), False, False),
    ("field_number_2_pow_60", BODY + MARK + vf(2**60, 0), True, True),
    ("known_field_with_another_wire_type", BODY + MARK + vf(5, 1), True, True),
    ("key_of_11_bytes", BODY + MARK + b"\x80" * 10 + b"\x01\x00", False, False),
    ("value_of_11_bytes", BODY + MARK + key(20, 0) + b"\x80" * 10 + b"\x00", False, False),
    ("value_of_10_bytes", BODY + MARK + vf(20, 2**63), True, True),
    # The marker rule.
    ("marker_twice", BODY + MARK + MARK, True, False),
    ("marker_0_then_1", BODY + vf(14, 0) + MARK, True, False),
    ("marker_1_then_0", BODY + MARK + vf(14, 0), True, False),
    ("marker_value_0", BODY + vf(14, 0), True, False),
    ("marker_value_2", BODY + vf(14, 2), True, False),
    ("marker_as_bytes", BODY + ld(14, b"\x01"), True, False),
    ("marker_as_fixed32", BODY + key(14, 5) + (1).to_bytes(4, "little"), True, False),
    ("marker_as_fixed64", BODY + key(14, 1) + (1).to_bytes(8, "little"), True, False),
    ("marker_and_a_second_as_bytes", BODY + MARK + ld(14, b"\x01"), True, False),
    ("marker_value_longer_encoding_of_1", BODY + key(14, 0) + b"\x81\x00", True, True),
    # The key of field 14 written longer than it needs to be.
    ("marker_with_longer_key", BODY + b"\xf0\x00\x01", True, True),
    ("marker_and_a_second_with_longer_key", BODY + MARK + b"\xf0\x00\x01", True, False),
    ("marker_value_1_plus_2_pow_32", BODY + vf(14, 2**32 + 1), True, False),
    ("marker_value_1_plus_2_pow_64", BODY + key(14, 0) + b"\x81" + b"\x80" * 8 + b"\x02", True, False),
    ("field_number_14_plus_2_pow_32", BODY + vf(2**32 + 14, 1), True, False),
    ("field_number_14_plus_2_pow_61", BODY + vf(2**61 + 14, 1), True, False),
    ("marker_and_field_number_14_plus_2_pow_61", BODY + MARK + vf(2**61 + 14, 1), True, True),
    # The marker only counts in a payload that parses to its end.
    ("marker_inside_bytes", BODY + ld(20, MARK), True, False),
    # A key held in a float rounds this field number to one that ends the key elsewhere.
    ("marker_inside_bytes_of_a_very_high_field", BODY + ld(2**61 + 20, MARK), True, False),
    ("marker_then_garbage", BODY + MARK + b"\xff\xff\xff", False, False),
    ("marker_then_partial_key", BODY + MARK + b"\x80", False, False),
    ("marker_then_zero_byte", BODY + MARK + b"\x00", False, False),
]


def document() -> str:
    names = [c[0] for c in CASES]
    assert len(set(names)) == len(names), "duplicate case name"
    cases = []
    for name, buf, want_parses, want_counts in CASES:
        assert (parse(buf) is not None, counts(buf)) == (want_parses, want_counts), name
        cases.append({"name": name, "payload_hex": buf.hex(), "parses": want_parses, "counts": want_counts})
    # The bytes core's keyed encoders write (pinned by its own tests) must count.
    wire = json.loads(OUT.with_name("keyed-blind-indices-v1.json").read_text())["wire"]
    for name in ("fact", "tombstone"):
        assert counts(bytes.fromhex(wire[name]["expected_hex"])), name
    return json.dumps({"scheme": 1, "cases": cases}, indent=2) + "\n"


if __name__ == "__main__":
    text = document()
    if "--check" in sys.argv[1:]:
        assert OUT.read_text() == text, f"{OUT.name} is stale: run the generator"
    else:
        OUT.write_text(text)
        print(f"wrote {OUT}")
