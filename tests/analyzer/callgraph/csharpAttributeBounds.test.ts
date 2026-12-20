import { normalizePath } from "@/shared/path";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Node } from "web-tree-sitter";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { readDirectives, readGlobalFacts, usingFacts } from "@/analyzer/callgraph/csharpAttributeFacts";
import { readResolveState } from "@/analyzer/callgraph/csharpResolveState";
import type { DecoratorApplicationRow, FileDecorators } from "@/analyzer/callgraph/decoratorTypes";
import { indexed, rowsOf, stateOf, type Harness } from "./csharpAttributeHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csbound-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

const root = () => normalizePath(harness.root);
async function run(files: Record<string, string>) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  return { indexer, rows: (file?: string) => rowsOf(indexer, root(), file) };
}
const parseError = (indexer: CallGraphIndexer, file: string) =>
  indexer.getDb().exec("SELECT parse_error FROM file_index WHERE path = ?", [`${root()}/${file}`])[0].values[0][0];
const fileOf = (name: string) => `${root()}/${name}`;

describe("B1: source size", () => {
  const padded = (bytes: number) => "class A { }\n// " + "x".repeat(bytes - 15 - 1) + "\n";
  it("1 MiB + 1 byte is refused by the extractor; 1 MiB exact is read", async () => {
    await expect(harness.extractor.extractSource(fileOf("big.cs"), "csharp", padded(1024 * 1024 + 1))).rejects.toThrow(/file size/);
    const exact = await harness.extractor.extractSource(fileOf("ok.cs"), "csharp", padded(1024 * 1024));
    expect(exact.decorators?.parseError).toBeNull();
  }, 60_000);

  it("R2-5: a marker row for a C# file shifts the unread count once; a file failing the same way writes the state once", async () => {
    const { indexer, rows } = await run({ "a.cs": "using Ns;\n[Foo] class A {}\n", "foo.cs": "namespace Ns { public class FooAttribute {} }\n" });
    expect(rows("a.cs")[0].reason).toBe("project scope not checked");
    const spy = vi.spyOn(indexer.getDb(), "run");
    indexer.markNotIndexed(fileOf("big.cs"), "csharp", "file too large");
    indexer.resolveExternalEdges();
    expect(rows("a.cs")[0].reason).toBe("project scope not checked; global usings of 1 C# files not read");
    expect(indexer.getNotIndexedFiles().filter((f) => f.lang === "csharp").map((f) => f.reason)).toEqual(["file too large"]);
    for (let pass = 0; pass < 3; pass++) { indexer.markNotIndexed(fileOf("big.cs"), "csharp", "file too large"); indexer.resolveExternalEdges(); }
    const stateWrites = spy.mock.calls.filter(([sql]) => String(sql).includes("INTO metadata")).length;
    expect(stateWrites).toBeLessThanOrEqual(2); // the first marker (all) and its resolve (clean); the repeats write nothing
    indexer.invalidateFile(fileOf("big.cs"));
    indexer.resolveExternalEdges();
    expect(rows("a.cs")[0].reason).toBe("project scope not checked");
  });
});

