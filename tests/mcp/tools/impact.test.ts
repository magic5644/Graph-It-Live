import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { treeAnalyzer } from "../../../src/analyzer/architecture/architectureReview";
import { ReviewGateAnalyzer } from "../../../src/analyzer/ReviewGateAnalyzer";
import { normalizePath } from "../../../src/shared/path";
import { workerState } from "../../../src/mcp/shared/state";
import {
    createSpiderDependentsProvider,
    executeAnalyzeBreakingChanges,
    executeGetImpactAnalysis,
    executeReviewPr,
} from "../../../src/mcp/tools/impact";

const createTempFile = async (dir: string, name: string, content = ""): Promise<string> => {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, content, "utf-8");
  return filePath;
};

describe("impact tools", () => {
  let tempDir: string;

  const setupWorkerState = (spiderMock: any) => {
    workerState.spider = spiderMock;
    workerState.parser = {} as any;
    workerState.resolver = {} as any;
    workerState.config = {
      rootDir: tempDir,
      excludeNodeModules: false,
      maxDepth: 3,
    };
    workerState.isReady = true;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gitl-impact-"));
  });

  afterEach(async () => {
    workerState.reset();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("executeAnalyzeBreakingChanges", () => {
    it("should aggregate breaking changes", async () => {
      workerState.astWorkerHost = {
        analyzeBreakingChanges: vi.fn(async () => [
          {
            symbolName: "doThing",
            breakingChanges: [
              {
                type: "parameter-added-required",
                symbolName: "doThing",
                description: "New required param",
                severity: "error",
                oldValue: "",
                newValue: "x: string",
                line: 10,
              },
            ],
            nonBreakingChanges: [],
          },
        ]),
        stop: () => {},
      } as any;

      const result = await executeAnalyzeBreakingChanges({
        filePath: path.join(tempDir, "file.ts"),
        oldContent: "",
        newContent: "x",
      });

      expect(result.breakingChangeCount).toBe(1);
      expect(result.errorCount).toBe(1);
      expect(result.warningCount).toBe(0);
      expect(result.breakingChanges[0].type).toBe("parameter-added-required");
    });
  });

  describe("executeAnalyzeBreakingChanges newContent fallback (#223)", () => {
    const oldContent = [
      "export function greet(name: string): string { return name; }",
      "export interface Options { verbose: boolean }",
      "export function farewell(): void {}",
    ].join("\n");

    const useRealAnalyzer = () => {
      const analyze = vi.fn(async (filePath: string, oldText: string, newText: string, symbolName?: string) => {
        const { SignatureAnalyzer } = await import("../../../src/analyzer/SignatureAnalyzer");
        return new SignatureAnalyzer().analyzeBreakingChanges(filePath, oldText, newText, symbolName);
      });
      workerState.astWorkerHost = { analyzeBreakingChanges: analyze, stop: () => {} } as any;
      workerState.config = { rootDir: tempDir, excludeNodeModules: false, maxDepth: 3 };
      return analyze;
    };

    it("analyzes an empty newContent as an emptied file instead of reading the disk", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      const analyze = useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({ filePath, oldContent, newContent: "" });

      expect(analyze).toHaveBeenCalledWith(filePath, oldContent, "", undefined);
      expect(result.breakingChangeCount).toBe(3);
      expect(result.removedSymbols.sort()).toEqual(["Options", "farewell", "greet"]);
      expect(result.errorCount).toBe(3);
    });

    it("reads the file on disk when newContent is omitted", async () => {
      const current = "export function greet(name: string): string { return name; }";
      const filePath = await createTempFile(tempDir, "api.ts", current);
      const analyze = useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({ filePath, oldContent });

      expect(analyze).toHaveBeenCalledWith(filePath, oldContent, current, undefined);
      expect(result.removedSymbols.sort()).toEqual(["Options", "farewell"]);
    });

    it("reports an added export as non-breaking, without an addedSymbols field (#245)", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({
        filePath,
        oldContent,
        newContent: `${oldContent}\nexport function added(): void {}`,
      });

      expect(result.breakingChangeCount).toBe(0);
      expect(result.removedSymbols).toEqual([]);
      expect(result).not.toHaveProperty("addedSymbols");
    });

    it("reports no change when the omitted newContent matches the old content", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({ filePath, oldContent });

      expect(result.breakingChangeCount).toBe(0);
    });

    it("fails clearly when newContent is omitted and the file cannot be read", async () => {
      useRealAnalyzer();
      const filePath = path.join(tempDir, "missing.ts");

      await expect(executeAnalyzeBreakingChanges({ filePath, oldContent })).rejects.toThrow(
        "Cannot read current file: missing.ts",
      );
    });

    it("keeps the symbolName filter on an emptied file", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({ filePath, oldContent, newContent: "", symbolName: "greet" });

      expect(result.removedSymbols).toEqual(["greet"]);
    });

    it("passes symbolName to the worker and rejects a placeholder oldContent (#260)", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      const analyze = useRealAnalyzer();

      await expect(
        executeAnalyzeBreakingChanges({ filePath, oldContent: "PLACEHOLDER", symbolName: "greet" }),
      ).rejects.toThrow(
        "Symbol 'greet' is not declared in oldContent; cannot compare.",
      );
      expect(analyze).toHaveBeenCalledWith(filePath, "PLACEHOLDER", oldContent, "greet");
    });

    it("rejects a misspelled symbolName with a suggestion (#260)", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      useRealAnalyzer();

      await expect(executeAnalyzeBreakingChanges({ filePath, oldContent, symbolName: "gret" })).rejects.toThrow(
        "Symbol 'gret' not found in oldContent or newContent. Did you mean: greet?",
      );
    });

    it("still reports a breaking change for a real comparison filtered by symbolName (#260)", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({
        filePath,
        oldContent,
        newContent: oldContent.replace("greet(name: string)", "greet(name: string, title: string)"),
        symbolName: "greet",
      });

      expect(result.breakingChangeCount).toBe(1);
      expect(result.breakingChanges[0]).toMatchObject({ type: "parameter-added-required", severity: "error" });
    });

    it("reports a new export as non-breaking when oldContent is a real baseline (#260)", async () => {
      const filePath = await createTempFile(tempDir, "api.ts", oldContent);
      useRealAnalyzer();

      const result = await executeAnalyzeBreakingChanges({
        filePath,
        oldContent,
        newContent: `${oldContent}\nexport function added(): void {}`,
        symbolName: "added",
      });

      expect(result.breakingChangeCount).toBe(0);
      expect(result.nonBreakingChanges).toEqual([
        "'added' is new: it is not declared in oldContent, so no existing caller can break",
      ]);
    });
  });

  describe("executeGetImpactAnalysis", () => {
    it("expands transitively through a same-file caller without listing duplicates or the target", async () => {
      const filePath = await createTempFile(tempDir, "core.ts", "");
      const consumerFile = path.join(tempDir, "consumer.ts");
      const edge = (source: string, target: string) => ({
        sourceSymbolId: source,
        targetSymbolId: target,
        targetFilePath: filePath,
        isTypeOnly: false,
      });
      const getSymbolDependents = vi.fn(async (_file: string, symbol: string) => {
        if (symbol === "target") {
          // The same caller reported twice must count once.
          return [edge(`${filePath}:Service`, `${filePath}:target`), edge(`${filePath}:Service`, `${filePath}:target`)];
        }
        if (symbol === "Service") {
          // consumer.ts uses Service, and Service is mutually recursive with target.
          return [edge(`${consumerFile}:useService`, `${filePath}:Service`), edge(`${filePath}:target`, `${filePath}:Service`)];
        }
        return [];
      });
      setupWorkerState({ getSymbolDependents });

      const result = await executeGetImpactAnalysis({
        filePath,
        symbolName: "target",
        includeTransitive: true,
        maxDepth: 3,
      });

      expect(result.impactedItems.map((item) => [item.symbolId, item.depth])).toEqual([
        [`${filePath}:Service`, 1],
        [`${consumerFile}:useService`, 2],
      ]);
      expect(result.directImpactCount).toBe(1);
      expect(result.transitiveImpactCount).toBe(1);
    });

    it("should return impact summary for direct dependents", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      const consumerFile = path.join(tempDir, "consumer.ts");

      // Shape returned by Spider.getSymbolDependents: source = caller, target = changed symbol.
      const spiderMock = {
        getSymbolDependents: vi.fn(async () => [
          {
            sourceSymbolId: `${consumerFile}:useGreet`,
            targetSymbolId: `${filePath}:greet`,
            targetFilePath: filePath,
            isTypeOnly: false,
          },
        ]),
      };

      setupWorkerState(spiderMock);

      const result = await executeGetImpactAnalysis({
        filePath,
        symbolName: "greet",
      });

      expect(result.totalImpactCount).toBe(1);
      expect(result.impactLevel).toBe("low");
      expect(result.targetSymbol.relativePath).toBe("utils.ts");
      expect(result.impactedItems[0].relativePath).toBe("consumer.ts");
      expect(result.impactedItems[0].filePath).toBe(consumerFile);
      expect(result.affectedFiles).toEqual([consumerFile]);
    });

    it("shows a source-derived symbol name made visible, and refuses one over the name cap", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      setupWorkerState({ getSymbolDependents: vi.fn(async () => []) });

      const odd = await executeGetImpactAnalysis({ filePath, symbolName: "gre\u202Eet\nx" });
      expect(odd.targetSymbol.symbolName).not.toMatch(/[\u202E\n]/);
      expect(odd.summary).not.toMatch(/[\u202E\n]/);

      const atCap = "a".repeat(256);
      expect((await executeGetImpactAnalysis({ filePath, symbolName: atCap })).targetSymbol.symbolName).toBe(atCap);
      await expect(executeGetImpactAnalysis({ filePath, symbolName: atCap + "a" })).rejects.toThrow(/name length \(257 > 256\)/);
    });

    it("keeps a module-level (file) caller as an impacted item, as the LM callers tool does (#526)", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      const consumerFile = path.join(tempDir, "script.py");
      setupWorkerState({
        getSymbolDependents: vi.fn(async () => [
          { sourceSymbolId: `${consumerFile}:(file)`, targetSymbolId: `${filePath}:greet`, targetFilePath: filePath },
        ]),
      });

      const result = await executeGetImpactAnalysis({ filePath, symbolName: "greet" });

      expect(result.impactedItems.map((i) => [i.symbolId, i.filePath])).toEqual([[`${consumerFile}:(file)`, consumerFile]]);
    });

    it("reports caller files, not the changed file, for direct and transitive dependents", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      const fileA = path.join(tempDir, "a.ts");
      const fileB = path.join(tempDir, "b.ts");
      const fileC = path.join(tempDir, "c.ts");
      const dependency = (source: string, target: string, targetFilePath: string, isTypeOnly = false) => ({
        sourceSymbolId: source,
        targetSymbolId: target,
        targetFilePath,
        isTypeOnly,
      });

      const getSymbolDependents = vi.fn(async (file: string, symbol: string) => {
        if (file === filePath && symbol === "greet") {
          return [
            dependency(`${fileA}:runA`, `${filePath}:greet`, filePath),
            dependency(`${fileB}:TypeB`, `${filePath}:greet`, filePath, true),
          ];
        }
        if (file === fileA && symbol === "runA") {
          return [dependency(`${fileC}:runC`, `${fileA}:runA`, fileA)];
        }
        return [];
      });
      setupWorkerState({ getSymbolDependents });

      const result = await executeGetImpactAnalysis({
        filePath,
        symbolName: "greet",
        includeTransitive: true,
        maxDepth: 3,
      });

      expect(result.impactedItems.map((item) => [item.symbolId, item.relativePath, item.depth, item.usageType])).toEqual([
        [`${fileA}:runA`, "a.ts", 1, "runtime"],
        [`${fileB}:TypeB`, "b.ts", 1, "type-only"],
        [`${fileC}:runC`, "c.ts", 2, "runtime"],
      ]);
      expect(result.affectedFiles.toSorted()).toEqual([fileA, fileB, fileC].toSorted());
      expect(result.affectedFiles).not.toContain(filePath);
      expect(getSymbolDependents).toHaveBeenCalledWith(fileA, "runA");
    });

    it("keeps drive-letter paths intact when deriving the caller file", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      const windowsCaller = "C:/repo/src/caller.ts";
      setupWorkerState({
        getSymbolDependents: vi.fn(async () => [
          { sourceSymbolId: `${windowsCaller}:run`, targetSymbolId: `${filePath}:greet`, targetFilePath: filePath },
        ]),
      });

      const result = await executeGetImpactAnalysis({ filePath, symbolName: "greet" });

      expect(result.impactedItems[0].filePath).toBe(windowsCaller);
      expect(result.affectedFiles).toEqual([windowsCaller]);
    });
  });

  describe("executeGetImpactAnalysis symbol check (#229)", () => {
    const symbols = (...names: string[]) =>
      names.map((name) => ({ name, kind: "Function", line: 1, isExported: true, id: name, category: "function" }));

    it("rejects an unknown symbol with close matches instead of a safe verdict", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      const getSymbolDependents = vi.fn(async () => []);
      setupWorkerState({
        getSymbolGraph: vi.fn(async () => ({ symbols: symbols("greet", "farewell"), dependencies: [] })),
        getSymbolDependents,
      });

      await expect(executeGetImpactAnalysis({ filePath, symbolName: "gret" })).rejects.toThrow(
        "Symbol 'gret' not found in utils.ts. Did you mean: greet?",
      );
      expect(getSymbolDependents).not.toHaveBeenCalled();
    });

    it("keeps the safe-change message for a known symbol without dependents", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      setupWorkerState({
        getSymbolGraph: vi.fn(async () => ({ symbols: symbols("greet"), dependencies: [] })),
        getSymbolDependents: vi.fn(async () => []),
      });

      const result = await executeGetImpactAnalysis({ filePath, symbolName: "greet" });

      expect(result.totalImpactCount).toBe(0);
      expect(result.impactLevel).toBe("low");
      expect(result.summary).toBe("Symbol 'greet' has no known dependents. Changes should be safe.");
    });

    it("does not claim safety when the file's symbols cannot be listed", async () => {
      const filePath = await createTempFile(tempDir, "main.go", "func Main() {}\n");
      setupWorkerState({
        getSymbolGraph: vi.fn(async () => ({ symbols: [], dependencies: [] })),
        getSymbolDependents: vi.fn(async () => []),
      });

      const result = await executeGetImpactAnalysis({ filePath, symbolName: "Main" });

      expect(result.summary).not.toContain("should be safe");
      expect(result.summary).toContain("were not verified. Run query_call_graph with direction=callers");
    });

    it("refuses a name a Go file does not write, and says a written one was not verified (#995)", async () => {
      const filePath = await createTempFile(tempDir, "m.go", "package m\nfunc helper() {}\n");
      setupWorkerState({
        getSymbolGraph: vi.fn(async () => ({ symbols: [], dependencies: [] })),
        getSymbolDependents: vi.fn(async () => []),
      });

      await expect(executeGetImpactAnalysis({ filePath, symbolName: "nope" })).rejects.toThrow("Symbol 'nope' not found in m.go.");
      const { summary } = await executeGetImpactAnalysis({ filePath, symbolName: "helper" });
      expect(summary).toContain("Run query_call_graph with direction=callers");
      expect(summary).not.toContain("should be safe");
    });

    it("still reports dependents of a verified symbol", async () => {
      const filePath = await createTempFile(tempDir, "utils.ts", "");
      const consumerFile = path.join(tempDir, "consumer.ts");
      setupWorkerState({
        getSymbolGraph: vi.fn(async () => ({ symbols: symbols("greet"), dependencies: [] })),
        getSymbolDependents: vi.fn(async () => [
          { sourceSymbolId: `${consumerFile}:useGreet`, targetSymbolId: `${filePath}:greet`, targetFilePath: filePath },
        ]),
      });

      const result = await executeGetImpactAnalysis({ filePath, symbolName: "greet" });

      expect(result.totalImpactCount).toBe(1);
      expect(result.summary).toContain("Modifying 'greet' will affect");
    });
  });

  it("uses the warmed Spider provider for dependent, cycle, and unused-export review evidence", async () => {
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: tempDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tempDir });
    const sourceDir = path.join(tempDir, "src");
    await fs.mkdir(sourceDir);
    const apiPath = await createTempFile(sourceDir, "api.ts", "export function greet(name: string): string { return name; }\n");
    execFileSync("git", ["add", "."], { cwd: tempDir });
    execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir });
    await fs.writeFile(apiPath, "export function greet(name: string, formal: boolean): string { return name; }\n");

    const consumerPath = path.join(sourceDir, "consumer.ts");
    const spiderMock = {
      getSymbolDependents: vi.fn(async () => [{ sourceSymbolId: `${consumerPath}:useGreeting` }]),
      getSymbolGraph: vi.fn(async () => ({
        symbols: [],
        dependencies: [
          { sourceSymbolId: `${apiPath}:greet`, targetSymbolId: `${apiPath}:helper`, targetFilePath: apiPath },
          { sourceSymbolId: `${apiPath}:helper`, targetSymbolId: `${apiPath}:greet`, targetFilePath: apiPath },
        ],
      })),
      findUnusedSymbols: vi.fn(async () => [{ name: "greet", reasons: ["importers-use-other-exports"] }, { name: "helper", reasons: ["test-only-use"] }]),
      analyze: vi.fn(async () => []),
    };
    setupWorkerState(spiderMock);

    const result = await executeReviewPr({ baseRef: "main", maxDepth: 1 });

    expect(result.limitations).toEqual([]);
    expect(result.symbols[0]).toMatchObject({ impactedSymbolCount: 1, cycleEvidence: ["greet"], unusedExportEvidence: true });
    expect(result.symbols[0].evidence.map((e) => e.kind)).toEqual(expect.arrayContaining(["impact", "cycle", "unused-export"]));
    const normalizedApiPath = normalizePath(apiPath);
    expect(spiderMock.getSymbolDependents).toHaveBeenCalledWith(normalizedApiPath, "greet");
    expect(spiderMock.getSymbolGraph).toHaveBeenCalledWith(normalizedApiPath);
    expect(spiderMock.findUnusedSymbols).toHaveBeenCalledWith(normalizedApiPath);
  });
});

