/**
 * `query_call_graph` output, byte for byte: key order, no BFS `depth` key, with and without a token budget.
 * The golden was written from the BFS that lived in `mcp/tools/callgraph.ts` before it moved to the analyzer.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryCallGraphInDb } from "@/mcp/tools/callgraph";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "../../analyzer/callgraph/treeSitterHarness";

const GOLDEN = path.resolve("tests/mcp/tools/__fixtures__/query-call-graph-golden.json");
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
      await harness.indexInto(indexer, FILES);
      const db = indexer.getDb();
      const file = (name: string) => normalizePath(path.join(harness.root, name));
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
          actual[name] = JSON.stringify(queryCallGraphInDb(db, harness.root, params)).replaceAll(harness.root, "<root>");
        } catch (error) {
          actual[name] = `throws: ${(error as Error).message.replaceAll(harness.root, "<root>")}`;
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