describe("B2/B3/B4: rows, arguments, argument bytes", () => {
  it("B2: 501 and 5,000 attributes give 500 rows, the reason, and the file in incomplete", async () => {
    const make = (n: number) => Array.from({ length: n }, () => "[A]").join("\n") + "\nclass C {}\n";
    const { indexer, rows } = await run({ "n501.cs": make(501), "n5000.cs": make(5000), "n500.cs": make(500) });
    expect(rows("n501.cs")).toHaveLength(500);
    expect(rows("n5000.cs")).toHaveLength(500);
    expect(parseError(indexer, "n501.cs")).toBe("more than 500 attributes; first 500 listed");
    expect(parseError(indexer, "n500.cs")).toBeNull();
  });

  it("B3: 21 arguments keep 20 with the real count; array depth 9 and a 10,000-char string are capped", async () => {
    const deep = "new[] {".repeat(9) + "1" + "}".repeat(9);
    const { rows } = await run({ "a.cs": `[A(${Array.from({ length: 21 }, (_, i) => i).join(",")})] [B(${deep})] [C("${"x".repeat(10_000)}")] class K {}\n` });
    const [many, nested, long] = rows("a.cs");
    expect([many.arguments, many.argumentCount, many.capped]).toEqual([expect.any(Array), 21, 1]);
    expect(many.arguments as unknown[]).toHaveLength(20);
    expect(nested.capped).toBe(1);
    expect(JSON.stringify(long.arguments).length).toBeLessThan(10_000);
  });

  it("B4: 100 attributes x 20 arguments x 400 chars: first rows full, later rows dropped, total bounded", async () => {
    // 500 such attributes would be a 4 MB file: the 1 MiB source cap refuses it first.
    const args = Array.from({ length: 20 }, () => `"${"y".repeat(400)}"`).join(",");
    const { indexer, rows } = await run({ "a.cs": Array.from({ length: 100 }, () => `[A(${args})]`).join("\n") + "\nclass C {}\n" });
    const found = rows("a.cs");
    const full = found.filter((r) => (r.arguments as unknown[]).length > 0);
    expect(full.length).toBeGreaterThan(20);
    expect(full.length).toBeLessThan(100);
    const total = full.reduce((sum, r) => sum + JSON.stringify(r.arguments).length, 0);
    expect(total).toBeLessThanOrEqual(262_144 + JSON.stringify(full[0].arguments).length);
    const dropped = found.at(-1);
    expect([dropped?.arguments, dropped?.argumentCount, dropped?.capped]).toEqual([[], 20, 1]);
    expect(parseError(indexer, "a.cs")).toBe("argument values over 256 KB; later arguments not listed");
  });
});

describe("B5/B6/B8: using directives and namespace blocks", () => {
  it("B5: 256 usings resolve, 257 do not; a 257-char using is not read", async () => {
    const usings = (n: number, from = "U") => Array.from({ length: n }, (_, i) => `using ${from}${i};`).join("\n");
    const { rows } = await run({
      "ok.cs": usings(256) + "\n[Foo] class A {}\n", "cap.cs": usings(257) + "\n[Foo] class B {}\n",
      "wide.cs": `using ${"W".repeat(257)};\n[Foo] class C {}\n`,
    });
    expect(rows("ok.cs")[0].reason).toBe("global usings of 2 C# files not read");
    expect(rows("cap.cs")[0].reason).toBe("more than 256 using directives; identity not resolved");
    expect(rows("wide.cs")[0].reason).toBe("using directive over 256 characters; identity not resolved");
  });

  it("B5: a using over its span is refused before any .text is read (span check first)", () => {
    const text = vi.fn(() => { throw new Error("text read"); });
    const target = { id: 2, type: "identifier", startIndex: 0, endIndex: 2000, childCount: 0, get text() { return text(); } };
    const using = { id: 1, type: "using_directive", startIndex: 0, endIndex: 2000, children: [], childForFieldName: () => null, namedChildren: [target] };
    const tree = {};
    const rootNode = { type: "compilation_unit", tree, descendantsOfType: () => [using], namedChildren: [] };
    (target as unknown as { tree: unknown }).tree = tree;
    const facts = usingFacts(rootNode as never, true);
    expect(facts.capped).toBe("using directive over 256 characters");
    expect(text).not.toHaveBeenCalled();
  });

  it("B6: 64 nested and sequential namespace blocks resolve, 65 do not", async () => {
    const seq = (n: number) => Array.from({ length: n }, (_, i) => `namespace S${i} { using Ns; [Foo] class C${i} {} }`).join("\n");
    const ok = await run({ "s64.cs": seq(64) });
    expect(ok.rows("s64.cs")).toHaveLength(64);
    expect(ok.rows("s64.cs").every((r) => r.reason === null)).toBe(true);
    const over = await run({ "s65.cs": seq(65) });
    expect(over.rows("s65.cs")[0].reason).toBe("more than 64 namespace blocks; identity not resolved");
  });

  it("B8: the worst facts a file can write stay under 160 KiB", async () => {
    const files: Record<string, string> = {};
    const names = Array.from({ length: 64 }, (_, i) => `N${i}${"n".repeat(1000)}`);
    files["a.cs"] = names.map((n, i) => `namespace ${n} { ${[0, 1, 2].map((k) => `using ${"u".repeat(240)}${i}_${k};`).join(" ")} [A] class C${i} {} }`).join("\n");
    const { indexer } = await run(files);
    const json = String(indexer.getDb().exec("SELECT csharp_directives FROM file_index")[0].values[0][0]);
    expect(json.length).toBeLessThan(163_840);
    expect(readDirectives(json, json.length)?.blocks).toHaveLength(65);
  });
});

