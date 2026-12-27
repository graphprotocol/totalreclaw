/** Old formats, read as they are: no field invented, none dropped that can be kept. */
import { describe, it, expect } from "vitest";
import { readBlob } from "./blob";
import { sourceBreakdown, type SessionGroup } from "./vault/timeline";

const read = (row: unknown) => readBlob(JSON.stringify(row)) as unknown as Record<string, unknown>;

describe("readBlob", () => {
  it.each(["directive", "commitment", "episode", "summary", "preference"])("keeps the type %s", (type) => {
    expect(read({ t: "x", c: type }).type).toBe(type);
    expect(read({ text: "x", metadata: { type } }).type).toBe(type);
  });

  it.each(["constructor", "__proto__", "toString", "nonsense"])("reads an unknown type code %s as a claim", (c) => {
    expect(read({ t: "x", c }).type).toBe("claim");
    expect(read({ text: "x", metadata: { type: c } }).type).toBe("claim");
  });

  it("keeps the source of an old row when it is one of the known ones", () => {
    expect(read({ text: "x", metadata: { source: "user" } }).source).toBe("user");
    expect(read({ text: "x", metadata: { source: "auto_extraction" } })).not.toHaveProperty("source");
    expect(read({ t: "x", sa: "openclaw" })).not.toHaveProperty("source");
  });

  it("drops entities without a name, which no page can show", () => {
    const short = read({ t: "x", c: "fact", e: [null, { tp: "place" }, { n: "Porto", tp: "place" }] });
    const now = read({ text: "x", type: "claim", entities: [null, 5, { type: "place" }, { name: "Porto", type: "place" }] });
    for (const claim of [short, now]) expect((claim.entities as Array<{ name: string }>).map((e) => e.name)).toEqual(["Porto"]);
  });

  it("labels a row without a source in the session panel", () => {
    const group = { facts: [{ claim: {} }] } as unknown as SessionGroup;
    expect(sourceBreakdown(group)).toEqual([{ label: "unknown", n: 1 }]);
  });
});
