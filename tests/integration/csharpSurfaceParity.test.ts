/**
 * Surface parity on a C# fixture (#913): the CLI binary, the MCP tools and the native VS Code LM tools answer
 * trace, impact, verify and codemap on the same symbol with the same counts, targets and lines. Each surface builds
 * its own index of the fixture, the way it does in production.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  root: "",
  tools: new Map<string, { invoke: (options: unknown, token: unknown) => Promise<{ content: Array<{ value: string }> }> }>(),
}));

vi.mock("vscode", () => {
  class LanguageModelTextPart { constructor(public readonly value: string) {} }
  class LanguageModelToolResult { constructor(public readonly content: LanguageModelTextPart[]) {} }
  return {
    lm: { registerTool: (name: string, handler: never) => { state.tools.set(name, handler); return { dispose() {} }; } },
    workspace: { get workspaceFolders() { return [{ uri: { fsPath: state.root } }]; } },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError: class extends Error {},
  };
});

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { Spider } from "@/analyzer/Spider";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import type { CliRuntime } from "@/cli/runtime";
import type { GraphProvider } from "@/extension/GraphProvider";
import { LmToolsService } from "@/extension/services/LmToolsService";
import { executeVerifyDependencyUsage } from "@/mcp/tools/analysis";
import { executeGenerateCodemap } from "@/mcp/tools/codemap";
import { executeTraceFunctionExecution } from "@/mcp/tools/execution";
import { executeGetImpactAnalysis } from "@/mcp/tools/impact";
import { workerState } from "@/mcp/shared/state";
import { createTreeSitterHarness } from "../analyzer/callgraph/treeSitterHarness";
import { indexWorkspace, REPO_ROOT, wasmBuilt } from "../mcp/tools/callGraphWorkspace";

const DIST_ENTRY = path.join(REPO_ROOT, "dist/graph-it.js");
/** Overloads, intra- and cross-file calls, a cycle and a type another file uses. */
const SOURCES: Record<string, string> = {
  "Svc.cs": [
    "class Svc {",
    "  public void Run() { Step(); }",
    "  void Step() { Leaf(); }",
    "  public void Leaf() { }",
    "  void Write(string a) { Leaf(); }",
    "  void Write(string a, int b) { Leaf(); }",
    "  void Ping() { Pong(); }",
    "  void Pong() { Ping(); }",
    "}",
    "",
  ].join("\n"),
  "Use.cs": "class Use { void Go(Svc s) { s.Run(); s.Leaf(); } }\n",
};

/** What each surface answers about the fixture, reduced to the facts that must agree. */
interface Facts {
  trace: string[];
  impact: string[];
  verify: { isUsed: boolean; usedSymbolCount: number };
  callFlow: string[];
}
interface Surface {
  trace(symbolName: string): Promise<{ callChain: Array<{ depth: number; calledSymbolId: string; line?: number }> }>;
  impact(symbolName: string): Promise<{ impactedItems: Array<{ symbolId: string; line?: number; depth: number; usageType: string }> }>;
  verify(): Promise<{ isUsed: boolean; usedSymbolCount?: number }>;
  codemap(): Promise<{ callFlow: Array<{ caller: string; callee: string; line: number }> }>;
}

/** `name@line`: the last part of a `file:name:line` id, whatever the surface's path form. */
const nameAt = (id: string, line?: number) => `${id.split(":").at(-2)}@${line}`;

async function factsOf(surface: Surface): Promise<Facts> {
  const [trace, impact, verify, codemap] = await Promise.all([surface.trace("Run"), surface.impact("Leaf"), surface.verify(), surface.codemap()]);
  return {
    trace: trace.callChain.map((e) => `${e.depth}:${nameAt(e.calledSymbolId, e.line)}`),
    impact: impact.impactedItems.map((i) => `${i.depth}:${nameAt(i.symbolId, i.line)}:${i.usageType}`).sort(),
    verify: { isUsed: verify.isUsed, usedSymbolCount: verify.usedSymbolCount ?? -1 },
    callFlow: codemap.callFlow.map((e) => `${e.caller}>${e.callee}@${e.line}`).sort(),
  };
}

