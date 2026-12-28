import { BlindIndex } from "../generated/schema";
import { assert, beforeEach, clearStore, describe, test } from "matchstick-as/assembly/index";
import { ALICE, BOB, Payload, fact, send, tag, tombstone } from "./helpers";

const A = ALICE + ":f1";
const B = BOB + ":f1";

describe("handleLog: ordinary writes", () => {
  beforeEach(() => {
    clearStore();
  });

  test("a write is indexed with its tags", () => {
    send(ALICE, fact("f1", [tag(1), tag(2)]));
    assert.fieldEquals("Fact", A, "owner", ALICE);
    assert.fieldEquals("Fact", A, "isActive", "true");
    assert.fieldEquals("Fact", A, "contentFp", "fp");
    assert.entityCount("BlindIndex", 2);
    assert.fieldEquals("BlindIndex", A + "-" + tag(1), "fact", A);
    assert.fieldEquals("GlobalState", "global", "totalFacts", "1");
  });

  test("a forget deactivates the fact and keeps its tags", () => {
    send(ALICE, fact("f1", [tag(1)]));
    send(ALICE, tombstone("f1"), 1);
    assert.fieldEquals("Fact", A, "isActive", "false");
    assert.entityCount("Fact", 1);
    assert.entityCount("BlindIndex", 1);
  });

  test("a forget by the full id round-tripped from recall", () => {
    send(ALICE, fact("f1", [tag(1)]));
    send(ALICE, tombstone(A), 1);
    assert.fieldEquals("Fact", A, "isActive", "false");
    assert.entityCount("Fact", 1);
  });

  test("a second write that repeats the same tags adds only new ones", () => {
    send(ALICE, fact("f1", [tag(1), tag(2)]));
    send(ALICE, fact("f1", [tag(1), tag(2), tag(3)]), 1);
    assert.entityCount("Fact", 1);
    assert.entityCount("BlindIndex", 3);
    assert.fieldEquals("GlobalState", "global", "totalFacts", "1");
  });

  test("a second write leaves the stored tag rows as they are", () => {
    send(ALICE, fact("f1", [tag(1)]));
    let row = BlindIndex.load(A + "-" + tag(1))!;
    row.hash = "kept";
    row.save();
    send(ALICE, fact("f1", [tag(1)]), 1);
    assert.fieldEquals("BlindIndex", A + "-" + tag(1), "hash", "kept");
  });

  test("a tag repeated inside one payload is stored once", () => {
    send(ALICE, fact("f1", [tag(1), tag(1)]));
    assert.entityCount("BlindIndex", 1);
  });

  test("two facts with similar ids keep their own tags", () => {
    send(ALICE, fact("p", [tag(1)]));
    send(ALICE, fact("p-" + tag(1), [tag(1)]), 1);
    assert.entityCount("Fact", 2);
    assert.entityCount("BlindIndex", 2);
  });

  test("the same fact id from a second account is a separate fact", () => {
    send(ALICE, fact("f1", [tag(1)]));
    send(BOB, fact("f1", [tag(1)]), 1);
    send(BOB, tombstone(A), 2);
    assert.fieldEquals("Fact", A, "isActive", "true");
    assert.fieldEquals("Fact", B, "owner", BOB);
    assert.fieldEquals("BlindIndex", B + "-" + tag(1), "owner", BOB);
  });

  test("decay values that are not numbers in [0, 1] are brought into range", () => {
    send(ALICE, new Payload().str(1, "nan").str(4, "c").decay(f64.NaN).mark());
    send(ALICE, new Payload().str(1, "inf").str(4, "c").decay(f64.POSITIVE_INFINITY).mark(), 1);
    send(ALICE, new Payload().str(1, "big").str(4, "c").decay(7.5).mark(), 2);
    assert.fieldEquals("Fact", ALICE + ":nan", "decayScore", "0");
    assert.fieldEquals("Fact", ALICE + ":inf", "decayScore", "0");
    assert.fieldEquals("Fact", ALICE + ":big", "decayScore", "1");
  });

  test("a decay value below 0 or next to 0 is stored as 0 and inactive", () => {
    send(ALICE, new Payload().str(1, "neg").decay(-1.0).str(4, "c").mark());
    send(ALICE, new Payload().str(1, "tiny").decay(1e-13).str(4, "c").mark(), 1);
    send(ALICE, new Payload().str(1, "small").decay(5e-7).str(4, "c").mark(), 2);
    assert.fieldEquals("Fact", ALICE + ":small", "decayScore", "0");
    assert.fieldEquals("Fact", ALICE + ":small", "isActive", "false");
    assert.fieldEquals("Fact", ALICE + ":neg", "decayScore", "0");
    assert.fieldEquals("Fact", ALICE + ":neg", "isActive", "false");
    assert.fieldEquals("Fact", ALICE + ":tiny", "decayScore", "0");
    assert.fieldEquals("Fact", ALICE + ":tiny", "isActive", "false");
  });
});
