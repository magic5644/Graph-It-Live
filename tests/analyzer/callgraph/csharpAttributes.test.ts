import { normalizePath } from "@/shared/path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { indexed, rowsOf, type Harness } from "./csharpAttributeHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csattr-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

async function run(files: Record<string, string>) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  return { indexer, rows: (file?: string) => rowsOf(indexer, normalizePath(harness.root), file) };
}

const ATTR = "using System;\nnamespace Ns { public class FooAttribute : Attribute {} public class AuthorizeAttribute : Attribute {} }\n";

describe("C# attribute rows: names, targets, positions (IF1-IF4, IF7, IF9, IF14, IF16, IF21, IF22, IF27)", () => {
  it("IF1/IF14: [Authorize] and [AuthorizeAttribute] are both Authorize; call flag follows the argument list", async () => {
    const { rows } = await run({ "a.cs": "[Authorize] class A {}\n[AuthorizeAttribute()] class B {}\n" });
    const found = rows("a.cs");
    expect(found.map((r) => [r.name, r.spelled, r.isCall, r.declaration])).toEqual([["Authorize", "Authorize", 0, "A"], ["Authorize", "AuthorizeAttribute", 1, "B"]]);
  });

  it("IF2/IF3: [A, B] and stacked lists give one row each in source order with distinct columns", async () => {
    const { rows } = await run({ "a.cs": "class C {\n  [A, B] [C1]\n  [D]\n  void M() {}\n}\n" });
    const found = rows("a.cs");
    expect(found.map((r) => [r.name, r.line, r.col, r.target, r.declaration, r.className])).toEqual([
      ["A", 2, 4, "method", "M", "C"], ["B", 2, 7, "method", "M", "C"], ["C1", 2, 11, "method", "M", "C"], ["D", 3, 4, "method", "M", "C"],
    ]);
    expect(found.map((r) => r.declLine)).toEqual([4, 4, 4, 4]);
  });

  it("IF4/IF13: every owner kind gets its target, declaration, visibility and static flag", async () => {
    const source = [
      "[assembly: AsmA]", "[module: ModA]",
      "namespace N {",
      "  [T1] public class C<[TP] T> {",
      "    [P1] public int P { [G] get; [return: H] set; }",
      "    [I1] public int this[int i] => 0;",
      "    [O1] public static C<T> operator +(C<T> a, C<T> b) => a;",
      "    [E1] event System.EventHandler Ev;",
      "    [E2] event System.EventHandler Ev2 { add {} remove {} }",
      "    [K1] public C() {}",
      "    [F1] protected internal int f1, f2;",
      "    [R1] [return: R2] [method: R3] [field: R4] [param: R5] int M([PA] int a) { [L1] void Local() {} return 0; }",
      "    [D1] delegate void D([Q] int x);",
      "  }",
      "  [S1] struct S {} [N1] interface I { [IM] void M(); } [EN] enum En { [EV] V }",
      "  [RC] record Rec([property: RP] int X, [PP] int Y);",
      "}",
    ].join("\n");
    const { rows } = await run({ "a.cs": source });
    const by = (name: string) => rows("a.cs").find((r) => r.spelled === name);
    const shape = (name: string) => { const r = by(name); return [r?.target, r?.declaration, r?.className, r?.visibility, r?.isStatic]; };
    expect(by("AsmA")?.target).toBe("assembly");
    expect(by("ModA")?.target).toBe("module");
    expect(by("AsmA")?.declaration).toBeNull();
    expect(shape("T1")).toEqual(["class", "C", null, "public", 0]);
    expect(shape("TP")).toEqual(["other", null, null, null, 0]);
    expect(shape("P1")).toEqual(["property", "P", "C", "public", 0]);
    expect(shape("G")).toEqual(["accessor", "P", "C", "public", 0]);
    expect(shape("H")).toEqual(["return", "P", "C", "public", 0]);
    expect(shape("I1")).toEqual(["property", "this", "C", "public", 0]);
    expect(shape("O1")).toEqual(["other", null, null, null, 0]);
    expect(shape("E1")).toEqual(["event", "Ev", "C", "private", 0]);
    expect(shape("K1")).toEqual(["other", null, null, null, 0]);
    expect(shape("F1")).toEqual(["field", "f1", "C", "protected internal", 0]);
    expect(shape("R1")).toEqual(["method", "M", "C", "private", 0]);
    expect(shape("R2")[0]).toBe("return");
    expect(shape("R3")[0]).toBe("method");
    expect(shape("R4")[0]).toBe("other");
    expect(shape("R5")[0]).toBe("other");
    expect(shape("PA")).toEqual(["parameter", "a", "C", null, 0]);
    expect(shape("L1")[0]).toBe("method");
    expect(shape("D1")).toEqual(["class", "D", "C", "private", 0]);
    expect(shape("Q")[0]).toBe("parameter");
    expect(shape("S1")).toEqual(["class", "S", null, "internal", 0]);
    expect(shape("IM")).toEqual(["method", "M", "I", "public", 0]);
    expect(shape("EV")).toEqual(["field", "V", "En", "public", 0]);
    expect(shape("RP")[0]).toBe("property");
    expect(shape("PP")[0]).toBe("parameter");
  });

  it("IF4: explicit targets, a misplaced target and typevar: are honoured or become other", async () => {
    const { rows } = await run({ "a.cs": "class C {\n  [type: A] [typevar: B] int Fx;\n  [property: PR] [field: FL] int P { get; set; }\n  [type: TY] class N {}\n}\n" });
    const target = (name: string) => rows("a.cs").find((r) => r.spelled === name)?.target;
    expect(["A", "B"].map(target)).toEqual(["other", "other"]);
    expect([target("PR"), target("FL"), target("TY")]).toEqual(["property", "field", "class"]);
  });

  it("IF7: generic and commented names read as Foo, spelled canonically", async () => {
    const { rows } = await run({ "a.cs": "[Foo<int>] [Foo<System.String>] [Ns.Foo<A.B<C>>] [Foo<int /*c*/>] class A {}\n" });
    expect(rows("a.cs").map((r) => [r.name, r.spelled])).toEqual([
      ["Foo", "Foo<int>"], ["Foo", "Foo<System.String>"], ["Foo", "Ns.Foo<A.B<C>>"], ["Foo", "Foo<int>"],
    ]);
  });

  it("IF9: verbatim names: [@Foo] is the type Foo, [@FooAttribute] keeps its suffix", async () => {
    const { rows } = await run({ "a.cs": "[@Foo] [@FooAttribute] [FooAttribute] class A {}\n" });
    expect(rows("a.cs").map((r) => r.name)).toEqual(["Foo", "FooAttribute", "Foo"]);
  });

  it("IF16: a class named Attribute keeps its name", async () => {
    const { rows } = await run({ "a.cs": "[Attribute] class A {}\n" });
    expect(rows("a.cs")[0].name).toBe("Attribute");
  });

  it("IF21: BOM, CRLF and non-ASCII names keep columns 1-based and names intact", async () => {
    const { rows } = await run({ "a.cs": "﻿class Ünï {\r\n  [Éxtra] void Mé() {}\r\n}\r\n" });
    const [row] = rows("a.cs");
    expect([row.name, row.line, row.col, row.declaration]).toEqual(["Éxtra", 2, 4, "Mé"]);
  });

  it("IF22: [assembly: A, B] after usings give two rows with NULL declaration", async () => {
    const { rows } = await run({ "AssemblyInfo.cs": "using System;\n[assembly: A, B(2)]\n" });
    const found = rows("AssemblyInfo.cs");
    expect(found.map((r) => [r.target, r.name, r.declaration, r.declLine])).toEqual([["assembly", "A", null, null], ["assembly", "B", null, null]]);
  });

  it("IF27: whitespace and comments inside a name leave no fake qualifier in spelled", async () => {
    const { rows } = await run({ "a.cs": "[Ns /*c*/ .Foo] [Ns . Foo] [Ns // c\n .Foo] class A {}\n" });
    expect(rows("a.cs").map((r) => [r.name, r.spelled])).toEqual([["Foo", "Ns.Foo"], ["Foo", "Ns.Foo"], ["Foo", "Ns.Foo"]]);
  });

  it("IF15: argument values: named, positional, typeof, nameof, arrays, collection expressions; 21 arguments keep 20", async () => {
    const source = "[A(Roles = \"x\", scope: 1, typeof(List<int>), nameof(A.B), new[] { 1, 2 }, [3, 4], -1, Sizes.A | Sizes.B, X.Y.Z, 0x1F, \"a\\n\", @\"q\"\"r\", new int[] { 5 }, 1_000u, 3.5f, true, null, (7), \"\"\"raw\"\"\", $\"x{y}\", default)] class C {}\n";
    const { rows } = await run({ "a.cs": source });
    const [row] = rows("a.cs");
    const brief = (row.arguments as Array<Record<string, unknown>>).map(({ text, ...rest }) => rest);
    expect(brief).toEqual([
      { status: "resolved", value: "x", name: "Roles", nameKind: "property" },
      { status: "resolved", value: 1, name: "scope", nameKind: "parameter" },
      { status: "resolved", value: { type: "List<int>" } },
      { status: "resolved", value: "B" },
      { status: "resolved", value: [{ status: "resolved", value: 1 }, { status: "resolved", value: 2 }] },
      { status: "resolved", value: [{ status: "resolved", value: 3 }, { status: "resolved", value: 4 }] },
      { status: "resolved", value: -1 },
      { status: "unresolved" },
      { status: "resolved", value: { identifier: "X.Y.Z" } },
      { status: "resolved", value: 31 },
      { status: "resolved", value: "a\n" },
      { status: "resolved", value: 'q"r' },
      { status: "resolved", value: [{ status: "resolved", value: 5 }] },
      { status: "resolved", value: 1000 },
      { status: "resolved", value: 3.5 },
      { status: "resolved", value: true },
      { status: "resolved", value: null },
      { status: "resolved", value: 7 },
      { status: "resolved", value: "raw" },
      { status: "unresolved" },
    ]);
    expect([row.argumentCount, row.capped]).toEqual([21, 1]);
  });
});
