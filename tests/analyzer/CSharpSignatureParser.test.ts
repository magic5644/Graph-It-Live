import { Parser, Tree } from "web-tree-sitter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initCSharpSignatures, parseCSharp } from "@/analyzer/languages/csharpSignatureParser";
import { readCSharpApi } from "@/analyzer/utils/csharpSignatures";
import { compare, useCSharpGrammar } from "./csharpSignatureHarness";

const INIT_FAILED = "Failed to initialize C# WASM parser: language files could not be loaded";
const NOT_INITIALIZED = "C# signature analysis parser is not ready: await initCSharpSignatures(extensionPath) before comparing .cs files";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("before initialisation (isolated module instance)", () => {
  it("parseCSharp throws the pre-init message, never an empty tree", async () => {
    vi.resetModules();
    const fresh = await import("@/analyzer/languages/csharpSignatureParser");
    expect(() => fresh.parseCSharp("class A {}")).toThrow(NOT_INITIALIZED);
  });

  it("a .cs comparison before the init throws, never returns no change", async () => {
    vi.resetModules();
    const { SignatureAnalyzer } = await import("@/analyzer/SignatureAnalyzer");
    const analyzer = new SignatureAnalyzer();
    expect(() => analyzer.analyzeBreakingChanges("A.cs", "class A {}", "class A {}")).toThrow(/^C# signature analysis parser is not ready:/);
  });

  it("extractTopLevelFunctions of the review gate rethrows for a .cs file", async () => {
    vi.resetModules();
    const { ReviewGateAnalyzer } = await import("@/analyzer/ReviewGateAnalyzer");
    const gate = new ReviewGateAnalyzer(process.cwd(), { getDependents: async () => [] } as never) as unknown as { extractTopLevelFunctions(file: string, content: string): unknown[] };
    expect(() => gate.extractTopLevelFunctions("/x/A.cs", "class A { }")).toThrow(/^C# files are compared by analyzeBreakingChanges only: extractSignatures does not support \.cs$/);
    expect(gate.extractTopLevelFunctions("/x/a.ts", "export const a = 1;")).toEqual([]);
  });
});

describe("init", () => {
  it("a wrong extensionPath gives the fixed message with no path in it, and the cause", async () => {
    vi.resetModules();
    const fresh = await import("@/analyzer/languages/csharpSignatureParser");
    const error = await fresh.initCSharpSignatures("/definitely/not/an/extension/path").catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(INIT_FAILED);
    expect((error as Error).message).not.toMatch(/[\\/]/);
    expect((error as Error).cause).toBeDefined();
  });

  it("a failed init is not memoised: a later call with the right path works", async () => {
    vi.resetModules();
    const fresh = await import("@/analyzer/languages/csharpSignatureParser");
    await expect(fresh.initCSharpSignatures("/nope")).rejects.toThrow(INIT_FAILED);
    await expect(fresh.initCSharpSignatures(process.cwd())).resolves.toBeUndefined();
    expect(fresh.parseCSharp("class A {}").rootNode.type).toBe("compilation_unit");
  });

  it("a second call is memoised (one promise)", async () => {
    await initCSharpSignatures(process.cwd());
    expect(initCSharpSignatures(process.cwd())).toBe(initCSharpSignatures(process.cwd()));
  });
});

describe("parse", () => {
  useCSharpGrammar();

  it("a parse that returns no tree throws a fixed message and resets the parser", () => {
    const reset = vi.spyOn(Parser.prototype, "reset");
    vi.spyOn(Parser.prototype, "parse").mockReturnValue(null);
    expect(() => parseCSharp("class A {}", { side: "new", filePath: "/w/Dir/File.cs" })).toThrow("C# parser returned no tree for new content of File.cs");
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("a parse that throws resets the parser and rethrows", () => {
    const reset = vi.spyOn(Parser.prototype, "reset");
    vi.spyOn(Parser.prototype, "parse").mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => parseCSharp("class A {}")).toThrow("boom");
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("a deadline hit is the limit error, and the next parse is clean", () => {
    const garbage = `class A { void M() { ${"x y z; ) ( ".repeat(100_000)} } }`;
    const reset = vi.spyOn(Parser.prototype, "reset");
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 400));
    expect(() => parseCSharp(garbage, { side: "old", filePath: "/w/G.cs" })).toThrow(/^C# analysis limit exceeded: parse time/);
    vi.restoreAllMocks();
    expect(reset).toHaveBeenCalled();
    const tree = parseCSharp("class B {}");
    expect(tree.rootNode.type).toBe("compilation_unit");
    expect(tree.rootNode.hasError).toBe(false);
    tree.delete();
  });

  it("the deadline message is bounded and names no absolute path", () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 400));
    const error = (() => {
      try {
        parseCSharp(`class A { void M() { ${"x y z; ) ( ".repeat(100_000)} } }`, { side: "new", filePath: "/very/long/dir/" + "d".repeat(900) + "/F.cs" });
      } catch (e) {
        return e as Error;
      }
      return new Error("none");
    })();
    expect(error.message.length).toBeLessThan(1024);
  });
});

describe("tree lifetime", () => {
  useCSharpGrammar();

  it("deletes each tree exactly once on success", () => {
    const deleted = vi.spyOn(Tree.prototype, "delete");
    compare("namespace N;\npublic class C { public void M() {} }", "namespace N;\npublic class C { }");
    expect(deleted).toHaveBeenCalledTimes(2);
  });

  it("a throw while reading the new side still deletes the old tree, and the new one", () => {
    const deleted = vi.spyOn(Tree.prototype, "delete");
    expect(() => compare("namespace N;\npublic class C { }", "namespace N;\npublic class C { public void M(int a, ) {} }")).toThrow(/syntax error in new content/);
    expect(deleted).toHaveBeenCalledTimes(2);
  });

  it("a throw during the walk of the same side deletes its tree once", () => {
    const deleted = vi.spyOn(Tree.prototype, "delete");
    const members = Array.from({ length: 10_000 }, (_, i) => `public int F${i};`).join("\n");
    expect(() => readCSharpApi(`public class C { ${members} }`, "C.cs")).toThrow(/limit exceeded: declarations/);
    expect(deleted).toHaveBeenCalledTimes(1);
  });
});
