import { normalizePath } from "@/shared/path";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { CLASS_SELECT } from "@/analyzer/callgraph/csharpAttributeResolve";
import type { DecoratorApplicationRow, FileDecorators } from "@/analyzer/callgraph/decoratorTypes";
import { findDecoratorsInDb, PAGE_BYTE_BUDGET, type DecoratorQuery, type QueryStyle } from "@/analyzer/callgraph/decoratorQuery";
import { NameUseSymbolAnalyzer } from "@/analyzer/languages/NameUseSymbolAnalyzer";
import { indexed, rowsOf, type Harness } from "./csharpAttributeHarness";
import { createTreeSitterHarness, SQL_WASM_PATH } from "./treeSitterHarness";

const CLI: QueryStyle = { option: (name) => `--${name}`, next: (args) => `graph-it decorators ${args}`, reindex: "--reindex" };
let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csr3-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const root = () => normalizePath(harness.root);
const fileOf = (name: string) => `${root()}/${name}`;
async function run(files: Record<string, string>) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  const find = (query: DecoratorQuery = {}) => findDecoratorsInDb(indexer.getDb(), root(), query, CLI);
  return { indexer, find, rows: (file?: string) => rowsOf(indexer, root(), file) };
}

/** A C# row as the extractor hands it to the indexer, for tests that need thousands of rows without parsing. */
const rowAt = (ordinal: number, name: string, args: DecoratorApplicationRow["arguments"] = []): DecoratorApplicationRow => ({
  ordinal, target: "class", declaration: "C", className: null, isStatic: false, visibility: "internal", spelled: name, isCall: false,
  identity: { kind: "unresolved", name, module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: [], reason: "identity not resolved yet" },
  arguments: args, decoratorLine: ordinal + 1, decoratorCol: 1, declarationLine: 1, declarationCol: 1, lookup: { block: 0, container: "" },
});
const fileRows = (rows: DecoratorApplicationRow[]): FileDecorators => ({
  applications: rows, members: [], parseError: null, csharp: { blocks: [{ ns: "", parent: -1, usings: [], aliases: [] }], global: null },
});
const classNode = (file: string, name: string, lang: "csharp" | "typescript" | "java" = "csharp") => ({
  id: `${file}:${name}:1`, name, type: "class" as const, lang, path: file, folder: root(), startLine: 1, endLine: 1, startCol: 0, isExported: true, owner: "",
});
const longArgs = (count: number, chars: number): DecoratorApplicationRow["arguments"] =>
  Array.from({ length: count }, () => ({ status: "resolved" as const, value: "x".repeat(chars), text: JSON.stringify("x".repeat(chars)) }));

describe("B13: page bytes", () => {
  it("100 C# rows with 500-char arguments are cut at the 256 KB page, with a nextOffset that continues it", async () => {
    const arg = `"${"x".repeat(500)}"`;
    const attrs = `[A(${Array.from({ length: 10 }, () => arg).join(", ")})] class C {}\n`;
    const { find } = await run(Object.fromEntries(Array.from({ length: 10 }, (_, f) => [`p${f}.cs`, attrs.repeat(10)])));
    const page = find({ limit: 100 });
    expect(page.total).toBe(100);
    expect(page.truncated).toBe(true);
    expect(page.returned).toBeLessThan(100);
    expect(page.nextOffset).toBe(page.returned);
    expect(Buffer.byteLength(JSON.stringify(page.applications), "utf8")).toBeLessThanOrEqual(PAGE_BYTE_BUDGET + 8 * 1024);
    const rest = find({ limit: 100, offset: page.nextOffset ?? 0 });
    expect(page.returned + rest.returned).toBeLessThanOrEqual(100);
    expect(rest.applications[0].arguments).toHaveLength(10);
  });
});

describe("B17: arguments are read for the page only", () => {
  it.each([200, 2000])("%i rows: the arguments read names the page's rowids, never the scope's", async (count) => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    const file = fileOf("many.cs");
    indexer.indexFile([classNode(file, "C")], [], file, "csharp", 1, fileRows(Array.from({ length: count }, (_, i) => rowAt(i, "A", longArgs(1, 100)))));
    indexer.resolveCsharpAttributeIdentities();
    const db = indexer.getDb();
    const exec = vi.spyOn(db, "exec");
    const page = findDecoratorsInDb(db, root(), { limit: 5 }, CLI);
    expect(page.returned).toBe(5);
    const reads = exec.mock.calls.filter(([sql]) => sql.includes("arguments") && sql.includes("rowid IN"));
    expect(reads).toHaveLength(1);
    expect(reads[0][1]).toHaveLength(5);
    const lightReads = exec.mock.calls.filter(([sql]) => sql.includes("FROM decorator_applications") && !sql.includes("rowid IN"));
    expect(lightReads.length).toBeGreaterThan(0);
    for (const [sql] of lightReads) expect(sql).not.toMatch(/\barguments\b/);
  });
});

