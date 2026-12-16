import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { WorkspaceBase, WorkspaceClass } from "@/analyzer/callgraph/decoratorClassIndex";
import { CSHARP_KNOWN_FRAMEWORK_BASES, InheritanceIndex, mergePartials, MAX_PARTIAL_PARTS } from "@/analyzer/callgraph/decoratorInheritance";
import { isCandidate, isMatch, isUnprovableGlobal, requirementOf, validateRequiredName } from "@/analyzer/callgraph/decoratorRequirement";
import type { StoredRow } from "@/analyzer/callgraph/decoratorQuery";
import { rowsOf, indexed, type Harness } from "./csharpAttributeHarness";
import { CLI } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";
import { normalizePath } from "@/shared/path";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-ccm-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

async function members(source: string) {
  const indexer = await indexed(harness, { "a.cs": source });
  open.push(indexer);
  const db = indexer.getDb();
  const rows = db.exec("SELECT ordinal, kind, name, class_name, visibility, line, col, class_line, class_col, container, arity, partial_key, is_override FROM class_members ORDER BY ordinal")[0]?.values ?? [];
  const bases = db.exec("SELECT class_ordinal, ordinal, qualifier, name, arity FROM class_bases ORDER BY class_ordinal, ordinal")[0]?.values ?? [];
  return { indexer, rows, bases, root: harness.root };
}

describe("extractCsharpClassMembers (spec 4.1)", () => {
  it("stores class and method rows with visibility words, container, arity, partial key and override", async () => {
    const { rows } = await members("namespace N.M {\n public partial class A<T> {\n  internal void X() {}\n  protected internal void Y() {}\n  private protected void Z() {}\n  void W() {}\n  public override string ToString() => \"\";\n  public partial void P(ref int a, params string[] b);\n }\n}\n");
    expect(rows.map((r) => [r[1], r[2], r[4]])).toEqual([
      ["class", "A", "public"], ["method", "X", "internal"], ["method", "Y", "protected internal"], ["method", "Z", "private protected"], ["method", "W", "private"], ["method", "ToString", "public"], ["method", "P", "public"],
    ]);
    expect(rows[0].slice(9, 12)).toEqual(["N.M", 1, JSON.stringify(["N.M", "A", 1])]);
    expect(rows[5][12]).toBe(1);
    expect(rows[6][11]).toBe(JSON.stringify(["N.M", "A", 1, "P", 0, "ref:int,params:string[]"]));
  });

  it("U30: every class and method attribute has a member at its declaration position; struct, interface, enum, delegate and local functions have none", async () => {
    const source = [
      "[A] public class C { [A] public void M() {} [A] public int P { get; } [A] public int F; [A] public event System.Action E; [A] public C() {} [A] ~C() {} [A] public static C operator +(C a, C b) => a; }",
      "[A] public record R(int X) { [A] public void N() {} }",
      "[A] public struct S { [A] public void O() {} }",
      "[A] public interface I { [A] void Q(); }",
      "[A] public enum E2 { [A] X }",
      "[A] public delegate void D();",
      "public class L { void Host() { [A] void Local() {} } }",
    ].join("\n");
    const { indexer, rows } = await members(source);
    const root = normalizePath(harness.root);
    const memberKeys = new Set(rows.map((r) => `${r[5]}:${r[6]}`));
    const names = new Set(rows.map((r) => String(r[2])));
    for (const application of rowsOf(indexer, root).filter((row) => row.target === "class" || row.target === "method")) {
      const eligible = ["C", "M", "R", "N"].includes(application.declaration ?? "");
      expect(memberKeys.has(`${application.declLine}:${application.declCol}`), String(application.declaration)).toBe(eligible);
    }
    expect([...names].sort()).toEqual(["C", "Host", "L", "M", "N", "R"]);
  });

  it("records the base list in source order: plain, qualified, rooted, alias, generic, primary-constructor and unknown forms", async () => {
    const { bases } = await members("class A : B, N.C, global::N.D, M::E, F<int, string>, G<>.H, I\n{ }\nrecord R(int X) : Base(X), J;\nclass K(int x) : Base(x), @L { }\nclass O : object {}\n");
    expect(bases.filter((b) => b[0] === 0).map((b) => [b[2], b[3], b[4]])).toEqual([
      [null, "B", 0], ["N", "C", 0], ["global::N", "D", 0], ["M::", "E", 0], [null, "F", 2], ["G", "H", 0], [null, "I", 0],
    ]);
    expect(bases.filter((b) => b[0] === 1).map((b) => [b[2], b[3]])).toEqual([[null, "Base"], [null, "J"]]);
    expect(bases.filter((b) => b[0] === 2).map((b) => [b[2], b[3]])).toEqual([[null, "Base"], [null, "L"]]);
    expect(bases.filter((b) => b[0] === 3).map((b) => [b[2], b[3]])).toEqual([[null, "object"]]);
  });
});

