/**
 * Tests for MCP Worker Helper Functions
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
// Reads go through the real fs, except the one a test makes return more text than its file holds.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, default: actual, readFile: vi.fn(actual.readFile) };
});

import { estimateTokens } from "../../../src/shared/toon";
import {
  buildEdgeCounts,
  buildEdgeInfo,
  buildNodeInfo,
  convertSpiderToLspFormat,
  readBounded,
  findCircularDependencies,
  pageOwners,
  fitToTokenBudget,
  getRelativePath,
  mapKindToLspNumber,
  nextWorkspaceConfig,
  updateNodeCounts,
  validateAnalysisInput,
  validateScopePath,
} from "../../../src/mcp/shared/helpers";
import type { EdgeInfo, NodeInfo } from "../../../src/mcp/types";
import { normalizePath } from "../../../src/shared/path";
import { PathResolver } from "../../../src/analyzer/utils/PathResolver";

describe("MCP Worker Helpers", () => {
  describe("getRelativePath", () => {
    it("should return relative path from workspace root", () => {
      const absolutePath = "/Users/test/project/src/file.ts";
      const workspaceRoot = "/Users/test/project";
      expect(getRelativePath(absolutePath, workspaceRoot)).toBe("src/file.ts");
    });

    it("should normalize backslashes to forward slashes (cross-platform)", () => {
      // Test the normalization logic with a realistic relative path
        const absolutePath = "/Users/test/project/src\\subdir\\file.ts"; //NOSONAR
      const workspaceRoot = "/Users/test/project";
      const result = getRelativePath(absolutePath, workspaceRoot);
      // The path.relative will compute the relative path, and we normalize backslashes
      expect(result).not.toContain("\\");
      expect(result).toContain("/");
    });

    it("should redact paths outside workspace", () => {
      const absolutePath = "/Users/other/file.ts";
      const workspaceRoot = "/Users/test/project";
      expect(getRelativePath(absolutePath, workspaceRoot)).toBe("[external:file.ts]");
    });

    it("should redact an unrelated absolute path", () => {
      const absolutePath = "/absolute/path/file.ts";
      const workspaceRoot = "/Users/test/project";
      const result = getRelativePath(absolutePath, workspaceRoot);
      expect(result).toBe("[external:file.ts]");
    });
  });

  describe("buildEdgeCounts", () => {
    it("should count dependencies and dependents correctly", () => {
      const edges = [
        { source: "A", target: "B" },
        { source: "A", target: "C" },
        { source: "B", target: "C" },
      ];

      const { dependencyCount, dependentCount } = buildEdgeCounts(edges);

      expect(dependencyCount.get("A")).toBe(2); // A depends on B, C
      expect(dependencyCount.get("B")).toBe(1); // B depends on C
      expect(dependentCount.get("B")).toBe(1); // B is depended on by A
      expect(dependentCount.get("C")).toBe(2); // C is depended on by A, B
    });

    it("should handle empty edges", () => {
      const { dependencyCount, dependentCount } = buildEdgeCounts([]);
      expect(dependencyCount.size).toBe(0);
      expect(dependentCount.size).toBe(0);
    });

    it("should handle self-references", () => {
      const edges = [{ source: "A", target: "A" }];
      const { dependencyCount, dependentCount } = buildEdgeCounts(edges);
      expect(dependencyCount.get("A")).toBe(1);
      expect(dependentCount.get("A")).toBe(1);
    });
  });

  describe("buildNodeInfo", () => {
    it("should build node info with correct counts and relative paths", () => {
      const nodePaths = ["/proj/src/a.ts", "/proj/src/b.ts"];
      const dependencyCount = new Map([
        ["/proj/src/a.ts", 2],
        ["/proj/src/b.ts", 0],
      ]);
      const dependentCount = new Map([
        ["/proj/src/a.ts", 0],
        ["/proj/src/b.ts", 1],
      ]);

      const nodes = buildNodeInfo(nodePaths, dependencyCount, dependentCount, "/proj");

      expect(nodes).toHaveLength(2);
      expect(nodes[0]).toEqual({
        path: "/proj/src/a.ts",
        relativePath: "src/a.ts",
        extension: "ts",
        dependencyCount: 2,
        dependentCount: 0,
      });
      expect(nodes[1]).toEqual({
        path: "/proj/src/b.ts",
        relativePath: "src/b.ts",
        extension: "ts",
        dependencyCount: 0,
        dependentCount: 1,
      });
    });

    it("should handle missing counts gracefully", () => {
      const nodePaths = ["/proj/file.ts"];
      const nodes = buildNodeInfo(nodePaths, new Map(), new Map(), "/proj");
      expect(nodes[0].dependencyCount).toBe(0);
      expect(nodes[0].dependentCount).toBe(0);
    });

    it("should attach communityKey only when the node has one", () => {
      const named = normalizePath("/proj/src/a.ts");
      const isolated = normalizePath("/proj/b.ts");
      const metadata = {
        [named]: { hubScore: 0, communityId: 1, communityKey: "src" },
        [isolated]: { hubScore: 0, communityId: 0, communityKey: "" },
      };

      const nodes = buildNodeInfo([named, isolated], new Map(), new Map(), "/proj", metadata);

      expect(nodes[0].communityKey).toBe("src");
      expect(nodes[1]).not.toHaveProperty("communityKey");
    });

    it("should not include hubScore/communityId when metadata is undefined", () => {
      const nodePaths = [normalizePath("/proj/src/a.ts")];
      const nodes = buildNodeInfo(nodePaths, new Map(), new Map(), "/proj", undefined);
      expect(nodes[0]).not.toHaveProperty("hubScore");
      expect(nodes[0]).not.toHaveProperty("communityId");
    });

    it("should attach hubScore and communityId from metadata when present", () => {
      const nodePathA = normalizePath("/proj/src/a.ts");
      const nodePathB = normalizePath("/proj/src/b.ts");
      const nodePaths = [nodePathA, nodePathB];
      const metadata = {
        [nodePathA]: { hubScore: 0.9, communityId: 1 },
        [nodePathB]: { hubScore: 0.3, communityId: 2 },
      };

      const nodes = buildNodeInfo(nodePaths, new Map(), new Map(), "/proj", metadata);

      expect(nodes[0].hubScore).toBe(0.9);
      expect(nodes[0].communityId).toBe(1);
      expect(nodes[1].hubScore).toBe(0.3);
      expect(nodes[1].communityId).toBe(2);
    });

    it("should omit hubScore/communityId for nodes missing from metadata", () => {
      const nodePathA = normalizePath("/proj/src/a.ts");
      const nodePathB = normalizePath("/proj/src/b.ts");
      const nodePaths = [nodePathA, nodePathB];
      // Only nodePathA has metadata
      const metadata = {
        [nodePathA]: { hubScore: 0.5, communityId: 0 },
      };

      const nodes = buildNodeInfo(nodePaths, new Map(), new Map(), "/proj", metadata);

      expect(nodes[0].hubScore).toBe(0.5);
      expect(nodes[0].communityId).toBe(0);
      expect(nodes[1]).not.toHaveProperty("hubScore");
      expect(nodes[1]).not.toHaveProperty("communityId");
    });

    it("should lookup metadata using normalized nodePaths keys (Règle 03)", () => {
      // Simulate un chemin brut (backslash Windows-like) vs clé normalisée
      const rawPath = "/proj/src/a.ts";
      const normalizedKey = normalizePath(rawPath);
      const nodePaths = [normalizedKey];
      const metadata = {
        [normalizedKey]: { hubScore: 0.75, communityId: 3 },
      };

      const nodes = buildNodeInfo(nodePaths, new Map(), new Map(), "/proj", metadata);

      expect(nodes[0].hubScore).toBe(0.75);
      expect(nodes[0].communityId).toBe(3);
    });
  });

  describe("buildEdgeInfo", () => {
    it("should build edge info with relative paths", () => {
      const edges = [
        { source: "/proj/src/a.ts", target: "/proj/src/b.ts" },
        { source: "/proj/lib/x.ts", target: "/proj/lib/y.ts" },
      ];

      const edgeInfo = buildEdgeInfo(edges, "/proj");

      expect(edgeInfo).toHaveLength(2);
      expect(edgeInfo[0]).toEqual({
        source: "/proj/src/a.ts",
        target: "/proj/src/b.ts",
        sourceRelative: "src/a.ts",
        targetRelative: "src/b.ts",
      });
      expect(edgeInfo[1]).toEqual({
        source: "/proj/lib/x.ts",
        target: "/proj/lib/y.ts",
        sourceRelative: "lib/x.ts",
        targetRelative: "lib/y.ts",
      });
    });

    it("should handle empty edges", () => {
      const edgeInfo = buildEdgeInfo([], "/proj");
      expect(edgeInfo).toHaveLength(0);
    });
  });

  describe("updateNodeCounts", () => {
    it("should update node counts based on edges", () => {
      const nodes: NodeInfo[] = [
        {
          path: "A",
          relativePath: "A",
          extension: "ts",
          dependencyCount: 0,
          dependentCount: 0,
        },
        {
          path: "B",
          relativePath: "B",
          extension: "ts",
          dependencyCount: 0,
          dependentCount: 0,
        },
      ];

      const edges: EdgeInfo[] = [
        { source: "A", target: "B", sourceRelative: "A", targetRelative: "B" },
      ];

      updateNodeCounts(nodes, edges);

      expect(nodes[0].dependencyCount).toBe(1); // A depends on B
      expect(nodes[0].dependentCount).toBe(0);
      expect(nodes[1].dependencyCount).toBe(0);
      expect(nodes[1].dependentCount).toBe(1); // B is depended on by A
    });
  });

  describe("pageOwners", () => {
    it("gives each edge the page of its later listed end", () => {
      expect(pageOwners(["A", "B", "C"], [["A", "B"], ["C", "A"], ["B", "external"]])).toEqual([1, 2, 1]);
    });

    it("gives each cycle the page of its last listed member", () => {
      expect(pageOwners(["A", "B", "C", "D"], [["B", "D", "A"], ["A", "C"], []])).toEqual([3, 2, 0]);
    });

    it("puts a group with no listed member on the first page", () => {
      expect(pageOwners(["A"], [["X", "Y"]])).toEqual([0]);
    });

    it("matches Windows-style raw paths to normalized node paths", () => {
      expect(pageOwners(["c:/repo/a.ts", "c:/repo/b.ts"], [[String.raw`C:\repo\b.ts`, String.raw`C:\repo\a.ts`]])).toEqual([1]);
    });
  });

  describe("findCircularDependencies (listed cycles)", () => {
    it("ignores Rust mod containment edges but keeps usage cycles (#595)", () => {
      const edges = [
        { source: "C:/w/src/lib.rs", target: "C:/w/src/a.rs", relationType: "containment" },
        { source: "C:/w/src/a.rs", target: "C:/w/src/lib.rs" },
        { source: "C:/w/src/lib.rs", target: "C:/w/src/b.rs", relationType: "containment" },
        { source: "C:/w/src/b.rs", target: "C:/w/src/lib.rs" },
      ];
      expect(findCircularDependencies(edges).cycles).toEqual([]);
      edges.push({ source: "C:/w/src/a.rs", target: "C:/w/src/b.rs" }, { source: "C:/w/src/b.rs", target: "C:/w/src/a.rs" });
      expect(findCircularDependencies(edges).cycles).toEqual([["C:/w/src/a.rs", "C:/w/src/b.rs", "C:/w/src/a.rs"]]);
    });

    it("should detect simple cycle", () => {
      const edges = [
        { source: "A", target: "B" },
        { source: "B", target: "C" },
        { source: "C", target: "A" }, // Cycle: A -> B -> C -> A
      ];

      const cycles = findCircularDependencies(edges).cycles;

      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toEqual(["A", "B", "C", "A"]);
    });

    it("should detect self-loop", () => {
      const edges = [{ source: "A", target: "A" }];
      const cycles = findCircularDependencies(edges).cycles;

      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toEqual(["A", "A"]);
    });

    it("should detect multiple cycles", () => {
      const edges = [
        { source: "A", target: "B" },
        { source: "B", target: "A" }, // Cycle 1: A -> B -> A
        { source: "C", target: "D" },
        { source: "D", target: "C" }, // Cycle 2: C -> D -> C
      ];

      const cycles = findCircularDependencies(edges).cycles;

      expect(cycles.length).toBeGreaterThanOrEqual(2);
    });

    it("should return empty array for acyclic graph", () => {
      const edges = [
        { source: "A", target: "B" },
        { source: "B", target: "C" },
      ];

      const cycles = findCircularDependencies(edges).cycles;
      expect(cycles).toHaveLength(0);
    });

    it("should handle empty graph", () => {
      const cycles = findCircularDependencies([]).cycles;
      expect(cycles).toHaveLength(0);
    });

    it("should handle a deeply nested acyclic graph without overflowing the stack", () => {
      const edges = Array.from({ length: 10_000 }, (_, index) => ({
        source: `node-${index}`,
        target: `node-${index + 1}`,
      }));

      expect(findCircularDependencies(edges).cycles).toEqual([]);
    });
  });

  describe("validateAnalysisInput", () => {
    let tempFile: string;

    beforeEach(async () => {
      const tmpDir = os.tmpdir();
      tempFile = path.join(tmpDir, `test-${Date.now()}.ts`);
      await fs.writeFile(tempFile, "const x = 1;");
    });

    afterEach(async () => {
      try {
        await fs.unlink(tempFile);
      } catch {
        // Ignore
      }
    });

    it("should validate supported TypeScript file", async () => {
      const result = await validateAnalysisInput(tempFile);
      expect(result.ext).toBe(".ts");
      expect(result.language).toBe("typescript");
    });

    it("should throw for relative path", async () => {
      await expect(validateAnalysisInput("relative/path.ts")).rejects.toThrow(
        "filePath must be resolved against the workspace first",
      );
    });

    it("should throw for non-existent file", async () => {
      await expect(
        validateAnalysisInput("/nonexistent/file.ts"),
      ).rejects.toThrow("File not found: /nonexistent/file.ts.");
    });

    it("should throw for unsupported extension", async () => {
      const unsupportedFile = path.join(os.tmpdir(), `test-${Date.now()}.txt`);
      await fs.writeFile(unsupportedFile, "test");

      await expect(validateAnalysisInput(unsupportedFile)).rejects.toThrow(
        "Unsupported file type '.txt'",
      );

      await fs.unlink(unsupportedFile);
    });
  });

  describe("mapKindToLspNumber", () => {
    it("should map functions to 12 and methods to 6", () => {
      expect(mapKindToLspNumber("function")).toBe(12);
      expect(mapKindToLspNumber("FUNCTION")).toBe(12); // Case insensitive
      expect(mapKindToLspNumber("method")).toBe(6);
    });

    it("should map the AST kind names emitted by Spider", () => {
      expect(mapKindToLspNumber("FunctionDeclaration")).toBe(12);
      expect(mapKindToLspNumber("AsyncFunction")).toBe(12);
      expect(mapKindToLspNumber("ArrowFunction")).toBe(12);
      expect(mapKindToLspNumber("MethodDeclaration")).toBe(6);
      expect(mapKindToLspNumber("StaticMethodDeclaration")).toBe(6);
      expect(mapKindToLspNumber("GetAccessor")).toBe(6);
      expect(mapKindToLspNumber("SetAccessor")).toBe(6);
      expect(mapKindToLspNumber("Constructor")).toBe(9);
      expect(mapKindToLspNumber("ClassDeclaration")).toBe(5);
      expect(mapKindToLspNumber("StructDeclaration")).toBe(5);
      expect(mapKindToLspNumber("InterfaceDeclaration")).toBe(11);
      expect(mapKindToLspNumber("TypeAliasDeclaration")).toBe(11);
      expect(mapKindToLspNumber("EnumDeclaration")).toBe(10);
      expect(mapKindToLspNumber("PropertyDeclaration")).toBe(7);
      expect(mapKindToLspNumber("StaticPropertyDeclaration")).toBe(7);
      expect(mapKindToLspNumber("VariableDeclaration")).toBe(13);
    });

    it("should map class to 5", () => {
      expect(mapKindToLspNumber("class")).toBe(5);
      expect(mapKindToLspNumber("CLASS")).toBe(5);
    });

    it("should map variables to 13 and properties to 7", () => {
      expect(mapKindToLspNumber("variable")).toBe(13);
      expect(mapKindToLspNumber("property")).toBe(7);
    });

    it("should map interface to 11", () => {
      expect(mapKindToLspNumber("interface")).toBe(11);
    });

    it("should default unknown kinds to 13 (variable)", () => {
      expect(mapKindToLspNumber("unknown")).toBe(13);
      expect(mapKindToLspNumber("")).toBe(13);
    });
  });

  describe("convertSpiderToLspFormat", () => {
    it("should convert Spider symbols to LSP format", () => {
      const symbolGraphData = {
        symbols: [
          { name: "myFunction", kind: "function", line: 10, parentSymbolId: undefined },
          { name: "MyClass", kind: "class", line: 20, parentSymbolId: undefined },
        ],
        dependencies: [
          { sourceSymbolId: "myFunction", targetSymbolId: "MyClass" },
        ],
      };

      const result = convertSpiderToLspFormat(symbolGraphData, "/test/file.ts");
      const normalizedFilePath = normalizePath("/test/file.ts");

      expect(result.symbols).toHaveLength(2);
      expect(result.symbols[0]).toEqual({
        name: "myFunction",
        kind: 12, // Function
        range: { start: 10, end: 10 },
        containerName: undefined,
        uri: normalizedFilePath,
      });

      expect(result.callHierarchyItems.size).toBe(2);
      expect(result.outgoingCalls.get(`${normalizedFilePath}:myFunction`)).toHaveLength(1);
    });

    it("should use end lines, call-site lines and the target symbol range", () => {
      const symbolGraphData = {
        symbols: [
          { name: "caller", kind: "FunctionDeclaration", line: 3, endLine: 9 },
          { name: "callee", kind: "FunctionDeclaration", line: 11, endLine: 14 },
        ],
        dependencies: [
          { sourceSymbolId: "/test/file.ts:caller", targetSymbolId: "/test/file.ts:callee", line: 7 },
        ],
      };

      const result = convertSpiderToLspFormat(symbolGraphData, "/test/file.ts");
      const normalizedFilePath = normalizePath("/test/file.ts");

      expect(result.symbols[0].range).toEqual({ start: 3, end: 9 });
      const calls = result.outgoingCalls.get(`${normalizedFilePath}:caller`);
      expect(calls?.[0].fromRanges).toEqual([{ start: 7, end: 7 }]);
      expect(calls?.[0].to.kind).toBe(12);
      expect(calls?.[0].to.range).toEqual({ start: 11, end: 14 });
    });

    it("should fall back to line 0 and the Function kind when call data is missing", () => {
      const symbolGraphData = {
        symbols: [{ name: "caller", kind: "FunctionDeclaration", line: 3 }],
        dependencies: [
          { sourceSymbolId: "/test/file.ts:caller", targetSymbolId: "/other.ts:external" },
        ],
      };

      const result = convertSpiderToLspFormat(symbolGraphData, "/test/file.ts");
      const normalizedFilePath = normalizePath("/test/file.ts");

      expect(result.symbols[0].range).toEqual({ start: 3, end: 3 });
      const calls = result.outgoingCalls.get(`${normalizedFilePath}:caller`);
      expect(calls?.[0].fromRanges).toEqual([{ start: 0, end: 0 }]);
      expect(calls?.[0].to.kind).toBe(12);
      expect(calls?.[0].to.range).toEqual({ start: 0, end: 0 });
    });

    it("should handle symbol IDs with colon separator", () => {
      const symbolGraphData = {
        symbols: [{ name: "caller", kind: "function", line: 5, parentSymbolId: undefined }],
        dependencies: [
          { sourceSymbolId: "caller", targetSymbolId: "/path/to/file.ts:callee" },
        ],
      };

      const result = convertSpiderToLspFormat(symbolGraphData, "/test/file.ts");
      const normalizedFilePath = normalizePath("/test/file.ts");

      const calls = result.outgoingCalls.get(`${normalizedFilePath}:caller`);
      expect(calls).toBeDefined();
      expect(calls?.[0].to.name).toBe("callee"); // Should extract only the symbol name
    });

    it("should handle empty symbol graph", () => {
      const symbolGraphData = { symbols: [], dependencies: [] };
      const result = convertSpiderToLspFormat(symbolGraphData, "/test/file.ts");

      expect(result.symbols).toHaveLength(0);
      expect(result.callHierarchyItems.size).toBe(0);
      expect(result.outgoingCalls.size).toBe(0);
    });

    it("should not double-qualify class member names via containerName", () => {
      // Spider provides fully-qualified names like "MyClass.calculate"
      // containerName must be undefined so generateSymbolId doesn't produce
      // "path:MyClass.calculate.MyClass.calculate"
      const symbolGraphData = {
        symbols: [
          { name: "MyClass", kind: "class", line: 1, parentSymbolId: undefined },
          { name: "MyClass.calculate", kind: "method", line: 5, parentSymbolId: "/test/file.ts:MyClass" },
          { name: "MyClass.helper", kind: "method", line: 10, parentSymbolId: "/test/file.ts:MyClass" },
        ],
        dependencies: [
          { sourceSymbolId: "/test/file.ts:MyClass.calculate", targetSymbolId: "/test/file.ts:MyClass.helper" },
        ],
      };

      const result = convertSpiderToLspFormat(symbolGraphData, "/test/file.ts");
      const normalizedFilePath = normalizePath("/test/file.ts");

      // All symbols must have containerName=undefined
      for (const sym of result.symbols) {
        expect(sym.containerName).toBeUndefined();
      }

      // Outgoing calls key must use the simple name format: "path:MyClass.calculate"
      const callsKey = `${normalizedFilePath}:MyClass.calculate`;
      const calls = result.outgoingCalls.get(callsKey);
      expect(calls).toBeDefined();
      expect(calls).toHaveLength(1);
      expect(calls?.[0].to.name).toBe("MyClass.helper");
    });
  });

  describe("validateScopePath", () => {
    const root = "/workspace/project";

    it("should pass when scopePath equals rootDir", () => {
      expect(() => validateScopePath(root, root)).not.toThrow();
    });

    it("should pass when scopePath is a subdirectory of rootDir", () => {
      expect(() => validateScopePath(`${root}/src`, root)).not.toThrow();
      expect(() => validateScopePath(`${root}/src/utils`, root)).not.toThrow();
    });

    it("should throw when scopePath contains null bytes", () => {
      expect(() => validateScopePath(`${root}/\0evil`, root)).toThrow(
        "scopePath contains a null byte.",
      );
    });

    it("should throw when scopePath is not absolute", () => {
      expect(() => validateScopePath("relative/path", root)).toThrow(
        "scopePath must be resolved against the workspace first",
      );
    });

    it("should throw when scopePath is outside rootDir (traversal attempt)", () => {
      expect(() => validateScopePath("/workspace/other", root)).toThrow(
        "scopePath must stay inside the workspace.",
      );
    });

    it("should throw for path traversal via .. segments", () => {
      expect(() => validateScopePath(`${root}/../outside`, root)).toThrow(
        "scopePath must stay inside the workspace.",
      );
    });

    it("should reject paths that share a prefix but are not subdirectories", () => {
      // /workspace/project-evil should NOT be accepted as subdirectory of /workspace/project
      expect(() => validateScopePath(`${root}-evil`, root)).toThrow(
        "scopePath must stay inside the workspace.",
      );
    });
  });

  describe("fitToTokenBudget", () => {
    const build = (keptCount: number) => ({ items: Array.from({ length: keptCount }, (_, i) => `item-${i}`) });

    it("keeps every item when the full result fits", () => {
      const { result, keptCount } = fitToTokenBudget(5, 500, build);

      expect(keptCount).toBe(5);
      expect(result.items).toHaveLength(5);
    });

    it("keeps the largest prefix that fits the budget", () => {
      const { result, keptCount } = fitToTokenBudget(1_000, 500, build);

      expect(keptCount).toBeGreaterThan(0);
      expect(keptCount).toBeLessThan(1_000);
      expect(estimateTokens(JSON.stringify(result))).toBeLessThanOrEqual(500);
      expect(estimateTokens(JSON.stringify(build(keptCount + 1)))).toBeGreaterThan(500);
    });

    it("throws when not even one item fits, so a caller never loops on the same offset", () => {
      expect(() => fitToTokenBudget(3, 1, build)).toThrow(RangeError);
    });

    it("returns an empty result as is when there is nothing to cut", () => {
      expect(fitToTokenBudget(0, 1, build).keptCount).toBe(0);
    });
  });

  describe("nextWorkspaceConfig (#240)", () => {
    const current = {
      workspaceRoot: "/work/a",
      tsConfigPath: "/work/a/tsconfig.json",
      excludeNodeModules: false,
      maxDepth: 7,
      extensionPath: "/ext",
    };

    it("drops the previous workspace's tsconfig when the root changes", () => {
      const next = nextWorkspaceConfig(current, { workspaceRoot: "/work/b" });

      expect(next.workspaceRoot).toBe("/work/b");
      expect(next.tsConfigPath).toBeUndefined();
    });

    it("uses the tsconfig passed with the new root", () => {
      const next = nextWorkspaceConfig(current, { workspaceRoot: "/work/b", tsConfigPath: "/work/b/tsconfig.app.json" });

      expect(next.tsConfigPath).toBe("/work/b/tsconfig.app.json");
    });

    it("keeps the tsconfig when the same root is selected again", () => {
      expect(nextWorkspaceConfig(current, { workspaceRoot: "/work/a/" }).tsConfigPath).toBe("/work/a/tsconfig.json");
    });

    it("treats Windows separators and drive-letter case as the same root", () => {
      const windows = { ...current, workspaceRoot: String.raw`C:\work\a`, tsConfigPath: String.raw`C:\work\a\tsconfig.json` };

      expect(nextWorkspaceConfig(windows, { workspaceRoot: "c:/work/a" }).tsConfigPath).toBe(windows.tsConfigPath);
      expect(nextWorkspaceConfig(windows, { workspaceRoot: String.raw`C:\work\b` }).tsConfigPath).toBeUndefined();
    });

    it("carries session preferences over and keeps unrelated fields", () => {
      const next = nextWorkspaceConfig(current, { workspaceRoot: "/work/b" });

      expect(next).toMatchObject({ excludeNodeModules: false, maxDepth: 7, extensionPath: "/ext" });
      expect(nextWorkspaceConfig(current, { workspaceRoot: "/work/b", excludeNodeModules: true, maxDepth: 3 }))
        .toMatchObject({ excludeNodeModules: true, maxDepth: 3 });
    });

    it("lets workspace B resolve aliases with its own tsconfig after A", async () => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "graph-it-roots-")));
      try {
        for (const name of ["a", "b"]) {
          await fs.mkdir(path.join(root, name, "lib"), { recursive: true });
          await fs.mkdir(path.join(root, name, "src"), { recursive: true });
          await fs.writeFile(path.join(root, name, "lib/x.ts"), "export const x = 1;\n");
          await fs.writeFile(path.join(root, name, "src/app.ts"), 'import { x } from "@local/x";\n');
          await fs.writeFile(
            path.join(root, name, "tsconfig.json"),
            JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@local/*": ["lib/*"] } } }),
          );
        }
        const a = { ...current, workspaceRoot: path.join(root, "a"), tsConfigPath: path.join(root, "a/tsconfig.json") };
        const b = nextWorkspaceConfig(a, { workspaceRoot: path.join(root, "b") });

        const resolver = new PathResolver(b.tsConfigPath, b.excludeNodeModules, b.workspaceRoot);
        const resolved = await resolver.resolve(path.join(root, "b/src/app.ts"), "@local/x");

        expect(normalizePath(resolved ?? "")).toBe(normalizePath(path.join(root, "b/lib/x.ts")));
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe("readBounded", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "read-bounded-"));
  });

  it("returns the text of a regular file under the limit", async () => {
    const file = path.join(dir, "a.ts");
    await fs.writeFile(file, "line1\nline2");
    expect(await readBounded(file, "a.ts")).toBe("line1\nline2");
  });

  it("refuses a file over 5 MiB before reading it, naming it relative", async () => {
    const file = path.join(dir, "big.ts");
    const handle = await fs.open(file, "w");
    await handle.truncate(5 * 1024 * 1024 + 1);
    await handle.close();
    await expect(readBounded(file, "src/big.ts")).rejects.toThrow(
      "Codemap of src/big.ts could not be read: too large (5242881 > 5242880 bytes)",
    );
  });

  it("refuses read text longer than the limit when the file grew after its stat, naming it relative", async () => {
    const file = path.join(dir, "grew.ts");
    await fs.writeFile(file, "small");
    vi.mocked(fs.readFile).mockResolvedValueOnce("x".repeat(5 * 1024 * 1024 + 1));
    await expect(readBounded(file, "src/gr\u0007ew.ts")).rejects.toThrow(
      String.raw`Codemap of src/gr\u{7}ew.ts could not be read: too large (over 5242880 bytes)`,
    );
  });

  it("returns read text of exactly the limit", async () => {
    const file = path.join(dir, "edge.ts");
    await fs.writeFile(file, "small");
    vi.mocked(fs.readFile).mockResolvedValueOnce("x".repeat(5 * 1024 * 1024));
    expect(await readBounded(file, "edge.ts")).toHaveLength(5 * 1024 * 1024);
  });

  it("refuses a path that is not a regular file", async () => {
    await expect(readBounded(dir, "src")).rejects.toThrow("Codemap of src could not be read: not a regular file");
  });
});
