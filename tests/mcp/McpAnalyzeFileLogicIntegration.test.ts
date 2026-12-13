/**
 * Integration tests for the intra-file call hierarchy behind `graph-it explain` (T070-T074)
 *
 * Runs the executor on a real Spider for symbol-level analysis:
 * - TypeScript/JavaScript/Python file analysis
 * - TOON and JSON format output
 * - Error handling (invalid paths, unsupported extensions)
 */

import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workerState } from "../../src/mcp/shared/state";
import { executeAnalyzeFileLogic } from "../../src/mcp/tools/logic";
import { SpiderBuilder } from "../../src/analyzer/SpiderBuilder";
import { LspCallHierarchyAnalyzer } from "../../src/analyzer/LspCallHierarchyAnalyzer";
import type {
    AnalyzeFileLogicParams,
  AnalyzeFileLogicResult,
} from "../../src/mcp/types";
import { convertSpiderToLspFormat } from "../../src/shared/converters";
import { SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS } from "../../src/shared/constants";
import { detectLanguageFromExtension } from "../../src/shared/utils/languageDetection";

function assertAnalyzeFileLogicResult(value: unknown): asserts value is AnalyzeFileLogicResult {
  if (!value || typeof value !== "object") {
    throw new Error("Expected object result from executeAnalyzeFileLogic");
  }
  const candidate = value as { filePath?: unknown; language?: unknown; graph?: unknown };
  if (
    typeof candidate.filePath !== "string"
    || typeof candidate.language !== "string"
    || !candidate.graph
    || typeof candidate.graph !== "object"
  ) {
    throw new Error("Invalid executeAnalyzeFileLogic result shape");
  }
}

async function invokeAnalyze(params: AnalyzeFileLogicParams): Promise<AnalyzeFileLogicResult> {
  const result: unknown = await executeAnalyzeFileLogic(params);
  assertAnalyzeFileLogicResult(result);
  return result;
}

