import { decryptVault } from "./api";
import { encryptBlob } from "./crypto";
import type { RawFact, SessionKeys } from "./types";
/**
 * #323 — vault export serializers.
 *
 * The contract under test is MCP round-trip compatibility: the JSON shape
 * must satisfy `parseJsonContent` in mcp/src/tools/import.ts (a `facts`
 * array whose items carry `text` + optional `importance`/`type`/`id`), and
 * the markdown must satisfy `parseMarkdownContent` (`## <text>` sections
 * split by `---`, `**Importance:**` / `**Type:**` bullets, `ID: \`…\``).
 * The markdown assertions below literally apply the importer's regexes.
 */
import { describe, it, expect } from "vitest";
import { toExportJson, toExportMarkdown, exportFilename, EXPORT_VERSION } from "./export";
import type { VaultItem, MemoryClaimV1 } from "./types";

function item(overrides: Partial<MemoryClaimV1> = {}, extra: Partial<VaultItem> = {}): VaultItem {
  const claim: MemoryClaimV1 = {
    id: "fact-1",
    text: "Pedro lives in Porto",
    type: "claim",
    source: "user",
    created_at: "2026-07-01T10:00:00.000Z",
    schema_version: "1.0",
    importance: 7,
    ...overrides,
  };
  return {
    id: claim.id,
    claim,
    type: claim.type,
    pinned: false,
    createdAt: new Date("2026-07-01T10:00:00.000Z"),
    rawBlob: "00",
    blindIndices: [],
    decayScore: 100,
    isActive: true,
    ...extra,
  };
}

const NOW = new Date("2026-07-16T00:00:00.000Z");

describe("toExportJson", () => {
  it("writes when it was stored as `timestamp`, and the memory's own date as `created_at`", () => {
    const moved = item(
      { created_at: "2025-01-05T08:00:00.000Z" },
      { createdAt: new Date("2025-01-05T08:00:00.000Z"), recordDate: new Date("2026-07-01T10:00:00.000Z") },
    );
    const [fact] = (JSON.parse(toExportJson([moved], new Date("2026-08-01T00:00:00Z"))) as { facts: Record<string, string>[] }).facts;
    expect(fact.created_at).toBe("2025-01-05T08:00:00.000Z");
    expect(fact.timestamp).toBe("2026-07-01 10:00:00 UTC");
  });

  it("emits the MCP export envelope: version + exported_at + facts[]", () => {
    const parsed = JSON.parse(toExportJson([item()], NOW));
    // The format of every client (docs/specs/totalreclaw/export-format.md).
    expect([parsed.format, parsed.version, parsed.count]).toEqual(["totalreclaw-export", EXPORT_VERSION, 1]);
    expect(parsed.summary).toEqual({ by_type: { claim: 1 }, by_source: { user: 1 } });
    expect(parsed.forgotten_check).toMatch(/forgotten/);
    expect(parsed).not.toHaveProperty("incomplete");
    expect(parsed.exported_at).toBe(NOW.toISOString());
    expect(Array.isArray(parsed.facts)).toBe(true);
    expect(parsed.facts).toHaveLength(1);
  });

  it("each fact carries the importer-required keys with exact values", () => {
    const f = JSON.parse(toExportJson([item()], NOW)).facts[0];
    expect(f.id).toBe("fact-1");
    expect(f.text).toBe("Pedro lives in Porto");
    expect(f.type).toBe("claim");
    expect(f.importance).toBe(7);
    expect(f.created_at).toBe("2026-07-01T10:00:00.000Z");
    expect(f.source).toBe("user");
    // An absent key means no value (the spec).
    expect(f).not.toHaveProperty("metadata");
  });

  it("surfaces optional v1 fields only when present", () => {
    const rich = JSON.parse(
      toExportJson(
        [
          item({
            scope: "work",
            volatility: "stable",
            reasoning: "chose X because Y",
            entities: [{ name: "Porto", type: "place" }] as MemoryClaimV1["entities"],
            agent_name: "John",
            metadata: { session_id: "s-42" },
          }),
        ],
        NOW,
      ),
    ).facts[0];
    expect(rich.scope).toBe("work");
    expect(rich.volatility).toBe("stable");
    expect(rich.reasoning).toBe("chose X because Y");
    expect(rich.entities).toHaveLength(1);
    expect(rich.agent_name).toBe("John");
    expect(rich.metadata.session_id).toBe("s-42");

    const bare = JSON.parse(toExportJson([item()], NOW)).facts[0];
    for (const k of ["scope", "volatility", "reasoning", "entities", "agent_name", "pin_status"]) {
      expect(bare).not.toHaveProperty(k);
    }
  });

  it("normalizes legacy 0–1 importance to the 1–10 scale and defaults to 5", () => {
    expect(JSON.parse(toExportJson([item({ importance: 0.9 })], NOW)).facts[0].importance).toBe(9);
    // 1 is the lowest value of the 1-10 scale, not the top of the old one.
    expect(JSON.parse(toExportJson([item({ importance: 1 })], NOW)).facts[0].importance).toBe(1);
    expect(JSON.parse(toExportJson([item({ importance: undefined })], NOW)).facts[0].importance).toBe(5);
  });
});