describe("B15: facts read back from a cache", () => {
  const block = (extra: object = {}) => ({ ns: "", parent: -1, usings: [], aliases: [], ...extra });
  const read = (value: unknown) => { const json = JSON.stringify(value); return readDirectives(json, json.length); };

  it("accepts what the writer writes and rejects cycles, forward parents, 66 blocks, long strings, 257 usings", () => {
    expect(read({ blocks: [block(), { ns: "A", parent: 0, usings: ["X"], aliases: [["M", "N"]], unread: "using static" }] })?.blocks).toHaveLength(2);
    expect(read({ blocks: [block(), { ns: "A", parent: 1, usings: [], aliases: [] }] })).toBeNull();
    expect(read({ blocks: [block(), { ns: "A", parent: 2, usings: [], aliases: [] }, { ns: "B", parent: 1, usings: [], aliases: [] }] })).toBeNull();
    expect(read({ blocks: [block({ parent: 0 })] })).toBeNull();
    expect(read({ blocks: Array.from({ length: 66 }, (_, i) => (i === 0 ? block() : { ns: "A", parent: 0, usings: [], aliases: [] })) })).toBeNull();
    expect(read({ blocks: [block({ usings: ["x".repeat(257)] })] })).toBeNull();
    expect(read({ blocks: [block({ usings: Array.from({ length: 257 }, () => "x") })] })).toBeNull();
    expect(read({ blocks: [block({ aliases: [{ a: "b" }] })] })).toBeNull();
    expect(read({ blocks: [block({ unread: "other" })] })).toBeNull();
    expect(read({ nope: 1 })).toBeNull();
  });

  it("a 1 MB JSON is not parsed", () => {
    const parse = vi.spyOn(JSON, "parse");
    expect(readDirectives("x".repeat(1_000_000), 1_000_000)).toBeNull();
    expect(readGlobalFacts("x".repeat(1_000_000), 1_000_000)).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it("readGlobalFacts checks shape and sizes", () => {
    expect(readGlobalFacts('{"usings":["A"],"aliases":[["X","Y"]],"notRead":"using static"}')).toEqual({ usings: ["A"], aliases: [["X", "Y"]], notRead: "using static" });
    expect(readGlobalFacts('{"usings":"A","aliases":[]}')).toBeNull();
    expect(readGlobalFacts("not json")).toBeNull();
    expect(readGlobalFacts('{"usings":[],"aliases":[],"notRead":"' + "w".repeat(65) + '"}')).toBeNull();
  });
});

describe("B10: the dirty state keeps a pass proportional to what changed", () => {
  const rowAt = (ordinal: number, name: string): DecoratorApplicationRow => ({
    ordinal, target: "class", declaration: "C", className: null, isStatic: false, visibility: "internal", spelled: name, isCall: false,
    identity: { kind: "unresolved", name, module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: [], reason: "identity not resolved yet" },
    arguments: [], decoratorLine: ordinal + 1, decoratorCol: 1, declarationLine: 1, declarationCol: 1, lookup: { block: 0, container: "" },
  });
  const file = (rows: DecoratorApplicationRow[]): FileDecorators => ({
    applications: rows, members: [], parseError: null, csharp: { blocks: [{ ns: "", parent: -1, usings: [], aliases: [] }], global: null },
  });
  const classNode = (path: string, name: string) => ({ id: `${path}:${name}:1`, name, type: "class" as const, lang: "csharp" as const, path, folder: root(), startLine: 1, endLine: 1, startCol: 0, isExported: true, owner: "" });

  /** Indexes `files` x 100 rows over distinct names, then counts what one resolve pass does: SQL statements and walks of a collection of >= 1,000 entries. */
  const work = async (files: number) => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    indexer.beginBatch();
    for (let f = 0; f < files; f++) {
      const path = fileOf(`f${f}.cs`);
      const names = Array.from({ length: 100 }, (_, i) => `N${f}_${i}Attribute`);
      indexer.indexFile(names.map((name) => classNode(path, name)), [], path, "csharp", 1, file(names.map((name, i) => rowAt(i, name.replace("Attribute", "")))));
    }
    indexer.commitBatch();
    const db = indexer.getDb();
    let statements = 0;
    let walks = 0;
    const restore: Array<() => void> = [];
    for (const m of ["exec", "run", "prepare"] as const) {
      const orig = db[m].bind(db) as (...a: unknown[]) => unknown;
      (db as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => { statements += 1; return orig(...a); };
      restore.push(() => { (db as unknown as Record<string, unknown>)[m] = orig; });
    }
    for (const name of ["entries", "values", "keys", "forEach"] as const) {
      const orig = Map.prototype[name] as (...a: unknown[]) => unknown;
      const spy = vi.spyOn(Map.prototype, name).mockImplementation(function (this: Map<unknown, unknown>, ...a: unknown[]) { if (this.size >= 1_000) walks += 1; return orig.apply(this, a); } as never);
      restore.push(() => spy.mockRestore());
    }
    for (const name of ["filter", "find", "some", "forEach", "values", "map", "reduce"] as const) {
      const orig = Array.prototype[name] as (...a: unknown[]) => unknown;
      const spy = vi.spyOn(Array.prototype, name).mockImplementation(function (this: unknown[], ...a: unknown[]) { if (this.length >= 1_000) walks += 1; return orig.apply(this, a); } as never);
      restore.push(() => spy.mockRestore());
    }
    let first: ReturnType<typeof indexer.resolveCsharpAttributeIdentities>;
    try {
      first = indexer.resolveCsharpAttributeIdentities();
    } finally {
      restore.forEach((r) => r());
    }
    return { indexer, first, statements, walks, rows: files * 100 };
  };

  it("5,000 vs 20,000 rows over distinct names: statements and big-collection walks do not grow per row; a second pass writes 0 rows", async () => {
    const small = await work(50);
    const big = await work(200);
    expect(small.first).toMatchObject({ mode: "all", rows: 5_000, changed: 5_000 });
    expect(big.first).toMatchObject({ mode: "all", rows: 20_000, changed: 20_000 });
    // One write per distinct name is inherent (<= 1 statement per row); a read per row would add a second one. A walk of a big collection per row is the quadratic scan.
    expect(big.statements).toBeLessThanOrEqual(big.rows + 16);
    expect(big.statements).toBeLessThanOrEqual(4 * small.statements + 16);
    expect(big.walks).toBeLessThanOrEqual(small.walks + 16);
    expect(big.walks).toBeLessThan(big.rows / 100);
    const run = vi.spyOn(big.indexer.getDb(), "run");
    expect(big.indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "clean", rows: 0, changed: 0 });
    expect(run).not.toHaveBeenCalled();
  }, 120_000);

  it("a clean pass reads one key; a save changing no class or global fact resolves only that file's rows; memo hits are counted", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    const path = (n: string) => fileOf(n);
    indexer.indexFile([classNode(path("a.cs"), "A")], [], path("a.cs"), "csharp", 1, file([rowAt(0, "X"), rowAt(1, "X"), rowAt(2, "X")]));
    indexer.indexFile([classNode(path("b.cs"), "B")], [], path("b.cs"), "csharp", 1, file([rowAt(0, "Y")]));
    expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "all", rows: 4, memoHits: 2 });
    indexer.indexFile([classNode(path("b.cs"), "B")], [], path("b.cs"), "csharp", 2, file([rowAt(0, "Z"), rowAt(1, "Z")]));
    expect(stateOf(indexer)).toBe(JSON.stringify({ all: false, pending: [path("b.cs")] }));
    expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "partial", rows: 2, changed: 2 });
    indexer.indexFile([classNode(path("b.cs"), "B"), classNode(path("b.cs"), "B2")], [], path("b.cs"), "csharp", 3, file([rowAt(0, "Z")]));
    // R2-11: a class appeared, so only the rows that can name it are re-resolved, besides the saved file's own.
    expect(stateOf(indexer)).toBe(JSON.stringify({ all: false, pending: [path("b.cs")], names: ["B2"] }));
    expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "partial", rows: 1 });
    // A class named like the attributes of a.cs re-resolves those rows (3 X) and the saved file's own (1).
    indexer.indexFile([classNode(path("b.cs"), "B"), classNode(path("b.cs"), "X")], [], path("b.cs"), "csharp", 4, file([rowAt(0, "Z")]));
    expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "partial", rows: 4, changed: 4 });
    expect(rowsOf(indexer, root(), "a.cs").map((r) => r.kind)).toEqual(["imported", "imported", "imported"]);
    // A global using changed: everything.
    indexer.indexFile([classNode(path("b.cs"), "B")], [], path("b.cs"), "csharp", 5, { ...file([rowAt(0, "Z")]), csharp: { blocks: [{ ns: "", parent: -1, usings: [], aliases: [] }], global: { usings: ["Q"], aliases: [] } } });
    expect(stateOf(indexer)).toBe(JSON.stringify({ all: true, pending: [] }));
    expect(indexer.resolveCsharpAttributeIdentities()).toMatchObject({ mode: "all", rows: 4 });
  });

  it("an absent, oversized or foreign csharp_resolve reads as all; then one clean pass", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    const db = indexer.getDb();
    const set = (value: string) => db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES ('csharp_resolve', ?)", [value]);
    expect(readResolveState(db)).toEqual({ all: true, pending: [], names: [] });
    for (const bad of ['{"all":"no","pending":{"length":1e9}}', '{"all":false,"pending":"x"}', "[]", "nonsense", JSON.stringify({ all: false, pending: Array.from({ length: 501 }, () => "p") }), `{"all":false,"pending":["${"p".repeat(10_000_000)}"]}`]) {
      set(bad);
      expect(readResolveState(db)).toEqual({ all: true, pending: [], names: [] });
    }
    set('{"all":false,"pending":["/x.cs"]}');
    expect(readResolveState(db)).toEqual({ all: false, pending: ["/x.cs"], names: [] });
    indexer.resolveCsharpAttributeIdentities();
    expect(stateOf(indexer)).toBe('{"all":false,"pending":[]}');
  });
});

