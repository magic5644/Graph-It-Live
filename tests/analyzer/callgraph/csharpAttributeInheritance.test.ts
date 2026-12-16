import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import type { Harness } from "./csharpAttributeHarness";
import { workspace } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cai-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const run = (files: Record<string, string>) => workspace(harness, files, open);

const label = (d: { className: string | null; name: string }) => (d.className === null ? d.name : `${d.className}.${d.name}`);
const missing = (r: CheckDecoratorsResult) => r.missing.map(label);
const incomplete = (r: CheckDecoratorsResult) => r.incomplete.map((d) => `${label(d)}:${d.reason}${d.via === undefined ? "" : `@${d.via}`}`);
const lim = (r: CheckDecoratorsResult, n: number) => r.limitations?.[n - 1] ?? "";

describe("inherited attributes of workspace bases (IF14, U21, U41-U44)", () => {
  it("U21: a class whose workspace base carries the attribute is incomplete base-class with via, never missing or satisfied", async () => {
    const { check } = await run({ "a.cs": "[Tagged] public class Base { }\npublic class D : Base { public void M() {} }\n" });
    const result = check({ require: "Tagged", target: "class" });
    expect(result.counts).toMatchObject({ satisfied: 1, missing: 0, incomplete: 1 });
    expect(incomplete(result)).toEqual(["D:base-class@Base"]);
    expect(incomplete(check({ require: "Tagged", classSatisfies: true }))).toEqual(["D.M:base-class@Base"]);
  });

  it("U57: a method target without --classSatisfies never walks the bases: missing, no LIM1", async () => {
    const { check } = await run({ "a.cs": "[Marker] public class Z {}\npublic class D : ControllerBase { public void M() {} }\n" });
    const result = check({ require: "Marker" });
    expect(missing(result)).toEqual(["D.M"]);
    expect(result.limitations).toBeUndefined();
  });

  it("U41: a generic base is read by its name and arity; the other arity is another class", async () => {
    const { check } = await run({
      "e.cs": "[A] public class Entity<T> {}\npublic class Entity<T1, T2> {}\npublic class D : Entity<int> {}\npublic class E : Entity<int, string> {}\n",
    });
    const result = check({ require: "A", target: "class" });
    expect(incomplete(result)).toEqual(["D:base-class@Entity"]);
    expect(missing(result)).toEqual(["Entity", "E"]);
    expect(result.limitations?.length ?? 0).toBe(0);
  });

  it("U43: primary-constructor bases reach the base class: record R(int X) : Base(X), I and class A(int x) : Base(x), I", async () => {
    const { check } = await run({ "a.cs": "[A] public class Base {}\npublic interface I {}\npublic record R(int X) : Base(X), I;\npublic class C(int x) : Base(x), I {}\npublic record S(int X) : Base;\n" });
    expect(incomplete(check({ require: "A", target: "class" }))).toEqual(["R:base-class@Base", "C:base-class@Base", "S:base-class@Base"]);
  });

  it("U44: a base written in another partial part is seen from the part checked; a cycle is cut; a diamond ends", async () => {
    const { check } = await run({
      "p1.cs": "public partial class P { }\n", "p2.cs": "public partial class P : Base { }\n", "b.cs": "[A] public class Base {}\n",
      "c.cs": "public class X : Y {}\npublic class Y : X {}\npublic class T0 {}\npublic class L : T0 {}\npublic class R : T0 {}\npublic class Bottom : L, R {}\n",
    });
    const result = check({ require: "A", target: "class" });
    expect(incomplete(result)).toEqual(["X:base-class", "Y:base-class", "P:base-class@Base"]);
    expect(missing(result)).toEqual(["T0", "L", "R", "Bottom"]);
  });

  it("U42/IF22: scoped resolution: the nearest namespace wins, a qualified and a rooted name pin theirs, a `using` falls back to every candidate", async () => {
    const { check } = await run({
      "b.cs": "namespace A { public class Base {} }\nnamespace B { [Q] public class Base {} }\n",
      "c.cs": "namespace A { public class C : Base {} }\n"
        + "namespace Z { using B; public class D : Base {} }\n"
        + "namespace Y { public class E : B.Base {} public class F : global::B.Base {} public class G : M::Base {} }\n"
        + "namespace W { public class Outer { public class Inner : Mid {} public class Mid {} } }\n",
    });
    const result = check({ require: "Q", target: "class" });
    expect(incomplete(result)).toEqual(["D:base-class@B.Base", "E:base-class@B.Base", "F:base-class@B.Base", "G:base-class@B.Base"]);
    expect(missing(result)).toEqual(["Base", "C", "Outer", "Inner", "Mid"]);
    // C resolved to A.Base (no carrier, not external); G's alias qualifier fell back to the named candidates.
    expect(lim(result, 1)).toBe("");
  });

  it("U42: with no carrier among the fallback candidates the base is external: incomplete base-class (GATE-5 Q8 b)", async () => {
    const { check } = await run({ "b.cs": "namespace A { public class Base {} }\nnamespace B { public class Base {} }\n[Q] public class Tag {}\n", "c.cs": "namespace Z { using B; public class D : Base {} }\n" });
    const result = check({ require: "Q", target: "class" });
    expect(missing(result)).toEqual(["Base", "Base"]);
    expect(incomplete(result)).toEqual(["D:base-class"]);
  });

  it("U56: a namespace-scoped `using` is read (#925 U1): the nearest namespace class no longer wins, C is incomplete", async () => {
    const { check } = await run({
      "b.cs": "namespace A { public class Base {} }\nnamespace X { [Q] public class Base {} }\n",
      "c.cs": "namespace A.B { using X; public class C : Base {} }\n",
    });
    const result = check({ require: "Q", target: "class" });
    expect(missing(result)).not.toContain("C");
    expect(incomplete(result)).toContain("C:base-class@X.Base");
  });

  it("U58: an interface-looking first entry with no workspace class is not external; any other unknown one is", async () => {
    const { check } = await run({ "a.cs": "[Q] public class Tag {}\npublic class A : IDisposable {}\npublic class B : Foo {}\n" });
    const result = check({ require: "Q", target: "class" });
    expect(missing(result)).toEqual(["A"]);
    expect(incomplete(result)).toEqual(["B:base-class"]);
    expect(result.limitations).toBeUndefined();
  });

  it("U22/IF13: an override that would be missing is incomplete base-class, via its workspace base when there is one", async () => {
    const { check } = await run({
      "a.cs": "[Marker] public class Tag {}\npublic class B {}\npublic class D : B { public override void M() {} }\npublic class E : Ext { public override void N() {} }\n",
    });
    expect(incomplete(check({ require: "Marker" }))).toEqual(["D.M:base-class@B", "E.N:base-class"]);
  });
});