const cls = (name: string, over: Partial<WorkspaceClass> = {}): WorkspaceClass => ({ path: "/w/a.cs", ordinal: 0, name, container: "", arity: 0, partialKey: null, line: 1, col: 1, ...over });
const base = (name: string, over: Partial<WorkspaceBase> = {}): WorkspaceBase => ({ path: "/w/a.cs", classOrdinal: 0, ordinal: 0, qualifier: null, name, arity: 0, ...over });

describe("InheritanceIndex and mergePartials (spec 4.5, 4.6)", () => {
  it("a chain is walked once per node without recursion; the outcome reports the first carrier", () => {
    const classes = Array.from({ length: 5000 }, (_, i) => cls(`C${i}`, { ordinal: i, line: i + 1 }));
    const bases = Array.from({ length: 4999 }, (_, i) => base(`C${i}`, { classOrdinal: i + 1 }));
    const index = new InheritanceIndex(classes, bases, { unreliable: false });
    const walk = index.walker((node) => node.name === "C10");
    expect(walk(index.classAt("/w/a.cs", 5000, 1) as never).carries).toBe("C10");
    expect(index.expansions).toBeLessThanOrEqual(5000);
    expect(walk(index.classAt("/w/a.cs", 5, 1) as never)).toMatchObject({ carries: null, cut: false, external: false });
  });

  it("an unreliable read cuts every outcome; a cycle and an over-part node are cut", () => {
    const classes = [cls("A", { ordinal: 0, line: 1 }), cls("B", { ordinal: 1, line: 2 })];
    const bases = [base("B", { classOrdinal: 0 }), base("A", { classOrdinal: 1 })];
    expect(new InheritanceIndex(classes, bases, { unreliable: true }).walker(() => false)(new InheritanceIndex(classes, bases, { unreliable: true }).classAt("/w/a.cs", 1, 1) as never).cut).toBe(true);
    const index = new InheritanceIndex(classes, bases, { unreliable: false });
    expect(index.walker(() => false)(index.classAt("/w/a.cs", 1, 1) as never).cut).toBe(true);
    const parts = Array.from({ length: MAX_PARTIAL_PARTS + 1 }, (_, i) => cls("P", { ordinal: i, line: i + 1, partialKey: "k" }));
    const many = new InheritanceIndex(parts, [], { unreliable: false });
    expect(many.walker(() => false)(many.classAt("/w/a.cs", 1, 1) as never).cut).toBe(true);
  });

  it("level resolution: a nested container, a qualified name, a rooted name and a missing name", () => {
    const classes = [
      cls("Base", { ordinal: 0, container: "N", line: 1 }), cls("Base", { ordinal: 1, container: "", line: 2 }), cls("Inner", { ordinal: 2, container: "N.Outer", line: 3 }),
      cls("D", { ordinal: 3, container: "N.Outer", line: 4 }), cls("E", { ordinal: 4, container: "Z", line: 5 }), cls("F", { ordinal: 5, container: "Z", line: 6 }),
    ];
    const bases = [
      base("Base", { classOrdinal: 3 }), base("Base", { classOrdinal: 4, qualifier: "N" }), base("Base", { classOrdinal: 5, qualifier: "global::N" }),
    ];
    const index = new InheritanceIndex(classes, bases, { unreliable: false });
    const carrier = (name: string, container: string) => (node: { name: string; container: string }) => node.name === name && node.container === container;
    // D (container N.Outer) reaches N.Base through the enclosing namespace; E and F pin N.Base by qualifier.
    for (const line of [4, 5, 6]) expect(index.walker(carrier("Base", "N"))(index.classAt("/w/a.cs", line, 1) as never), String(line)).toMatchObject({ carries: "N.Base", external: false });
    expect(index.walker(carrier("Base", ""))(index.classAt("/w/a.cs", 4, 1) as never).carries).toBeNull();
  });

  it("every listed framework base has its inheritable attributes, and only those", () => {
    expect(Object.keys(CSHARP_KNOWN_FRAMEWORK_BASES).sort()).toEqual(["ComponentBase", "Controller", "ControllerBase", "PageModel", "object"]);
    expect(CSHARP_KNOWN_FRAMEWORK_BASES.ControllerBase).toEqual(["Controller"]);
    expect(CSHARP_KNOWN_FRAMEWORK_BASES.PageModel).toEqual(["PageModel"]);
    expect(CSHARP_KNOWN_FRAMEWORK_BASES.ComponentBase).toEqual([]);
  });

  it("mergePartials: one group per key, parts outside the scope or unclean set unread, a method with one part is unread, 65 parts are unread", () => {
    const part = (path: string, key: string, kind: "class" | "method" = "class") => ({ path, kind, line: 1, col: 1, partialKey: key });
    const merged = mergePartials<string>({
      scope: [part("/w/a.cs", "K"), part("/w/b.cs", "K"), part("/w/c.cs", "S", "method"), part("/w/bad.cs", "U"), part("/w/bad2.cs", "U")],
      classes: [cls("X", { path: "/w/z.cs", partialKey: "K", line: 1, col: 1 })], methods: [], classesUnreliable: false, methodsUnreliable: false,
      scopePaths: new Set(["/w/a.cs", "/w/b.cs", "/w/c.cs", "/w/bad.cs", "/w/bad2.cs"]), isClean: (filePath) => !filePath.startsWith("/w/bad"),
      rowsAt: (kind, filePath) => [`${kind}@${filePath}`],
    });
    expect(merged.classes.get("K")).toMatchObject({ unread: true, report: "/w/a.cs\u00001\u00001" });
    expect(merged.classes.get("K")?.rows).toEqual(["class@/w/a.cs", "class@/w/b.cs", "class@/w/z.cs"]);
    expect(merged.methods.get("S")?.unread).toBe(true);
    expect(merged.classes.get("U")).toMatchObject({ unread: true, report: null });
    const many = mergePartials<string>({
      scope: Array.from({ length: MAX_PARTIAL_PARTS + 1 }, (_, i) => part(`/w/p${i}.cs`, "M")), classes: [], methods: null, classesUnreliable: false, methodsUnreliable: false,
      scopePaths: new Set(), isClean: () => true, rowsAt: () => [],
    });
    expect(many.classes.get("M")).toMatchObject({ unread: true });
    expect(many.classes.get("M")?.parts).toHaveLength(MAX_PARTIAL_PARTS);
  });
});

