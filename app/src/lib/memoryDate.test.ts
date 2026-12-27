import { describe, expect, it } from "vitest";
import { memoryDate } from "./memoryDate";

const RECORD = new Date("2026-12-27T10:00:00.000Z");

describe("the date of a memory", () => {
  it.each([
    ["an imported memory", { created_at: "2025-03-04T09:30:00Z" }, "2025-03-04T09:30:00.000Z"],
    ["an offset", { created_at: "2025-03-04T09:30:00+02:00" }, "2025-03-04T07:30:00.000Z"],
    ["no zone, read as UTC", { created_at: "2025-03-04T09:30:00" }, "2025-03-04T09:30:00.000Z"],
    ["a space for the T", { created_at: "2025-03-04 09:30:00" }, "2025-03-04T09:30:00.000Z"],
    ["a day only", { created_at: "2025-03-04" }, "2025-03-04T00:00:00.000Z"],
    ["the old short key", { ea: "2025-03-04T09:30:00Z" }, "2025-03-04T09:30:00.000Z"],
    ["the metadata key", { metadata: { created_at: "2025-03-04T09:30:00Z" } }, "2025-03-04T09:30:00.000Z"],
  ])("%s gives the date inside", (_name, claim, want) => {
    expect(memoryDate(claim, RECORD).toISOString()).toBe(want);
  });

  it.each([
    ["missing", {}],
    ["not a date", { created_at: "last Tuesday" }],
    ["not ISO", { created_at: "March 4, 2025" }],
    ["not text", { created_at: 1741080600 }],
    ["in the future", { created_at: "2999-01-01T00:00:00Z" }],
    ["before 2000", { created_at: "1999-12-31T23:59:59Z" }],
  ])("a date inside that is %s gives the record's date", (_name, claim) => {
    expect(memoryDate(claim, RECORD)).toBe(RECORD);
  });
});