describe("selector and external bases (U50, U55, Q8)", () => {
  it("U50: a class with an external base is out and counted in LIM2; a workspace base that carries the selector keeps the class in", async () => {
    const { check } = await run({
      "a.cs": "[Tagged] public class B0 { [HttpGet] public void X() {} }\npublic class D : B0 { public void M() {} }\npublic class E : ControllerBase { public void N() {} }\npublic class F { public void O() {} }\n",
    });
    const result = check({ require: "HttpGet", inClassDecorator: "Tagged" });
    expect(incomplete(result)).toEqual(["D.M:base-class@B0"]);
    expect(result.counts).toMatchObject({ checked: 2, satisfied: 1, incomplete: 1 });
    expect(lim(result, 1)).toMatch(/^1 C# classes were left out of the selection of --inClassDecorator Tagged/);
  });

  it("Q8: every listed framework base keeps a would-be missing `missing` with LIM1", async () => {
    for (const base of ["ControllerBase", "Controller", "PageModel", "ComponentBase", "object"]) {
      const { check } = await run({ "a.cs": `[Marker] public class Tag {}\npublic class T : ${base} {}\n` });
      const result = check({ require: "Marker", target: "class" });
      expect(missing(result), base).toEqual(["T"]);
      expect(lim(result, 1), base).toMatch(/^1 missing C# declarations may have a base class outside the workspace/);
    }
  });

  it("Q8: an unlisted external base, or a listed base that carries the required name, is incomplete base-class", async () => {
    const { check } = await run({
      "a.cs": "[Controller] public class Tag {}\n[PageModel] public class Tag2 {}\npublic class U : SomeBase {}\npublic class C1 : ControllerBase {}\npublic class C2 : Controller {}\npublic class C3 : PageModel {}\npublic class C4 : ComponentBase {}\n",
    });
    const result = check({ require: "Controller", target: "class" });
    expect(incomplete(result)).toEqual(["U:base-class", "C1:base-class", "C2:base-class"]);
    expect(missing(result)).toEqual(["Tag2", "C3", "C4"]);
  });

  it("Q8: PageModel passes on [PageModel] only; the other listed bases pass on nothing else", async () => {
    const { check } = await run({ "a.cs": "[PageModel] public class Tag {}\npublic class C3 : PageModel {}\npublic class C4 : ComponentBase {}\n" });
    const result = check({ require: "PageModel", target: "class" });
    expect(incomplete(result)).toEqual(["C3:base-class"]);
    expect(missing(result)).toEqual(["C4"]);
  });

  it("U55: 8 same-name candidates are joined, 9 are cut: incomplete base-class, never missing", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => `namespace N${i} { ${i === 3 ? "[Q] " : ""}public class Foo {} }`).join("\n");
    const nine = Array.from({ length: 9 }, (_, i) => `namespace N${i} { ${i === 3 ? "[Q] " : ""}public class Foo {} }`).join("\n");
    const joined = (await run({ "f.cs": eight, "c.cs": "namespace Z { using N3; public class D : Foo {} }\n" })).check({ require: "Q", target: "class" });
    expect(incomplete(joined)).toEqual(["D:base-class@N3.Foo"]);
    const cut = (await run({ "f.cs": nine, "c.cs": "namespace Z { using N3; public class D : Foo {} }\n" })).check({ require: "Q", target: "class" });
    expect(incomplete(cut)).toEqual(["D:base-class"]);
    expect(cut.counts.satisfied).toBe(1);
  });

  it("U55: a lowered edge budget sets LIM4 and no declaration is satisfied through a cut", async () => {
    const source = Array.from({ length: 30 }, (_, i) => (i === 0 ? "public class C0 {}" : `public class C${i} : C${i - 1} {}`)).join("\n");
    const { check } = await run({ "tag.cs": "[Marker] public class Tag {}\n", "c.cs": source });
    const result = check({ require: "Marker", target: "class" }, { maxEdgeVisits: 10 });
    expect(result.limitations?.some((line) => line.startsWith("C# class index over its read limit"))).toBe(true);
    // Only Tag carries its own attribute; no class of the chain is satisfied through a cut.
    expect(result.counts.satisfied).toBe(1);
    expect(result.counts.incomplete).toBeGreaterThan(0);
    expect(missing(result).length + incomplete(result).length).toBe(30);
  });
});

