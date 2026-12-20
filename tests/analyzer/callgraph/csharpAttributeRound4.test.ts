import { normalizePath } from "@/shared/path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { AttributeLookup, type ClassRef, type GlobalFacts } from "@/analyzer/callgraph/csharpAttributeIdentity";
import { resolveCsharpAttributeIdentitiesInDb } from "@/analyzer/callgraph/csharpAttributeResolve";
import { markAllDirty } from "@/analyzer/callgraph/csharpResolveState";
import { indexed, rowsOf, type Harness } from "./csharpAttributeHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csr4-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

const root = () => normalizePath(harness.root);
async function run(files: Record<string, string>) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  return { indexer, rows: (file?: string) => rowsOf(indexer, root(), file) };
}

describe("R4-1: class lookup is keyed by name then owner (B10)", () => {
  it("50k same-named classes are never walked by a lookup (work counter, not a wall-clock bound)", async () => {
    // shortcut: a scan written as a for...of loop is not counted (spying on Symbol.iterator hangs vitest); upgrade to a
    // counter inside the class index if a for...of scan ever lands in bulkClasses/lazyClasses.
    // 10 files x 500 namespaces: every row is its own memo key, every row asks for `Foo`.
    const files: Record<string, string> = { "foo.cs": "namespace Z0 { public class Foo {} }\n" };
    for (let f = 0; f < 10; f++) files[`f${f}.cs`] = Array.from({ length: 500 }, (_, j) => `namespace P.Q.R.N${j} { [Foo] class C {} }`).join("\n") + "\n";
    const { indexer, rows } = await run(files);
    const db = indexer.getDb();
    const insert = db.prepare("INSERT INTO nodes (id, name, type, lang, path, folder, start_line, end_line, start_col, owner, indexed_at) VALUES (?, 'Foo', 'class', 'csharp', ?, '', 1, 1, 0, ?, 0)");
    const path = `${root()}/foo.cs`;
    db.run("BEGIN");
    for (let i = 0; i < 50_000; i++) insert.run([`foo#${i}`, path, `Many.Z${i}`]);
    db.run("COMMIT");
    insert.free();
    // Walking the 50k classes of one name (a per-name scan) means calling an iteration method on a Map or an Array of that size: count each such call.
    const BIG = 10_000;
    let bigWalks = 0;
    const spies = (["entries", "values", "keys", "forEach"] as const).map((name) => {
      const orig = Map.prototype[name] as (...a: unknown[]) => unknown;
      return vi.spyOn(Map.prototype, name).mockImplementation(function (this: Map<unknown, unknown>, ...args: unknown[]) {
        if (this.size >= BIG && ++bigWalks > 0) throw new Error("a lookup walked a same-name class collection");
        return orig.apply(this, args);
      } as never);
    });
    for (const name of ["filter", "find", "some", "forEach", "values", "map", "reduce"] as const) {
      const orig = Array.prototype[name] as (...a: unknown[]) => unknown;
      spies.push(vi.spyOn(Array.prototype, name).mockImplementation(function (this: unknown[], ...args: unknown[]) {
        if (this.length >= BIG && ++bigWalks > 0) throw new Error("a lookup walked a same-name class collection");
        return orig.apply(this, args);
      } as never));
    }
    markAllDirty(db);
    let stats: ReturnType<typeof resolveCsharpAttributeIdentitiesInDb>;
    try {
      stats = resolveCsharpAttributeIdentitiesInDb(db);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(stats.rows).toBe(5000);
    expect(rows("f0.cs")).toHaveLength(500);
    expect(bigWalks).toBe(0);
  }, 120_000);

  it("gives the same resolutions as a scan over every class of the name (mixed owners, duplicates, a static type)", () => {
    const classes = [
      { name: "Foo", owner: "A", path: "a1.cs" }, { name: "Foo", owner: "A", path: "a2.cs" }, { name: "Foo", owner: "B", path: "b.cs" },
      { name: "FooAttribute", owner: "A.B", path: "ab.cs" }, { name: "Foo", owner: "", path: "root.cs" }, { name: "Util", owner: "A", path: "u.cs" },
      { name: "Bar", owner: "A.Util", path: "bar.cs" },
    ];
    const scan = { named: (name: string, owner: string): readonly ClassRef[] => classes.filter((c) => c.name === name && c.owner === owner).map(({ owner: o, path }) => ({ owner: o, path })) };
    const byName = new Map<string, Map<string, ClassRef[]>>();
    for (const c of classes) {
      const owners = byName.get(c.name) ?? new Map<string, ClassRef[]>();
      owners.set(c.owner, [...(owners.get(c.owner) ?? []), { owner: c.owner, path: c.path }]);
      byName.set(c.name, owners);
    }
    const keyed = { named: (name: string, owner: string): readonly ClassRef[] => byName.get(name)?.get(owner) ?? [] };
    const globals: GlobalFacts = { usings: [{ ns: "B", path: "g.cs" }], aliases: [], statics: [{ type: "A.Util", path: "g.cs" }], unreadFiles: 0, overCap: false };
    const blocks = [
      { ns: "", parent: -1, usings: ["A"], aliases: [] },
      { ns: "A.B", parent: 0, usings: [], aliases: [] },
      { ns: "X", parent: 0, usings: [], aliases: [], statics: ["A.Util", "Ext.Nope"] },
    ];
    const sites = ["Foo", "Bar", "Baz", "A.Foo", "A.B.Foo", "B.Foo"].flatMap((written) =>
      [[0, ""], [1, "A.B"], [2, "X"], [1, "A"]].map(([block, container]) => ({
        path: "site.cs", chain: { qualifier: null, segs: written.split(".").map((name) => ({ name, arity: 0 })) }, verbatim: false, blocks, block: block as number, container: container as string,
      })));
    const a = new AttributeLookup(scan, globals);
    const b = new AttributeLookup(keyed, globals);
    for (const site of sites) expect(b.resolve(site)).toEqual(a.resolve(site));
    expect(sites.map((s) => b.resolve(s).kind)).toContain("imported");
  });
});

describe("R4-2: className is capped", () => {
  it("a 2,000-char class name stores at most 256 chars", async () => {
    const { rows } = await run({ "a.cs": `class ${"K".repeat(2000)} { [Obsolete] public int P; }\n` });
    const [row] = rows("a.cs");
    expect(row.className?.length).toBeLessThanOrEqual(256);
    expect(row.className?.length).toBeGreaterThan(200);
  });
});

describe("R4-3: nested namespace blocks are bounded at write (B8/B16)", () => {
  it("64 nested namespaces of 15 KB refuse the file (not indexed, no row), and the DB stays small", async () => {
    // The attribute sits outside the nesting: only the block table can carry the 15 KB names, once per level.
    const nested = Array.from({ length: 64 }, (_, i) => `namespace ${"N".repeat(15_000)}${i} {`).join("\n");
    const { indexer, rows } = await run({ "deep.cs": `[Foo] class Top {}\n${nested}\nusing System;\nclass C {}\n${"}".repeat(64)}\n` });
    const [stored] = indexer.getDb().exec("SELECT length(csharp_directives), length(csharp_global) FROM file_index WHERE path = ?", [`${root()}/deep.cs`])[0].values;
    expect(Number(stored[0] ?? 0)).toBeLessThan(10_000);
    // The class container is over the char cap: the extractor refuses the whole file, which is marked, never empty.
    expect(rows("deep.cs")).toEqual([]);
    expect(indexer.getNotIndexedFiles().map((file) => [file.path, file.reason])).toEqual([[`${root()}/deep.cs`, "limit exceeded"]]);
  }, 60_000);

  it("the extractor refuses a block namespace over the char cap and over 64 segments, and keeps sequential namespaces", async () => {
    const parse = async (code: string) => {
      const ex = await harness.extractor.extractSource(`${root()}/p.cs`, "csharp", code);
      return ex.decorators;
    };
    await expect(parse(`namespace ${"A".repeat(600)} { namespace ${"B".repeat(600)} { using System; [Foo] class C {} } }\n`))
      .rejects.toThrow("Analysis limit exceeded: C# container (1201 > 1024 chars) in p.cs");
    const segs = Array.from({ length: 65 }, (_, i) => `S${i}`);
    await expect(parse(`${segs.map((s) => `namespace ${s} {`).join(" ")} using System; [Foo] class C {} ${"}".repeat(65)}\n`))
      .rejects.toThrow("Analysis limit exceeded: C# container (65 > 64 segments) in p.cs");
    const sequential = await parse(`namespace ${"A".repeat(500)} { using System; [Foo] class C {} }\nnamespace ${"B".repeat(500)} { using System; [Bar] class D {} }\n`);
    expect(JSON.stringify(sequential)).not.toContain("nested too deep");
  });
});
