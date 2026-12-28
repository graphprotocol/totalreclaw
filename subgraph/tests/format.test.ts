import { assert, beforeEach, clearStore, describe, test } from "matchstick-as/assembly/index";
import { ALICE, Payload, fact, send, tag, text, tombstone } from "./helpers";
import {
  MAX_BLIND_INDICES,
  MAX_CONTENT_FP_LEN,
  MAX_EMBEDDING_LEN,
  MAX_PAYLOAD_BYTES,
} from "../src/protobuf";

// Records outside the expected format are skipped as a whole.

const A = ALICE + ":f1";

function tags(count: i32): string[] {
  let out = new Array<string>(count);
  for (let i = 0; i < count; i++) out[i] = tag(i);
  return out;
}

/** A fact padded with an unknown field to exactly `size` bytes. */
function sized(size: i32): Payload {
  let p = fact("f1", [tag(1)]);
  // field 15, length-delimited: 1 key byte and a 3-byte length here.
  let pad = size - p.bytes.length - 4;
  p.str(15, text(pad));
  assert.i32Equals(p.bytes.length, size);
  return p;
}

function nothingStored(): void {
  assert.entityCount("Fact", 0);
  assert.entityCount("BlindIndex", 0);
  assert.entityCount("GlobalState", 0);
}

describe("handleLog: expected format", () => {
  beforeEach(() => {
    clearStore();
  });

  test("the constants", () => {
    assert.i32Equals(MAX_PAYLOAD_BYTES, 262144);
    assert.i32Equals(MAX_BLIND_INDICES, 4000);
    assert.i32Equals(MAX_CONTENT_FP_LEN, 256);
    assert.i32Equals(MAX_EMBEDDING_LEN, 65536);
  });

  test("a large record is indexed", () => {
    send(ALICE, sized(MAX_PAYLOAD_BYTES));
    assert.entityCount("Fact", 1);
  });

  test("a record that is too large is skipped", () => {
    send(ALICE, sized(MAX_PAYLOAD_BYTES + 1));
    nothingStored();
  });

  test("a record with many tags is indexed", () => {
    send(ALICE, fact("f1", tags(3900)));
    assert.entityCount("BlindIndex", 3900);
  });

  test("a record with too many tags is skipped", () => {
    send(ALICE, fact("f1", tags(MAX_BLIND_INDICES + 1)));
    nothingStored();
  });

  test("a tag in another form skips the whole record", () => {
    let other = [
      "",
      "t1",
      text(63),
      text(65),
      text(64, "A"),
      text(63) + "g",
      text(63) + "\u0000",
      text(63) + "-",
      text(62) + "\u00e9",
    ];
    for (let i = 0; i < other.length; i++) {
      send(ALICE, fact("f" + i.toString(), [tag(1), other[i]]), i);
    }
    nothingStored();
  });

  test("a tag with other bytes skips the record", () => {
    let p = fact("f1", [tag(1)]).byte((5 << 3) | 2).byte(64);
    for (let i = 0; i < 64; i++) p.byte(0xff);
    send(ALICE, p);
    nothingStored();
  });

  test("a removal that carries a tag in another form changes nothing", () => {
    send(ALICE, fact("f1", [tag(1)]));
    send(ALICE, tombstone("f1").str(5, "t1"), 1);
    assert.fieldEquals("Fact", A, "isActive", "true");
  });

  test("an id that is too long is skipped", () => {
    // sender and ':' take 43 characters of the 128.
    send(ALICE, fact(text(86), [tag(1)]));
    nothingStored();
  });

  test("a long id is indexed", () => {
    send(ALICE, fact(text(85), [tag(1)]));
    assert.entityCount("Fact", 1);
  });

  test("a fingerprint or embedding that is too long skips the record", () => {
    send(ALICE, fact("f1", [tag(1)]).str(10, text(MAX_CONTENT_FP_LEN + 1)));
    send(ALICE, fact("f2", [tag(1)]).str(13, text(MAX_EMBEDDING_LEN + 1)), 1);
    nothingStored();
  });

  test("a long fingerprint and embedding are stored", () => {
    send(ALICE, fact("f1", [tag(1)]).str(10, text(MAX_CONTENT_FP_LEN)).str(13, text(MAX_EMBEDDING_LEN)));
    assert.entityCount("Fact", 1);
  });

  test("a skipped write leaves an existing fact as it was", () => {
    send(ALICE, fact("f1", [tag(1)]));
    send(ALICE, tombstone("f1").str(10, text(MAX_CONTENT_FP_LEN + 1)), 1);
    send(ALICE, fact("f1", tags(MAX_BLIND_INDICES + 1)), 2);
    assert.fieldEquals("Fact", A, "isActive", "true");
    assert.fieldEquals("Fact", A, "contentFp", "fp");
    assert.entityCount("BlindIndex", 1);
  });
});

