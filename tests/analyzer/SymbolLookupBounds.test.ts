import { describe, expect, it } from "vitest";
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

  it("10_000 names of 600 characters against a 500-character target finish in under a second", () => {
    const names = Array.from({ length: 10_000 }, (_, i) => `${"x".repeat(600)}${i}`);
    const started = performance.now();
    expect(closestNames(names, "y".repeat(500))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("names whose length differs by more than the threshold are not measured", () => {
    expect(closestNames(["a", "abcdefghijklmnop"], "abcdefghijklmnoq")).toEqual(["abcdefghijklmnop"]);
  });
});