describe("intra-file logic analysis integration (T070-T074)", () => {
  let workspaceSpider: ReturnType<SpiderBuilder["build"]>;
  let tempDir: string;

  beforeAll(async () => {
    // Create temporary test directory and resolve to real long path.
    // On Windows CI, os.tmpdir() may return an 8.3 short path (RUNNER~1).
    // Passing the short path to chokidar causes libuv to abort() when
    // ReadDirectoryChangesW fires events with the long-name path.
    const rawTempDir = await fs.mkdtemp(path.join(tmpdir(), "mcp-analyze-file-logic-"));
    tempDir = await fs.realpath(rawTempDir);

    workspaceSpider = new SpiderBuilder()
      .withRootDir(tempDir)
      .withExtensionPath(process.cwd())
      .build();
    workerState.spider = workspaceSpider;
    workerState.parser = {} as typeof workerState.parser;
    workerState.resolver = {} as typeof workerState.resolver;
    workerState.config = { rootDir: tempDir, excludeNodeModules: true, maxDepth: 50, extensionPath: process.cwd() };
    workerState.isReady = true;
  }, 20000);

  afterAll(async () => {
    workerState.reset();
    await workspaceSpider?.dispose();
    // Cleanup temp directory
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe("T070: TypeScript file analysis with TOON format", () => {
    it("should analyze TypeScript file and return TOON format", async () => {
      // Create a TypeScript file with function calls
      const tsFile = path.join(tempDir, "example.ts");
      await fs.writeFile(
        tsFile,
        `export function calculate(x: number): number {
  return helper(x) * 2;
}

function helper(n: number): number {
  return n + 1;
}

export class Calculator {
  multiply(a: number, b: number): number {
    return a * b;
  }
}
`,
      );

      const params: AnalyzeFileLogicParams = {
        filePath: tsFile,
        includeExternal: false,
      };

      const result = await invokeAnalyze(params);

      expect(result).toBeDefined();
      expect(result).toHaveProperty("filePath");
      expect(result.filePath).toBe(tsFile);
      expect(result).toHaveProperty("language");
      expect(result.language).toBe("typescript");
      expect(result).toHaveProperty("graph");
      expect(result.graph).toHaveProperty("nodes");
      expect(result.graph).toHaveProperty("edges");
      expect(result.graph.nodes.length).toBeGreaterThan(0);

      // Verify symbols are present
      const symbolNames = result.graph.nodes.map(n => n.name);
      expect(symbolNames).toContain("calculate");
      expect(symbolNames).toContain("helper");
      expect(symbolNames).toContain("Calculator");

      // Kinds, ranges and call-site lines come from the AST (issue #154)
      const byName = new Map(result.graph.nodes.map(n => [n.name, n]));
      expect(byName.get("calculate")).toMatchObject({ kind: 12, type: "function", range: { start: 1, end: 3 } });
      expect(byName.get("helper")).toMatchObject({ kind: 12, type: "function", range: { start: 5, end: 7 } });
      expect(byName.get("Calculator")).toMatchObject({ kind: 5, type: "class", range: { start: 9, end: 13 } });
      expect(byName.get("Calculator.multiply")).toMatchObject({ kind: 6, type: "function", range: { start: 10, end: 12 } });
      const call = result.graph.edges.find(e => e.source.endsWith(":calculate") && e.target.endsWith(":helper"));
      expect(call?.line).toBe(2);
    });

    it("should return TOON format by default", async () => {
      const tsFile = path.join(tempDir, "default-format.ts");
      await fs.writeFile(
        tsFile,
        `export function test() {
  return 42;
}
`,
      );

      const params: AnalyzeFileLogicParams = {
        filePath: tsFile,
      };

      const result = await executeAnalyzeFileLogic(params);

      expect(result).toBeDefined();
      expect(result).toHaveProperty("graph");
    });
  });

  describe("T071: Python file analysis with TOON format", () => {
    it("should analyze Python file and return TOON format", async () => {
      const pyFile = path.join(tempDir, "example.py");
      await fs.writeFile(
        pyFile,
        `def calculate(x: int) -> int:
    return helper(x) * 2

def helper(n: int) -> int:
    return n + 1

class Calculator:
    def multiply(self, a: int, b: int) -> int:
        return a * b
`,
      );

      const params: AnalyzeFileLogicParams = {
        filePath: pyFile,
        includeExternal: false,
      };

      const result = await invokeAnalyze(params);

      expect(result).toBeDefined();
      expect(result.filePath).toBe(pyFile);
      expect(result.language).toBe("python");
      expect(result.graph).toHaveProperty("nodes");
      expect(result.graph.nodes.length).toBeGreaterThan(0);

      // Python analysis should detect functions and classes
      const symbolNames = result.graph.nodes.map(n => n.name);
      expect(symbolNames.length).toBeGreaterThan(0);

      const byName = new Map(result.graph.nodes.map(n => [n.name, n]));
      expect(byName.get("calculate")).toMatchObject({ kind: 12, type: "function", range: { start: 1, end: 2 } });
      expect(byName.get("Calculator")).toMatchObject({ kind: 5, type: "class", range: { start: 7, end: 9 } });
      const call = result.graph.edges.find(e => e.source.endsWith(":calculate") && e.target.endsWith(":helper"));
      expect(call?.line).toBe(2);
    });
  });

  describe("Rust file analysis", () => {
    it("should report Rust kinds, ranges and call-site lines", async () => {
      const rsFile = path.join(tempDir, "example.rs");
      await fs.writeFile(
        rsFile,
        `fn calculate(x: i32) -> i32 {
    helper(x) * 2
}

fn helper(n: i32) -> i32 {
    n + 1
}

struct Point {
    x: i32,
}
`,
      );

      const result = await invokeAnalyze({ filePath: rsFile });

      expect(result.language).toBe("rust");
      const byName = new Map(result.graph.nodes.map(n => [n.name, n]));
      expect(byName.get("calculate")).toMatchObject({ kind: 12, type: "function", range: { start: 1, end: 3 } });
      expect(byName.get("Point")).toMatchObject({ kind: 5, type: "class", range: { start: 9, end: 11 } });
      const call = result.graph.edges.find(e => e.source.endsWith(":calculate") && e.target.endsWith(":helper"));
      expect(call?.line).toBe(2);
    });
  });

  describe("T072: Invalid file path error handling", () => {
    it("should return FILE_NOT_FOUND error for non-existent file", async () => {
      const nonExistentFile = path.join(tempDir, "does-not-exist.ts");

      const params: AnalyzeFileLogicParams = {
        filePath: nonExistentFile,
      };

      await expect(
        executeAnalyzeFileLogic(params),
      ).rejects.toThrow(/not found|does not exist/i);
    });

  });

  describe("T073: Unsupported file extension error", () => {
    it("should return UNSUPPORTED_FILE_TYPE error for .txt file", async () => {
      const txtFile = path.join(tempDir, "document.txt");
      await fs.writeFile(txtFile, "Just some text content");

      const params: AnalyzeFileLogicParams = {
        filePath: txtFile,
      };

      await expect(
        executeAnalyzeFileLogic(params),
      ).rejects.toThrow(/Unsupported file type/);
    });

    it("should return error for .md file", async () => {
      const mdFile = path.join(tempDir, "README.md");
      await fs.writeFile(mdFile, "# README\n\nMarkdown content");

      const params: AnalyzeFileLogicParams = {
        filePath: mdFile,
      };

      await expect(
        executeAnalyzeFileLogic(params),
      ).rejects.toThrow(/Unsupported file type/);
    });

    it("should accept .ts, .tsx, .js, .jsx, .py, .rs extensions", async () => {
      for (const ext of SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS) {
        const file = path.join(tempDir, `test${ext}`);

        // Create minimal valid content for each extension
        const language = detectLanguageFromExtension(ext);
        let content: string;
        if (language === "python") {
          content = "def test(): pass";
        } else if (language === "rust") {
          content = "fn test() {}\n";
        } else if (language === "csharp") {
          content = "class T { void M() { } }\n";
        } else {
          content = "function test() {}\n";
        }

        await fs.writeFile(file, content);

        const params: AnalyzeFileLogicParams = {
          filePath: file,
        };

        const result = await invokeAnalyze(params);
        expect(result).toBeDefined();
        expect(result.graph).toBeDefined();
      }
    });
  });

  describe("C# file (#913)", () => {
    const source = [
      "class Logger {",
      "  void Write(string a) { if (IsEnabled()) Emit(a); }",
      "  void Write(string a, int b) { if (IsEnabled()) Emit(a); }",
      "  bool IsEnabled() { return true; }",
      "  void Emit(string a) { Ping(); }",
      "  void Ping() { Emit(\"\"); }",
      "}",
      "",
    ].join("\n");

    it("draws the calls between members, an overload being one node, and finds the cycle", async () => {
      const file = path.join(tempDir, "Logger.cs");
      await fs.writeFile(file, source);
      const result = await invokeAnalyze({ filePath: file });
      const name = (id: string) => id.slice(id.lastIndexOf(":") + 1);
      const calls = result.graph.edges.map((edge) => `${name(edge.source)}>${name(edge.target)}@${edge.line}`);
      expect(calls).toEqual(expect.arrayContaining(["Write>IsEnabled@2", "Write>Emit@2", "Write>IsEnabled@3", "Emit>Ping@5", "Ping>Emit@6"]));
      expect(result.graph.hasCycle).toBe(true);
      expect(result.graph.cycleNodes?.map(name).sort((a, b) => a.localeCompare(b))).toEqual(["Emit", "Ping"]);
      expect(result.isPartial).toBeUndefined();
    });

    it("answers a file without intra-file calls with nodes and no edge", async () => {
      const file = path.join(tempDir, "Plain.cs");
      await fs.writeFile(file, "class Plain { int x; }\n");
      const result = await invokeAnalyze({ filePath: file });
      expect(result.graph.nodes.length).toBeGreaterThan(0);
      expect(result.graph.edges).toEqual([]);
      expect(result.graph.hasCycle).toBe(false);
    });

    it("fails on a missing .cs file with the file error, and on one over the read limit with its reason", async () => {
      await expect(executeAnalyzeFileLogic({ filePath: path.join(tempDir, "Missing.cs") })).rejects.toThrow(/not found|ENOENT/i);
      const big = path.join(tempDir, "Big.cs");
      await fs.writeFile(big, Buffer.alloc(5 * 1024 * 1024 + 1, 0x20));
      await expect(executeAnalyzeFileLogic({ filePath: big })).rejects.toThrow(/Big\.cs/);
    });
  });

  describe("T074: JSON format output", () => {
    it("should return JSON format when requested", async () => {
      const jsFile = path.join(tempDir, "json-format.js");
      await fs.writeFile(
        jsFile,
        `function main() {
  return process();
}

function process() {
  return 42;
}

module.exports = { main };
`,
      );

      const params: AnalyzeFileLogicParams = {
        filePath: jsFile,
      };

      const result = await invokeAnalyze(params);

      expect(result).toBeDefined();
      expect(result.language).toBe("javascript");
      expect(result.graph).toHaveProperty("nodes");
      expect(result.graph).toHaveProperty("edges");

      // JSON format should include all graph structure
      expect(Array.isArray(result.graph.nodes)).toBe(true);
      expect(Array.isArray(result.graph.edges)).toBe(true);
      expect(result.graph).toHaveProperty("hasCycle");
    });

    it("should include metadata in response", async () => {
      const tsFile = path.join(tempDir, "metadata.ts");
      await fs.writeFile(
        tsFile,
        `export function test() {
  return 42;
}
`,
      );

      const params: AnalyzeFileLogicParams = {
        filePath: tsFile,
      };

      const result = await invokeAnalyze(params);

      expect(result).toBeDefined();
      expect(result.graph).toBeDefined();
      expect(result.filePath).toBe(tsFile);
    });
  });

  describe("parity with extension analysis pipeline", () => {
    it("matches direct Spider + LspCallHierarchyAnalyzer graph for TypeScript file", async () => {
      const tsFile = path.join(tempDir, "parity.ts");
      await fs.writeFile(
        tsFile,
        `export function alpha(x: number): number {
  return beta(x);
}

function beta(y: number): number {
  return gamma(y) + 1;
}

function gamma(z: number): number {
  return z * 2;
}
`,
      );

      const mcpParams: AnalyzeFileLogicParams = {
        filePath: tsFile,
      };

      const mcpResult = await invokeAnalyze(mcpParams);

      const spider = new SpiderBuilder()
        .withRootDir(tempDir)
        .withExtensionPath(process.cwd())
        .build();

      try {
        const symbolGraphData = await spider.getSymbolGraph(tsFile);
        const lspData = convertSpiderToLspFormat(symbolGraphData, tsFile);
        const analyzer = new LspCallHierarchyAnalyzer();
        const directGraph = analyzer.buildIntraFileGraph(tsFile, lspData);

        const mcpNodes = new Set(mcpResult.graph.nodes.map(n => n.id));
        const directNodes = new Set(directGraph.nodes.map((n) => n.id));
        expect(mcpNodes).toEqual(directNodes);

        const mcpEdges = new Set(
          mcpResult.graph.edges.map(e => `${e.source}->${e.target}`),
        );
        const directEdges = new Set(
          directGraph.edges.map((e) => `${e.source}->${e.target}`),
        );
        expect(mcpEdges).toEqual(directEdges);
        expect(mcpResult.graph.hasCycle).toBe(directGraph.hasCycle);
      } finally {
        await spider.dispose();
      }
    });
  });

  describe("Performance and edge cases", () => {
    it("should handle empty file", async () => {
      const emptyFile = path.join(tempDir, "empty.ts");
      await fs.writeFile(emptyFile, "");

      const params: AnalyzeFileLogicParams = {
        filePath: emptyFile,
      };

      const result = await invokeAnalyze(params);

      expect(result).toBeDefined();
      expect(result.graph.nodes.length).toBe(0);
      expect(result.graph.edges.length).toBe(0);
    });

    it("should handle file with only comments", async () => {
      const commentsFile = path.join(tempDir, "comments.ts");
      await fs.writeFile(
        commentsFile,
        `// This is a comment
/* Multi-line
   comment */
`,
      );

      const params: AnalyzeFileLogicParams = {
        filePath: commentsFile,
      };

      const result = await invokeAnalyze(params);

      expect(result).toBeDefined();
      // Should have no symbols (only comments)
      expect(result.graph.nodes.length).toBe(0);
    });

    it("should complete analysis within reasonable time", async () => {
      const largeFile = path.join(tempDir, "large.ts");

      // Create a file with multiple functions
      let content = "";
      for (let i = 0; i < 50; i++) {
        content += `function func${i}() {\n  return ${i};\n}\n\n`;
      }
      await fs.writeFile(largeFile, content);

      const params: AnalyzeFileLogicParams = {
        filePath: largeFile,
      };

      const startTime = Date.now();
      const result = await invokeAnalyze(params);
      const duration = Date.now() - startTime;

      expect(result).toBeDefined();
      expect(result.graph.nodes.length).toBeGreaterThan(0);

      // Should complete in reasonable time (< 5 seconds)
      expect(duration).toBeLessThan(5000);
    });
  });
});
