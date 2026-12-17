/** #925 code round 1 review fixes: partial visibility (T1), guessed bases (T2), acronym classes (T3), bounded walks (N1-N5). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { checkDecoratorsInDb, type CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import type { CheckStats } from "@/analyzer/callgraph/decoratorJudge";
import { readGlobalUsingsPrefix } from "@/analyzer/callgraph/csharpGlobalPrefix";
import { MAX_CSHARP_MEMBER_ROWS } from "@/analyzer/callgraph/decoratorQuery";
import { normalizePath } from "@/shared/path";
import type { Harness } from "./csharpAttributeHarness";
import { CLI, workspace } from "./csharpAttributeCheckHarness";
import { Forge } from "./csharpAttributeForge";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cr5-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const run = (files: Record<string, string>) => workspace(harness, files, open);

const label = (d: { className: string | null; name: string }) => (d.className === null ? d.name : `${d.className}.${d.name}`);
const missing = (r: CheckDecoratorsResult) => r.missing.map(label);
const incomplete = (r: CheckDecoratorsResult) => r.incomplete.map((d) => `${label(d)}:${d.reason}`);
const Z = { "carrier/z.cs": "[Authorize] public class Zed { }\n" };
const LIM4 = "C# class index over its read limit; inheritance or partial parts not read for some declarations.";

async function forged(build: (forge: Forge) => void, query: Parameters<typeof checkDecoratorsInDb>[2], maxEdgeVisits?: number) {
  const indexer = await harness.newIndexer();
  open.push(indexer);
  const root = normalizePath(harness.root);
  const forge = new Forge(indexer.getDb(), root);
  forge.batch(() => {
    build(forge);
    forge.classRow({ file: "tag.cs", ordinal: 0, name: "Tag", line: 1 });
    forge.application({ file: "tag.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
  });
  const stats: CheckStats = { judgeCalls: 0, expansions: 0, edgeVisits: 0, partialGroups: 0 };
  const result = checkDecoratorsInDb(indexer.getDb(), root, query, CLI, { stats, maxEdgeVisits });
  return { result, stats };
}

describe("T1: --publicOnly reads a partial class as a whole", () => {
  it("public on a later part keeps the class, which is then checked and missing", async () => {
    const { check } = await run({ "a.cs": "partial class Foo { }\n", "b.cs": "public partial class Foo { }\n", ...Z });
    const result = check({ require: "Authorize", target: "class", publicOnly: true, scope: "*.cs" });
    expect(result.counts.checked).toBe(1);
    expect(missing(result)).toEqual(["Foo"]);
  });

  it("public on the first part gives the same answer; no public part leaves the class out", async () => {
    const first = await run({ "a.cs": "public partial class Foo { }\n", "b.cs": "partial class Foo { }\n", ...Z });
    expect(missing(first.check({ require: "Authorize", target: "class", publicOnly: true, scope: "*.cs" }))).toEqual(["Foo"]);
    const none = await run({ "a.cs": "partial class Foo { }\n", "b.cs": "partial class Foo { }\n", ...Z });
    expect(() => none.check({ require: "Authorize", target: "class", publicOnly: true, scope: "*.cs" })).toThrow(/No eligible class/);
  });

  it("a part outside the scope is surfaced as incomplete, never dropped", async () => {
    const { check } = await run({ "in/a.cs": "partial class Foo { }\n", "out/b.cs": "public partial class Foo { }\n", ...Z });
    const result = check({ require: "Authorize", target: "class", publicOnly: true, scope: "in/**" });
    expect(incomplete(result)).toEqual(["Foo:partial-part-unread"]);
  });
});

describe("T2: an inherited attribute is certain only from one workspace class", () => {
  it("a same-name workspace class in another namespace while `using Ext;` binds an outside type: incomplete", async () => {
    const { check } = await run({
      "o.cs": "namespace Other { [Authorize] public class Base { } }\n",
      "d.cs": "using Ext;\nnamespace App { public class D : Base { } }\n",
    });
    const result = check({ require: "Authorize", target: "class" });
    expect(result.counts.satisfied).toBe(1);
    expect(incomplete(result)).toEqual(["D:base-class"]);
  });

  it("two same-name bases in one namespace: incomplete, not satisfied", async () => {
    const { check } = await run({
      "a.cs": "namespace N { [Authorize] public class Base { } }\n",
      "b.cs": "namespace N { [Authorize] public class Base { } }\n",
      "d.cs": "namespace N { public class D : Base { } }\n",
    });
    const result = check({ require: "Authorize", target: "class" });
    expect(result.counts.satisfied).toBe(2);
    expect(incomplete(result)).toEqual(["D:base-class"]);
  });

  it("one unambiguous workspace base still satisfies", async () => {
    const { check } = await run({ "a.cs": "namespace N { [Authorize] public class Base { } public class D : Base { } }\n" });
    const result = check({ require: "Authorize", target: "class" });
    expect(result.counts).toMatchObject({ satisfied: 2, incomplete: 0, missing: 0 });
  });
});

describe("T3: a class named with an acronym after I is a class", () => {
  it("`class Foo : IOException` is an unlisted external base: incomplete, not missing", async () => {
    const { check } = await run({ "a.cs": "[Marker] public class Z { }\npublic class Foo : System.IO.IOException { }\npublic class Bar : IOException { }\n" });
    expect(incomplete(check({ require: "Marker", target: "class" }))).toEqual(["Foo:base-class", "Bar:base-class"]);
  });

  it("a real interface name is still no base class", async () => {
    const { check } = await run({ "a.cs": "[Marker] public class Z { }\npublic class Foo : IDisposable { }\n" });
    expect(missing(check({ require: "Marker", target: "class" }))).toEqual(["Foo"]);
  });
});

describe("N1-N3, N5: bounded work", () => {
  it("N1: a chain `C_i : Ext_i, C_i+1` does linear work (doubling it at most doubles the counted work)", async () => {
    const build = (n: number) => (forge: Forge) => {
      for (let i = 0; i < n; i += 1) forge.classRow({ file: `c${Math.floor(i / 500)}.cs`, ordinal: i % 500, name: `C${i}`, line: 1 + (i % 500), bases: [{ name: `Ext${i}` }, ...(i + 1 < n ? [{ name: `C${i + 1}` }] : [])] });
    };
    const query = { require: "Tag", scope: "c*.cs", target: "class" as const };
    const small = await forged(build(1500), query);
    const big = await forged(build(3000), query);
    expect(big.result.counts.incomplete).toBe(3000);
    // Quadratic name merging (every external name kept) makes the comparisons ~4x per doubling; linear is ~2x.
    expect(big.stats.nameMerges).toBeLessThanOrEqual(2 * (small.stats.nameMerges ?? 0) + 8);
    expect(big.stats.edgeVisits).toBeLessThanOrEqual(2 * small.stats.edgeVisits + 8);
  }, 60_000);

  it("N2: many same-name classes in one namespace are cut (LIM4), work stays linear", async () => {
    const build = (n: number) => (forge: Forge) => {
      for (let i = 0; i < n; i += 1) forge.classRow({ file: `a${Math.floor(i / 500)}.cs`, ordinal: i % 500, name: "Base", container: "N", line: 1 + (i % 500) });
      for (let i = 0; i < n; i += 1) forge.classRow({ file: `d${Math.floor(i / 500)}.cs`, ordinal: i % 500, name: `D${i}`, container: "N", bases: [{ name: "Base" }], line: 1 + (i % 500) });
    };
    const query = { require: "Tag", scope: "d*.cs", target: "class" as const };
    const small = await forged(build(2000), query);
    const big = await forged(build(4000), query);
    expect(big.result.limitations).toContain(LIM4);
    expect(big.result.counts.incomplete).toBe(4000);
    expect(big.result.counts.missing).toBe(0);
    expect(big.stats.edgeVisits).toBeLessThanOrEqual(2 * small.stats.edgeVisits + 8);
  }, 120_000);

  it("N2: the candidates a base entry joins are charged on every class that names it", async () => {
    const build = (forge: Forge) => {
      for (let i = 0; i < 6; i += 1) forge.classRow({ file: "a.cs", ordinal: i, name: "Base", container: "N", line: 1 + i });
      for (let i = 0; i < 100; i += 1) forge.classRow({ file: "d.cs", ordinal: i, name: `D${i}`, container: "N", bases: [{ name: "Base" }], line: 1 + i });
    };
    const { result, stats } = await forged(build, { require: "Tag", scope: "d.cs", target: "class" }, 300);
    expect(stats.edgeVisits).toBeGreaterThan(300);
    expect(result.limitations).toContain(LIM4);
    expect(result.counts.incomplete).toBeGreaterThan(0);
  });

  it("N3: the namespace levels climbed are charged", async () => {
    const container = Array.from({ length: 12 }, (_, i) => `L${i}`).join(".");
    const { stats } = await forged((forge) => forge.classRow({ file: "d.cs", ordinal: 0, name: "D", container, bases: [{ name: "Nowhere" }], line: 1 }), { require: "Tag", scope: "d.cs", target: "class" });
    expect(stats.edgeVisits).toBeGreaterThanOrEqual(13);
  });

  it("N5: past the C# member row cap every C# file is left unread, never a pass", async () => {
    const rows = MAX_CSHARP_MEMBER_ROWS + 1;
    // Nothing is judged: the check refuses (every file could not be checked) instead of passing on a prefix of the rows.
    await expect(forged((forge) => {
      for (let i = 0; i < rows; i += 1) forge.method({ file: `m${Math.floor(i / 1500)}.cs`, ordinal: i % 1500, name: `M${i}`, className: "C", classLine: 1, line: 2 + (i % 1500) });
    }, { require: "Tag", scope: "m*.cs", target: "method" })).rejects.toThrow(/could not be checked/);
  }, 300_000);
});

describe("N4: the global-usings prefix reads regular files only", () => {
  it("a directory gives null, a regular file is read", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gil-cr5-pfx-"));
    try {
      expect(readGlobalUsingsPrefix(dir)).toBeNull();
      const file = path.join(dir, "G.cs");
      writeFileSync(file, "global using Foo = Ns.Bar;\n");
      expect(readGlobalUsingsPrefix(file)).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