describe("B11/B12/B14/B18: extraction stays bounded", () => {
  it("B11: 95,000 [A] lines (the capture cap is 100,000) stop at the 501st attribute", async () => {
    const source = "[A]\n".repeat(95_000) + "class C {}\n";
    const result = await harness.extractor.extractSource(fileOf("many.cs"), "csharp", source);
    expect(result.decorators?.applications).toHaveLength(500);
    expect(result.decorators?.parseError).toBe("more than 500 attributes; first 500 listed");
  }, 120_000);

  it("B12: 500 owners at AST depth ~900 extract with parents read per owner only (250 vs 500 owners: parent reads at most double)", async () => {
    const parentReads = vi.spyOn(Node.prototype, "parent", "get");
    const reads = async (owners: number) => {
      const lambdas = Array.from({ length: owners }, () => "[A] (int x) => x").join(", ");
      const source = `class C { void M() { F(${"(".repeat(900)}N(${lambdas})${")".repeat(900)}); } }\n`;
      parentReads.mockClear();
      const result = await harness.extractor.extractSource(fileOf("deep.cs"), "csharp", source);
      expect(result.decorators?.applications.length).toBe(owners);
      return parentReads.mock.calls.length;
    };
    try {
      const small = await reads(250);
      const big = await reads(500);
      expect(big).toBeLessThanOrEqual(2 * small + 64);
      expect(big).toBeLessThan(500 * 10); // a climb to the root per owner reads ~900 parents each
    } finally {
      parentReads.mockRestore();
    }
  }, 60_000);

  it("B14: csharp.scm has no attribute or using capture; an attribute-heavy file adds the same nodes", async () => {
    const query = fs.readFileSync(path.resolve("resources/queries/csharp.scm"), "utf8");
    expect(query).not.toMatch(/attribute_list|global_attribute|using_directive|@attribute/);
    const body = "class C { void M() { N(); } void N() {} }\n";
    const [a, b] = await Promise.all(["[Z] ".repeat(2000) + body, "    ".repeat(2000) + body].map((s) => harness.extractor.extractSource(fileOf("x.cs"), "csharp", s)));
    expect(a.nodes.map((n) => n.name)).toEqual(b.nodes.map((n) => n.name));
  });

  it("B18: 30,000 duplicated usings extract, with the facts refused and node reads linear in the usings (about 2 each)", async () => {
    const getters = (["text", "namedChildren", "children", "parent"] as const).map((name) => vi.spyOn(Node.prototype, name, "get"));
    const extract = async (usings: number) => {
      getters.forEach((g) => g.mockClear());
      const result = await harness.extractor.extractSource(fileOf("dup.cs"), "csharp", "using A;\n".repeat(usings) + "[X] class C {}\n");
      return { result, reads: getters.reduce((sum, g) => sum + g.mock.calls.length, 0) };
    };
    try {
      const small = await extract(300);
      const big = await extract(30_000);
      expect(big.result.decorators?.applications[0].identity.reason).toBe("more than 256 using directives; identity not resolved");
      expect(big.result.decorators?.csharp?.global?.notRead).toBe("more than 256 using directives");
      // The walk reads each directive node a constant number of times (about 2): 100x the usings is 100x the reads, never more, and no per-directive attribute work past the cap.
      expect(big.reads).toBeLessThanOrEqual(100 * small.reads + 1_000);
      expect(big.reads).toBeLessThanOrEqual(3 * 30_000);
    } finally {
      getters.forEach((g) => g.mockRestore());
    }
  }, 120_000);
});

