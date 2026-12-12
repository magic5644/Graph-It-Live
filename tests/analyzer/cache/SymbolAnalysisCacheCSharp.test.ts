import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SymbolAnalysisCache, type SymbolGraph } from "@/analyzer/cache/SymbolAnalysisCache";
import { MAX_CSHARP_ID_CHARS, MAX_CSHARP_NAME_CHARS, MAX_CSHARP_OUTPUT_BYTES, MAX_CSHARP_SYMBOLS_PER_FILE } from "@/analyzer/languages/csharpLimits";
import { normalizePath } from "@/analyzer/types";
import { captureWarnings } from "./logCapture";

/** A `.cs` entry is read back only as the extractor writes it (#912): a forged cache file is a miss, never trusted, never a throw. */
describe("SymbolAnalysisCache - .cs entries", () => {
  let tmpDir: string;
  let cacheDir: string;
  let file: string;
  let key: string;
  const open = () => new SymbolAnalysisCache(cacheDir, "build-1");
  const symbol = (over: Record<string, unknown> = {}) => ({
    name: "A", kind: "Class", category: "class", isExported: true, line: 1, startLine: 1, endLine: 3, id: `${key}:A`, fullName: "N.A", ...over,
  });
  const graph = (over: Partial<SymbolGraph> & Record<string, unknown> = {}): SymbolGraph => ({
    symbols: [symbol(), symbol({ name: "M", kind: "Method", id: `${key}:A.M`, parentSymbolId: `${key}:A`, fullName: undefined })],
    dependencies: [],
    nameUses: { bare: ["A"], members: ["M"], supertypes: [], types: ["A"] },
    ...over,
  });
  /** Writes `value` as the cache entry of the file, as a repository could ship it. */
  const forge = (value: SymbolGraph) => {
    const writer = open();
    writer.setGraph(file, "v1", value);
    writer.save();
  };
  const read = () => open().getGraph(file, "v1");

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-cache-")));
    cacheDir = path.join(tmpDir, ".graph-it", "cache");
    file = path.join(tmpDir, "A.cs");
    key = normalizePath(file);
    fs.writeFileSync(file, "class A {}\n");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("round-trips what the extractor writes, overflow included", () => {
    forge(graph({ overflow: 3 }));
    expect(read()).toEqual(graph({ overflow: 3 }));
    expect(fs.statSync(path.join(cacheDir, "symbols.cache")).size).toBeGreaterThan(0);
  });

  it.each([
    ["a foreign id", () => graph({ symbols: [symbol({ id: "/elsewhere/B.cs:B" })] })],
    ["a foreign parent id", () => graph({ symbols: [symbol({ parentSymbolId: "/elsewhere/B.cs:B" })] })],
    ["a bad fullName", () => graph({ symbols: [symbol({ fullName: "N..A" })] })],
    ["an ambiguous fullName", () => graph({ symbols: [symbol({ fullName: "A.U | B.U" })] })],
    ["an oversized name", () => graph({ symbols: [symbol({ name: "n".repeat(MAX_CSHARP_NAME_CHARS + 1) })] })],
    ["an oversized id", () => graph({ symbols: [symbol({ id: `${key}:${"i".repeat(MAX_CSHARP_ID_CHARS)}` })] })],
    ["an oversized fullName", () => graph({ symbols: [symbol({ fullName: `N.${"f".repeat(MAX_CSHARP_ID_CHARS)}` })] })],
    ["a non-boolean isExported", () => graph({ symbols: [symbol({ isExported: "yes" })] })],
    ["a non-numeric line", () => graph({ symbols: [symbol({ line: "1" })] })],
    ["partial that is not true", () => graph({ symbols: [symbol({ partial: false })] })],
    ["a null symbol", () => graph({ symbols: [null as never] })],
    ["dependencies in the entry", () => graph({ dependencies: [{ sourceSymbolId: "a", targetSymbolId: "b", targetFilePath: "c" }] })],
    ["a negative overflow", () => graph({ overflow: -1 })],
    ["a fractional overflow", () => graph({ overflow: 1.5 })],
    ["an unsafe overflow", () => graph({ overflow: Number.MAX_SAFE_INTEGER + 2 })],
    ["an overflow past the output budget", () => graph({ overflow: MAX_CSHARP_OUTPUT_BYTES + 1 })],
    ["a string overflow", () => graph({ overflow: "3" as never })],
    ["name uses of the wrong shape", () => graph({ nameUses: { bare: "A" } as never })],
    ["name uses with a number in a list", () => graph({ nameUses: { bare: [1], members: [], supertypes: [] } as never })],
    ["missing name uses", () => graph({ nameUses: undefined })],
    ["more non-exported symbols than the extractor lists", () => graph({ symbols: Array.from({ length: MAX_CSHARP_SYMBOLS_PER_FILE + 1 }, (_, i) => symbol({ id: `${key}:A.f${i}`, isExported: false, fullName: undefined })) })],
  ])("treats %s as a miss and analyzes again, warning once", async (_name, forged) => {
    forge(forged());
    let found: unknown = "unset";
    const warnings = await captureWarnings(() => { found = read(); });
    expect(found).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  it("reads back an overflow at the output budget", () => {
    forge(graph({ overflow: MAX_CSHARP_OUTPUT_BYTES }));
    expect(read()).toEqual(graph({ overflow: MAX_CSHARP_OUTPUT_BYTES }));
  });

  it("does not cap the exported symbols by count", () => {
    const many = Array.from({ length: MAX_CSHARP_SYMBOLS_PER_FILE + 5 }, (_, i) => symbol({ name: `f${i}`, id: `${key}:A.f${i}`, fullName: undefined }));
    forge(graph({ symbols: many }));
    expect(read()?.symbols).toHaveLength(MAX_CSHARP_SYMBOLS_PER_FILE + 5);
  });

  it("refuses a 9 MiB entry before parsing it", async () => {
    forge(graph());
    const cachePath = path.join(cacheDir, "symbols.cache");
    const [header, line] = fs.readFileSync(cachePath, "utf-8").split("\n");
    const fields = line.split("\t");
    // Well-formed JSON that is far over the output bound: a miss without a JSON.parse of it.
    fields[2] = JSON.stringify({ symbols: [], dependencies: [], nameUses: { bare: ["x".repeat(MAX_CSHARP_OUTPUT_BYTES + 1024 * 1024)], members: [], supertypes: [] } });
    fs.writeFileSync(cachePath, `${header}\n${fields.join("\t")}`);
    const parse = vi.spyOn(JSON, "parse");
    let found: unknown = "unset";
    const warnings = await captureWarnings(() => { found = read(); });
    expect(found).toBeUndefined();
    expect(warnings).toHaveLength(1);
    const parsedBig = parse.mock.calls.some(([text]) => typeof text === "string" && text.length > MAX_CSHARP_OUTPUT_BYTES);
    expect(parsedBig).toBe(false);
  });

  it("writes the entry again after a forged one was refused", async () => {
    forge(graph({ symbols: [symbol({ id: "/elsewhere/B.cs:B" })] }));
    const cache = open();
    await captureWarnings(() => { expect(cache.getGraph(file, "v1")).toBeUndefined(); });
    cache.setGraph(file, "v1", graph());
    cache.save();
    expect(read()).toEqual(graph());
  });

  it("does not apply the .cs checks to other languages", () => {
    const ts = path.join(tmpDir, "a.ts");
    fs.writeFileSync(ts, "x");
    const writer = open();
    const plain = { symbols: [{ name: "a", kind: "Fn", line: 1, isExported: true, id: "elsewhere" }], dependencies: [{ sourceSymbolId: "a", targetSymbolId: "b", targetFilePath: "c" }] };
    writer.setGraph(ts, "v1", plain);
    writer.save();
    expect(open().getGraph(ts, "v1")).toEqual(plain);
  });
});