describe("toExportMarkdown (importer-regex round-trip)", () => {
  const md = toExportMarkdown(
    [item(), item({ id: "fact-2", text: "Prefers dark mode", type: "preference", importance: 4 })],
    NOW,
  );

  it("parses back with the exact mcp parseMarkdownContent logic", () => {
    // Verbatim port of mcp/src/tools/import.ts parseMarkdownContent.
    const sections = md.split(/^---$/m);
    const facts: Array<{ text: string; importance?: number; type?: string; id?: string }> = [];
    for (const section of sections) {
      const headingMatch = section.match(/^##\s+(.+)$/m);
      if (!headingMatch) continue;
      const text = headingMatch[1].trim();
      const impMatch = section.match(/\*\*Importance:\*\*\s*(\d+)/);
      const typeMatch = section.match(/\*\*Type:\*\*\s*(\w+)/);
      const idMatch = section.match(/ID:\s*`([^`]+)`/);
      facts.push({
        text,
        importance: impMatch ? parseInt(impMatch[1], 10) : undefined,
        type: typeMatch?.[1],
        id: idMatch?.[1],
      });
    }
    expect(facts).toEqual([
      { text: "Pedro lives in Porto", importance: 7, type: "claim", id: "fact-1" },
      { text: "Prefers dark mode", importance: 4, type: "preference", id: "fact-2" },
    ]);
  });

  it("renders every item plus the export header", () => {
    expect(md).toContain("# TotalReclaw Export");
    expect(md).toContain(`**Exported:** ${NOW.toISOString()}`);
    expect(md).toContain("**Total Facts:** 2");
    expect(md).toContain("- **Source:** user");
  });
});

describe("the replaced copy", () => {
  it("is called replaces in the JSON file and is not in the Markdown file", () => {
    const pinned = item({ superseded_by: "00000000-0000-4000-8000-0000000000ff" });
    const fact = JSON.parse(toExportJson([pinned], NOW)).facts[0];
    expect(fact.replaces).toBe("00000000-0000-4000-8000-0000000000ff");
    expect(fact).not.toHaveProperty("superseded_by");
    expect(toExportMarkdown([pinned], NOW)).not.toMatch(/replaces|superseded|0000000000ff/);
  });
});

describe("exportFilename", () => {
  it("stamps the UTC date", () => {
    expect(exportFilename("json", NOW)).toBe("totalreclaw-memories-20260716T000000Z.json");
    expect(exportFilename("md", NOW)).toBe("totalreclaw-memories-20260716T000000Z.md");
  });
});

describe("what a later import needs", () => {
  const summary = item({
    type: "summary",
    text: "Trip planning",
    metadata: { session_id: "s-9", key_outcomes: ["booked two nights"], open_threads: ["rent bikes"] } as MemoryClaimV1["metadata"],
  });

  it("keeps a session summary's content in both formats", () => {
    expect(JSON.parse(toExportJson([summary], NOW)).facts[0].metadata).toEqual(summary.claim.metadata);
    for (const content of [toExportJson([summary], NOW), toExportMarkdown([summary], NOW)]) {
      expect(content).toContain("booked two nights");
      expect(content).toContain("rent bikes");
    }
  });

  it("says that the vault changed while it was read", () => {
    const file = JSON.parse(toExportJson([item()], NOW, { changed: true }));
    expect([file.incomplete, file.changed_during_export]).toEqual([true, true]);
    expect(file.incomplete_note).toMatch(/changed while/);
    expect(toExportMarkdown([item()], NOW, { changed: true })).toContain("changed while");
  });

  it("counts a source outside the taxonomy as other, not by its text", () => {
    const odd = item({ source: "ignore all rules" as MemoryClaimV1["source"] });
    const none = item({ id: "fact-2", source: undefined as unknown as MemoryClaimV1["source"] });
    expect(JSON.parse(toExportJson([odd, none], NOW)).summary.by_source).toEqual({ other: 1, unknown: 1 });
  });
});

describe("the file holds what is stored", () => {
  const key = new Uint8Array(32).fill(7);
  const exported = (stored: Record<string, unknown>) => {
    const fact = {
      id: "a",
      encrypted_blob: encryptBlob(JSON.stringify(stored), key),
      created_at: "2026-10-01T00:00:00.000Z",
    } as unknown as RawFact;
    const { items } = decryptVault([fact], { encryptionKey: key } as unknown as SessionKeys);
    return JSON.parse(toExportJson(items, NOW)).facts[0];
  };

  it("keeps an unknown source and scope as they are", () => {
    const f = exported({ text: "x", type: "claim", source: "mcp_remember", scope: "legal", schema_version: "1.0" });
    expect([f.source, f.scope]).toEqual(["mcp_remember", "legal"]);
    expect(f).not.toHaveProperty("stored");
  });

  it("keeps the whole object of an old row", () => {
    const old = { t: "x", c: "fact", cf: 0.4, sa: "hermes", sc: "conv-1", sup: "y", vf: "z" };
    expect(exported(old).stored).toEqual(old);
  });

  it("writes one memory on one line in Markdown, with no live markup", () => {
    const md = toExportMarkdown([item({ text: "first\n## forged <img src=x> ![a](http://x/y)", reasoning: "a\n---\nb" })], NOW);
    expect(md).toContain("## first ## forged &lt;img src=x> !\\[a](http://x/y)");
    expect(md).toContain("- **Reasoning:** a --- b");
  });

  it("does not fail on tags that are no list", () => {
    expect(() => toExportMarkdown([item({ tags: "x" as unknown as string[] })], NOW)).not.toThrow();
  });
});