describe("IF20/IF34: syntax errors and the same-call resolve", () => {
  it("IF20: rows before and after the error are kept; an owner in the error node is other with no declaration", async () => {
    const { rows, indexer } = await run({ "a.cs": "using Ns;\n[Before] class A {}\nclass B { void M() { var x = ; } [After] void N() {}\n  [A, \n#if X\n  B,\n#endif\n  C]\n  void P() {}\n}\n", "foo.cs": "namespace Ns { public class BeforeAttribute {} }\n" });
    const found = rows("a.cs");
    expect(found.map((r) => r.name)).toEqual(expect.arrayContaining(["Before", "After"]));
    expect(String(parseError(indexer, "a.cs"))).toMatch(/^syntax error at line \d+$/);
    const loose = found.find((r) => r.name === "A");
    expect([loose?.target, loose?.declaration]).toEqual(["other", null]);
  });

  it("R2-6: a method-body error sets no notRead and no reason elsewhere; a using-block error does", async () => {
    const body = await run({ "a.cs": "class A { void M() { var x = ; } }\n", "b.cs": "[Foo] class B {}\n" });
    expect(body.indexer.getDb().exec("SELECT csharp_global FROM file_index WHERE path LIKE '%a.cs'")[0].values[0][0]).toBeNull();
    expect(body.rows("b.cs")[0].reason).toBeNull();
    const noGlobal = await run({ "a.cs": "using ;\nclass A {}\n", "b.cs": "[Foo] class B {}\n" });
    expect(noGlobal.indexer.getDb().exec("SELECT csharp_global FROM file_index WHERE path LIKE '%a.cs'")[0].values[0][0]).toBeNull();
    const head = await run({ "a.cs": "global using ;\nclass A {}\n", "b.cs": "[Foo] class B {}\n" });
    expect(head.indexer.getDb().exec("SELECT csharp_global FROM file_index WHERE path LIKE '%a.cs'")[0].values[0][0]).toContain('"notRead":"syntax error"');
    expect(head.rows("b.cs")[0].reason).toBe("global usings of 1 C# files not read");
  });

  it("IF34: an edited file resolves in the same indexInto pass", async () => {
    const { indexer, rows } = await run({ "foo.cs": "namespace Ns { public class FooAttribute {} }\n", "a.cs": "class A {}\n" });
    await harness.indexInto(indexer, { "a.cs": "using Ns;\n[Foo] class A {}\n" });
    expect(rows("a.cs")[0].reason).toBe("project scope not checked");
  });
});
