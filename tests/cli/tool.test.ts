/**
 * CLI `tool` command: parameter parsing, validation, and dispatch to MCP tool handlers.
 *
 * MCP tool functions are mocked so no WASM / AST is loaded.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerState } from "../../src/mcp/shared/state";
import type { McpWorkerConfig } from "../../src/mcp/types";

const executeMock = vi.fn();

vi.mock("../../src/mcp/tools", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const mocked: Record<string, unknown> = {};
  for (const name of Object.keys(actual)) {
    if (name.startsWith("execute")) {
      mocked[name] = (...args: unknown[]) => executeMock(name, ...args);
    }
  }
  return mocked;
});

vi.mock("../../src/cli/formatter", () => ({
  formatOutput: (result: unknown) => JSON.stringify(result),
}));

const { run, parseToolArgs } = await import("../../src/cli/commands/tool.js");

describe("tool command dispatch", () => {
  let root: string;
  let file: string;
  const runtimeStub = {
    ensureIndexed: vi.fn(),
  } as unknown as import("../../src/cli/runtime").CliRuntime;
  const CAP = 256 * 1024;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-tool-"));
    file = path.join(root, "a.ts");
    fs.writeFileSync(file, "export const a = 1;\n");
    vi.spyOn(workerState, "getConfig").mockReturnValue({ rootDir: root } as McpWorkerConfig);
    executeMock.mockReset();
    executeMock.mockImplementation((name: string) => ({ called: name }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe("--args size guard and --args-file", () => {
    const json = (bytes: number) => JSON.stringify({ filePath: "x", pad: "a".repeat(bytes) });
    const withFile = (name: string, content: string | Buffer) => {
      const p = path.join(root, name);
      fs.writeFileSync(p, content);
      return p;
    };

    it("accepts an argument at the cap and refuses cap+1 naming --args-file", () => {
      const at = json(CAP - 30);
      expect(Buffer.byteLength(at)).toBeLessThanOrEqual(CAP);
      expect(parseToolArgs(["--args", at], new Set(), root)).toMatchObject({ filePath: "x" });
      expect(() => parseToolArgs(["--args", "a".repeat(CAP + 1)], new Set(), root)).toThrow(/--args-file <path>/);
      expect(() => parseToolArgs(["--filePath=" + "a".repeat(CAP + 1)], new Set(), root)).toThrow(/over the 262144 byte limit/);
    });

    it("reads a JSON object from a workspace file; flags override it", () => {
      withFile("p.json", '{"filePath":"a.ts","depth":1}');
      expect(parseToolArgs(["--args-file", "p.json", "--depth=2"], new Set(), root)).toEqual({ filePath: "a.ts", depth: 2 });
    });

    it("refuses --args with --args-file, a missing path, and a missing file", () => {
      withFile("p.json", "{}");
      expect(() => parseToolArgs(["--args", "{}", "--args-file", "p.json"], new Set(), root)).toThrow(/mutually exclusive/);
      expect(() => parseToolArgs(["--args-file"], new Set(), root)).toThrow(/needs a path/);
      expect(() => parseToolArgs(["--args-file", "nope.json"], new Set(), root)).toThrow(/cannot be opened/);
    });

    it("accepts a file of exactly the cap and refuses cap+1", () => {
      const exact = json(CAP - 30).padEnd(CAP, " ");
      withFile("at.json", exact);
      expect(parseToolArgs(["--args-file", "at.json"], new Set(), root)).toMatchObject({ filePath: "x" });
      withFile("over.json", exact + " ");
      expect(() => parseToolArgs(["--args-file", "over.json"], new Set(), root)).toThrow(/over the 262144 byte limit/);
    });

    it("refuses a directory and a FIFO as not regular files", () => {
      fs.mkdirSync(path.join(root, "d"));
      expect(() => parseToolArgs(["--args-file", "d"], new Set(), root)).toThrow(/not a regular file/);
      if (process.platform !== "win32") {
        const fifo = path.join(root, "f");
        execFileSync("mkfifo", [fifo]);
        expect(() => parseToolArgs(["--args-file", "f"], new Set(), root)).toThrow(/not a regular file/);
      }
    });

    it("exits 5 for a path or symlink outside the workspace, with relative paths in the message", () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-out-"));
      try {
        fs.writeFileSync(path.join(outside, "o.json"), "{}");
        const attempt = (target: string) => {
          try {
            parseToolArgs(["--args-file", target], new Set(), root);
          } catch (error) {
            return error as { exitCode: number; message: string };
          }
          throw new Error("no refusal");
        };
        expect(attempt(path.join(outside, "o.json")).exitCode).toBe(5);
        if (process.platform !== "win32") {
          fs.symlinkSync(path.join(outside, "o.json"), path.join(root, "link.json"));
          const refused = attempt("link.json");
          expect(refused.exitCode).toBe(5);
          expect(refused.message).toContain("link.json");
          expect(refused.message).not.toContain(root);
        }
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    it("rejects invalid JSON and non-objects from a file", () => {
      withFile("bad.json", "{");
      expect(() => parseToolArgs(["--args-file", "bad.json"], new Set(), root)).toThrow(/Invalid JSON/);
      withFile("arr.json", "[]");
      expect(() => parseToolArgs(["--args-file", "arr.json"], new Set(), root)).toThrow(/must be a JSON object/);
    });
  });

  it("rejects an unknown tool name", async () => {
    await expect(run(["nope"], runtimeStub, "json")).rejects.toThrow('Unknown tool "nope"');
  });

  it.each([
    ["get_symbol_callers", "graph-it tool query_call_graph --direction=callers --depth=1"],
    ["get_symbol_dependents", "graph-it tool query_call_graph --direction=callers --depth=1"],
    ["parse_imports", "graph-it tool analyze_dependencies"],
    ["expand_node", "graph-it tool crawl_dependency_graph"],
    ["analyze_file_logic", "graph-it tool generate_codemap (or graph-it explain)"],
  ])("rejects the removed alias %s and names its replacement (issue #304)", async (tool, replacement) => {
    vi.mocked(runtimeStub.ensureIndexed).mockClear();
    await expect(run([tool, `--filePath=${file}`], runtimeStub, "json")).rejects.toThrow(
      `Tool "${tool}" was removed in v1.20.0. Use: ${replacement}`,
    );
    expect(runtimeStub.ensureIndexed).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("lists no removed alias (issue #304)", async () => {
    const output = await run(["--list"], runtimeStub, "text");
    for (const alias of ["get_symbol_callers", "get_symbol_dependents", "parse_imports", "expand_node", "analyze_file_logic"]) {
      expect(output).not.toContain(alias);
    }
  });

  it("reports Zod validation errors without indexing the workspace (issue #254)", async () => {
    vi.mocked(runtimeStub.ensureIndexed).mockClear();
    await expect(
      run(["get_impact_analysis", "--symbolName=a"], runtimeStub, "json"),
    ).rejects.toThrow('Missing required parameter "filePath" (a string).');
    expect(runtimeStub.ensureIndexed).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("indexes the workspace before running a tool with valid params", async () => {
    const order: string[] = [];
    vi.mocked(runtimeStub.ensureIndexed).mockClear().mockImplementationOnce(async () => {
      order.push("index");
    });
    executeMock.mockImplementationOnce((name: string) => {
      order.push("execute");
      return { called: name };
    });
    await run(["get_impact_analysis", `--filePath=${file}`, "--symbolName=a"], runtimeStub, "json");
    expect(runtimeStub.ensureIndexed).toHaveBeenCalledOnce();
    expect(order).toEqual(["index", "execute"]);
  });

  it("passes merged --args and named flags to the handler (issue #159)", async () => {
    const output = await run(
      ["crawl_dependency_graph", `--entryFile=${file}`, "--args", '{"maxDepth":2}'],
      runtimeStub,
      "json",
    );
    expect(JSON.parse(output)).toEqual({ called: "executeCrawlDependencyGraph" });
    expect(executeMock).toHaveBeenCalledWith(
      "executeCrawlDependencyGraph",
      expect.objectContaining({ entryFile: file, maxDepth: 2 }),
    );
  });

  it.each([
    ["no cap: the whole scope, like MCP and the LM tool", [], undefined],
    ["a cap above the former 10,000 limit", ["--maxFiles", "15000"], 15_000],
  ])("passes scan_dead_code %s (#670)", async (_label, flags, maxFiles) => {
    await run(["scan_dead_code", ...flags], runtimeStub, "json");
    expect(executeMock).toHaveBeenCalledWith("executeScanDeadCode", { maxFiles });
  });

  it("rejects scan_dead_code --maxFiles 0 without indexing the workspace (#670)", async () => {
    vi.mocked(runtimeStub.ensureIndexed).mockClear();
    await expect(run(["scan_dead_code", "--maxFiles", "0"], runtimeStub, "json")).rejects.toThrow('"maxFiles" must be >= 1; got 0.');
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("coerces --startLine to a number and forwards --symbolId (issue #500)", async () => {
    await run(
      ["query_call_graph", "--filePath", file, "--symbolName", "compute", "--startLine=5", "--symbolId=x:compute:5"],
      runtimeStub,
      "json",
    );
    expect(executeMock).toHaveBeenCalledWith(
      "executeQueryCallGraph",
      expect.objectContaining({ symbolName: "compute", startLine: 5, symbolId: "x:compute:5" }),
    );
  });

  it("reads space-separated values and schema booleans (issue #268)", async () => {
    await run(
      ["query_call_graph", "--includeTypeOnly", "--filePath", file, "--symbolName", "a", "--depth", "2"],
      runtimeStub,
      "json",
    );
    expect(executeMock).toHaveBeenCalledWith(
      "executeQueryCallGraph",
      expect.objectContaining({ filePath: file, symbolName: "a", depth: 2, includeTypeOnly: true }),
    );
  });

  it("rejects a stray positional without indexing the workspace", async () => {
    vi.mocked(runtimeStub.ensureIndexed).mockClear();
    await expect(run(["generate_codemap", file], runtimeStub, "json")).rejects.toThrow(
      `Unexpected argument "${file}"`,
    );
    expect(runtimeStub.ensureIndexed).not.toHaveBeenCalled();
  });

  const cases: Array<[string, (f: string) => Record<string, unknown>, string]> = [
    ["analyze_dependencies", (f) => ({ filePath: f }), "executeAnalyzeDependencies"],
    ["crawl_dependency_graph", (f) => ({ entryFile: f }), "executeCrawlDependencyGraph"],
    ["find_referencing_files", (f) => ({ targetPath: f }), "executeFindReferencingFiles"],
    ["verify_dependency_usage", (f) => ({ sourceFile: f, targetFile: f }), "executeVerifyDependencyUsage"],
    ["resolve_module_path", (f) => ({ fromFile: f, moduleSpecifier: "./b" }), "executeResolveModulePath"],
    ["get_index_status", () => ({}), "executeGetIndexStatus"],
    ["invalidate_files", (f) => ({ filePaths: [f] }), "executeInvalidateFiles"],
    ["rebuild_index", () => ({}), "executeRebuildIndex"],
    ["get_symbol_graph", (f) => ({ filePath: f }), "executeGetSymbolGraph"],
    ["find_unused_symbols", (f) => ({ filePath: f }), "executeFindUnusedSymbols"],
    ["trace_function_execution", (f) => ({ filePath: f, symbolName: "a" }), "executeTraceFunctionExecution"],
    [
      "analyze_breaking_changes",
      (f) => ({ filePath: f, oldContent: "export const a = 1;", newContent: "export const b = 1;" }),
      "executeAnalyzeBreakingChanges",
    ],
    ["get_impact_analysis", (f) => ({ filePath: f, symbolName: "a" }), "executeGetImpactAnalysis"],
    ["generate_codemap", (f) => ({ filePath: f }), "executeGenerateCodemap"],
    ["query_call_graph", (f) => ({ filePath: f, symbolName: "a" }), "executeQueryCallGraph"],
    ["scan_dead_code", () => ({}), "executeScanDeadCode"],
    ["graph_context", () => ({ question: "what calls a" }), "executeGraphContext"],
    ["explore_architecture", () => ({ group: "src" }), "executeExploreArchitecture"],
  ];

  it.each(cases)("dispatches %s", async (tool, params, expected) => {
    await run([tool, "--args", JSON.stringify(params(file))], runtimeStub, "json");
    expect(executeMock).toHaveBeenCalledOnce();
    expect(executeMock.mock.calls[0]?.[0]).toBe(expected);
  });

  it("rejects file paths outside the workspace", async () => {
    const outside = path.join(os.tmpdir(), "outside-graph-it.ts");
    await expect(
      run(["analyze_dependencies", `--filePath=${outside}`], runtimeStub, "json"),
    ).rejects.toThrow();
    expect(executeMock).not.toHaveBeenCalled();
  });
});
