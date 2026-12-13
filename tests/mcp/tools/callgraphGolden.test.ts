/**
 * `query_call_graph` output, byte for byte: key order, no BFS `depth` key, with and without a token budget.
 * The golden was written from the BFS that lived in `mcp/tools/callgraph.ts` before it moved to the analyzer.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileExtToLang, type ExtractionResult } from "@/analyzer/callgraph/GraphExtractor";
import { queryCallGraphInDb } from "@/mcp/tools/callgraph";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness, writeFiles } from "../../analyzer/callgraph/treeSitterHarness";

const GOLDEN = path.resolve("tests/mcp/tools/__fixtures__/query-call-graph-golden.json");
// The index is rewritten under this root: the token budget measures the JSON with absolute paths, so the
// length (and the random characters) of the OS temp folder must not reach it.
const FIXED_ROOT = "/fixed/root";
const FILES = {
  "a.ts": "import { b } from './b';\nexport function a() { b(); c(); }\nexport function c() { b(); }\nexport function top() { a(); }\n",
  "b.ts": "export function b() { d(); }\nexport function d() { b(); }\n",
  "Svc.cs": "class Svc : Base { void Run() { Step(); Step2(); } void Step() { Step2(); } void Step2() { } }\nclass Base { }\n",
};

describe("query_call_graph golden", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-qcg-"); });
  afterAll(async () => { await harness.dispose(); });

  it("keeps the exact JSON of every direction, depth, paging and budget", async () => {
    const indexer = await harness.newIndexer();
    try {
      await writeFiles(harness.root, FILES);
      const realRoot = normalizePath(harness.root);
      for (const [name, source] of Object.entries(FILES)) {
        const real = `${realRoot}/${name}`;
        const lang = fileExtToLang(real)!;
        const extracted = JSON.parse(JSON.stringify(await harness.extractor.extractSource(real, lang, source)).replaceAll(realRoot, FIXED_ROOT)) as ExtractionResult;
        indexer.indexFile(extracted.nodes, extracted.edges, `${FIXED_ROOT}/${name}`, lang, 1, extracted.decorators);
      }
      indexer.resolveExternalEdges();
      const db = indexer.getDb();
      const file = (name: string) => `${FIXED_ROOT}/${name}`;
      const cases: Array<[string, Parameters<typeof queryCallGraphInDb>[2]]> = [
        ["both depth 2", { filePath: file("a.ts"), symbolName: "a" }],
        ["callers depth 3", { filePath: file("b.ts"), symbolName: "b", direction: "callers", depth: 3 }],
        ["callees depth 1 with type-only", { filePath: file("Svc.cs"), symbolName: "Run", direction: "callees", depth: 1, includeTypeOnly: true }],
        ["paged", { filePath: file("b.ts"), symbolName: "b", depth: 3, offset: 1 }],
        ["budget fits", { filePath: file("b.ts"), symbolName: "b", depth: 3, tokenBudget: 5000 }],
        ["budget truncates", { filePath: file("b.ts"), symbolName: "b", depth: 3, tokenBudget: 400 }],
        ["ambiguous or missing selector", { filePath: file("Svc.cs"), symbolName: "Step", symbolId: `${file("Svc.cs")}:Step:9` } as never],
      ];
      const actual: Record<string, string> = {};
      for (const [name, params] of cases) {
        try {
          actual[name] = JSON.stringify(queryCallGraphInDb(db, FIXED_ROOT, params));
        } catch (error) {
          actual[name] = `throws: ${(error as Error).message}`;
        }
      }
      if (process.env.WRITE_GOLDEN) writeFileSync(GOLDEN, JSON.stringify(actual, null, 1));
      expect(actual).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
      for (const json of Object.values(actual).filter((value) => !value.startsWith("throws"))) {
        const result = JSON.parse(json) as { callers: object[]; callees: object[] };
        for (const relation of [...result.callers, ...result.callees]) expect(Object.keys(relation)).not.toContain("depth");
      }
      expect(actual["budget truncates"]).toContain('"truncated":true');
    } finally {
      indexer.dispose();
    }
  });
});
