import { normalizePath } from "@/shared/path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { indexed, rowsOf, stateOf, type Harness } from "./csharpAttributeHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csid-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

const root = () => normalizePath(harness.root);
async function run(files: Record<string, string>) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  return { indexer, rows: (file?: string) => rowsOf(indexer, root(), file) };
}
const ns = (body: string, space = "Ns") => `namespace ${space} { ${body} }\n`;
const ATTR = ns("public class FooAttribute : System.Attribute {}");
const ref = (r: { kind: string; module: string | null; importedFrom: string | null; resolvedType: string | null; reason: string | null }) =>
  [r.kind, r.module, r.importedFrom, r.resolvedType, r.reason];
const SCOPE = "project scope not checked";

describe("C# attribute identity (ADR-414 addendum C3)", () => {
  it("local: the type is declared in this file; other file: imported with the project scope reason", async () => {
    const { rows } = await run({
      "a.cs": "using Ns;\n[Foo] class A {}\n",
      "foo.cs": ATTR,
      "b.cs": ns("[Foo] class B {} public class FooAttribute {}", "Other"),
    });
    expect(ref(rows("a.cs")[0])).toEqual(["imported", "foo.cs", "Ns", "Ns.FooAttribute", SCOPE]);
    expect(ref(rows("b.cs")[0])).toEqual(["local", "b.cs", "Other", "Other.FooAttribute", null]);
  });

  it("IF5: using X = Ns.FooAttribute: imported, name Foo, spelled X; resolved type of the alias target", async () => {
    const { rows } = await run({ "a.cs": "using X = Ns.FooAttribute;\n[X] class A {}\n", "foo.cs": ATTR });
    const [r] = rows("a.cs");
    expect([r.spelled, r.name, r.kind, r.resolvedType, r.module, r.reason]).toEqual(["X", "Foo", "imported", "Ns.FooAttribute", "foo.cs", SCOPE]);
  });

  it("IF5: an alias to a type outside the workspace is proved by the alias: package module, no reason", async () => {
    const { rows } = await run({ "a.cs": "using X = Ext.Lib.OtherAttribute;\n[X] class A {}\n" });
    const [r] = rows("a.cs");
    expect([r.kind, r.isPackage, r.module, r.importedFrom, r.resolvedType, r.name, r.reason]).toEqual(["imported", 1, "Ext.Lib", "Ext.Lib", "Ext.Lib.OtherAttribute", "Other", null]);
  });

  it("IF5/IF6: a global using alias and a global using namespace in another file resolve, naming that file", async () => {
    const { rows } = await run({
      "g.cs": "global using X = Ns.FooAttribute;\nglobal using Ns;\n",
      "a.cs": "[X] [Foo] class A {}\n",
      "foo.cs": ATTR,
    });
    const [alias, plain] = rows("a.cs");
    expect([alias.kind, alias.resolvedType, alias.reason, alias.via]).toEqual(["imported", "Ns.FooAttribute", `found through "global using X = Ns.FooAttribute"; ${SCOPE}`, '["g.cs"]']);
    expect([plain.kind, plain.resolvedType, plain.reason, plain.via]).toEqual(["imported", "Ns.FooAttribute", `found through "global using Ns"; ${SCOPE}`, '["g.cs"]']);
  });

  it("IF8: [Ns.Foo] and [global::Ns.Foo] qualify; no match is a package module", async () => {
    const { rows } = await run({ "a.cs": "[Ns.Foo] [global::Ns.Foo] [Ext.Foo] [global::Ext.Foo] class A {}\n", "foo.cs": ATTR });
    const found = rows("a.cs");
    expect(found.slice(0, 2).map(ref)).toEqual([["imported", "foo.cs", "Ns", "Ns.FooAttribute", SCOPE], ["imported", "foo.cs", "Ns", "Ns.FooAttribute", SCOPE]]);
    expect(found.slice(2).map((r) => [r.kind, r.isPackage, r.module, r.resolvedType, r.reason])).toEqual([["imported", 1, "Ext", null, null], ["imported", 1, "Ext", null, null]]);
  });

  it("IF10/IF11: usings before and after a file-scoped namespace, and innermost block lookup", async () => {
    const { rows } = await run({
      "a.cs": "using Ns;\nnamespace A.B;\nusing Q;\n[Foo] [Bar] class C {}\n",
      "b.cs": "namespace A { using Ns; namespace C { [Foo] class D {} } }\nnamespace E { [Foo] class F {} }\n",
      "foo.cs": ATTR + ns("public class BarAttribute {}", "Q"),
    });
    expect(rows("a.cs").map((r) => [r.name, r.kind, r.resolvedType])).toEqual([["Foo", "imported", "Ns.FooAttribute"], ["Bar", "imported", "Q.BarAttribute"]]);
    const [inner, outer] = rows("b.cs");
    expect([inner.kind, inner.resolvedType]).toEqual(["imported", "Ns.FooAttribute"]);
    expect([outer.kind, outer.resolvedType]).toEqual(["global", null]);
  });

  it("IF12: inactive #if branches are not listed, #else and active branches are", async () => {
    const source = "class C {\n#if X\n  [A]\n#endif\n  [B]\n#if !DEBUG\n  [D1]\n#else\n  [E1]\n#endif\n  void N() {}\n}\n";
    const { rows, indexer } = await run({ "a.cs": source });
    expect(rows("a.cs").map((r) => r.name)).toEqual(["B", "D1"]);
    expect(indexer.getDb().exec("SELECT parse_error FROM file_index")[0].values).toEqual([[null]]);
  });

  it("IF12: #if inside one attribute list is a tree-sitter syntax error: only the first attribute is kept and the file is incomplete", async () => {
    const source = "class C {\n  [A,\n#if X\n   B,\n#endif\n   C]\n  void N() {}\n}\n";
    const { rows, indexer } = await run({ "a.cs": source });
    expect(rows("a.cs").map((r) => r.name)).toEqual(["A"]);
    expect(String(indexer.getDb().exec("SELECT parse_error FROM file_index")[0].values[0][0])).toMatch(/^syntax error at line \d+/);
  });

  it("IF26: a skipped attribute in a file with #define flags the file; without #define it stays quiet", async () => {
    const flagged = await run({ "a.cs": "#define X\nclass C {\n#if X\n  [A]\n#endif\n  void N() {}\n}\n" });
    expect(flagged.rows("a.cs")).toEqual([]);
    expect(flagged.indexer.getDb().exec("SELECT parse_error FROM file_index")[0].values).toEqual([["attribute in inactive #if branch not listed"]]);
  });

  it("IF17/IF18/IF19: partial in two files, ambiguity between Foo and FooAttribute, nested type wins", async () => {
    const { rows } = await run({
      "a.cs": "using Ns;\n[Foo] class A {}\n",
      "p1.cs": ns("public partial class FooAttribute {}"),
      "p2.cs": ns("public partial class FooAttribute {}"),
      "b.cs": "using Amb;\n[Both] class B {}\n",
      "amb.cs": ns("public class Both {} public class BothAttribute {}", "Amb"),
      "c.cs": ns("public class Outer { public class FooAttribute {} [Foo] public void M() {} }", "Nest") + ns("public class FooAttribute {}", "Nest.Outer2"),
    });
    expect(rows("a.cs")[0].reason).toBe(`declared in 2 files; ${SCOPE}`);
    expect(rows("a.cs")[0].module).toBe("p1.cs");
    expect([rows("b.cs")[0].kind, rows("b.cs")[0].reason]).toEqual(["unresolved", 'ambiguous between "Amb.Both" and "Amb.BothAttribute"']);
    expect(rows("c.cs")[0].kind).toBe("local");
    expect(rows("c.cs")[0].resolvedType).toBe("Nest.Outer.FooAttribute");
  });

  it("IF23: [Lib::Foo] with extern alias is global with the extern alias reason", async () => {
    const { rows } = await run({ "a.cs": "extern alias Lib;\n[Lib::Foo] class A {}\n", "foo.cs": ATTR });
    expect(ref(rows("a.cs")[0])).toEqual(["global", null, null, null, "extern alias not read"]);
  });

  it("IF24: using M = Ns; [M.Foo] resolves in Ns", async () => {
    const { rows } = await run({ "a.cs": "using M = Ns;\n[M.Foo] class A {}\n", "foo.cs": ATTR });
    expect(ref(rows("a.cs")[0])).toEqual(["imported", "foo.cs", "Ns", "Ns.FooAttribute", SCOPE]);
  });

  it("IF25: using static gives global with its reason; the global using static file counts as unread", async () => {
    const { rows } = await run({
      "a.cs": "using static Ns.Holder;\n[Foo] class A {}\n",
      "b.cs": "[Zzz] class B {}\n",
      "gs.cs": "global using static Ns.Holder;\n",
    });
    expect(ref(rows("a.cs")[0])).toEqual(["global", null, null, null, "using static not read; global usings of 1 C# files not read"]);
    expect(rows("b.cs")[0].reason).toBe("global usings of 1 C# files not read");
  });

  it("R2-14: a global using static of an enum adds no not-read reason anywhere", async () => {
    const { rows } = await run({
      "gs.cs": "global using static Ns.Level;\n",
      "lvl.cs": ns("public enum Level { A }"),
      "a.cs": "[Zzz] class A {}\n",
    });
    expect(ref(rows("a.cs")[0])).toEqual(["global", null, null, null, null]);
  });

  it("R2-14: using static of a workspace type reads its nested classes, in the file and as a global", async () => {
    const holder = ns("public static class Holder { public class FooAttribute : System.Attribute {} }");
    const { rows } = await run({
      "a.cs": "using static Ns.Holder;\n[Foo] class A {}\n",
      "b.cs": "[Foo] class B {}\n",
      "gs.cs": "global using static Ns.Holder;\n",
      "holder.cs": holder,
    });
    expect(ref(rows("a.cs")[0])).toEqual(["imported", "holder.cs", "Ns.Holder", "Ns.Holder.FooAttribute", SCOPE]);
    expect(ref(rows("b.cs")[0])).toEqual(["imported", "holder.cs", "Ns.Holder", "Ns.Holder.FooAttribute", `found through "global using Ns.Holder"; ${SCOPE}`]);
  });

  it("R2-14: using static of an external type keeps the not-read reason", async () => {
    const { rows } = await run({ "a.cs": "using static External.Type;\n[Foo] class A {}\n" });
    expect(ref(rows("a.cs")[0])).toEqual(["global", null, null, null, "using static not read"]);
  });

  it("IF28: a class declared in an inactive #if branch still counts as declared", async () => {
    const { rows } = await run({ "a.cs": "using Ns;\n[Foo] class A {}\n", "foo.cs": "namespace Ns {\n#if NEVER\n public class FooAttribute {}\n#endif\n}\n" });
    expect(rows("a.cs")[0].resolvedType).toBe("Ns.FooAttribute");
  });

  it("IF29: __proto__, constructor, toString, valueOf are plain names", async () => {
    const { rows } = await run({
      "a.cs": "using __proto__ = Ns.FooAttribute;\n[__proto__] [constructor] [toString] [valueOf] class A {}\n",
      "foo.cs": ATTR,
    });
    const [proto, ...rest] = rows("a.cs");
    expect([proto.kind, proto.resolvedType]).toEqual(["imported", "Ns.FooAttribute"]);
    expect(rest.map((r) => r.kind)).toEqual(["global", "global", "global"]);
  });

  it("IF30: a compilation-unit using of one file does not leak into another", async () => {
    const { rows } = await run({ "a.cs": "using Ns;\n[Foo] class A {}\n", "b.cs": "[Foo] class B {}\n", "foo.cs": ATTR });
    expect([rows("a.cs")[0].kind, rows("b.cs")[0].kind]).toEqual(["imported", "global"]);
  });

  it("IF31: Foo through a compilation-unit using and a global using is ambiguous", async () => {
    const { rows } = await run({
      "a.cs": "using A1;\n[Foo] class A {}\n",
      "g.cs": "global using B1;\n",
      "t.cs": ns("public class FooAttribute {}", "A1") + ns("public class FooAttribute {}", "B1"),
    });
    expect([rows("a.cs")[0].kind, rows("a.cs")[0].reason]).toEqual(["unresolved", 'ambiguous between "A1.FooAttribute" and "B1.FooAttribute"']);
  });

  it("IF32/IF33: a file over 256 usings leaves no NULL-reason imported row anywhere", async () => {
    const usings = Array.from({ length: 257 }, (_, i) => `using U${i};`).join("\n") + "\nglobal using B;\n";
    const { rows } = await run({
      "big.cs": usings + "[Foo] class Big {}\n",
      "a.cs": "using B;\n[Foo] [Bar] class A {}\n",
      "g.cs": "global using Ga;\n",
      "t.cs": ns("public class FooAttribute {}", "B") + ns("public class BarAttribute {}", "Ga"),
    });
    const big = rows("big.cs")[0];
    expect([big.kind, big.reason]).toEqual(["unresolved", "more than 256 using directives; identity not resolved"]);
    const [foo, bar] = rows("a.cs");
    expect(foo.reason).toBe(`${SCOPE}; global usings of 1 C# files not read`);
    expect(bar.reason).toBe(`found through "global using Ga"; ${SCOPE}; global usings of 1 C# files not read`);
    for (const row of rows().filter((r) => r.kind === "imported" && !r.isPackage)) expect(row.reason).not.toBeNull();
  });

  it("IF36: two projects with the same type: every imported row says the project scope is not checked", async () => {
    const { rows } = await run({
      "P1/a.cs": "using Ns;\n[Foo] class A {}\n", "P1/P1.csproj": "<Project/>", "P2/foo.cs": ATTR, "P2/P2.csproj": "<Project/>",
    });
    expect(rows("P1/a.cs")[0].reason).toBe(SCOPE);
  });

  it("B7: more than 2,000 global usings: rows reaching the global level are unresolved, earlier matches stay", async () => {
    const files: Record<string, string> = {
      "local.cs": "[Foo] class Foo2 {}\n" + "public class FooAttribute {}\n",
      "x.cs": "[Missing] class X {}\n",
    };
    for (let f = 0; f < 30; f++) files[`g${f}.cs`] = Array.from({ length: 67 }, (_, i) => `global using G${f}_${i};`).join("\n") + "\n";
    const { rows } = await run(files);
    expect(rows("x.cs")[0].reason).toBe("more than 2000 global usings");
    expect([rows("local.cs")[0].kind, rows("local.cs")[0].reason]).toEqual(["unresolved", "more than 2000 global usings"]);
  });

  it("B16: namespace A /*x*/ .B resolves local, and from another file through using A.B", async () => {
    const { rows, indexer } = await run({
      "a.cs": "namespace A /*x*/ .B { class C { class FooAttribute {} [Foo] void M() {} } public class QAttribute {} }\n",
      "b.cs": "using A.B;\n[Q] class D {}\n",
    });
    expect([rows("a.cs")[0].kind, rows("a.cs")[0].resolvedType]).toEqual(["local", "A.B.C.FooAttribute"]);
    expect(rows("b.cs")[0].resolvedType).toBe("A.B.QAttribute");
    expect(indexer.getDb().exec("SELECT owner FROM nodes WHERE name = 'QAttribute'")[0].values).toEqual([["A.B"]]);
  });

  it("B16: a 70-level site and a 2,000-char namespace refuse their file (not indexed, no row), never truncated", async () => {
    const deep = Array.from({ length: 70 }, (_, i) => `class L${i} {`).join(" ") + " [Foo] void M() {} " + "}".repeat(70);
    const long = `namespace ${"N".repeat(2000)} { [Foo] class Z {} }`;
    const { indexer, rows } = await run({ "deep.cs": deep + "\n", "long.cs": long + "\n" });
    expect([...rows("deep.cs"), ...rows("long.cs")]).toEqual([]);
    expect(indexer.getNotIndexedFiles().map((file) => [file.path, file.reason])).toEqual([[`${root()}/deep.cs`, "limit exceeded"], [`${root()}/long.cs`, "limit exceeded"]]);
  });

  it("B9: 100 and 33 segment names do not overflow and keep the last identifier", async () => {
    const name = (n: number) => Array.from({ length: n }, () => "A").join(".") + ".Foo";
    const { rows } = await run({ "a.cs": `[${name(99)}] [${name(32)}] [${name(31)}] class C {}\n` });
    const found = rows("a.cs");
    expect(found.map((r) => [r.name, r.kind, r.reason])).toEqual([
      ["Foo", "unresolved", "attribute name too long"], ["Foo", "unresolved", "attribute name too long"], ["Foo", "imported", null],
    ]);
  });

  it("IF35: a class added re-resolves every row; a save changing neither reads only its own rows", async () => {
    const { indexer, rows } = await run({ "a.cs": "using Ns;\n[Foo] class A {}\n", "c.cs": "[Foo] class C {}\n" });
    expect(rows("a.cs")[0].kind).toBe("global");
    expect(stateOf(indexer)).toBe('{"all":false,"pending":[]}');
    await harness.indexInto(indexer, { "foo.cs": ATTR });
    expect(rows("a.cs")[0].kind).toBe("imported");
    expect(stateOf(indexer)).toBe('{"all":false,"pending":[]}');
  });
});
