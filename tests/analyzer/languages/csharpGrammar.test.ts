import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTreeSitterHarness } from "../callgraph/treeSitterHarness";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { inactiveRanges, isBroken, typeDeclarations } from "@/analyzer/languages/csharpSyntax";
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
    expect(edges).toEqual(["Db.cs[App.Models.Db]", "Opts.cs[App.Models.Opts]", "Base.cs[App.Models.Base]"]);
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

  it("flags a declaration inside an ERROR node and one with a missing name", () => {
    const tree = parse(BROKEN);
    try {
      expect(tree.rootNode.descendantsOfType("ERROR").length).toBeGreaterThan(0);
      const classes = tree.rootNode.descendantsOfType("class_declaration");
      expect(classes.length).toBeGreaterThan(0);
      expect(classes.every((node) => isBroken(node))).toBe(true);
    } finally {
      tree.delete();
    }
    const unnamed = parse("class { }");
    try {
      expect(unnamed.rootNode.descendantsOfType("class_declaration").every((node) => isBroken(node))).toBe(true);
    } finally {
      unnamed.delete();
    }
  });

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