describe("partial types and methods (IF10, U15-U16, U37-U39, U47, U53)", () => {
  it("U15: an attribute on another part satisfies the type once; the type is reported once", async () => {
    const { check } = await run({ "a.cs": "[A] public partial class P { }\n", "b.cs": "public partial class P { public void M() {} }\n", "c.cs": "public partial class Q { }\n" });
    const result = check({ require: "A", target: "class" });
    expect(result.counts).toMatchObject({ checked: 2, satisfied: 1, incomplete: 0, missing: 1 });
    expect(missing(result)).toEqual(["Q"]);
    expect(check({ require: "A", classSatisfies: true }).counts).toMatchObject({ checked: 1, satisfiedByClass: 1 });
  });

  it("U16: a part outside the scope or in an uncheckable file makes a would-be missing incomplete partial-part-unread", async () => {
    const { check } = await run({
      "in/a.cs": "public partial class P { }\n", "in/b.cs": "public partial class P { }\n", "out/c.cs": "public partial class P { }\n", "z.cs": "[A] public class Z {}\n",
      "s/s.cs": "[A] public partial class S { }\n", "out/t.cs": "public partial class S { }\n",
      "u/u.cs": "public partial class U { }\n", "u/v.cs": "public partial class U { void M() { var x = ; } }\n",
    });
    expect(incomplete(check({ require: "A", target: "class", scope: "in" }))).toEqual(["P:partial-part-unread"]);
    expect(check({ require: "A", target: "class", scope: "s" }).counts).toMatchObject({ satisfied: 1, incomplete: 0 });
    const unclean = check({ require: "A", target: "class", scope: "u" });
    expect(incomplete(unclean)).toEqual(["U:partial-part-unread"]);
    expect(unclean.incompleteFiles.first.map((file) => file.path)).toEqual(["u/v.cs"]);
    const whole = check({ require: "A", target: "class" });
    expect(missing(whole)).toEqual(["P"]);
  });

  it("U37: partial class Foo<T> and partial class Foo are two types; the same arity in two files merges", async () => {
    const { check } = await run({
      "a.cs": "[A] public partial class Foo<T> { }\n", "b.cs": "public partial class Foo { }\n", "c.cs": "public partial class Foo<T> { }\n",
    });
    expect(missing(check({ require: "A", target: "class" }))).toEqual(["Foo"]);
    expect(check({ require: "A", target: "class" }).counts).toMatchObject({ checked: 2, satisfied: 1 });
  });

  it("U38: [HttpGet] on partial void M(int) does not satisfy M(string)", async () => {
    const { check } = await run({
      "a.cs": "public partial class C { [HttpGet] partial void M(int a); partial void M(string s); }\n",
      "b.cs": "public partial class C { partial void M(int a) {} partial void M(string s) {} }\n",
    });
    const result = check({ require: "HttpGet" });
    expect(result.counts).toMatchObject({ checked: 2, satisfied: 1, missing: 1 });
    expect(result.missing[0]).toMatchObject({ file: "a.cs", name: "M", line: 1 });
  });

  it("U39: a partial method with one part, or two spellings of one parameter type, is partial-part-unread, never missing", async () => {
    const { check } = await run({
      "a.cs": "[HttpGet] public class Tag { }\npublic partial class C { partial void Only(int a); }\n",
      "b.cs": "public partial class D { partial void M(List<int> a); }\npublic partial class D { partial void M(System.Collections.Generic.List<int> a) {} }\n",
    });
    const result = check({ require: "HttpGet" });
    expect(result.counts.missing).toBe(0);
    expect(incomplete(result).sort()).toEqual(["C.Only:partial-part-unread", "D.M:partial-part-unread", "D.M:partial-part-unread"]);
  });

  it("U47: public partial class Program in two projects of one namespace merges into one type (documented limit)", async () => {
    const { check } = await run({ "p1/Program.cs": "[A] public partial class Program {}\n", "p2/Program.cs": "public partial class Program {}\n" });
    expect(check({ require: "A", target: "class" }).counts).toMatchObject({ checked: 1, satisfied: 1 });
  });

  it("U53: a type is reported on its first in-scope clean part; parts outside the scope only set unread", async () => {
    const { check } = await run({ "a/a.cs": "public partial class P { }\n", "in/b.cs": "public partial class P { }\n", "in/c.cs": "public partial class P { }\n", "t.cs": "[A] public class T {}\n" });
    const result = check({ require: "A", target: "class", scope: "in" });
    expect(result.incomplete.map((d) => [d.file, d.reason])).toEqual([["in/b.cs", "partial-part-unread"]]);
    expect(result.counts.checked).toBe(1);
  });
});
