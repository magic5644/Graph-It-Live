import { countBigWalks } from "../callgraph/bigWalkCounter";
import { Node } from "web-tree-sitter";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTreeSitterHarness } from "../callgraph/treeSitterHarness";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { inactiveRanges, inactiveTest, MAX_NESTING, namespaceNames, typeDeclarations } from "@/analyzer/languages/csharpSyntax";
import { WasmParserFactory } from "@/analyzer/languages/WasmParserFactory";
import { resolveFileImports } from "@/analyzer/utils/resolveFileImports";

/** C# 12 syntax (tree-sitter-c-sharp 0.24): primary constructors, tuple aliases, collection expressions, and recovery from broken code. */
const FIXTURE = path.resolve(__dirname, "../fixtures/csharp-types/grammar-12");

async function edgesOf(root: string, file: string): Promise<{ edges: string[]; unresolved: string[] }> {
  const parser = new CSharpParser(root, process.cwd());
  const deps = await parser.parseImports(path.join(root, file));
  const resolved = await resolveFileImports(parser, path.join(root, file), deps, () => true);
  return { edges: resolved.dependencies.map((d) => `${path.basename(d.path)}[${d.module}]`), unresolved: resolved.unresolvedImports };
}

describe("C# 12 syntax gives edges by declared type", { timeout: 30_000 }, () => {
  it("binds the parameter types of a class primary constructor, and never an external generic", async () => {
    const { edges, unresolved } = await edgesOf(FIXTURE, "ClassCtor.cs");
    expect(edges).toEqual(["Base.cs[App.Models.Base]", "Db.cs[App.Models.Db]", "Opts.cs[App.Models.Opts]"]);
    expect(unresolved).toEqual([]);
  });

  it("binds the parameter types of a struct, a record and a record struct primary constructor", async () => {
    expect((await edgesOf(FIXTURE, "StructCtor.cs")).edges).toEqual(["Item.cs[App.Models.Item]"]);
    expect((await edgesOf(FIXTURE, "RecordCtor.cs")).edges).toEqual(["Pt.cs[App.Models.Pt]", "Sub.cs[App.Models.Sub]"]);
  });

  it("binds a type named in a tuple alias and in a collection expression", async () => {
    expect((await edgesOf(FIXTURE, "TupleAlias.cs")).edges).toEqual(["Cfg.cs[App.Models.Cfg]"]);
    expect((await edgesOf(FIXTURE, "Collection.cs")).edges).toEqual(["Tag.cs[App.Models.Tag]"]);
  });

  it("records no declaration from IOptions or ILogger in a primary constructor, so no name is ambiguous", async () => {
    const { edges, unresolved } = await edgesOf(FIXTURE, "ListOnly.cs");
    expect(edges).toEqual([]);
    expect(unresolved).toEqual([]);
  });

  it("keeps a file-scoped type in its own file", async () => {
    expect((await edgesOf(FIXTURE, "FileLocalA.cs")).edges).toEqual([]);
  });
});

describe("C# declarations and uses are never read from an ERROR node", { timeout: 30_000 }, () => {
  let root: string;
  let parse: (source: string) => import("web-tree-sitter").Tree;
  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-error-")));
    const factory = WasmParserFactory.getInstance();
    await factory.init(path.resolve("dist/wasm/tree-sitter.wasm"));
    const parser = await factory.getParser("c_sharp", path.resolve("dist/wasm/tree-sitter-c_sharp.wasm"));
    parse = (source) => parser.parse(source) as import("web-tree-sitter").Tree;
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const declared = (source: string) => {
    const tree = parse(source);
    try {
      return typeDeclarations(tree.rootNode, () => false).map((decl) => decl.display);
    } finally {
      tree.delete();
    }
  };

  /** An unclosed `if (` makes the grammar wrap the declarations that follow in an ERROR node. */
  const BROKEN = "namespace N { class A { void M() { if (x { } } class D { Target t; } }";

  it("records no declaration from inside an ERROR node, and keeps the ones read in full", () => {
    expect(declared(BROKEN)).toEqual([]);
    expect(declared(`namespace M { public class Good { } }\n${BROKEN}`)).toEqual(expect.arrayContaining(["M.Good"]));
    expect(declared("class { } class Ok { }")).toEqual(["Ok"]);
  });

  it("gives no edge for a use written inside an ERROR node", async () => {
    fs.writeFileSync(path.join(root, "Target.cs"), "public class Target { }");
    fs.writeFileSync(path.join(root, "Broken.cs"), BROKEN.replace("namespace N { ", "").slice(0, -2));
    expect((await edgesOf(root, "Broken.cs")).edges).toEqual([]);
    fs.writeFileSync(path.join(root, "Whole.cs"), "class D { Target t; }");
    expect((await edgesOf(root, "Whole.cs")).edges).toEqual(["Target.cs[Target]"]);
  });

  it("reads the active branch of #if / #elif / #else from the new preprocessor nodes", () => {
    const source = "#if DEBUG\nclass A {}\n#elif true\nclass B {}\n#else\nclass C {}\n#endif\n";
    const tree = parse(source);
    try {
      const inactive = inactiveRanges(tree.rootNode);
      const inside = (text: string) => inactive.some(([start, end]) => source.indexOf(text) >= start && source.indexOf(text) < end);
      expect([inside("class A"), inside("class B"), inside("class C")]).toEqual([true, false, true]);
    } finally {
      tree.delete();
    }
  });
});

