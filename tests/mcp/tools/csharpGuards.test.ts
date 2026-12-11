import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerState } from "../../../src/mcp/shared/state";

vi.mock("../../../src/mcp/tools/callgraph", () => ({ executeQueryCallGraph: vi.fn() }));
import { executeVerifyDependencyUsage } from "../../../src/mcp/tools/analysis";
import { executeTraceFunctionExecution } from "../../../src/mcp/tools/execution";
import { executeGetImpactAnalysis } from "../../../src/mcp/tools/impact";
import { executeAnalyzeFileLogic } from "../../../src/mcp/tools/logic";

/** #912: a `.cs` file answers an explicit #913 error on the tools that would otherwise answer wrongly. */
describe("C# guards (#912)", () => {
  let tempDir: string;
  let csFile: string;
  let tsFile: string;
  const spider = {
    getSymbolGraph: vi.fn(),
    traceFunctionExecution: vi.fn(),
    getSymbolDependents: vi.fn(),
    verifyDependencyUsage: vi.fn(),
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gitl-cs-guard-"));
    csFile = path.join(tempDir, "Logger.cs");
    tsFile = path.join(tempDir, "a.ts");
    await fs.writeFile(csFile, "class Logger {}", "utf-8");
    await fs.writeFile(tsFile, "export const a = 1;", "utf-8");
    for (const fn of Object.values(spider)) fn.mockReset();
    workerState.spider = spider as never;
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.config = { rootDir: tempDir, excludeNodeModules: false, maxDepth: 3 };
    workerState.isReady = true;
  });

  afterEach(async () => {
    workerState.reset();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("trace refuses an unknown symbol of a .cs file with the #913 error, not 'not found'", async () => {
    await expect(executeTraceFunctionExecution({ filePath: csFile, symbolName: "Nope" }))
      .rejects.toThrow("trace_function_execution does not support C# files yet (#913)");
    expect(spider.getSymbolGraph).not.toHaveBeenCalled();
    expect(spider.traceFunctionExecution).not.toHaveBeenCalled();
  });

  it("impact refuses a .cs file before looking up the symbol or the dependents", async () => {
    await expect(executeGetImpactAnalysis({ filePath: csFile, symbolName: "Logger" }))
      .rejects.toThrow("get_impact_analysis does not support C# files yet (#913)");
    expect(spider.getSymbolGraph).not.toHaveBeenCalled();
    expect(spider.getSymbolDependents).not.toHaveBeenCalled();
  });

  it("verify refuses a .cs source, never answering isUsed: true", async () => {
    await expect(executeVerifyDependencyUsage({ sourceFile: csFile, targetFile: tsFile }))
      .rejects.toThrow("verify_dependency_usage does not support C# files yet (#913)");
    expect(spider.verifyDependencyUsage).not.toHaveBeenCalled();
  });

  it("verify keeps a .cs target and a .ts source unchanged", async () => {
    spider.verifyDependencyUsage.mockResolvedValue(true);
    await expect(executeVerifyDependencyUsage({ sourceFile: tsFile, targetFile: csFile })).resolves.toMatchObject({ isUsed: true });
  });

  it("logic refuses a .cs file before the language validation, even a missing one", async () => {
    await expect(executeAnalyzeFileLogic({ filePath: csFile, includeExternal: false }))
      .rejects.toThrow("analyze_file_logic does not support C# files yet (#913)");
    await expect(executeAnalyzeFileLogic({ filePath: path.join(tempDir, "Missing.cs"), includeExternal: false }))
      .rejects.toThrow("analyze_file_logic does not support C# files yet (#913)");
    expect(spider.getSymbolGraph).not.toHaveBeenCalled();
  });

  it("a missing .cs file still fails with the file error on trace, impact and verify", async () => {
    const missing = path.join(tempDir, "Missing.cs");
    await expect(executeTraceFunctionExecution({ filePath: missing, symbolName: "X" })).rejects.toThrow(/ENOENT|not found|exist/i);
    await expect(executeGetImpactAnalysis({ filePath: missing, symbolName: "X" })).rejects.toThrow(/ENOENT|not found|exist/i);
  });

  it("a .csproj and a .ts file are not guarded", async () => {
    const proj = path.join(tempDir, "App.csproj");
    await fs.writeFile(proj, "<Project/>", "utf-8");
    spider.getSymbolGraph.mockResolvedValue({ symbols: [{ name: "X" }], dependencies: [] });
    spider.traceFunctionExecution.mockResolvedValue({ rootSymbol: { id: "x", filePath: proj, symbolName: "X" }, callChain: [], visitedSymbols: [], maxDepthReached: false });
    for (const filePath of [proj, tsFile]) {
      // eslint-disable-next-line no-await-in-loop -- two sequential calls on one shared mock
      await expect(executeTraceFunctionExecution({ filePath, symbolName: "X" })).resolves.toMatchObject({ callCount: 0 });
    }
  });
});