const row = (over: Partial<StoredRow>): StoredRow => ({
  rowid: 1, path: "/w/a.cs", target: "method", declaration: "M", className: "C", isStatic: false, visibility: "public", spelled: "Authorize", isCall: false, kind: "global", name: "Authorize",
  module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: null, reason: null, resolvedType: null, unreadable: false, arguments: "", argumentCount: null, capped: false,
  decoratorLine: 1, decoratorCol: 1, declarationLine: 1, declarationCol: 1, ...over,
});

describe("Requirement: rule G, wildcard, candidates (spec 4.3, 4.4)", () => {
  it("a reasonless global C# row is a match; with a reason, a module or an unproved qualifier it is a candidate", () => {
    const required = requirementOf("Authorize", undefined);
    expect(isMatch(row({}), required, "/w")).toBe(true);
    expect(isCandidate(row({ reason: "using static not read" }), required, "/w")).toBe(true);
    expect(isMatch(row({ reason: "using static not read" }), required, "/w")).toBe(false);
    const inModule = requirementOf("Authorize", "x.cs");
    expect(isMatch(row({}), inModule, "/w")).toBe(false);
    expect(isCandidate(row({}), inModule, "/w")).toBe(true);
    expect(isUnprovableGlobal(row({}), inModule)).toBe(true);
    const qualified = requirementOf("Ns.Authorize", undefined);
    expect(isMatch(row({}), qualified, "/w")).toBe(false);
    expect(isUnprovableGlobal(row({}), qualified)).toBe(true);
    expect(isMatch(row({ spelled: "Ns.Authorize" }), qualified, "/w")).toBe(true);
  });

  it("a TS global row never matches; a resolved row of another qualifier is neither match nor candidate", () => {
    const required = requirementOf("Authorize", undefined);
    expect(isMatch(row({ path: "/w/a.ts" }), required, "/w")).toBe(false);
    expect(isCandidate(row({ path: "/w/a.ts" }), required, "/w")).toBe(true);
    const qualified = requirementOf("Ns.Authorize", undefined);
    const other = row({ kind: "imported", reason: "project scope not checked", resolvedType: "Other.AuthorizeAttribute", module: "/w/o.cs", spelled: "Authorize" });
    expect(isMatch(other, qualified, "/w")).toBe(false);
    expect(isCandidate(other, qualified, "/w")).toBe(false);
  });

  it("a wildcard matches by prefix, C# also with the Attribute suffix; validation refuses the bad forms", () => {
    const wildcard = requirementOf("HttpGetAttr*", undefined);
    expect(isMatch(row({ name: "HttpGet", spelled: "HttpGet" }), wildcard, "/w")).toBe(true);
    expect(isMatch(row({ name: "HttpGet", spelled: "HttpGet", path: "/w/a.ts" }), wildcard, "/w")).toBe(false);
    expect(requirementOf("@Http*", undefined)).toMatchObject({ prefix: "Http", name: "Http" });
    for (const bad of ["*", "a*b", "Http**", "Ns.Http*", "Http?", "Http[", "::*", "x y*"]) expect(() => validateRequiredName(bad, "require", CLI), bad).toThrow();
    expect(() => validateRequiredName("Http*", "require", CLI)).not.toThrow();
    expect(() => validateRequiredName("Http*", "inClassDecorator", CLI)).toThrow("--inClassDecorator takes one name, no wildcard.");
  });
});