describe("R2-10: a TS page keeps its bytes (golden, as on main)", () => {
  const TS = 'import { Component } from "@angular/core";\n@Component({ selector: "a-b", items: [1, 2], flag: true }) export class A {}\n';
  it("one row serialises with the same keys, order and content", async () => {
    const { find } = await run({ "a.ts": TS });
    const [view] = find({ decorator: "Component" }).applications;
    expect(JSON.stringify(view)).toBe(JSON.stringify({
      file: "a.ts", decorator: "Component", call: true, target: "class", declaration: "A", className: null, static: false, visibility: null,
      identity: { kind: "imported", name: "Component", spelledAs: "Component", module: "@angular/core", importedFrom: "@angular/core", specifier: "@angular/core", via: [], reason: null },
      arguments: [{ status: "resolved", value: { selector: { status: "resolved", value: "a-b" }, items: { status: "resolved", value: [{ status: "resolved", value: 1 }, { status: "resolved", value: 2 }] }, flag: { status: "resolved", value: true } }, text: '{ selector: "a-b", items: [1, 2], flag: true }' }],
      decoratorLocation: { line: 2, column: 1 }, declarationLocation: { line: 2, column: 73 },
    }));
  });

  it("a page cut by the byte budget returns the same returned, truncated and nextOffset", async () => {
    const big = `@Dec(${Array.from({ length: 10 }, () => `"${"y".repeat(500)}"`).join(", ")}) export class C {}\n`;
    const { find } = await run(Object.fromEntries(Array.from({ length: 10 }, (_, f) => [`t${f}.ts`, `import { Dec } from "lib";\n${big.repeat(10)}`])));
    const page = find({ decorator: "Dec", limit: 100 });
    expect({ total: page.total, returned: page.returned, truncated: page.truncated, nextOffset: page.nextOffset }).toEqual({ total: 100, returned: 38, truncated: true, nextOffset: 38 });
  });
});

describe("mixed TS + C# scope", () => {
  const TS = 'import { Dec } from "lib";\n@Dec("a") export class T {}\n';
  const CS = "[Dec(\"a\")] class T {}\n";
  it("totals, identities and rows equal the TS-only plus the C#-only run", async () => {
    const mixed = await run({ "m.ts": TS, "m.cs": CS });
    const tsOnly = await run({ "m.ts": TS });
    const csOnly = await run({ "m.cs": CS });
    const all = mixed.find({});
    expect(all.total).toBe(tsOnly.find({}).total + csOnly.find({}).total);
    expect(all.total).toBe(2);
    expect(all.applications.map((a) => [a.file, a.identity.kind])).toEqual([["m.cs", "global"], ["m.ts", "imported"]]);
    expect(mixed.find({ decorator: "Dec" }).total).toBe(2);
    expect(all.identities).toHaveLength(tsOnly.find({}).identities.length + csOnly.find({}).identities.length);
  });
});