describe("executeReviewPr extension path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    workerState.reset();
  });

  // Without the extension path the review cannot load the C# parser and every .cs file reads "unavailable" (#920).
  it.each([
    ["/ext/root", "/ext/root"],
    [undefined, undefined],
  ])("hands extensionPath %s to the review analyzer", async (extensionPath, expected) => {
    let seen: unknown = "not called";
    vi.spyOn(ReviewGateAnalyzer.prototype, "analyze").mockImplementation(async function (this: ReviewGateAnalyzer) {
      seen = (this as unknown as { extensionPath?: string }).extensionPath;
      return {} as Awaited<ReturnType<ReviewGateAnalyzer["analyze"]>>;
    });
    workerState.spider = {} as any;
    workerState.parser = {} as any;
    workerState.resolver = {} as any;
    workerState.config = { rootDir: os.tmpdir(), excludeNodeModules: false, maxDepth: 3, extensionPath };
    workerState.isReady = true;

    await executeReviewPr({ baseRef: "main", maxDepth: 1 });

    expect(seen).toBe(expected);
  });
});

describe("createSpiderDependentsProvider", () => {
  /**
   * Every capability the review gate can use has to be wired through. A missing
   * one is silent: the optional methods simply go unused, and the gate degrades
   * to a weaker answer — which is exactly how consumers under test came to be
   * reported as unverified.
   */
  it("delegates every capability the review gate consumes", async () => {
    const spider = {
      getSymbolDependents: vi.fn().mockResolvedValue([{ sourceSymbolId: "src/a.ts:useIt" }]),
      getSymbolGraph: vi.fn().mockResolvedValue({ symbols: [], dependencies: [] }),
      findUnusedSymbols: vi.fn().mockResolvedValue([]),
      findReferencingFiles: vi.fn().mockResolvedValue([{ path: "tests/a.test.ts" }]),
    };

    const provider = createSpiderDependentsProvider(spider as never);

    await expect(provider.getSymbolDependents("src/a.ts", "useIt")).resolves.toEqual([
      { sourceSymbolId: "src/a.ts:useIt" },
    ]);
    await expect(provider.getSymbolGraph?.("src/a.ts")).resolves.toEqual({
      symbols: [],
      dependencies: [],
    });
    await expect(provider.findUnusedSymbols?.("src/a.ts")).resolves.toEqual([]);
    await expect(provider.findReferencingFiles?.("src/a.ts")).resolves.toEqual([
      { path: "tests/a.test.ts" },
    ]);
  });

  it("forwards its arguments unchanged", async () => {
    const spider = {
      getSymbolDependents: vi.fn().mockResolvedValue([]),
      getSymbolGraph: vi.fn().mockResolvedValue({ symbols: [], dependencies: [] }),
      findUnusedSymbols: vi.fn().mockResolvedValue([]),
      findReferencingFiles: vi.fn().mockResolvedValue([]),
    };

    const provider = createSpiderDependentsProvider(spider as never);
    await provider.getSymbolDependents("/abs/src/a.ts", "useIt");
    await provider.findReferencingFiles?.("/abs/src/a.ts");

    expect(spider.getSymbolDependents).toHaveBeenCalledWith("/abs/src/a.ts", "useIt");
    expect(spider.findReferencingFiles).toHaveBeenCalledWith("/abs/src/a.ts");
  });

  it("reads import cycles only with the workspace root and a spider that analyzes files (#603)", () => {
    const spider = { getSymbolDependents: vi.fn(), analyze: vi.fn() };

    expect(createSpiderDependentsProvider(spider as never).findFileCycles).toBeUndefined();
    expect(createSpiderDependentsProvider({ getSymbolDependents: vi.fn() } as never, os.tmpdir()).findFileCycles).toBeUndefined();
    expect(createSpiderDependentsProvider(spider as never, os.tmpdir()).findFileCycles).toBeTypeOf("function");
  });

  it("checks the architecture rules only with the workspace root and a spider that analyzes files (#443)", async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "review-architecture-"));
    try {
      execFileSync("git", ["init", "--initial-branch=main"], { cwd: workspace, stdio: "ignore" });
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "base"], { cwd: workspace, stdio: "ignore" });
      await fs.writeFile(path.join(workspace, "graphit.architecture.json"), '{ "elements": { "src": { "path": "src/" } }, "rules": [] }');
      await fs.mkdir(path.join(workspace, "src"));
      await fs.writeFile(path.join(workspace, "src", "a.ts"), "export const a = 1;\n");
      const spider = { getSymbolDependents: vi.fn(), analyze: vi.fn(async () => []) };
      expect(createSpiderDependentsProvider({ getSymbolDependents: vi.fn() } as never, workspace).reviewArchitecture).toBeUndefined();
      expect(createSpiderDependentsProvider(spider as never).reviewArchitecture).toBeUndefined();
      const result = await createSpiderDependentsProvider(spider as never, workspace).reviewArchitecture?.(["graphit.architecture.json"], "main", "HEAD");
      expect(result?.review).toMatchObject({ verdict: "unchanged", configChange: { elements: { added: ["src"] } } });
      expect(spider.analyze).toHaveBeenCalledWith(expect.stringMatching(/src\/a\.ts$/));
    } finally {
      await fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  /** Regression (#524): the CLI and MCP server built the cycle reader without the extension path, so its WASM parsers failed on Python files. */
  it("reads Python import cycles through the extension path", { timeout: 30_000 }, async () => {
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "review-py-cycle-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace });
      git("init", "--initial-branch=main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await fs.writeFile(path.join(workspace, "a.py"), "def a():\n    return 1\n");
      await fs.writeFile(path.join(workspace, "b.py"), "from a import a\n");
      git("add", ".");
      git("commit", "-m", "base");
      await fs.writeFile(path.join(workspace, "a.py"), "from b import a as b_a\n\ndef a():\n    return 1\n");
      const spider = { getSymbolDependents: vi.fn(), analyze: treeAnalyzer(workspace, process.cwd()) };

      const withWasm = await createSpiderDependentsProvider(spider as never, workspace, process.cwd()).findFileCycles?.(["a.py"], "main", "HEAD");

      expect(withWasm?.cycles.map((cycle) => [...cycle.files].sort((x, y) => x.localeCompare(y)))).toEqual([["a.py", "b.py"]]);
      expect(withWasm?.limitations).toEqual([]);
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
});