describe("handleLog: a record that does not read to its end", () => {
  beforeEach(() => {
    clearStore();
    send(ALICE, fact("f1", [tag(1)]));
  });

  test("a lone tag byte at the end: the whole record is ignored", () => {
    send(ALICE, tombstone("f1").byte((10 << 3) | 2), 1);
    assert.fieldEquals("Fact", A, "isActive", "true");
  });

  test("a length with its continuation bit set: the whole record is ignored", () => {
    send(ALICE, tombstone("f1").byte((10 << 3) | 2).byte(0x80), 1);
    assert.fieldEquals("Fact", A, "isActive", "true");
  });

  test("a varint longer than 10 bytes: the whole record is ignored", () => {
    let p = tombstone("f1").byte(8 << 3);
    for (let i = 0; i < 10; i++) p.byte(0xff);
    send(ALICE, p.byte(0x01), 1);
    assert.fieldEquals("Fact", A, "isActive", "true");
  });

  test("a length that is far past the end: the whole record is ignored", () => {
    // 2^33, then a 10-byte length that ends in 01.
    let far = tombstone("f1").byte((10 << 3) | 2).varint(<u64>1 << 33).byte(1);
    send(ALICE, far, 1);
    let long = tombstone("f1").byte((10 << 3) | 2).byte(0x83);
    for (let i = 0; i < 8; i++) long.byte(0x80);
    send(ALICE, long.byte(0x01).byte(1).byte(2).byte(3), 2);
    assert.fieldEquals("Fact", A, "isActive", "true");
    assert.fieldEquals("Fact", A, "contentFp", "fp");
  });

  test("a record cut at any byte changes nothing", () => {
    let whole = fact("f1", [tag(2)]).str(2, "2026-01-02T03:04:05Z").str(10, "new").str(13, "abcd");
    // Field 14 goes last, as the encoders write it.
    let fields = whole.bytes.slice(0);
    let marker = new Payload().mark().bytes;
    let at = -1;
    for (let i = 0; i + 1 < fields.length; i++) {
      if (fields[i] == marker[0] && fields[i + 1] == marker[1]) { at = i; break; }
    }
    assert.assertTrue(at >= 0);
    let ordered = fields.slice(0, at).concat(fields.slice(at + 2)).concat(marker);
    for (let n = 1; n < ordered.length; n++) {
      let part = new Payload();
      part.bytes = ordered.slice(0, n);
      send(ALICE, part, n);
    }
    assert.entityCount("Fact", 1);
    assert.entityCount("BlindIndex", 1);
    assert.fieldEquals("Fact", A, "isActive", "true");
    assert.fieldEquals("Fact", A, "contentFp", "fp");
  });

  test("a record cut before field 14 is ignored", () => {
    let whole = tombstone("f1");
    whole.bytes.pop();
    whole.bytes.pop();
    send(ALICE, whole, 1);
    assert.fieldEquals("Fact", A, "isActive", "true");
    send(ALICE, fact("f2", [tag(2)]).byte(0x80), 2);
    assert.entityCount("Fact", 1);
    assert.entityCount("BlindIndex", 1);
  });
});
