import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Configurable captures shared between the mock Query and individual tests.
// The factory is hoisted by vitest but the method reads this variable lazily,
// so tests can reassign it in beforeEach / per-test without issues.
// ---------------------------------------------------------------------------
let mockCapturesResult: Array<{ name: string; node: object }> = [];
const mockTreeDelete = vi.hoisted(() => vi.fn());
/** A tree with no children: the extractor's depth pass reads it with a cursor. */
const mockTree = vi.hoisted(() => () => ({
  rootNode: { namedChildren: [] },
  delete: mockTreeDelete,
  walk: () => ({ gotoFirstChild: () => false, gotoNextSibling: () => false, gotoParent: () => false, delete: () => undefined }),
}));
/**
 * Gives the plain-object nodes of a test the identity and byte span of a real node (`id`, `startIndex`, `endIndex`),
 * derived from their row and column, since the enclosing-definition lookup reads spans, not parents.
 */
const withSpans = vi.hoisted(() => {
  const seen = new WeakSet<object>();
  let next = 0;
  const span = (node: any) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    node.id = ++next;
    node.startIndex = node.startPosition.row * 1000 + node.startPosition.column;
    node.endIndex = node.endPosition.row * 1000 + node.endPosition.column;
    span(node.parent);
  };
  return (captures: Array<{ name: string; node: object }>) => { captures.forEach(({ node }) => span(node)); return captures; };
});

// ---------------------------------------------------------------------------
// Mock web-tree-sitter
// Provides a MockQuery whose captures() reads mockCapturesResult at call time
// and a MockParser with a stable `language` object for downstream checks.
// ---------------------------------------------------------------------------
vi.mock("web-tree-sitter", () => {
  class MockQuery {
    captures(_rootNode: unknown) {
      return withSpans(mockCapturesResult);
    }
    delete = vi.fn();
  }

  class MockParser {
    static readonly init = vi.fn().mockResolvedValue(undefined);
    static readonly Language = {
      load: vi.fn().mockResolvedValue({}),
    };
    language: object = { __isMockLanguage: true };
    setLanguage = vi.fn();
    parse = vi.fn().mockImplementation(mockTree);
    getLanguage = vi.fn();
    reset = vi.fn();
    delete = vi.fn();
  }

  return {
    Parser: MockParser,
    Query: MockQuery,
    Language: MockParser.Language,
    default: MockParser,
  };
});

// ---------------------------------------------------------------------------
// Mock WasmParserFactory — replaces the singleton so no real WASM is loaded.
// The parser returned has a truthy `language` and a parse() stub.
// ---------------------------------------------------------------------------
vi.mock("@/analyzer/languages/WasmParserFactory", () => ({
  WasmParserFactory: {
    getInstance: vi.fn().mockReturnValue({
      init: vi.fn().mockResolvedValue(undefined),
      getParser: vi.fn().mockResolvedValue({
        language: { __isMockLanguage: true },
        parse: vi.fn().mockImplementation(mockTree),
        setLanguage: vi.fn(),
      }),
    }),
  },
}));

// ---------------------------------------------------------------------------
// Mock node:fs/promises
// GraphExtractor uses fs.readFile for both the source file (in extractFile)
// and the .scm query file (in loadQuerySource).
// ---------------------------------------------------------------------------
vi.mock("node:fs/promises", () => ({
  default: {
    readFile: vi.fn(),
    stat: vi.fn(),
  },
}));

// Imports AFTER vi.mock declarations so that mocked modules are in place.
import {
  GraphExtractor,
  fileExtToLang,
  type ExtractorConfig,
} from "@/analyzer/callgraph/GraphExtractor";
import fs from "node:fs/promises";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const EXTENSION_PATH = "/mock/extension";
const WORKSPACE_ROOT = "/mock/workspace";

const defaultConfig: ExtractorConfig = {
  extensionPath: EXTENSION_PATH,
  workspaceRoot: WORKSPACE_ROOT,
};

/**
 * Convenience helper: configure the fs.readFile mock so that:
 *  - *.scm paths return `querySrc`
 *  - any other path returns `sourceSrc`
 */
function setupFsMock(
  sourceSrc: string,
  querySrc = "(identifier) @def.function",
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.mocked(fs.readFile).mockImplementation((p: any) => {
    const filePath = String(p);
    if (filePath.endsWith(".scm")) {
      return Promise.resolve(querySrc) as unknown as ReturnType<typeof fs.readFile>;
    }
    return Promise.resolve(sourceSrc) as unknown as ReturnType<typeof fs.readFile>;
  });
}

// ---------------------------------------------------------------------------
// Tests: fileExtToLang utility
// ---------------------------------------------------------------------------

