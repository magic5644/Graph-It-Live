import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { S2_SQL, S3_SQL, S4_SQL } from "@/analyzer/callgraph/decoratorClassIndex";
import { MEMBERS_CSHARP_OVER_SQL, MEMBERS_CSHARP_SQL, MEMBERS_TS_SQL } from "@/analyzer/callgraph/decoratorQuery";
import { normalizePath } from "@/shared/path";
import type { Harness } from "./csharpAttributeHarness";
import { CLI, workspace } from "./csharpAttributeCheckHarness";
import { Forge } from "./csharpAttributeForge";
import { createTreeSitterHarness, SQL_WASM_PATH } from "./treeSitterHarness";
import { checkDecoratorsInDb, type CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cab-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const run = (files: Record<string, string>) => workspace(harness, files, open);

const label = (d: { className: string | null; name: string }) => (d.className === null ? d.name : `${d.className}.${d.name}`);
const missing = (r: CheckDecoratorsResult) => r.missing.map(label);
const incomplete = (r: CheckDecoratorsResult) => r.incomplete.map((d) => `${label(d)}:${d.reason}${d.via === undefined ? "" : `@${d.via}`}`);

/** A fresh indexer with forged rows, and a `check` over it. */
async function forged() {
  const indexer = await harness.newIndexer();
  open.push(indexer);
  const root = normalizePath(harness.root);
  const forge = new Forge(indexer.getDb(), root);
  const check = (query: Partial<Parameters<typeof checkDecoratorsInDb>[2]> & { require: string }, options?: Parameters<typeof checkDecoratorsInDb>[4]) =>
    checkDecoratorsInDb(indexer.getDb(), root, { scope: "**", target: "class", ...query }, CLI, options);
  return { indexer, db: indexer.getDb(), root, forge, check };
}

describe("extraction bounds (U31, B1, B2, B6, B12, B13, U46, U52)", () => {
  const methods = (count: number) => `public class C {\n${Array.from({ length: count }, (_, i) => `  public void M${i}() {}`).join("\n")}\n}\n`;

  it("B1: 1999 methods + the class is 2000 rows and checked; 2000 methods or 20,000 make the file incomplete with no verdict", async () => {
    const { check } = await run({ "ok.cs": methods(1999), "tag.cs": "[A] public class Tag {}\n" });
    const ok = check({ require: "A", scope: "ok.cs" });
    expect(ok.counts.checked).toBe(1999);
    expect(ok.incompleteFiles.count).toBe(0);
    for (const count of [2000, 20_000]) {
      const big = await run({ "big.cs": methods(count), "tag.cs": "[A] public class Tag {}\n" });
      const result = big.check({ require: "A", target: "class" });
      expect(result.incompleteFiles.first).toEqual([{ path: "big.cs", reason: "parse-error", detail: "more than 2000 class members; first 2000 listed" }]);
      expect(result.counts.checked).toBe(1);
      expect(missing(result)).toEqual([]);
    }
  }, 60_000);

  it("B2: 501 attributes on one class: the file is incomplete; 500 are read", async () => {
    const many = (count: number) => `${"[A]".repeat(count)} public class C { public void M() {} }\n`;
    const over = await run({ "c.cs": many(501), "t.cs": "[A] public class T {}\n" });
    expect(over.check({ require: "A", target: "class" }).incompleteFiles.first[0]).toMatchObject({ path: "c.cs", detail: expect.stringMatching(/^more than 500 attributes/) });
    const exact = await run({ "c.cs": many(500), "t.cs": "[A] public class T {}\n" });
    expect(exact.check({ require: "A" }).incompleteFiles.count).toBe(0);
  });

  it("B6: a container over 64 segments leaves the file incomplete without a row or a throw", async () => {
    const nest = (depth: number) => `${Array.from({ length: depth }, (_, i) => `namespace N${i} {`).join(" ")} public class C { public void M() {} } ${"}".repeat(depth)}\n`;
    const deep = await run({ "d.cs": nest(70), "t.cs": "[A] public class T {}\n" });
    const result = deep.check({ require: "A", target: "class" });
    expect(result.incompleteFiles.first[0]).toMatchObject({ path: "d.cs", detail: "type nested too deep; not checked" });
    expect(missing(result)).toEqual([]);
    const shallow = await run({ "d.cs": nest(60), "t.cs": "[A] public class T {}\n" });
    expect(missing(shallow.check({ require: "A", target: "class" }))).toEqual(["C"]);
  });

  it("B12: a partial method signature of 1000 characters is read; 1025 is a file-level error", async () => {
    const part = (size: number) => `public partial class C { partial void M(${"A".repeat(size)} a); partial void M(${"A".repeat(size)} a) {} }\n`;
    const ok = await run({ "c.cs": part(1000), "t.cs": "[A] public class T {}\n" });
    expect(ok.check({ require: "A", target: "class" }).incompleteFiles.count).toBe(0);
    const over = await run({ "c.cs": part(1025), "t.cs": "[A] public class T {}\n" });
    expect(over.check({ require: "A", target: "class" }).incompleteFiles.first[0].detail).toBe("partial method signature too long; not checked");
  });

  it("B13: 64 bases are read, 65 (or one 100,000-character name) make the file incomplete", async () => {
    const bases = (count: number) => `public class C : ${Array.from({ length: count }, (_, i) => `I${i}`).join(", ")} {}\n`;
    expect((await run({ "c.cs": bases(64), "t.cs": "[A] public class T {}\n" })).check({ require: "A", target: "class" }).incompleteFiles.count).toBe(0);
    const over = await run({ "c.cs": bases(65), "t.cs": "[A] public class T {}\n" });
    expect(over.check({ require: "A", target: "class" }).incompleteFiles.first[0].detail).toBe("base type list too long; not checked");
    const huge = await run({ "c.cs": `public class C : ${"B".repeat(100_000)} {}\n`, "t.cs": "[A] public class T {}\n" });
    expect(huge.check({ require: "A", target: "class" }).incompleteFiles.first[0].detail).toBe("base type list too long; not checked");
  });

  it("U46/IF21: a class in a method body is a syntax error: the file is incomplete, no verdict", async () => {
    const { check } = await run({ "c.cs": "public class C { void M() { class L {} } public void N() {} }\n", "t.cs": "[A] public class T {}\n" });
    const result = check({ require: "A", target: "class" });
    expect(result.incompleteFiles.first[0]).toMatchObject({ path: "c.cs", detail: expect.stringMatching(/^syntax error at line 1/) });
    expect(missing(result)).toEqual([]);
    expect(result.counts.checked).toBe(1);
  });

  it("U52: arguments over budget alone leave the file checked; with an inactive #if attribute one joined string makes it uncheckable", async () => {
    const args = Array.from({ length: 20 }, () => `"${"y".repeat(400)}"`).join(",");
    const big = `${Array.from({ length: 100 }, () => `[A(${args})]`).join("\n")}\npublic class C1 { public void M() {} }\n`;
    const alone = await run({ "c.cs": big, "t.cs": "[A] public class T {}\n" });
    const checked = alone.check({ require: "A", target: "class" });
    expect(checked.incompleteFiles.count).toBe(0);
    expect(checked.counts).toMatchObject({ checked: 2, satisfied: 2 });
    const joined = await run({ "c.cs": `#define X\n${big}#if Y\n[A] public class C3 {}\n#endif\n`, "t.cs": "[A] public class T {}\n" });
    const detail = joined.check({ require: "A", target: "class" }).incompleteFiles.first[0].detail;
    expect(detail).toBe("attribute in inactive #if branch not listed; argument values over 256 KB; later arguments not listed");
  });
});

describe("schema 25 (U35)", () => {
  async function saved(prepare: (indexer: CallGraphIndexer) => void): Promise<boolean> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gil-cgdb-25-"));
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

  it("a v25 cache loads; a v24 cache, or one missing a schema 25 object, is rebuilt", async () => {
    expect(await saved(() => undefined)).toBe(true);
    expect(await saved((indexer) => indexer.getDb().run("UPDATE metadata SET value = '24' WHERE key = 'schema_version'"))).toBe(false);
    expect(await saved((indexer) => indexer.getDb().run("DROP TABLE class_bases"))).toBe(false);
    expect(await saved((indexer) => indexer.getDb().run("DROP INDEX idx_class_members_partial"))).toBe(false);
    // U1-h: a v25 cache written before `using_ns` existed (same version, older table definition) is rebuilt, not read.
    const withoutUsingNs = "ALTER TABLE class_members DROP COLUMN using_ns";
    expect(await saved((indexer) => indexer.getDb().run(withoutUsingNs))).toBe(false);
  });

  it("a re-index replaces the member and base rows (no duplicates, ordinal reset) and a removed file takes them along", async () => {
    const { indexer, root } = await run({ "a.cs": "public class A : B, I {}\npublic class B {}\n" });
    const count = (table: string) => indexer.getDb().exec(`SELECT count(*) FROM ${table}`)[0].values[0][0];
    expect([count("class_members"), count("class_bases")]).toEqual([2, 2]);
    await harness.indexInto(indexer, { "a.cs": "public class A : B {}\npublic class B {}\n" });
    expect([count("class_members"), count("class_bases")]).toEqual([2, 1]);
    expect(indexer.getDb().exec("SELECT min(ordinal), max(ordinal) FROM class_members")[0].values[0]).toEqual([0, 1]);
    indexer.invalidateFile(`${root}/a.cs`);
    expect([count("class_members"), count("class_bases")]).toEqual([0, 0]);
  });

  it("U41: the base list exists right after indexFile, with no resolver pass", async () => {
    const indexer = await harness.newIndexer();
    open.push(indexer);
    const file = normalizePath(`${harness.root}/g.cs`);
    const result = await harness.extractor.extractSource(file, "csharp", "[A] public class Entity<T> {}\npublic class D : Entity<int> {}\n");
    indexer.indexFile(result.nodes, result.edges, file, "csharp", 1, result.decorators);
    const bases = indexer.getDb().exec("SELECT class_ordinal, name, arity FROM class_bases")[0].values;
    expect(bases).toEqual([[1, "Entity", 1]]);
  });
});

describe("corrupt or foreign rows (U33, E8, B11)", () => {
  it("a dropped row makes its file incomplete whatever it holds, never a pass; the other files are still judged", async () => {
    const { forge, check } = await forged();
    const MB = "x".repeat(1024 * 1024);
    forge.batch(() => {
      forge.classRow({ file: "ok.cs", ordinal: 0, name: "Ok" });
      forge.application({ file: "ok.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
      forge.classRow({ file: "key.cs", ordinal: 0, name: "Key", partialKey: MB });
      forge.classRow({ file: "container.cs", ordinal: 0, name: "Container", container: MB });
      forge.classRow({ file: "override.cs", ordinal: 0, name: "Over" });
      forge.method({ file: "override.cs", ordinal: 1, name: "M", className: "Over", classLine: 1, line: 2 });
      forge.raw("UPDATE class_members SET is_override = 2 WHERE name = 'M'");
      forge.classRow({ file: "name.cs", ordinal: 0, name: "Name" });
      forge.raw("UPDATE class_members SET name = x'6162' WHERE name = 'Name'");
      forge.classRow({ file: "ordinal.cs", ordinal: 0, name: "Ordinal" });
      forge.classRow({ file: "ordinal.cs", ordinal: 2000, name: "Late" });
      forge.classRow({ file: "garbage.cs", ordinal: 0, name: "Garbage", partialKey: "x" });
    });
    const result = check({ require: "Tag" });
    const files = result.incompleteFiles.first.map((file) => file.path).sort();
    expect(files).toEqual(["container.cs", "key.cs", "name.cs", "ordinal.cs", "override.cs"]);
    expect(result.incompleteFiles.first.every((file) => file.detail === "index cannot be read; rebuild with --reindex")).toBe(true);
    // Rows of S2 were dropped: a partial class is never read as complete (fail closed), LIM4 says why.
    expect(incomplete(result)).toEqual(["Garbage:partial-part-unread"]);
    expect(result.limitations).toEqual(["C# class index over its read limit; inheritance or partial parts not read for some declarations."]);
    expect(result.counts.satisfied).toBe(1);
  });

  it("10,000 member rows for one path: only the first 2000 are readable, the file is incomplete", async () => {
    const { forge, check } = await forged();
    forge.batch(() => {
      forge.application({ file: "t.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
      forge.classRow({ file: "t.cs", ordinal: 0, name: "T" });
      for (let i = 1; i < 10_000; i += 1) forge.classRow({ file: "many.cs", ordinal: i, name: `C${i}` });
    });
    const result = check({ require: "Tag" });
    expect(result.incompleteFiles.first.map((file) => file.path)).toEqual(["many.cs"]);
    expect(result.counts.checked).toBe(1);
  }, 60_000);

  it("a member row with a path over 4096 characters cannot be attributed: the rebuild error is thrown", async () => {
    const { forge, check } = await forged();
    forge.raw("PRAGMA foreign_keys = OFF");
    forge.file("a.cs");
    forge.raw("INSERT INTO class_members (path, ordinal, kind, name, visibility, line, col, container, arity) VALUES (?, 0, 'class', 'X', 'public', 1, 1, '', 0)", [`${harness.root}/${"p".repeat(5000)}.cs`]);
    expect(() => check({ require: "Tag" })).toThrow("The decorator index cannot be read; rebuild it with --reindex.");
  });

  it("U53: a part row outside the workspace root is dropped, never printed; the type is read as unread", async () => {
    const { forge, check } = await forged();
    const key = JSON.stringify(["", "P", 0]);
    forge.batch(() => {
      forge.classRow({ file: "p.cs", ordinal: 0, name: "P", partialKey: key });
      forge.application({ file: "t.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
      forge.classRow({ file: "t.cs", ordinal: 0, name: "T" });
    });
    forge.raw("PRAGMA foreign_keys = OFF");
    forge.raw("INSERT INTO file_index (path, lang, last_modified, indexed_at) VALUES ('/elsewhere/forged.cs', 'csharp', 1, 1)");
    forge.raw("INSERT INTO class_members (path, ordinal, kind, name, visibility, line, col, container, arity, partial_key) VALUES ('/elsewhere/forged.cs', 0, 'class', 'P', 'public', 1, 1, '', 0, ?)", [key]);
    const result = check({ require: "Tag", scope: "p.cs" });
    expect(incomplete(result)).toEqual(["P:partial-part-unread"]);
    expect(JSON.stringify(result)).not.toContain("elsewhere");
  });

  it("an oversized or foreign class_bases row, or a forged cycle, never hangs and never concludes: incomplete, LIM4 for the unreadable one", async () => {
    const { forge, check } = await forged();
    forge.batch(() => {
      forge.classRow({ file: "t.cs", ordinal: 0, name: "T" });
      forge.application({ file: "t.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
      forge.classRow({ file: "c.cs", ordinal: 0, name: "A", bases: [{ name: "B" }] });
      forge.classRow({ file: "c.cs", ordinal: 1, name: "B", bases: [{ name: "A" }] });
    });
    const cycle = check({ require: "Tag" });
    expect(incomplete(cycle)).toEqual(["A:base-class", "B:base-class"]);
    forge.raw("INSERT INTO class_bases (path, class_ordinal, ordinal, qualifier, name, arity) VALUES (?, 0, 1, NULL, ?, 0)", [`${harness.root}/c.cs`, "n".repeat(1_000_000)]);
    const big = check({ require: "Tag" });
    expect(incomplete(big)).toEqual(["A:base-class", "B:base-class"]);
    expect(big.limitations).toEqual(["C# class index over its read limit; inheritance or partial parts not read for some declarations."]);
  });
});

describe("statements and plans (U54, B5)", () => {
  const SQL = { S1: MEMBERS_TS_SQL, S1c: MEMBERS_CSHARP_SQL, S1b: MEMBERS_CSHARP_OVER_SQL, S2: S2_SQL, S3: S3_SQL, S4: S4_SQL };
  const PARAMETERS: Record<string, string[]> = { S1: ["*"], S1c: ["*"], S1b: ["*"], S2: [], S3: [], S4: [] };

  it("each statement runs at most once per check call over a 2,000-class workspace, and every plan is the planned one", async () => {
    const { forge, db, check } = await forged();
    forge.batch(() => {
      for (let i = 0; i < 2000; i += 1) forge.classRow({ file: `f${Math.floor(i / 500)}.cs`, ordinal: i % 500, name: `C${i}`, container: `N${i % 7}`, bases: i > 0 ? [{ name: `C${i - 1}` }] : [], partialKey: i % 20 === 0 ? JSON.stringify([`N${i % 7}`, `C${i}`, 0]) : null });
      forge.application({ file: "f0.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
    });
    const seen = new Map<string, number>();
    const exec = db.exec.bind(db);
    db.exec = ((sql: string, params?: never) => {
      for (const [name, text] of Object.entries(SQL)) if (sql === text) seen.set(name, (seen.get(name) ?? 0) + 1);
      return exec(sql, params);
    }) as typeof db.exec;
    check({ require: "Tag" });
    db.exec = exec;
    for (const name of ["S1", "S1c", "S1b", "S2", "S3"]) expect(seen.get(name) ?? 0, name).toBeLessThanOrEqual(1);
    expect([...seen.keys()].sort()).toEqual(["S1", "S1b", "S1c", "S2", "S3"]);
  });

  it("U54: EXPLAIN QUERY PLAN of S1, S1c, S1b, S2, S3, S4 over 20,000 C# and 20,000 TS classes", async () => {
    const { forge, db } = await forged();
    forge.batch(() => {
      for (let i = 0; i < 20_000; i += 1) {
        forge.classRow({ file: `c${Math.floor(i / 1000)}.cs`, ordinal: i % 1000, name: `C${i}`, container: "N", bases: [{ name: "B" }], partialKey: i % 20 === 0 ? `["N","C${i}",0]` : null });
        forge.raw("INSERT INTO file_index (path, lang, last_modified, indexed_at) VALUES (?, 'typescript', 1, 1) ON CONFLICT DO NOTHING", [`${harness.root}/t${Math.floor(i / 1000)}.ts`]);
        forge.raw("INSERT INTO class_members (path, ordinal, kind, name, visibility, line, col) VALUES (?, ?, 'class', ?, NULL, 1, 1)", [`${harness.root}/t${Math.floor(i / 1000)}.ts`, i % 1000, `T${i}`]);
      }
      for (let i = 0; i < 100; i += 1) forge.method({ file: "c0.cs", ordinal: 5000 + i, name: "M", className: "C", classLine: 1, line: 2, partialKey: `["N","C",0,"M",0,""]` });
    });
    const plans: Record<string, string> = {};
    for (const [name, sql] of Object.entries(SQL)) {
      const rows = db.exec(`EXPLAIN QUERY PLAN ${sql}`, PARAMETERS[name].map(() => `${harness.root}/**`))[0].values;
      plans[name] = rows.map((row) => String(row[3])).join(" | ");
    }
    writeFileSync("/private/tmp/claude-501/s/989127303487/scratchpad/plans.json", JSON.stringify(plans, null, 1));
    for (const plan of Object.values(plans)) expect(plan).not.toContain("idx_nodes_type");
    expect(plans.S2).toContain("USING INDEX idx_class_members_csclass");
    expect(plans.S3).toMatch(/SCAN class_bases/);
    expect(plans.S4).toContain("idx_class_members_partial");
  }, 60_000);
});
