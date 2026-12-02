import { describe, it, expect, vi, afterEach } from "vitest";
import { pickPositions } from "./pickPositions";

afterEach(() => void vi.restoreAllMocks());

/** Feed crypto.getRandomValues these bytes, in order. */
function feed(bytes: number[]) {
  const queue = [...bytes];
  return vi.spyOn(crypto, "getRandomValues").mockImplementation((a) => {
    const b = a as unknown as Uint8Array;
    for (let i = 0; i < b.length; i++) {
      if (!queue.length) throw new Error("ran out of bytes");
      b[i] = queue.shift()!;
    }
    return a;
  });
}

describe("pickPositions", () => {
  it("always gives `count` distinct whole positions in range, ascending", () => {
    for (let i = 0; i < 3000; i++) {
      const p = pickPositions(12, 4);
      expect(p).toHaveLength(4);
      expect(new Set(p).size).toBe(4);
      expect(p.every((n) => Number.isInteger(n) && n >= 0 && n <= 11)).toBe(true);
      expect(p).toEqual([...p].sort((a, b) => a - b));
    }
  });

  it("uses crypto randomness, never Math.random", () => {
    const math = vi.spyOn(Math, "random");
    const spy = vi.spyOn(crypto, "getRandomValues");
    pickPositions(12, 4);
    expect(spy).toHaveBeenCalled();
    expect(math).not.toHaveBeenCalled();
  });

  it("every position is about equally likely", () => {
    const hits = new Array(12).fill(0);
    const N = 12_000;
    for (let i = 0; i < N; i++) for (const n of pickPositions(12, 4)) hits[n]++;
    // Expected 4000 each, standard deviation about 52: 6 sigma.
    for (const h of hits) expect(Math.abs(h - N / 3)).toBeLessThan(310);
  });

  it("every set of four can come up", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 12_000; i++) seen.add(pickPositions(12, 4).join());
    expect(seen.size).toBe(495);
  });

  it("rejects bytes that would favour low positions (252 to 255 for 12)", () => {
    feed([252, 255, 5, 253, 0, 0, 0]);
    const biased = pickPositions(12, 4);
    feed([5, 0, 0, 0]);
    expect(biased).toEqual(pickPositions(12, 4));
  });

  it("accepts every byte below that, so no draw is wasted", () => {
    feed([251, 0, 0, 0]);
    expect(pickPositions(12, 4)).toContain(11);
  });

  it("sorts numerically, not as text", () => {
    feed([11, 9, 1, 1]);
    const p = pickPositions(12, 4);
    expect(p).toEqual([...p].sort((a, b) => a - b));
    expect(p[3]).toBeGreaterThan(9);
  });

  it("never repeats the previous set", () => {
    // The same bytes twice, then others: the second draw must be thrown away.
    feed([0, 0, 0, 0]);
    const first = pickPositions(12, 4);
    feed([0, 0, 0, 0, 5, 5, 5, 5]);
    expect(pickPositions(12, 4, first)).not.toEqual(first);
  });
});
