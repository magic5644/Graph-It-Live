/**
 * trace_function_execution, get_impact_analysis, verify_dependency_usage and generate_codemap on `.cs` files (#913):
 * real extractor and call graph index on a throwaway workspace, a mocked Spider for the symbol graph.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer, type CallGraphNode } from "@/analyzer/callgraph/CallGraphIndexer";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { classifyError } from "@/cli/errors";
import { ExitCode } from "@/cli/errors";
import { renderToolMarkdown } from "@/mcp/markdownViews";
import { workerState } from "@/mcp/shared/state";
import { executeVerifyDependencyUsage } from "@/mcp/tools/analysis";
import { queryCallGraphInDb } from "@/mcp/tools/callgraph";
import { executeGenerateCodemap } from "@/mcp/tools/codemap";
import { executeTraceFunctionExecution } from "@/mcp/tools/execution";
import { executeGetImpactAnalysis } from "@/mcp/tools/impact";
import { GetImpactAnalysisParamsSchema, resolveToolFilePaths, TraceFunctionExecutionParamsSchema } from "@/mcp/types";
import { mcpToolDescription } from "@/mcp/toolDescriptions";
import { normalizePath } from "@/shared/path";
import { NO_DECORATORS } from "../../testUtils";
import { createTreeSitterHarness } from "../../analyzer/callgraph/treeSitterHarness";

const HUB_CALLERS = 1100;
const FILES: Record<string, string> = {
  "Svc.cs": [
    "class Svc : Base {",
    "  void Run() { Step(); }",
    "  void Step() { Leaf(); }",
    "  void Leaf() { }",
    "  void Write(string a) { Leaf(); }",
    "  void Write(string a, int b) { Leaf(); }",
    "  void Ping() { Pong(); }",
    "  void Pong() { Ping(); }",
    "}",
    "class Base { }",
    "",
  ].join("\n"),
  "Use.cs": "class Use { void Go(Svc s) { s.Run(); s.Leaf(); } }\n",
  "Hub.cs": `class Hub { public void Target() { }\n${Array.from({ length: HUB_CALLERS }, (_, i) => `  void C${i}() { Target(); }`).join("\n")}\n}\n`,
  "outside workspace.cs": "class OW { void A() { } }\n",
  "note.ts": "export const a = 1;\n",
};

describe("C# trace, impact, verify and codemap (#913)", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  const spider = {
    getSymbolGraph: vi.fn(),
    getSymbolDependents: vi.fn(),
    getSymbolUsesBetween: vi.fn(),
    verifyDependencyUsage: vi.fn(),
    analyze: vi.fn(),
    findReferencingFiles: vi.fn(),
  };
  const file = (name: string) => normalizePath(path.join(harness.root, name));

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-cs-surfaces-");
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
  }, 60_000);

  afterAll(async () => {
    indexer.dispose();
    await harness.dispose();
  });

  beforeEach(() => {
    for (const fn of Object.values(spider)) fn.mockReset();
    spider.getSymbolGraph.mockResolvedValue({ symbols: [], dependencies: [] });
    spider.analyze.mockResolvedValue([]);
    spider.findReferencingFiles.mockResolvedValue([]);
    workerState.spider = spider as never;
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.config = { rootDir: harness.root, extensionPath: harness.root, excludeNodeModules: false, maxDepth: 3 };
    workerState.callGraphIndexer = indexer;
    workerState.callGraphIndexedRoot = harness.root;
    workerState.isReady = true;
  });

  afterEach(() => {
    // Not reset(): it would dispose the shared index.
    workerState.callGraphIndexer = null;
    workerState.callGraphIndexedRoot = null;
  });

  describe("trace_function_execution", () => {
    it("follows the callees of a member, 1-based ids and lines", async () => {
      const result = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Run", maxDepth: 5 });
      expect(result.dataSource).toBe("call-graph");
      expect(result.truncated).toBeUndefined();
      expect(result.rootSymbol).toMatchObject({ relativePath: "Svc.cs", symbolName: "Run" });
      expect(result.callChain.map((entry) => [entry.depth, entry.callerSymbolId.split(":").at(-2), entry.calledSymbolId.split(":").at(-2), entry.line, entry.resolvedRelativePath]))
        .toEqual([[1, "Run", "Step", 2, "Svc.cs"], [2, "Step", "Leaf", 3, "Svc.cs"]]);
      expect(result.rootSymbol.id.endsWith(":2")).toBe(true);
      expect(result.callCount).toBe(2);
      expect(result.uniqueSymbolCount).toBe(3);
      expect(result.maxDepthReached).toBe(false);
    });

    it("reports maxDepthReached when the chain continues past maxDepth", async () => {
      const result = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Run", maxDepth: 1 });
      expect(result.callCount).toBe(1);
      expect(result.maxDepthReached).toBe(true);
    });

    it("answers a function that calls nothing with an empty chain, not an error", async () => {
      const result = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Leaf" });
      expect(result.callChain).toEqual([]);
    });

    it("equals query_call_graph callees on a resolved symbol (AC4 parity)", async () => {
      const traced = await executeTraceFunctionExecution({ filePath: file("Use.cs"), symbolName: "Go", maxDepth: 3 });
      const queried = queryCallGraphInDb(indexer.getDb(), harness.root, { filePath: file("Use.cs"), symbolName: "Go", direction: "callees", depth: 3 });
      expect(traced.callChain.length).toBeGreaterThan(0);
      expect(traced.callChain.map((entry) => [entry.callerSymbolId, entry.calledSymbolId, entry.line, entry.calledFilePath]))
        .toEqual(queried.callees.map((relation) => [relation.sourceId, relation.targetId, relation.sourceLine, relation.targetFile]));
      expect(traced.rootSymbol.id).toBe(queried.symbol?.id);
    });

    it("says an unknown symbol is unknown, with the closest name, and exits 1", async () => {
      const error = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Runn" }).catch((caught: unknown) => caught);
      expect((error as Error).message).toBe("Symbol 'Runn' not found in Svc.cs. Did you mean: Run?");
      expect(classifyError(error).exitCode).toBe(ExitCode.GENERAL_ERROR);
    });

    it("keeps exit 1 when the file is named like a security message", async () => {
      const error = await executeTraceFunctionExecution({ filePath: file("outside workspace.cs"), symbolName: "Nope" }).catch((caught: unknown) => caught);
      expect((error as Error).message).toContain("outside workspace.cs");
      expect(classifyError(error).exitCode).toBe(ExitCode.GENERAL_ERROR);
    });

    it("lists the overloads of an ambiguous name (exit 2) and takes startLine or symbolId to choose", async () => {
      const error = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Write" }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SpiderError);
      expect((error as SpiderError).code).toBe(SpiderErrorCode.AMBIGUOUS_REFERENCE);
      expect((error as Error).message).toBe("Symbol 'Write' matches 2 declarations in Svc.cs (lines 5, 6). Pass symbolId or startLine to choose one.");
      expect(classifyError(error).exitCode).toBe(ExitCode.AMBIGUOUS_SYMBOL);
      const queried = queryCallGraphInDb(indexer.getDb(), harness.root, { filePath: file("Svc.cs"), symbolName: "Write" });
      expect(queried.reason).toBe("ambiguous");
      expect(queried.candidates).toHaveLength(2);

      const byLine = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Write", startLine: 6 });
      expect(byLine.rootSymbol.id.endsWith(":6")).toBe(true);
      const byId = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Write", symbolId: byLine.rootSymbol.id });
      expect(byId.rootSymbol.id).toBe(byLine.rootSymbol.id);
    });

    it("refuses a stale symbolId with the next step, exit 1", async () => {
      const error = await executeTraceFunctionExecution({ filePath: file("Svc.cs"), symbolName: "Write", symbolId: `${file("Svc.cs")}:Write:99` }).catch((caught: unknown) => caught);
      expect((error as Error).message).toContain("no longer matches 'Write' in Svc.cs; re-run without symbolId");
      expect(classifyError(error).exitCode).toBe(ExitCode.GENERAL_ERROR);
    });

    it("refuses symbolId and startLine on a file that is not C#, and a missing file", async () => {
      await expect(executeTraceFunctionExecution({ filePath: file("note.ts"), symbolName: "a", startLine: 1 }))
        .rejects.toThrow("symbolId and startLine are supported for C# files only; got note.ts");
      await expect(executeTraceFunctionExecution({ filePath: file("Missing.cs"), symbolName: "a" })).rejects.toThrow(/File not found/);
    });

    it("refuses a call graph row that leaves the workspace (exit 5), never showing it", async () => {
      const poisoned = await harness.newIndexer();
      try {
        const node = (id: string, filePath: string, name: string): CallGraphNode => ({ id, name, type: "function", lang: "csharp", path: filePath, folder: path.dirname(filePath), startLine: 0, endLine: 1, startCol: 0, isExported: false });
        const run = node(`${file("P.cs")}:Run:0`, file("P.cs"), "Run");
        const evil = node("/elsewhere/Evil.cs:Evil:0", "/elsewhere/Evil.cs", "Evil");
        poisoned.indexFile([run], [{ sourceId: run.id, targetId: evil.id, typeRelation: "CALLS", sourceLine: 0 }], file("P.cs"), "csharp", 1, NO_DECORATORS);
        poisoned.indexFile([evil], [], "/elsewhere/Evil.cs", "csharp", 1, NO_DECORATORS);
        workerState.callGraphIndexer = poisoned;
        await fs.writeFile(file("P.cs"), "class P { void Run() { } }\n");
        const error = await executeTraceFunctionExecution({ filePath: file("P.cs"), symbolName: "Run" }).catch((caught: unknown) => caught);
        expect((error as Error).message).toBe("The call graph index references a path outside the workspace: run rebuild_index");
        expect(classifyError(error).exitCode).toBe(ExitCode.SECURITY_VIOLATION);
      } finally {
        poisoned.dispose();
      }
    });

    it("shows a stored path with a control character as visible text, in trace and in impact", async () => {
      const poisoned = await harness.newIndexer();
      try {
        const node = (id: string, filePath: string, name: string): CallGraphNode => ({ id, name, type: "function", lang: "csharp", path: filePath, folder: path.dirname(filePath), startLine: 0, endLine: 1, startCol: 0, isExported: false });
        const odd = file("Odd\u0007.cs");
        const run = node(`${file("P.cs")}:Run:0`, file("P.cs"), "Run");
        const target = node(`${odd}:Target:0`, odd, "Target");
        const back = node(`${odd}:Back:5`, odd, "Back");
        poisoned.indexFile([run], [{ sourceId: run.id, targetId: target.id, typeRelation: "CALLS", sourceLine: 0 }], file("P.cs"), "csharp", 1, NO_DECORATORS);
        poisoned.indexFile([target, back], [{ sourceId: back.id, targetId: run.id, typeRelation: "CALLS", sourceLine: 5 }], odd, "csharp", 1, NO_DECORATORS);
        workerState.callGraphIndexer = poisoned;
        await fs.writeFile(file("P.cs"), "class P { void Run() { } }\n");
        await fs.writeFile(odd, "class Odd { void Target() { }\n\n\n\n\n void Back() { } }\n");
        const traced = await executeTraceFunctionExecution({ filePath: file("P.cs"), symbolName: "Run" });
        const impact = await executeGetImpactAnalysis({ filePath: file("P.cs"), symbolName: "Run" });
        const shown = [traced.callChain[0].calledFilePath, traced.callChain[0].resolvedFilePath, impact.impactedItems[0].filePath];
        expect(shown).toHaveLength(3);
        process.stdout.write("SHOWN " + JSON.stringify(shown) + "\n");
        for (const text of shown) {
          expect(text).not.toContain("\u0007");
          expect(text).toContain(String.raw`Odd\u{7}.cs`);
        }
      } finally {
        poisoned.dispose();
      }
    });
  });

  describe("get_impact_analysis", () => {
    it("lists the callers of a member as runtime impact, direct only without includeTransitive", async () => {
      const direct = await executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Leaf" });
      expect(direct.dataSource).toBe("call-graph");
      expect(direct.impactedItems.every((item) => item.usageType === "runtime" && item.depth === 1)).toBe(true);
      expect(direct.impactedItems.map((item) => item.symbolId.split(":").at(-2)).sort((a, b) => a.localeCompare(b))).toEqual(["Go", "Step", "Write", "Write"]);
      const deep = await executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Leaf", includeTransitive: true, maxDepth: 3 });
      expect(deep.transitiveImpactCount).toBeGreaterThan(0);
      expect(deep.affectedFiles.map((entry) => path.basename(entry)).sort((a, b) => a.localeCompare(b))).toEqual(["Svc.cs", "Use.cs"]);
    });

    it("equals query_call_graph callers on a resolved symbol (AC4 parity)", async () => {
      const impact = await executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Leaf", includeTransitive: true, maxDepth: 3 });
      const queried = queryCallGraphInDb(indexer.getDb(), harness.root, { filePath: file("Svc.cs"), symbolName: "Leaf", direction: "callers", depth: 3 });
      expect(impact.impactedItems.map((item) => [item.symbolId, item.line, item.depth])).toEqual(queried.callers.map((relation, at) => [relation.sourceId, relation.sourceLine, impact.impactedItems[at].depth]));
      expect(impact.targetSymbol.id).toBe(queried.symbol?.id);
    });

    it("answers a member nobody calls with its summary, and refuses an unknown or ambiguous one", async () => {
      const unused = await executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Go" }).catch((caught: unknown) => caught);
      expect((unused as Error).message).toContain("not found");
      const none = await executeGetImpactAnalysis({ filePath: file("Use.cs"), symbolName: "Go" });
      expect(none.totalImpactCount).toBe(0);
      await expect(executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Write" })).rejects.toMatchObject({ code: SpiderErrorCode.AMBIGUOUS_REFERENCE });
    });

    it("answers a type from the symbol graph and never opens the call graph", async () => {
      workerState.callGraphIndexer = null;
      spider.getSymbolGraph.mockResolvedValue({ symbols: [{ name: "Svc", category: "class", line: 1, id: `${file("Svc.cs")}:Svc` }], dependencies: [] });
      spider.getSymbolDependents.mockResolvedValue([{ sourceSymbolId: `${file("Use.cs")}:Use.Go`, targetSymbolId: `${file("Svc.cs")}:Svc`, targetFilePath: file("Svc.cs"), line: 1 }]);
      const result = await executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Svc" });
      expect(result).toMatchObject({ dataSource: "symbol-graph", totalImpactCount: 1, directImpactCount: 1 });
      expect(spider.getSymbolDependents).toHaveBeenCalledWith(file("Svc.cs"), "Svc");
      expect(result.impactedItems[0].relativePath).toBe("Use.cs");
    });

    it("refuses includeTransitive on a type, and a type the symbol graph does not know", async () => {
      workerState.callGraphIndexer = null;
      await expect(executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Svc", includeTransitive: true }))
        .rejects.toThrow("Transitive impact of the C# type 'Svc' is not available: its users are listed at type level. Run get_impact_analysis on one of its members, or set includeTransitive=false.");
      await expect(executeGetImpactAnalysis({ filePath: file("Svc.cs"), symbolName: "Base" })).rejects.toThrow(/Type 'Base' not found in Svc\.cs/);
      expect(spider.getSymbolDependents).not.toHaveBeenCalled();
    });

    it("refuses symbolId and startLine on a file that is not C#", async () => {
      await expect(executeGetImpactAnalysis({ filePath: file("note.ts"), symbolName: "a", symbolId: "x" })).rejects.toThrow("symbolId and startLine are supported for C# files only; got note.ts");
    });
  });

  describe("a walk past the relation cap", () => {
    it("is cut at 1000 relations and prints the command of the next page, which returns the next relation", async () => {
      const result = await executeGetImpactAnalysis({ filePath: file("Hub.cs"), symbolName: "Target" });
      expect(result.impactedItems).toHaveLength(1000);
      expect(result).toMatchObject({ truncated: true, nextOffset: 1000, dataSource: "call-graph" });
      const command = result.nextPageCommand!;
      expect(command).toContain("--direction callers --depth 1 --offset 1000");
      const markdown = renderToolMarkdown("get_impact_analysis", result)!;
      expect(markdown).toContain("Next page (POSIX shell");
      expect(markdown).toContain(command);

      // Run the printed arguments through a POSIX shell, as a user would paste them.
      const args = execFileSync("sh", ["-c", `set -- ${command.replace("graph-it tool query_call_graph", "")}; printf '%s\\n' "$@"`], { encoding: "utf8" }).trim().split("\n");
      const flags = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, i) => [args[2 * i].slice(2), args[2 * i + 1]]));
      expect(flags.filePath).toBe("Hub.cs");
      const page = queryCallGraphInDb(indexer.getDb(), harness.root, {
        filePath: path.join(harness.root, flags.filePath), symbolName: flags.symbolName, direction: "callers", depth: Number(flags.depth), offset: Number(flags.offset),
      });
      const all = queryCallGraphInDb(indexer.getDb(), harness.root, { filePath: file("Hub.cs"), symbolName: "Target", direction: "callers", depth: 1 });
      expect(all.callers).toHaveLength(HUB_CALLERS);
      expect(page.callers[0]).toEqual(all.callers[1000]);
    }, 30_000);

    it("quotes a name that holds a quote or a backtick in the command and its markdown code span", async () => {
      const hostile = "it's `x`";
      const { nextPageCommand } = await import("@/mcp/tools/csharpCallGraph");
      const command = nextPageCommand({ filePath: file("Hub.cs"), symbolName: hostile }, harness.root, "callees", 2, 7);
      expect(command).toContain(String.raw`'it'\''s `+"`x`"+`'`);
      const markdown = renderToolMarkdown("trace_function_execution", { rootSymbol: { symbolName: "a" }, truncated: true, nextOffset: 7, nextPageCommand: command, callChain: [] })!;
      expect(markdown).toContain(`\`\` ${command} \`\``);
    });
  });

  describe("verify_dependency_usage", () => {
    it("is true with the symbols the source uses, at most 20 and the count omitted", async () => {
      const used = Array.from({ length: 25 }, (_, i) => `Svc.cs:Svc.M${i}`);
      spider.getSymbolUsesBetween.mockResolvedValue({ usedSymbols: used, usedSymbolCount: 25 });
      const result = await executeVerifyDependencyUsage({ sourceFile: file("Use.cs"), targetFile: file("Svc.cs") });
      expect(result).toMatchObject({ isUsed: true, usedSymbolCount: 25, usedSymbolsOmitted: 5 });
      expect(result.usedSymbols).toEqual(used.slice(0, 20));
      expect(spider.verifyDependencyUsage).not.toHaveBeenCalled();
    });

    it("is false with a real zero for a using that names nothing", async () => {
      spider.getSymbolUsesBetween.mockResolvedValue({ usedSymbols: [], usedSymbolCount: 0 });
      const result = await executeVerifyDependencyUsage({ sourceFile: file("Use.cs"), targetFile: file("Svc.cs") });
      expect(result).toEqual({ sourceFile: file("Use.cs"), targetFile: file("Svc.cs"), isUsed: false, usedSymbolCount: 0 });
    });

    it("needs a C# target for a C# source, and shows the target workspace-relative", async () => {
      await expect(executeVerifyDependencyUsage({ sourceFile: file("Use.cs"), targetFile: file("note.ts") }))
        .rejects.toThrow("verify_dependency_usage on a C# file needs a C# target; got note.ts.");
      expect(spider.getSymbolUsesBetween).not.toHaveBeenCalled();
    });

    it("keeps the other languages on the usage check, even with a .cs target", async () => {
      spider.verifyDependencyUsage.mockResolvedValue(true);
      await expect(executeVerifyDependencyUsage({ sourceFile: file("note.ts"), targetFile: file("Svc.cs") })).resolves.toMatchObject({ isUsed: true });
    });

    it("never reads a target outside the workspace, nor one behind a symlink", async () => {
      const outside = await fs.mkdtemp(path.join(path.dirname(harness.root), "gil-outside-"));
      try {
        await fs.writeFile(path.join(outside, "Out.cs"), "class Out { }\n");
        await fs.symlink(outside, path.join(harness.root, "link"));
        const params = { sourceFile: file("Use.cs"), targetFile: path.join(outside, "Out.cs") };
        expect(() => resolveToolFilePaths("verify_dependency_usage", params, harness.root)).toThrow();
        expect(() => resolveToolFilePaths("verify_dependency_usage", { ...params, targetFile: "link/Out.cs" }, harness.root)).toThrow(/escapes workspace|outside/i);
        expect(spider.getSymbolUsesBetween).not.toHaveBeenCalled();
      } finally {
        await fs.rm(path.join(harness.root, "link"), { force: true });
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });

  describe("generate_codemap", () => {
    it("fills callFlow, hasCycle and cycleSymbols from the extraction; an overload is shown with its line", async () => {
      const result = await executeGenerateCodemap({ filePath: file("Svc.cs") });
      const edges = result.callFlow.map((edge) => `${edge.caller}>${edge.callee}@${edge.line}`);
      expect(edges).toEqual(expect.arrayContaining(["Run>Step@2", "Step>Leaf@3", "Write:5>Leaf@5", "Write:6>Leaf@6", "Ping>Pong@7", "Pong>Ping@8"]));
      expect(result.hasCycle).toBe(true);
      expect(result.cycleSymbols.sort((a, b) => a.localeCompare(b))).toEqual(["Ping", "Pong"]);
      expect(result.lineCount).toBe(FILES["Svc.cs"].split("\n").length);
    });

    it("answers a C# file without calls with an empty flow", async () => {
      const result = await executeGenerateCodemap({ filePath: file("outside workspace.cs") });
      expect(result.callFlow).toEqual([]);
      expect(result.hasCycle).toBe(false);
    });

    it("refuses a file over the read limit, for C# and for another language, naming it relative", async () => {
      await fs.writeFile(file("Big.cs"), Buffer.alloc(5 * 1024 * 1024 + 1, 0x20));
      await fs.writeFile(file("big.ts"), Buffer.alloc(5 * 1024 * 1024 + 1, 0x20));
      const csharp = await executeGenerateCodemap({ filePath: file("Big.cs") }).catch((caught: unknown) => caught);
      expect((csharp as Error).message).toBe("Call flow of Big.cs could not be read: too large");
      const other = await executeGenerateCodemap({ filePath: file("big.ts") }).catch((caught: unknown) => caught);
      expect((other as Error).message).toMatch(/^Codemap of big\.ts could not be read: too large/);
      expect(classifyError(csharp).exitCode).toBe(ExitCode.GENERAL_ERROR);
    });
  });

  describe("schema and description", () => {
    it.each([["trace_function_execution", TraceFunctionExecutionParamsSchema], ["get_impact_analysis", GetImpactAnalysisParamsSchema]] as const)("%s takes symbolId and startLine, rejects other keys and a 0 line", (_tool, schema) => {
      const base = { filePath: "A.cs", symbolName: "A" };
      expect(schema.safeParse({ ...base, symbolId: "x:A:3", startLine: 3 }).success).toBe(true);
      expect(schema.safeParse({ ...base, startLine: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    });

    it("names symbolId, startLine and the paging fields in the descriptions", () => {
      for (const tool of ["trace_function_execution", "get_impact_analysis"] as const) {
        const text = mcpToolDescription(tool);
        for (const word of ["symbolId", "startLine", "nextOffset", "nextPageCommand", "dataSource"]) expect(text).toContain(word);
        expect(text).not.toContain("#913");
      }
      expect(mcpToolDescription("get_symbol_graph")).not.toContain("refuse .cs");
    });
  });
});