describe("C# deep nesting costs one visit per node", { timeout: 60_000 }, () => {
  const DEPTH = 2000;
  /** Work counter, not time: when each level searched its ancestors the input read `parent` DEPTH x DEPTH times; one visit per node reads it a few times per node. */
  const PARENT_READS_MAX = DEPTH * 20;
  const parentReadsOf = <T>(fn: () => T): { result: T; reads: number } => {
    const spy = vi.spyOn(Node.prototype, "parent", "get");
    try {
      const result = fn();
      return { result, reads: spy.mock.calls.length };
    } finally {
      spy.mockRestore();
    }
  };
  let root: string;
  let parse: (source: string) => import("web-tree-sitter").Tree;
  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-deep-")));
    const factory = WasmParserFactory.getInstance();
    await factory.init(path.resolve("dist/wasm/tree-sitter.wasm"));
    const parser = await factory.getParser("c_sharp", path.resolve("dist/wasm/tree-sitter-c_sharp.wasm"));
    parse = (source) => parser.parse(source) as import("web-tree-sitter").Tree;
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const nested = (open: (level: number) => string, body: string) =>
    Array.from({ length: DEPTH }, (_, level) => open(level)).join(" ") + ` ${body}${" }".repeat(DEPTH)}`;

  it("lists every nested class with its scope and display name", () => {
    const tree = parse(nested((level) => `class C${level} {`, ""));
    try {
      const { result: decls, reads } = parentReadsOf(() => typeDeclarations(tree.rootNode, () => false));
      expect(reads).toBeLessThan(PARENT_READS_MAX);
      expect(decls).toHaveLength(DEPTH);
      expect(decls[0]).toMatchObject({ scope: "", key: "C0", display: "C0" });
      expect(decls[DEPTH - 1].scope.split(".")).toHaveLength(DEPTH - 1);
      expect(decls[DEPTH - 1].display.endsWith(`.C${DEPTH - 2}.C${DEPTH - 1}`)).toBe(true);
    } finally {
      tree.delete();
    }
  });

  it("keeps namespaces and types apart when they alternate", () => {
    const tree = parse(nested((level) => (level % 2 === 0 ? `namespace N${level} {` : `class C${level} {`), ""));
    try {
      const { result: [decls, names], reads } = parentReadsOf(() => [typeDeclarations(tree.rootNode, () => false), namespaceNames(tree.rootNode, () => false)] as const);
      expect(reads).toBeLessThan(PARENT_READS_MAX);
      expect(decls).toHaveLength(DEPTH / 2);
      expect(decls[0]).toMatchObject({ scope: "N0", key: "C1", display: "N0.C1" });
      expect(names).toHaveLength(DEPTH / 2);
      expect(names[1]).toBe("N0.N2");
    } finally {
      tree.delete();
    }
  });

  it("answers inactive-region queries by binary search: 20000 #if blocks, and the edges of each range", () => {
    const blocks = "#if X\nint inactive;\n#endif\nint active;\n".repeat(20_000);
    const tree = parse(blocks);
    try {
      const identifiers = tree.rootNode.descendantsOfType("identifier");
      // Work counter, not time: a scan of the 20,000 ranges per query would walk a big array once per identifier.
      const { result: uses, walks } = countBigWalks(1000, () => {
        const isInactive = inactiveTest(tree.rootNode);
        return identifiers.map((identifier) => [identifier.text, isInactive(identifier.startIndex)]);
      });
      expect(walks).toBeLessThan(100);
      expect(uses.filter(([name]) => name === "inactive").every(([, inactive]) => inactive === true)).toBe(true);
      expect(uses.filter(([name]) => name === "active").every(([, inactive]) => inactive === false)).toBe(true);
    } finally {
      tree.delete();
    }
  });

  it("includes the first character after a directive head and excludes the end of the range", () => {
    const source = "#if X\nclass A {}\n#else\nclass B {}\n#endif\nclass C {}\n";
    const tree = parse(source);
    try {
      const isInactive = inactiveTest(tree.rootNode);
      const [[start, end]] = inactiveRanges(tree.rootNode);
      expect([isInactive(start - 1), isInactive(start), isInactive(end - 1), isInactive(end)]).toEqual([false, true, true, false]);
      expect(isInactive(source.indexOf("class A"))).toBe(true);
      expect(isInactive(source.indexOf("class B"))).toBe(false);
      expect(isInactive(source.indexOf("class C"))).toBe(false);
      expect(inactiveTest(parse("class Z {}").rootNode)(0)).toBe(false);
    } finally {
      tree.delete();
    }
  });

  it("indexes and binds a file nested to the limit", async () => {
    fs.writeFileSync(path.join(root, "Target.cs"), "public class Target { }");
    fs.writeFileSync(path.join(root, "Deep.cs"), Array.from({ length: MAX_NESTING }, (_, level) => `class D${level} {`).join(" ") + ` Target t;${" }".repeat(MAX_NESTING)}`);
    const parentReads = vi.spyOn(Node.prototype, "parent", "get");
    const { edges } = await edgesOf(root, "Deep.cs");
    const reads = parentReads.mock.calls.length;
    parentReads.mockRestore();
    expect(reads).toBeLessThan(MAX_NESTING * 50);
    expect(edges).toEqual(["Target.cs[Target]"]);
  });
});

describe("C# 12 declarations in the call graph", { timeout: 30_000 }, () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-cs12-"); });
  afterAll(() => harness.dispose());

  it("defines a class with a primary constructor, links its base type and a call in its body", async () => {
    const result = await harness.index({
      "Base.cs": "public class Base { public void Init() { } }",
      "R.cs": "public class R(int n) : Base { public void Go() { Init(); } }\npublic record P(int X) : Base;",
    });
    expect(result.nodes.map((node) => node.key)).toEqual(expect.arrayContaining(["R.cs#R", "R.cs#Go", "R.cs#P", "Base.cs#Base"]));
    expect(result.edges).toEqual(expect.arrayContaining([expect.stringMatching(/^R\.cs#R -INHERITS@\d+-> Base\.cs#Base$/)]));
  });
});
