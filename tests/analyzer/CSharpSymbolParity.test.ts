import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CSHARP_EXTENSIONS, DEAD_CODE_EXTENSIONS, SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS } from "@/shared/constants";
import { parityOfFixtures } from "./csharpParityGolden";

/**
 * Unused exports and exported symbols of the C# fixtures, as main 2a4e42f4 gave them before the symbol graph (#912): the
 * worker now lists non-exported symbols too, and none of it reaches the unused-export check.
 */
describe("C# unused-export parity (#912)", { timeout: 300_000 }, () => {
  it("reads every .cs fixture, and the files that hit the listing caps, as before the symbol graph", async () => {
    const golden = JSON.parse(fs.readFileSync(path.resolve(__dirname, "fixtures/csharp-symbol-parity.golden.json"), "utf8")) as Record<string, unknown>;
    const now = await parityOfFixtures();
    expect(Object.keys(now)).toEqual(Object.keys(golden));
    expect(now).toEqual(golden);
    // The output is printed as is: the key order must not move either.
    expect(JSON.stringify(now) === JSON.stringify(golden)).toBe(true);
    expect(Object.keys(golden)).toEqual(expect.arrayContaining(["generated/Big.cs", "generated/Long.cs"]));
  });
});

describe("symbol and dead-code extensions (#912)", () => {
  it("adds .cs to the symbol extensions and never .csproj", () => {
    expect(SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS).toContain(".cs");
    expect(SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS).not.toContain(".csproj");
    expect(CSHARP_EXTENSIONS).toContain(".csproj");
  });

  it("keeps the dead-code extension set of main", () => {
    const before = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py", ".pyi", ".rs", ".go", ".java", ".cs"];
    expect(new Set(DEAD_CODE_EXTENSIONS)).toEqual(new Set(before));
    expect(DEAD_CODE_EXTENSIONS).toHaveLength(before.length);
    expect(DEAD_CODE_EXTENSIONS).not.toContain(".csproj");
  });
});