describe("schema 24: a v23 cache is rebuilt", () => {
  async function saved(prepare: (indexer: CallGraphIndexer) => void): Promise<boolean> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gil-cgdb-24-"));
    const indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
    try {
      prepare(indexer);
      const dbPath = path.join(dir, "callgraph.db");
      await indexer.saveToFile(dbPath);
      const fresh = new CallGraphIndexer(SQL_WASM_PATH);
      try {
        return await fresh.loadFromFile(dbPath);
      } finally {
        fresh.dispose();
      }
    } finally {
      indexer.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  it("a v24 cache loads; version 23 is refused", async () => {
    expect(await saved(() => undefined)).toBe(true);
    expect(await saved((indexer) => indexer.getDb().run("UPDATE metadata SET value = '23' WHERE key = 'schema_version'"))).toBe(false);
  });

  it("a cache stamped 24 but lacking an object of schema 24 is refused by the schema reference", async () => {
    expect(await saved((indexer) => indexer.getDb().run("DROP INDEX idx_nodes_csharp_class"))).toBe(false);
    expect(await saved((indexer) => indexer.getDb().run("CREATE INDEX idx_foreign ON nodes(lang)"))).toBe(false);
  });
});

describe("AC4: the framework-attribute rule end to end", () => {
  const analyzer = new NameUseSymbolAnalyzer("csharp", process.cwd());
  const SOURCE = `public class A
{
    [Foo<int>] public void Generic() {}
    [Obsolete] [Fact] public void Both() {}
    [Obsolete] public void Old() {}
    [global::Obsolete] public void Qualified() {}
    [ObsoleteAttribute] public void Suffixed() {}
    [@ObsoleteAttribute] public void VerbatimSuffixed() {}
    [@Obsolete] public void UserType() {}
}
`;
  it("[Foo<int>], [Obsolete][Fact] and [@Obsolete] are decorated; the compiler spellings are dead-code candidates", async () => {
    await analyzer.ensureInitialized();
    const { symbols } = analyzer.analyzeFileContent("/ws/src/A.cs", SOURCE);
    const decorated = Object.fromEntries(symbols.filter((s) => s.id.startsWith("/ws/src/A.cs:A.")).map((s) => [s.id.replace("/ws/src/A.cs:A.", ""), s.isDecorated ?? false]));
    expect(decorated).toEqual({ Generic: true, Both: true, Old: false, Qualified: false, Suffixed: false, VerbatimSuffixed: false, UserType: true });
  });

  it("find_decorators lists the [Obsolete] rows of the same file under the same names", async () => {
    const { find } = await run({ "ac4.cs": SOURCE });
    expect(find({ decorator: "Obsolete" }).applications.map((a) => a.declaration)).toEqual(["Both", "Old", "Qualified", "Suffixed", "UserType"]);
    expect(find({ decorator: "@ObsoleteAttribute" }).applications.map((a) => a.declaration)).toEqual(["VerbatimSuffixed"]);
    expect(find({ decorator: "Foo" }).applications.map((a) => [a.declaration, a.decorator])).toEqual([["Generic", "Foo"]]);
  });
});

describe("the identity write is chunked", () => {
  it("5,000 rows with one identity are written in UPDATEs of at most 400 rowids", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    const file = fileOf("big.cs");
    indexer.indexFile([classNode(file, "C")], [], file, "csharp", 1, fileRows(Array.from({ length: 5000 }, (_, i) => rowAt(i, "A"))));
    const run = vi.spyOn(indexer.getDb(), "run");
    expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "all", rows: 5000, changed: 5000 });
    const updates = run.mock.calls.filter(([sql]) => sql.startsWith("UPDATE decorator_applications SET identity_kind"));
    expect(updates).toHaveLength(Math.ceil(5000 / 400));
    for (const [sql, params] of updates) {
      expect(sql.match(/\?/g)?.length).toBe((params as unknown[]).length);
      expect((params as unknown[]).length).toBeLessThanOrEqual(8 + 400);
    }
    const kinds = indexer.getDb().exec("SELECT identity_kind, COUNT(*) FROM decorator_applications GROUP BY 1")[0].values;
    expect(kinds).toEqual([["global", 5000]]);
  });
});

describe("the class read uses idx_nodes_csharp_class", () => {
  it("with thousands of class nodes of other languages, the plan names the partial index and never idx_nodes_type", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    indexer.beginBatch();
    for (let f = 0; f < 50; f++) {
      const file = fileOf(`other${f}.ts`);
      indexer.indexFile(Array.from({ length: 100 }, (_, i) => classNode(file, `K${f}_${i}`, f % 2 === 0 ? "typescript" : "java")), [], file, f % 2 === 0 ? "typescript" : "java", 1);
    }
    const cs = fileOf("x.cs");
    indexer.indexFile([classNode(cs, "FooAttribute")], [], cs, "csharp", 1, fileRows([rowAt(0, "Foo")]));
    indexer.commitBatch();
    indexer.resolveCsharpAttributeIdentities();
    const plan = JSON.stringify(indexer.getDb().exec(`EXPLAIN QUERY PLAN ${CLASS_SELECT} AND name = ?`, ["FooAttribute"]));
    expect(plan).toContain("idx_nodes_csharp_class");
    expect(plan).not.toContain("idx_nodes_type");
    expect(rowsOf(indexer, root(), "x.cs")[0].kind).toBe("local");
  });
});

describe("emptyResultError with module and target filters and an incomplete file", () => {
  const FILES = { "a.cs": "[Foo] class A {}\n", "bad.cs": "class B { void M() { var x = ; } }\n" };
  it("a name found but not under the module names the module and the incomplete file", async () => {
    const { find } = await run({ ...FILES, "foo.cs": "namespace Ns { public class FooAttribute {} }\n" });
    expect(() => find({ decorator: "Foo", module: "Nope" })).toThrow(/No application of decorator "Foo" from module "Nope" in .*; 1 application without --module, 1 file incomplete \(see incompleteFiles\)\./);
  });

  it("a name found but not on the target names the target and the incomplete file", async () => {
    const { find } = await run(FILES);
    expect(() => find({ decorator: "Foo", target: "method" })).toThrow(/with target method in .*; 1 application without --target, 1 file incomplete \(see incompleteFiles\)\./);
  });

  it("module and target together list both counts", async () => {
    const { find } = await run(FILES);
    expect(() => find({ decorator: "Foo", module: "Nope", target: "method" })).toThrow(/from module "Nope" with target method in .*; 0 applications without --module, 0 applications without --target, 1 file incomplete/);
  });
});

