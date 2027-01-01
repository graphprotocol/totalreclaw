/**
 * The rows every client's export runs (tests/parity/fixtures/export-rows-v1.json):
 * every active row is in the export or counted as unreadable.
 */
import { describe, it, expect } from "vitest";
import fixture from "../../../tests/parity/fixtures/export-rows-v1.json";
import { decryptVault } from "./api";
import { toExportJson, toExportMarkdown } from "./export";
import { encryptBlob } from "./crypto";
import type { RawFact, SessionKeys } from "./types";

const KEY = new Uint8Array(32).fill(7);
const KEYS = { encryptionKey: KEY } as SessionKeys;

interface Row {
  id: string;
  case: string;
  blob: unknown;
  forgotten?: boolean;
  expect: Record<string, unknown> | "unreadable" | "left out";
  absent?: string[];
}

// The browser cannot read the forgotten list, which is sealed on the agent's
// machine: a forgotten memory is out only when its row was removed, and the
// fixture's row that is forgotten but still active has no case here.
const rows = (fixture.rows as Row[]).filter((r) => !r.forgotten);

const stored = new Date(fixture.stored_at * 1000).toISOString();
const facts: RawFact[] = rows.map((r) => ({
  id: r.id,
  encrypted_blob:
    r.blob === null ? "ab".repeat(48) : encryptBlob(typeof r.blob === "string" ? r.blob : JSON.stringify(r.blob), KEY),
  blind_indices: [],
  decay_score: 1,
  version: 4,
  source: "",
  created_at: stored,
  updated_at: stored,
  is_active: true,
}));

describe("export of the shared rows", () => {
  const vault = decryptVault(facts, KEYS);
  const file = JSON.parse(toExportJson(vault.items, new Date(), { unreadable: vault.unreadable })) as {
    incomplete?: boolean;
    unreadable?: number;
    facts: Array<Record<string, unknown>>;
  };
  const exported = new Map(file.facts.map((f) => [f.id as string, f]));

  for (const row of rows) {
    it(row.case, () => {
      const got = exported.get(row.id);
      if (typeof row.expect === "string") {
        expect(got).toBeUndefined();
        return;
      }
      expect(got).toBeDefined();
      for (const [field, value] of Object.entries(row.expect)) expect(got![field], field).toEqual(value);
      for (const field of row.absent ?? []) expect(got, field).not.toHaveProperty(field);
    });
  }

  it("says that it is incomplete, and how many rows are missing", () => {
    const missing = rows.filter((r) => r.expect === "unreadable").length;
    expect(file).toMatchObject({ incomplete: true, unreadable: missing });
    expect(toExportMarkdown(vault.items, new Date(), { unreadable: vault.unreadable })).toContain(`INCOMPLETE: ${missing} memories`);
  });
});