describe("fileExtToLang", () => {
  it("returns 'typescript' for .ts extension", () => {
    expect(fileExtToLang("src/app.ts")).toBe("typescript");
  });

  it("returns 'python' for .py extension", () => {
    expect(fileExtToLang("scripts/analyze.py")).toBe("python");
  });

  it("returns null for an unknown extension", () => {
    expect(fileExtToLang("README.unknown")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Tests: GraphExtractor
// ---------------------------------------------------------------------------

describe("GraphExtractor", () => {
  let extractor: GraphExtractor;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCapturesResult = [];
    extractor = new GraphExtractor(defaultConfig);
    setupFsMock("// default source", "(identifier) @def.function");
    vi.mocked(fs.stat).mockResolvedValue({ isFile: () => true, size: 10 } as Awaited<ReturnType<typeof fs.stat>>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // extractSource
  // -------------------------------------------------------------------------

  describe("extractSource", () => {
    it("returns 1 node with type 'function' when captures contain 1 @def.function capture", async () => {
      mockCapturesResult = [
        {
          name: "def.function",
          node: {
            text: "myFunction",
            startPosition: { row: 0, column: 9 },
            endPosition: { row: 0, column: 19 },
            parent: null,
            type: "identifier",
          },
        },
      ];

      const result = await extractor.extractSource(
        "/mock/workspace/src/utils.ts",
        "typescript",
        "function myFunction() {}",
      );

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0].name).toBe("myFunction");
      expect(result.nodes[0].type).toBe("function");
      expect(result.nodes[0].lang).toBe("typescript");
      expect(result.nodes[0].path).toBe("/mock/workspace/src/utils.ts");
      expect(result.edges).toHaveLength(0);
      expect(mockTreeDelete).toHaveBeenCalledOnce();
    });

    it("takes endLine from the declaration, not the name identifier", async () => {
      const declaration = {
        startPosition: { row: 2, column: 0 },
        endPosition: { row: 8, column: 1 },
        parent: null,
        type: "function_declaration",
        childForFieldName: () => null,
      };
      mockCapturesResult = [
        {
          name: "def.function",
          node: {
            text: "myFunction",
            startPosition: { row: 2, column: 9 },
            endPosition: { row: 2, column: 19 },
            parent: declaration,
            type: "identifier",
          },
        },
      ];

      const result = await extractor.extractSource(
        "/mock/workspace/src/utils.ts",
        "typescript",
        "function myFunction() {}",
      );

      expect(result.nodes[0].startLine).toBe(2);
      expect(result.nodes[0].endLine).toBe(8);
    });

    it("returns 1 node and 1 CALLS edge when captures include @def.class and @call", async () => {
      // The class node is reused as the `parent` of the call node so that
      // findEnclosingDefinitionId can walk up and find the enclosing definition.
      const classNode = {
        text: "MyClass",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 10, column: 1 },
        parent: null,
        type: "class_declaration",
      };

      mockCapturesResult = [
        {
          name: "def.class",
          node: classNode,
        },
        {
          name: "call",
          node: {
            text: "doSomething",
            startPosition: { row: 3, column: 4 },
            endPosition: { row: 3, column: 15 },
            type: "identifier",
            // Parent is the class body — its position matches the def.class capture
            // so findEnclosingDefinitionId resolves the edge source correctly.
            parent: classNode,
          },
        },
      ];

      const result = await extractor.extractSource(
        "/mock/workspace/src/MyClass.ts",
        "typescript",
        "class MyClass { doSomething() {} }",
      );

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0].name).toBe("MyClass");
      expect(result.nodes[0].type).toBe("class");

      expect(result.edges).toHaveLength(1);
      const edge = result.edges[0];
      expect(edge.typeRelation).toBe("CALLS");
      // doSomething is not in the node map → cross-file stub
      expect(edge.targetId).toBe("@@external:doSomething");
      // sourceId must reference the enclosing class definition
      expect(edge.sourceId).toContain("MyClass");
    });
  });

  // -------------------------------------------------------------------------
  // extractFile
  // -------------------------------------------------------------------------

  describe("extractFile", () => {
    it("reads the source file via fs.readFile and delegates to extractSource", async () => {
      const filePath = "/mock/workspace/src/hello.ts";
      const fileSource = "export function hello() {}";

      vi.mocked(fs.readFile).mockImplementation((p: unknown) => {
        const fp = typeof p === "string" ? p : (p as { toString(): string }).toString();
        if (fp.endsWith(".scm")) {
          // Return valid (non-empty) query so the extract pipeline runs
          return Promise.resolve("(identifier) @def.function") as unknown as ReturnType<
            typeof fs.readFile
          >;
        }
        if (fp === filePath) {
          return Promise.resolve(fileSource) as unknown as ReturnType<typeof fs.readFile>;
        }
        return Promise.resolve("") as unknown as ReturnType<typeof fs.readFile>;
      });

      mockCapturesResult = [
        {
          name: "def.function",
          node: {
            text: "hello",
            startPosition: { row: 0, column: 16 },
            endPosition: { row: 0, column: 21 },
            parent: null,
            type: "identifier",
          },
        },
      ];

      const result = await extractor.extractFile(filePath, "typescript");

      // fs.readFile must have been called with the source file path
      expect(vi.mocked(fs.readFile)).toHaveBeenCalledWith(filePath, "utf8");

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0].name).toBe("hello");
      expect(result.nodes[0].type).toBe("function");
      expect(result.edges).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // Member access false-positive filtering
  // -------------------------------------------------------------------------

  describe("member access cross-file filtering", () => {
    it("drops cross-file edges from member_expression calls (e.g. Object.keys())", async () => {
      // Simulate: inside function `processData`, a call to `obj.keys()`.
      // `keys` is NOT defined in this file → would be `@@external:keys`.
      // Because the capture comes from a member_expression, the edge must be dropped.
      const funcDeclNode = {
        text: "processData",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 10, column: 1 },
        parent: null,
        type: "function_declaration",
      };

      const memberExprNode = {
        text: "Object.keys",
        startPosition: { row: 2, column: 2 },
        endPosition: { row: 2, column: 13 },
        type: "member_expression",
        childForFieldName: () => null,
        parent: funcDeclNode,
      };

      mockCapturesResult = [
        {
          name: "def.function",
          node: funcDeclNode,
        },
        {
          name: "call",
          node: {
            text: "keys",
            startPosition: { row: 2, column: 9 },
            endPosition: { row: 2, column: 13 },
            type: "property_identifier",
            parent: memberExprNode,
          },
        },
      ];

      const result = await extractor.extractSource(
        "/mock/workspace/src/data.ts",
        "typescript",
        "function processData() { Object.keys(obj); }",
      );

      expect(result.nodes).toHaveLength(1);
      expect(result.nodes[0].name).toBe("processData");
      // No edges: member access `keys` must NOT create a cross-file stub
      expect(result.edges).toHaveLength(0);
    });

    it("keeps intra-file member access calls (e.g. this.bar())", async () => {
      // Simulate: class Foo defines bar() and baz(), baz calls this.bar().
      // Because bar IS in the same file, the edge should be created.
      const classNode = {
        text: "Foo",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 20, column: 1 },
        parent: null,
        type: "class_declaration",
        childForFieldName: () => null,
      };

      const barMethodNode = {
        text: "bar",
        startPosition: { row: 1, column: 2 },
        endPosition: { row: 1, column: 5 },
        parent: classNode,
        type: "property_identifier",
      };

      // baz is defined at row 5, nested inside the class
      const bazDeclNode = {
        text: "baz",
        startPosition: { row: 5, column: 2 },
        endPosition: { row: 5, column: 5 },
        parent: classNode,
        type: "property_identifier",
      };

      // `this.bar()` inside baz — parent is a member_expression inside the class
      const memberExprNode = {
        text: "this.bar",
        startPosition: { row: 6, column: 4 },
        endPosition: { row: 6, column: 12 },
        type: "member_expression",
        childForFieldName: () => null,
        parent: classNode, // nested inside class body
      };

      mockCapturesResult = [
        { name: "def.class", node: classNode },
        { name: "def.method", node: barMethodNode },
        { name: "def.method", node: bazDeclNode },
        {
          name: "call",
          node: {
            text: "bar",
            startPosition: { row: 6, column: 9 },
            endPosition: { row: 6, column: 12 },
            type: "property_identifier",
            parent: memberExprNode, // member_expression → would normally be filtered
          },
        },
      ];

      const result = await extractor.extractSource(
        "/mock/workspace/src/Foo.ts",
        "typescript",
        "class Foo { bar() {} baz() { this.bar(); } }",
      );

      expect(result.nodes).toHaveLength(3); // Foo, bar, baz
      // bar IS in the same file → intra-file edge should be kept
      const callEdges = result.edges.filter((e) => e.typeRelation === "CALLS");
      expect(callEdges).toHaveLength(1);
      expect(callEdges[0].targetId).toContain("bar");
      expect(callEdges[0].targetId).not.toContain("@@external");
    });

    it("keeps direct function calls as cross-file edges (e.g. foo())", async () => {
      // Direct call `doSomething()` — NOT a member expression.
      // The @@external: stub should be created as before.
      const funcDeclNode = {
        text: "main",
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 10, column: 1 },
        parent: null,
        type: "function_declaration",
      };

      mockCapturesResult = [
        { name: "def.function", node: funcDeclNode },
        {
          name: "call",
          node: {
            text: "doSomething",
            startPosition: { row: 3, column: 4 },
            endPosition: { row: 3, column: 15 },
            type: "identifier",
            // Parent is call_expression, NOT member_expression
            parent: {
              text: "doSomething()",
              startPosition: { row: 3, column: 4 },
              endPosition: { row: 3, column: 17 },
              type: "call_expression",
              parent: funcDeclNode,
            },
          },
        },
      ];

      const result = await extractor.extractSource(
        "/mock/workspace/src/main.ts",
        "typescript",
        "function main() { doSomething(); }",
      );

      expect(result.nodes).toHaveLength(1);
      expect(result.edges).toHaveLength(1);
      expect(result.edges[0].targetId).toBe("@@external:doSomething");
    });
  });
});
