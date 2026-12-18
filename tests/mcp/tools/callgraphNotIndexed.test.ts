import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CallGraphIndexer, type IndexErrorReason } from "../../../src/analyzer/callgraph/CallGraphIndexer";
import { notIndexedReason } from "../../../src/analyzer/callgraph/CallGraphSymbolLookup";
import { pickCallGraphSymbol } from "../../../src/analyzer/callgraph/csharpSymbolTools";
import { findEntry } from "../../../src/analyzer/diagram/flowModel";
import { queryCallGraphInDb } from "../../../src/mcp/tools/callgraph";
import { normalizePath } from "../../../src/shared/path";
import { NO_DECORATORS } from "../../testUtils";

const SQL_WASM_PATH = path.join(process.cwd(), "node_modules", "sql.js", "dist", "sql-wasm.wasm");
const ROOT = path.resolve("/workspace");
// Stored paths are normalized, as the indexers store them (lower-case drive letter on Windows).
const REFUSED = normalizePath(path.join(ROOT, "src", "Big.cs"));
const INDEXED = normalizePath(path.join(ROOT, "src", "ok.ts"));
const REASONS: IndexErrorReason[] = ["read failed", "parse failed", "extraction failed", "write failed", "file too large", "limit exceeded"];

describe("refused file in the call graph", () => {
  let indexer: CallGraphIndexer;

  beforeEach(async () => {
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
    indexer.indexFile(
      [{ id: `${INDEXED}:run:1`, name: "run", type: "function", lang: "typescript", path: INDEXED, folder: path.dirname(INDEXED), startLine: 1, endLine: 3, startCol: 0, isExported: true }],
      [], INDEXED, "typescript", Date.now(), NO_DECORATORS,
    );
  });

  it.each(REASONS)("query_call_graph names the refusal (%s), never Symbol not found", (reason) => {
    indexer.markNotIndexed(REFUSED, "csharp", reason);
    const call = () => queryCallGraphInDb(indexer.getDb(), ROOT, { filePath: REFUSED, symbolName: "Run" });
    expect(call).toThrow(`src/Big.cs is not indexed in the call graph (${reason})`);
    expect(call).not.toThrow(/Symbol/);
  });

  it("pick (C# tools) and flow entry report the same refusal", () => {
    indexer.markNotIndexed(REFUSED, "csharp", "limit exceeded");
    const pick = pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: REFUSED, symbolName: "Run" });
    expect(pick).toMatchObject({ ok: false, code: "not_found" });
    expect(pick.ok ? "" : pick.message).toContain("src/Big.cs is not indexed in the call graph (limit exceeded)");
  });

  it("flow entry on a refused file says why", () => {
    indexer.markNotIndexed(REFUSED, "csharp", "file too large");
    expect(() => findEntry(indexer.getDb(), { filePath: REFUSED, symbolName: "Run" } as never, ROOT)).toThrow("(file too large)");
  });

  it("a stored reason outside the vocabulary reads unknown, never echoed (sec127 N2)", () => {
    indexer.markNotIndexed(REFUSED, "csharp", "/Users/x/secret\u001B[31m" as IndexErrorReason);
    expect(notIndexedReason(indexer.getDb(), REFUSED)).toBe("unknown");
    expect(() => queryCallGraphInDb(indexer.getDb(), ROOT, { filePath: REFUSED, symbolName: "Run" })).toThrow("(unknown)");
  });

  it("the not-indexed list reads a forged stored reason as unknown too (every reader: trace, get_index_status)", () => {
    indexer.markNotIndexed(REFUSED, "csharp", "\u001B]0;PWNED\u0007/Users/x/secret\u202E" as IndexErrorReason);
    indexer.markNotIndexed(normalizePath(path.join(ROOT, "src", "Other.cs")), "csharp", "file too large");
    expect(indexer.getNotIndexedFiles().map(({ reason }) => reason).sort()).toEqual(["file too large", "unknown"]);
  });

  it("a missing symbol in an indexed file keeps the suggestions", () => {
    expect(() => queryCallGraphInDb(indexer.getDb(), ROOT, { filePath: INDEXED, symbolName: "rn" })).toThrow(/Symbol 'rn' not found/);
    expect(notIndexedReason(indexer.getDb(), INDEXED)).toBeUndefined();
  });
});