describe.skipIf(!wasmBuilt || !fs.existsSync(DIST_ENTRY))("C# symbol tools parity across CLI, MCP and LM tools (#913)", { timeout: 300_000 }, () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  let spider: Spider;
  let mcpSpider: Spider;
  let mcp: { tmpDir: string; runtime: CliRuntime };
  let cliRoot: string;

  const lm = async <T>(tool: string, input: Record<string, unknown>): Promise<T> => {
    const result = await state.tools.get(`graph-it-live_${tool}`)!.invoke({ input: { ...input, response_format: "json" } }, {});
    return JSON.parse(result.content[0].value) as T;
  };
  const lmSurface = (): Surface => {
    const src = (name: string) => path.join(harness.root, "src", name);
    return {
      trace: (symbolName) => lm("trace_function_execution", { filePath: src("Svc.cs"), symbolName, maxDepth: 5 }),
      impact: (symbolName) => lm("get_impact_analysis", { filePath: src("Svc.cs"), symbolName }),
      verify: () => lm("verify_dependency_usage", { sourceFile: src("Use.cs"), targetFile: src("Svc.cs") }),
      codemap: () => lm("generate_codemap", { filePath: src("Svc.cs") }),
    };
  };
  const mcpSurface = (): Surface => {
    const src = (name: string) => path.join(mcp.tmpDir, "src", name);
    return {
      trace: (symbolName) => executeTraceFunctionExecution({ filePath: src("Svc.cs"), symbolName, maxDepth: 5 }),
      impact: (symbolName) => executeGetImpactAnalysis({ filePath: src("Svc.cs"), symbolName }),
      verify: () => executeVerifyDependencyUsage({ sourceFile: src("Use.cs"), targetFile: src("Svc.cs") }),
      codemap: () => executeGenerateCodemap({ filePath: src("Svc.cs") }),
    };
  };
  const cliSurface = (root: string): Surface => {
    const tool = <T>(name: string, ...args: string[]): Promise<T> => {
      const out = execFileSync(process.execPath, [DIST_ENTRY, "tool", name, ...args, "-w", root, "--format", "json"], {
        cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"],
      });
      return Promise.resolve(JSON.parse(out.slice(out.indexOf("{"))) as T);
    };
    const src = (name: string) => path.join(root, "src", name);
    return {
      trace: (symbolName) => tool("trace_function_execution", `--filePath=${src("Svc.cs")}`, `--symbolName=${symbolName}`, "--maxDepth=5"),
      impact: (symbolName) => tool("get_impact_analysis", `--filePath=${src("Svc.cs")}`, `--symbolName=${symbolName}`),
      verify: () => tool("verify_dependency_usage", `--sourceFile=${src("Use.cs")}`, `--targetFile=${src("Svc.cs")}`),
      codemap: () => tool("generate_codemap", `--filePath=${src("Svc.cs")}`),
    };
  };

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-cs-parity-");
    state.root = harness.root;
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, Object.fromEntries(Object.entries(SOURCES).map(([name, source]) => [`src/${name}`, source])));
    spider = new SpiderBuilder().withRootDir(harness.root).withReverseIndex(true).withExtensionPath(process.cwd()).build();
    await spider.buildFullIndex();
    const provider = {
      getSpiderForLmTools: () => spider,
      getWorkspaceRoot: () => harness.root,
      getCallGraphViewServiceForLmTools: () => ({ getCallGraphIndexerForLmTools: () => indexer, ensureFreshForQuery: async () => indexer }),
    } as unknown as GraphProvider;
    new LmToolsService({ provider, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, extensionPath: harness.root }).registerAll();
    mcp = await indexWorkspace("cs-parity-", SOURCES);
    // Under Vitest the runtime's Spider looks for the parsers under src/: give the MCP tools one that finds them.
    mcpSpider = new SpiderBuilder().withRootDir(mcp.tmpDir).withReverseIndex(true).withExtensionPath(REPO_ROOT).build();
    await mcpSpider.buildFullIndex();
    workerState.spider = mcpSpider;
    // The CLI indexes in its own process, on a copy of the MCP workspace.
    cliRoot = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(mcp.tmpDir), "cs-cli-")));
    fs.cpSync(path.join(mcp.tmpDir, "src"), path.join(cliRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(cliRoot, "package.json"), "{}");
  }, 120_000);
  afterAll(async () => {
    indexer.dispose();
    await spider.dispose();
    await mcpSpider.dispose();
    await harness.dispose();
    await mcp.runtime.dispose();
    fs.rmSync(mcp.tmpDir, { recursive: true, force: true });
    fs.rmSync(cliRoot, { recursive: true, force: true });
  }, 60_000);

  it("answers the same counts, targets and lines on every surface for the same symbol", async () => {
    const mcpFacts = await factsOf(mcpSurface());

    expect(mcpFacts.trace).toEqual(["1:Step@2", "2:Leaf@3"]);
    // Callers of Leaf: Step, both Write overloads (one node each) and Go.
    expect(mcpFacts.impact).toHaveLength(4);
    expect(mcpFacts.impact.every((item) => item.endsWith(":runtime"))).toBe(true);
    expect(mcpFacts.verify.isUsed).toBe(true);
    expect(mcpFacts.verify.usedSymbolCount).toBeGreaterThan(0);
    expect(mcpFacts.callFlow).toHaveLength(6);

    expect(await factsOf(lmSurface())).toEqual(mcpFacts);
    expect(await factsOf(cliSurface(cliRoot))).toEqual(mcpFacts);
  });

  it("refuses the same unknown symbol on the LM and MCP surfaces", async () => {
    const lmError = await lm<{ error: string }>("trace_function_execution", { filePath: path.join(harness.root, "src/Svc.cs"), symbolName: "Rnu" });
    await expect(mcpSurface().trace("Rnu")).rejects.toThrow("Symbol 'Rnu' not found in src/Svc.cs");
    expect(lmError.error).toContain("Symbol 'Rnu' not found in src/Svc.cs");
  });
});