describe("R2-14: a type added later re-resolves the using static rows", () => {
  it("an enum that appears turns `using static not read` into no reason", async () => {
    const { indexer, rows } = await run({ "a.cs": "using static Ext.Level;\n[Zzz] class A {}\n" });
    expect(rows("a.cs")[0].reason).toBe("using static not read");
    await harness.indexInto(indexer, { "lvl.cs": "namespace Ext { public enum Level { A } }\n" });
    expect(rows("a.cs")[0].reason).toBeNull();
  });
});

describe("R2-11: a type-set change narrows the re-resolve", () => {
  const stateJson = (indexer: CallGraphIndexer) => String(indexer.getDb().exec("SELECT value FROM metadata WHERE key = 'csharp_resolve'")[0].values[0][0]);
  const cls = (file: string, names: string[]) => names.map((name) => classNode(fileOf(file), name));

  it("65 added names, or any using static in the workspace, fall back to all; a bad names list reads as all", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    indexer.indexFile(cls("a.cs", ["A"]), [], fileOf("a.cs"), "csharp", 1, fileRows([rowAt(0, "X")]));
    indexer.resolveCsharpAttributeIdentities();
    indexer.indexFile(cls("a.cs", ["A", ...Array.from({ length: 64 }, (_, i) => `N${i}`)]), [], fileOf("a.cs"), "csharp", 2, fileRows([rowAt(0, "X")]));
    expect(JSON.parse(stateJson(indexer))).toMatchObject({ all: false, names: expect.any(Array) });
    indexer.resolveCsharpAttributeIdentities();
    indexer.indexFile(cls("a.cs", ["A", ...Array.from({ length: 65 }, (_, i) => `M${i}`)]), [], fileOf("a.cs"), "csharp", 3, fileRows([rowAt(0, "X")]));
    expect(stateJson(indexer)).toBe('{"all":true,"pending":[]}');

    indexer.resolveCsharpAttributeIdentities();
    const db = indexer.getDb();
    for (const bad of ['{"all":false,"pending":[],"names":"x"}', `{"all":false,"pending":[],"names":[${Array.from({ length: 65 }, () => '"n"').join(",")}]}`, '{"all":false,"pending":[],"names":[1]}']) {
      db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES ('csharp_resolve', ?)", [bad]);
      expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "all" });
    }
    const gs = fileOf("gs.cs");
    indexer.indexFile(cls("gs.cs", ["G"]), [], gs, "csharp", 1, { applications: [], members: [], parseError: null, csharp: { blocks: [], global: { usings: [], aliases: [], statics: ["Ext.T"] } } });
    indexer.resolveCsharpAttributeIdentities();
    indexer.indexFile(cls("a.cs", ["A", "Extra"]), [], fileOf("a.cs"), "csharp", 4, fileRows([rowAt(0, "X")]));
    expect(stateJson(indexer)).toBe('{"all":true,"pending":[]}');
  });

  it("an alias row is re-resolved when a class takes its alias name", async () => {
    const { indexer, rows } = await run({ "a.cs": "using X = Ns.FooAttribute;\n[X] class A {}\n", "foo.cs": "namespace Ns { public class FooAttribute {} }\n" });
    expect(rows("a.cs")[0].resolvedType).toBe("Ns.FooAttribute");
    await harness.indexInto(indexer, { "x.cs": "public class XAttribute {}\n" });
    expect(rows("a.cs")[0]).toMatchObject({ kind: "imported", resolvedType: "XAttribute" });
  });

  it("a type-set change reads one metadata key, never a scan of file_index (cold indexing stayed linear)", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    indexer.indexFile(cls("seed.cs", ["Seed"]), [], fileOf("seed.cs"), "csharp", 1, fileRows([rowAt(0, "X")]));
    indexer.resolveCsharpAttributeIdentities();
    const exec = vi.spyOn(indexer.getDb(), "exec");
    for (let f = 0; f < 30; f++) indexer.indexFile(cls(`n${f}.cs`, [`T${f}`]), [], fileOf(`n${f}.cs`), "csharp", 1, fileRows([]));
    const scans = exec.mock.calls.filter(([sql]) => /FROM file_index/.test(sql) && /LIKE/.test(sql));
    expect(scans).toHaveLength(0);
    expect(JSON.parse(stateJson(indexer)).names).toHaveLength(30);
  });
});
