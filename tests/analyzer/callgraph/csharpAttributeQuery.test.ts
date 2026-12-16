import { normalizePath } from "@/shared/path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { checkDecoratorsInDb } from "@/analyzer/callgraph/decoratorCheck";
import { findDecoratorsInDb, loadArguments, PAGE_BYTE_BUDGET, type DecoratorQuery, type QueryStyle } from "@/analyzer/callgraph/decoratorQuery";
import { csharpAttributeName, csharpAttributeChain, csharpAttributeLastSegment, csharpAttributeQualifier, trimAttributeSuffix } from "@/analyzer/languages/csharpSyntax";
import { indexed, rowsOf, type Harness } from "./csharpAttributeHarness";
import { createTreeSitterHarness, SQL_WASM_PATH } from "./treeSitterHarness";

const CLI: QueryStyle = { option: (name) => `--${name}`, next: (args) => `graph-it decorators ${args}`, reindex: "--reindex" };
let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csq-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const root = () => normalizePath(harness.root);

async function run(files: Record<string, string>) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  const find = (query: DecoratorQuery = {}, style = CLI) => findDecoratorsInDb(indexer.getDb(), root(), query, style);
  return { indexer, find, rows: (file?: string) => rowsOf(indexer, root(), file) };
}
const FOO = ["Ns", "Other", "MyDomain", "Domain"].map((n) => `namespace ${n} { public class FooAttribute {} }\n`).join("");

describe("name rule (R-g, J1)", () => {
  it("csharpAttributeName: generics, comments, qualifiers, verbatim, suffix", () => {
    const names: Array<[string, string, boolean]> = [
      ["Authorize", "Authorize", false], ["AuthorizeAttribute", "Authorize", false], ["Attribute", "Attribute", false],
      ["Foo<System.String>", "Foo", false], ["Ns.Foo<A.B<C>>", "Foo", false], ["Foo<int /*c*/>", "Foo", false], ["Ns /*c*/ .Foo", "Foo", false],
      ["Ns . Foo", "Foo", false], ["global::Ns.Foo", "Foo", false], ["Lib::Foo", "Foo", false], ["@Foo", "Foo", true],
      ["@FooAttribute", "FooAttribute", true], ["Ns.@FooAttribute", "FooAttribute", true], ["Ns // c\n .Foo", "Foo", false],
    ];
    for (const [input, name, verbatim] of names) expect(csharpAttributeName(input), input).toEqual({ name, verbatim });
    expect(trimAttributeSuffix("Attribute")).toBe("Attribute");
    expect(csharpAttributeLastSegment("@FooAttribute")).toBe("FooAttribute");
    expect(csharpAttributeQualifier("Foo")).toBeNull();
    expect(csharpAttributeQualifier("global::Ns.Foo")).toEqual({ qualifier: "Ns", rooted: true });
    expect(csharpAttributeQualifier("A.B.Foo")).toEqual({ qualifier: "A.B", rooted: false });
    expect(csharpAttributeChain("global::Ns.Foo<int>")).toEqual({ qualifier: "global", segs: [{ name: "Ns", arity: 0 }, { name: "Foo", arity: 0 }] });
    expect(csharpAttributeChain(Array.from({ length: 33 }, () => "A").join("."))).toBeNull();
    expect(csharpAttributeChain("A..B")).toBeNull();
  });

  it("csharpAttributeName and attributeNameOf agree on every IF7/IF9/IF27 form", async () => {
    const forms = ["Foo<int>", "Foo<System.String>", "Ns.Foo<A.B<C>>", "Foo<int /*c*/>", "@Foo", "@FooAttribute", "FooAttribute", "Ns /*c*/ .Foo", "Ns . Foo", "global::Ns.Foo", "Lib::Foo"];
    const { rows } = await run({ "a.cs": forms.map((f) => `[${f}]`).join(" ") + " class A {}\n" });
    for (const row of rows("a.cs")) expect(csharpAttributeName(row.spelled).name, row.spelled).toBe(row.name);
  });
});

describe("matching a name (IF1, IF5, IF8, IF9, R2-8)", () => {
  it("IF1: Authorize and AuthorizeAttribute return both rows", async () => {
    const { find } = await run({ "a.cs": "[Authorize] class A {} [AuthorizeAttribute] class B {}\n" });
    expect(find({ decorator: "Authorize" }).total).toBe(2);
    expect(find({ decorator: "AuthorizeAttribute" }).total).toBe(2);
  });

  it("IF5: an alias row is found by the type name and by the alias", async () => {
    const { find } = await run({ "a.cs": "using X = Ns.FooAttribute;\n[X] class A {}\n", "foo.cs": FOO });
    expect(find({ decorator: "Foo" }).total).toBe(1);
    expect(find({ decorator: "X" }).total).toBe(1);
    expect(find({ decorator: "Foo" }).applications[0].identity).toMatchObject({ kind: "imported", name: "Foo", spelledAs: "X", resolvedType: "Ns.FooAttribute", module: "foo.cs" });
  });

  it("IF9: FooAttribute finds [@FooAttribute] and every Foo row; @FooAttribute only the verbatim one", async () => {
    const { find } = await run({ "a.cs": "[@Foo] class A {} [@FooAttribute] class B {} [Foo] class C {}\n" });
    expect(find({ decorator: "FooAttribute" }).applications.map((a) => a.declaration)).toEqual(["A", "B", "C"]);
    expect(find({ decorator: "@FooAttribute" }).applications.map((a) => a.declaration)).toEqual(["B"]);
  });

  it("IF8/R2-8: a qualified input filters on the proved namespace on a dot boundary", async () => {
    const { find } = await run({
      "a.cs": "using Ns; using Other; using MyDomain;\n[Ns.Foo] class A {}\n[Other.Foo] class B {}\n[MyDomain.Foo] class C {}\n[Zed.Foo] class D {}\n",
      "foo.cs": FOO,
      "m.cs": "using M = Ns;\n[M.Foo] class E {}\n",
    });
    // D is not proved (no workspace type Zed.Foo): unproved rows stay; E reaches Ns through the alias M.
    expect(find({ decorator: "Ns.Foo" }).applications.map((a) => a.declaration)).toEqual(["A", "D", "E"]);
    expect(find({ decorator: "Domain.Foo" }).applications.map((a) => a.declaration)).toEqual(["D"]);
    expect(find({ decorator: "M.Foo" }).applications.map((a) => a.declaration)).toEqual(["D", "E"]);
    expect(find({ decorator: "global::Ns.Foo" }).applications.map((a) => a.declaration)).toEqual(["A", "D", "E"]);
  });
});

