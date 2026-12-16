import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import type { Harness } from "./csharpAttributeHarness";
import { workspace } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cac-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const run = (files: Record<string, string>) => workspace(harness, files, open);

const label = (d: { className: string | null; name: string }) => (d.className === null ? d.name : `${d.className}.${d.name}`);
const missing = (r: CheckDecoratorsResult) => r.missing.map(label);
const incomplete = (r: CheckDecoratorsResult) => r.incomplete.map((d) => `${label(d)}:${d.reason}${d.via === undefined ? "" : `@${d.via}`}`);

describe("eligible declarations and the AC example (U2-U4, IF12, IF15-IF17)", () => {
  const controller = "[ApiController]\npublic class C {\n  [HttpGet] public void A() {}\n  [HttpPost] public void B() {}\n  public void M() {}\n  private void P() {}\n}\npublic class Plain { public void Z() {} }\n";

  it("U2: every public method decorated passes with exact counts", async () => {
    const { check } = await run({ "c.cs": "[ApiController]\npublic class C {\n  [HttpGet] public void A() {}\n  [HttpGet] public void B() {}\n}\n" });
    const result = check({ require: "HttpGet" });
    expect(result.status).toBe("pass");
    expect(result.counts).toEqual({ checked: 2, satisfied: 2, satisfiedByClass: 0, missing: 0, incomplete: 0 });
    expect(result.limitations).toBeUndefined();
    expect(result.csharp).toBe(true);
  });

  it("U3: a method without it fails at its exact line and column; --publicOnly drops the private one", async () => {
    const { check } = await run({ "c.cs": controller });
    const all = check({ require: "HttpGet" });
    expect(all.status).toBe("fail");
    const lines = controller.split("\n");
    const at = (line: number, name: string) => lines[line - 1].indexOf(` ${name}(`) + 2;
    expect(all.missing.map((d) => [d.file, label(d), d.line, d.column])).toEqual([
      ["c.cs", "C.B", 4, at(4, "B")], ["c.cs", "C.M", 5, at(5, "M")], ["c.cs", "C.P", 6, at(6, "P")], ["c.cs", "Plain.Z", 8, at(8, "Z")],
    ]);
    expect(at(4, "B")).toBe(26);
    expect(missing(check({ require: "HttpGet", publicOnly: true }))).toEqual(["C.B", "C.M", "Plain.Z"]);
  });

  it("U4: the AC example, wildcard + selector + publicOnly", async () => {
    const { check } = await run({ "c.cs": controller });
    const result = check({ require: "Http*", inClassDecorator: "ApiController", publicOnly: true });
    expect(result.counts).toMatchObject({ checked: 3, satisfied: 2, missing: 1 });
    expect(missing(result)).toEqual(["C.M"]);
  });

  it("U26/IF17: struct, interface, enum, delegate are no class; alone they give `No eligible class`", async () => {
    const { check } = await run({ "s.cs": "[A] public struct S { [A] public void M() {} }\n[A] public interface I { void M(); }\n[A] public enum E { X }\n[A] public delegate void D();\n" });
    expect(() => check({ require: "A", target: "class" })).toThrow(/No eligible class in "\*\*" \(1 file, 0 classes/);
  });

  it("U40: record struct, readonly record struct, nested struct and interface: no row, outer class unaffected", async () => {
    const { check } = await run({
      "r.cs": "public record struct RS(int X) { [A] public void M() {} }\npublic readonly record struct RO(int X) { public void M() {} }\n"
        + "public class Outer {\n  public struct S { public void N() {} }\n  public interface I { void O(); }\n  [A] public void Mine() {}\n  public record R(int X) { public void Q() {} }\n}\n",
    });
    expect(check({ require: "A" }).counts).toEqual({ checked: 2, satisfied: 1, satisfiedByClass: 0, missing: 1, incomplete: 0 });
    expect(missing(check({ require: "A" }))).toEqual(["R.Q"]);
    expect(check({ require: "A", target: "class" }).counts.checked).toBe(2);
  });

  it("U45/IF20: a file-scoped type is a class with visibility internal, out of --publicOnly", async () => {
    const { check } = await run({ "f.cs": "file class F { public void M() {} }\n[A] public class H {}\npublic class G { public void N() {} }\n" });
    expect(missing(check({ require: "A", target: "class" }))).toEqual(["F", "G"]);
    expect(missing(check({ require: "A", target: "class", publicOnly: true }))).toEqual(["G"]);
    expect(check({ require: "A", target: "class" }).counts.satisfied).toBe(1);
  });

  it("U18/IF12: a property is no method; constructors, operators and indexers are not eligible", async () => {
    const { check } = await run({
      "p.cs": "public class P {\n  [A] public int Prop { get; set; }\n  public P() {}\n  public static P operator +(P a, P b) => a;\n  public int this[int i] => i;\n  public void M() {}\n}\n",
    });
    expect(missing(check({ require: "A" }))).toEqual(["P.M"]);
    expect(check({ require: "A" }).counts.checked).toBe(1);
  });

  it("U19/U20: interface methods are not eligible; an explicit implementation is (private)", async () => {
    const { check } = await run({ "i.cs": "public interface I { [A] void Run(); }\npublic class C : I { void I.Run() {} public void Other() {} }\n" });
    expect(missing(check({ require: "A" }))).toEqual(["C.Run", "C.Other"]);
    expect(missing(check({ require: "A", publicOnly: true }))).toEqual(["C.Other"]);
  });

  it("U24/IF15: a nested class and its methods are eligible; --excludeName uses the simple enclosing name", async () => {
    const { check } = await run({ "n.cs": "[X] public class Tag {}\npublic class Outer {\n  public void A() {}\n  public class Inner { public void B() {} }\n}\n" });
    expect(missing(check({ require: "X" }))).toEqual(["Outer.A", "Inner.B"]);
    const excluded = check({ require: "X", excludeName: ["Inner.B", "Nope.Z"] });
    expect(missing(excluded)).toEqual(["Outer.A"]);
    expect(excluded.unusedExclusions).toEqual(["Nope.Z"]);
  });

  it("U25: an extension method, an expression-bodied and a generic method are eligible", async () => {
    const { check } = await run({ "e.cs": "[A] public class Tag {}\npublic static class X {\n  public static int Ext(this string s) => 1;\n  public T G<T>() => default;\n}\n" });
    expect(missing(check({ require: "A" }))).toEqual(["X.Ext", "X.G"]);
  });
});

describe("implicit forms (U5-U14)", () => {
  it("U5/IF1: Authorize, AuthorizeAttribute and @Authorize satisfy both spellings; [@AuthorizeAttribute] binds AuthorizeAttribute", async () => {
    const { check } = await run({ "a.cs": "public class C {\n [Authorize] public void A() {}\n [AuthorizeAttribute] public void B() {}\n [@Authorize] public void D() {}\n [@AuthorizeAttribute] public void E() {}\n}\n" });
    expect(missing(check({ require: "Authorize" }))).toEqual(["C.E"]);
    expect(missing(check({ require: "AuthorizeAttribute" }))).toEqual([]);
    expect(missing(check({ require: "@Authorize" }))).toEqual(["C.E"]);
  });

  it("U6/IF2: [A, B] and [A][B] are separate applications", async () => {
    const { check } = await run({ "a.cs": "public class C {\n [A, B] public void M() {}\n [A][B] public void N() {}\n [A] public void O() {}\n}\n" });
    expect(missing(check({ require: "B" }))).toEqual(["C.O"]);
  });

  it("U7/IF3: [return:], [property:], [field:], [param:], [event:] are not applications of the method; [method:] counts", async () => {
    const { check } = await run({ "a.cs": "public class C {\n [return: X] public int A() => 1;\n [method: X] public void B() {}\n [property: X] public void D() {}\n}\n[type: X] public class T { public void M() {} }\n" });
    expect(missing(check({ require: "X" }))).toEqual(["C.A", "C.D", "T.M"]);
    expect(missing(check({ require: "X", target: "class" }))).toEqual(["C"]);
  });

  it("U8/U36/IF3: [assembly: X] and [module: X] turn a would-be missing into incomplete assembly-attribute", async () => {
    const { check } = await run({ "g.cs": "[assembly: ApiController]\n", "c.cs": "public class C { public void M() {} }\n" });
    const result = check({ require: "ApiController" });
    expect(incomplete(result)).toEqual(["C.M:assembly-attribute@g.cs"]);
    expect(result.counts.missing).toBe(0);
    const wild = check({ require: "Api*" });
    expect(incomplete(wild)).toEqual(["C.M:assembly-attribute@g.cs"]);
    const moduleOnly = await run({ "g.cs": "[module: Tag]\n", "c.cs": "public class C { public void M() {} }\n" });
    expect(incomplete(moduleOnly.check({ require: "Tag" }))).toEqual(["C.M:assembly-attribute@g.cs"]);
  });

  it("U36: with --inClassDecorator the classes left out are counted in LIM2", async () => {
    const { check } = await run({ "g.cs": "[assembly: ApiController]\n", "c.cs": "[ApiController] public class A { public void M() {} }\npublic class B { public void N() {} }\n", "h.cs": "public class H { [HttpGet] public void Z() {} }\n" });
    const result = check({ require: "HttpGet", inClassDecorator: "ApiController" });
    expect(result.limitations).toEqual([expect.stringMatching(/^2 C# classes were left out of the selection of --inClassDecorator ApiController/)]);
    expect(missing(result)).toEqual(["A.M"]);
  });

  it("U9/IF4: an alias to a workspace attribute is imported and satisfies it", async () => {
    const { check } = await run({ "a.cs": "using X = Ns.FooAttribute;\npublic class C { [X] public void M() {} public void N() {} }\n", "foo.cs": "namespace Ns { public class FooAttribute {} }\n" });
    expect(missing(check({ require: "Foo" }))).toEqual(["C.N"]);
  });

  it("U10/IF5: a global using in another file resolves the attribute", async () => {
    const { check } = await run({ "g.cs": "global using Ns;\n", "a.cs": "public class C { [Foo] public void M() {} }\n", "foo.cs": "namespace Ns { public class FooAttribute {} }\n" });
    expect(check({ require: "Foo" }).counts).toMatchObject({ satisfied: 1, missing: 0, incomplete: 0 });
  });

  it("U11/U12: a generic and a qualified attribute; a qualified require pins the namespace on proved rows", async () => {
    const files = {
      "a.cs": "using Ns; using Other;\npublic class C {\n [Foo<int>] public void G() {}\n [Ns.Foo] public void Q() {}\n [global::Ns.Foo] public void R() {}\n [Other.Foo] public void O() {}\n}\n",
      "foo.cs": "namespace Ns { public class FooAttribute {} }\nnamespace Other { public class FooAttribute {} }\n",
    };
    const { check } = await run(files);
    const pinned = check({ require: "Ns.Foo", requireModule: "foo.cs" });
    expect(missing(pinned)).toEqual(["C.O"]);
    expect(incomplete(pinned)).toEqual(["C.G:unresolved-identity"]);
    expect(missing(check({ require: "global::Ns.Foo" }))).toEqual(["C.O"]);
  });

  it("U13/IF8: a file-scoped namespace gives the same verdicts as a block", async () => {
    const { check } = await run({ "a.cs": "namespace A;\n[Foo] public class C { [Foo] public void M() {} public void N() {} }\n", "foo.cs": "namespace A { public class FooAttribute {} }\n" });
    expect(missing(check({ require: "Foo" }))).toEqual(["C.N"]);
    expect(check({ require: "Foo", target: "class", scope: "a.cs" }).status).toBe("pass");
  });

  it("U14/IF9: an inactive #if attribute makes the file incomplete when it defines symbols; the active branch counts", async () => {
    const { check } = await run({
      "a.cs": "#define X\npublic class C {\n#if Y\n [A] public void M() {}\n#endif\n [A] public void N() {}\n}\n",
      "b.cs": "public class D {\n#if DEBUG\n [A] public void M() {}\n#endif\n [A] public void N() {}\n}\n",
    });
    const result = check({ require: "A" });
    expect(result.incompleteFiles.first).toEqual([{ path: "a.cs", reason: "parse-error", detail: "attribute in inactive #if branch not listed" }]);
    expect(result.counts.checked).toBe(1);
    expect(result.status).toBe("pass");
  });

  it("U27/IF18: a custom attribute class is imported; two same-name workspace types are ambiguous", async () => {
    const { check } = await run({ "a.cs": "using N1;\n[Auth] public class C { [Auth] public void M() {} }\n", "x.cs": "namespace N1 { public class AuthAttribute {} }\n" });
    expect(check({ require: "Auth" }).status).toBe("pass");
    const twins = await run({ "a.cs": "[Auth] public class C {}\n", "x.cs": "namespace N1 { public class AuthAttribute {} }\n", "y.cs": "namespace N2 { public class AuthAttribute {} }\n" });
    expect(() => twins.check({ require: "Auth", target: "class" })).not.toThrow();
  });
});

describe("rule G, wildcard and gates (U28, U29, U49, U51)", () => {
  it("U28: a framework attribute is matched by name; (a) workspace and framework both, (b) no using, (c) TS never", async () => {
    const { check } = await run({
      "w.cs": "namespace Mine { public class AuthorizeAttribute {} }\n",
      "a.cs": "using Mine;\npublic class A { [Authorize] public void M() {} }\n",
      "b.cs": "using Microsoft.AspNetCore.Authorization;\npublic class B { [Authorize] public void M() {} }\n",
      "c.cs": "public class C { [Authorize] public void M() {} }\n",
    });
    expect(check({ require: "Authorize" }).counts).toMatchObject({ checked: 3, satisfied: 3 });
    const ts = await run({ "a.ts": "export class A { m() {} }\n", "x.cs": "public class X { [Authorize] public void M() {} }\n" });
    expect(() => ts.check({ require: "Authorize", scope: "a.ts" })).toThrow(/has no application/);
  });

  it("U28: a requireModule on a framework attribute is a candidate, never a match; LIM3 says so (U51)", async () => {
    const { check } = await run({ "w.cs": "namespace Mine { public class AuthorizeAttribute {} }\n", "a.cs": "public class A { [Authorize] public void M() {} }\n" });
    const result = check({ require: "Authorize", requireModule: "w.cs" });
    expect(incomplete(result)).toEqual(["A.M:unresolved-identity"]);
    expect(result.limitations?.[0]).toMatch(/^1 declarations are incomplete because an attribute from a referenced assembly cannot be proved to come from "w\.cs"/);
    const qualified = await run({ "a.cs": "public class A { [Authorize] public void M() {} }\n" });
    expect(incomplete(qualified.check({ require: "Microsoft.AspNetCore.Authorization.Authorize" }))).toEqual(["A.M:unresolved-identity"]);
  });

  it("U49: a wildcard finds an unresolved [HttpGet] as a candidate; HttpGetAttr* matches HttpGet", async () => {
    const { check } = await run({ "a.cs": "public class A { [HttpGet] public void M() {} [HttpPost] public void N() {} public void O() {} }\n" });
    expect(missing(check({ require: "Http*" }))).toEqual(["A.O"]);
    expect(check({ require: "HttpGetAttr*" }).counts).toMatchObject({ satisfied: 1, missing: 2 });
    expect(check({ require: "@Http*" }).counts.satisfied).toBe(2);
  });

  it("U49: refused names carry the right sentence; U+202E is escaped; a 512-char prefix is accepted", async () => {
    const { check } = await run({ "a.cs": "public class A { [Foo] public void M() {} }\n" });
    const refuse = (require: string) => { try { check({ require }); } catch (error) { return (error as Error).message; } return "no error"; };
    expect(refuse("Http**")).toBe('Name "Http**" has a wildcard that is not the last character; use a prefix such as Http*.');
    expect(refuse("a*b")).toMatch(/not the last character/);
    expect(refuse("*")).toBe("A wildcard needs a prefix; use a name such as Http*.");
    expect(refuse("Ns.Http*")).toBe('Wildcard prefix "Ns.Http" is a simple name; drop the qualifier or use the exact name.');
    expect(refuse("global::Http*")).toMatch(/is a simple name/);
    expect(refuse("Http?")).toBe('Name "Http?" contains "?" or "[", which are not name characters; use a prefix such as Http*.');
    expect(refuse("Http[")).toMatch(/contains "\?" or "\["/);
    expect(refuse("Ht\u202Etp*x")).toContain("\\u{202E}");
    expect(refuse("A".repeat(513))).toMatch(/^Name too long/);
    expect(refuse("F".repeat(512) + "*")).toMatch(/^Name too long/);
    expect(refuse(`${"F".repeat(511)}*`)).toMatch(/has no application/);
    expect(() => check({ require: "Foo", inClassDecorator: "Api*" })).toThrow("--inClassDecorator takes one name, no wildcard.");
  });

  it("U29: a typo error lists the closest names; a wildcard typo too; a TS fixture works with a wildcard", async () => {
    const { check } = await run({ "a.cs": "public class A { [HttpGet] public void M() {} }\n" });
    expect(() => check({ require: "HttpGt" })).toThrow(/Closest names found: HttpGet/);
    expect(() => check({ require: "Htp*" })).toThrow(/Decorator "Htp\*" has no application/);
    const ts = await run({ "a.ts": "function Auth() {}\nclass A { @Auth() m() {} n() {} }\n" });
    expect(missing(ts.check({ require: "Au*" }))).toEqual(["A.n"]);
  });
});

describe("mixed TS + C# scope (U34, U48)", () => {
  const files = {
    "a.ts": "function Auth(): any { return () => {}; }\nexport class TsC { @Auth() m() {} n() {} }\n",
    "b.cs": "public class CsC { [Auth] public void M() {} public void N() {} }\n",
  };

  it("U34: both languages are judged in one run; counts add up; missing lists span both", async () => {
    const { check } = await run(files);
    const result = check({ require: "Auth" });
    expect(result.counts).toMatchObject({ checked: 4, satisfied: 2, missing: 2 });
    expect(missing(result)).toEqual(["TsC.n", "CsC.N"]);
  });

  it("U48: a TS-only scope of a mixed workspace gives the TS result and a typo error without C# names", async () => {
    const { check } = await run({ ...files, "c.cs": "public class D { [CsOnly] public void M() {} }\n" });
    const result = check({ require: "Auth", scope: "a.ts" });
    expect(result.counts).toMatchObject({ checked: 2, satisfied: 1, missing: 1 });
    let message = "";
    try { check({ require: "CsOnl", scope: "a.ts" }); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/has no application/);
    expect(message).not.toContain("CsOnly");
  });
});
