import { describe, expect, it, vi } from "vitest";
import { closestNames } from "@/analyzer/utils/SymbolLookup";


describe("closestNames bounds (#919 12.4)", () => {
  it("ranks as before for a normal list", () => {
    expect(closestNames(["render", "reader", "write"], "rendr")).toEqual(["render", "reader"]);
  });

  it("offers nothing for more than 2000 candidates", () => {
    const names = Array.from({ length: 2_001 }, (_, i) => `name${i}`);
    expect(closestNames(names, "name1")).toEqual([]);
    expect(closestNames(names.slice(0, 2_000), "name1")).toContain("name1");
  });

  it("skips candidates over 256 characters and offers nothing for a target over 256", () => {
    expect(closestNames(["a".repeat(257), "abc"], "abd")).toEqual(["abc"]);
    expect(closestNames(["abc"], "a".repeat(257))).toEqual([]);
  });

  it("1_999 names of 600 characters (within the count cap, over the length cap) are not ranked", () => {
    const names = Array.from({ length: 1_999 }, (_, i) => `${"x".repeat(600)}${i}`);
    expect(closestNames(names, "y".repeat(250))).toEqual([]);
    // Work counter, not time: ranking lowercases every candidate it measures, so the spy sees whether any name was ranked.
    const lowered = (list: string[], target: string): number => {
      const spy = vi.spyOn(String.prototype, "toLowerCase");
      try {
        closestNames(list, target);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const ranked = Array.from({ length: 1_000 }, (_, i) => `${"x".repeat(246)}${i}`);
    expect(lowered(ranked, "y".repeat(250))).toBeGreaterThanOrEqual(ranked.length);
    expect(lowered(names, "y".repeat(250))).toBeLessThan(10);
  });

  it("names whose length differs by more than the threshold are not measured", () => {
    expect(closestNames(["a", "abcdefghijklmnop"], "abcdefghijklmnoq")).toEqual(["abcdefghijklmnop"]);
  });
});