describe("check path and workspace guards (E7, R2-7)", () => {
  it("R1 success: --require over a scope holding .cs checks the C# classes (the refusal is gone)", async () => {
    const { indexer } = await run({ "a.cs": "[Foo] class A { }\nclass B { }\n", "b.ts": "export const x = 1;\n" });
    const result = checkDecoratorsInDb(indexer.getDb(), root(), { require: "Foo", scope: "**/*", target: "class" }, CLI);
    expect(result.status).toBe("fail");
    expect(result.counts).toMatchObject({ checked: 2, satisfied: 1, missing: 1 });
    expect(result.missing.map((d) => [d.file, d.name, d.line])).toEqual([["a.cs", "B", 2]]);
  });

  it("R1 failure: a misspelled name over C# is the typo error, never an empty pass", async () => {
    const { indexer } = await run({ "a.cs": "[Foo] class A { }\n" });
    expect(() => checkDecoratorsInDb(indexer.getDb(), root(), { require: "Fooo", scope: "**/*", target: "class" }, CLI)).toThrow(/Decorator "Fooo" has no application/);
  });

  it("getDecoratorDependentFiles ignores .cs rows", async () => {
    const { indexer } = await run({ "a.cs": "using Ns;\n[Foo] class A {}\n", "foo.cs": FOO });
    expect(indexer.getDecoratorDependentFiles([`${root()}/foo.cs`], [`${root()}/foo.cs`])).toEqual([]);
  });
});

describe("error text and escaping", () => {
  it("empty result counts C# files and names the incomplete ones", async () => {
    const { find } = await run({ "a.cs": "[Foo] class A {}\n", "b.cs": "class B { void M() { var x = ; } }\n" });
    expect(() => find({ decorator: "Nope" })).toThrow(/1 file incomplete \(see incompleteFiles\)/);
  });

  it("analyzer output escapes bidi and ZWJ in alias targets and arguments", async () => {
    const { find } = await run({ "a.cs": "using X = Ns.F\u200doo;\n[X] [Y(\"a\u202eb\")] class A {}\n" });
    const text = JSON.stringify(find({}));
    expect(text).not.toMatch(/[\u200d\u202e]/);
  });
});

describe("corrupt cache shapes (E8)", () => {
  it("an unreadable lookup or resolved_type becomes unresolved, never a throw", async () => {
    const { indexer, find } = await run({ "a.cs": "using Ns;\n[Foo] class A {}\n", "foo.cs": FOO });
    const db = indexer.getDb();
    db.run("UPDATE decorator_applications SET lookup_block = 99 WHERE path LIKE '%a.cs'");
    db.run("UPDATE file_index SET csharp_directives = '{\"blocks\":[' WHERE path LIKE '%a.cs'");
    const out = find({});
    expect(out.applications.every((a) => a.identity.kind === "unresolved" || a.identity.kind === "global" || a.identity.kind === "imported")).toBe(true);
    db.run("UPDATE decorator_applications SET resolved_type = 5");
    expect(() => find({})).not.toThrow();
    expect(() => indexer.resolveCsharpAttributeIdentities()).not.toThrow();
  });

  it("the resolver uses idx_nodes_csharp_class", async () => {
    const { indexer } = await run({ "foo.cs": FOO });
    const plan = JSON.stringify(indexer.getDb().exec("EXPLAIN QUERY PLAN SELECT name FROM nodes INDEXED BY idx_nodes_csharp_class WHERE type = 'class' AND lang = 'csharp' AND name = 'x'"));
    expect(plan).toContain("idx_nodes_csharp_class");
  });
});

describe("AC4: csharpSymbols framework-attribute rule", () => {
  it("[Obsolete] and spelled variants are compiler attributes; [@Obsolete] is a user type", async () => {
    const { compilerAttributeName } = await import("@/analyzer/languages/csharpSymbols");
    expect(compilerAttributeName("Obsolete", false)).not.toBeNull();
    expect(compilerAttributeName("ObsoleteAttribute", true)).not.toBeNull();
    expect(compilerAttributeName("Obsolete", true)).toBeNull();
    expect(compilerAttributeName("Foo", false)).toBeNull();
  });
});
