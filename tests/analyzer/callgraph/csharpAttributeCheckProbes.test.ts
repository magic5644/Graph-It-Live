/**
 * Complexity probes P1-P7 of the #925 spec (section 7): each input at N and 2N, the counted work must at most double
 * (plus a constant). Rows are forged straight into the index, so 20,000 classes cost milliseconds. Times are recorded
 * to `PROBE_TIMES_FILE` when it is set (the hand-back reads them); the assertions are on counted work, never on a clock.
 */
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { checkDecoratorsInDb, type CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import type { CheckStats } from "@/analyzer/callgraph/decoratorJudge";
import { normalizePath } from "@/shared/path";
import type { Harness } from "./csharpAttributeHarness";
import { CLI } from "./csharpAttributeCheckHarness";
import { Forge } from "./csharpAttributeForge";
import { createTreeSitterHarness } from "./treeSitterHarness";

const counted = vi.hoisted(() => ({ isMatch: 0 }));
vi.mock("@/analyzer/callgraph/decoratorRequirement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/analyzer/callgraph/decoratorRequirement")>();
  return { ...actual, isMatch: (...args: Parameters<typeof actual.isMatch>) => { counted.isMatch += 1; return actual.isMatch(...args); } };
});

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cap-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

interface Probe {
  stats: CheckStats;
  isMatch: number;
  statements: number;
  ms: number;
  result: CheckDecoratorsResult;
}

/** Builds the forged workspace of size `n`, runs one check, returns the counted work. */
async function probe(build: (forge: Forge, n: number) => void, query: Parameters<typeof checkDecoratorsInDb>[2], n: number): Promise<Probe> {
  const indexer = await harness.newIndexer();
  open.push(indexer);
  const db = indexer.getDb();
  const root = normalizePath(harness.root);
  const forge = new Forge(db, root);
  forge.batch(() => build(forge, n));
  let statements = 0;
  const exec = db.exec.bind(db);
  db.exec = ((sql: string, params?: never) => { statements += 1; return exec(sql, params); }) as typeof db.exec;
  counted.isMatch = 0;
  const stats: CheckStats = { judgeCalls: 0, expansions: 0, edgeVisits: 0, partialGroups: 0 };
  const started = performance.now();
  const result = checkDecoratorsInDb(db, root, query, CLI, { stats });
  const ms = performance.now() - started;
  db.exec = exec;
  return { stats, isMatch: counted.isMatch, statements, ms, result };
}

const record = (name: string, small: Probe, big: Probe) => {
  if (process.env.PROBE_TIMES_FILE) appendFileSync(process.env.PROBE_TIMES_FILE, `${JSON.stringify({ probe: name, ms: [small.ms, big.ms], ratio: big.ms / Math.max(small.ms, 1), small: { ...small.stats, isMatch: small.isMatch, statements: small.statements }, big: { ...big.stats, isMatch: big.isMatch, statements: big.statements } })}\n`);
};

/** Doubling the input at most doubles the counted work (plus a constant). */
const linear = (small: number, big: number, constant = 8) => expect(big).toBeLessThanOrEqual(2 * small + constant);

/** One class at line 1 with `methods` methods, one application `Zed` on the first so the name exists. */
function oneClass(forge: Forge, file: string, name: string, methods: number, firstOrdinal = 0): void {
  forge.classRow({ file, ordinal: firstOrdinal, name, line: 1 });
  for (let i = 0; i < methods; i += 1) forge.method({ file, ordinal: firstOrdinal + 1 + i, name: `M${i}`, className: name, classLine: 1, line: i + 2 });
}

describe("complexity probes (spec section 7)", () => {
  it("P1: one class with 999 / 1,998 methods: judge calls = methods, isMatch linear", async () => {
    const build = (forge: Forge, n: number) => {
      oneClass(forge, "c.cs", "C", n);
      for (let i = 0; i < n; i += 1) forge.application({ file: "c.cs", ordinal: i, target: "method", line: i + 2, name: i === 0 ? "Zed" : "Other" });
    };
    const query = { require: "Zed", scope: "**", target: "method" as const };
    const small = await probe(build, query, 999);
    const big = await probe(build, query, 1998);
    expect([small.stats.judgeCalls, big.stats.judgeCalls]).toEqual([999, 1998]);
    linear(small.isMatch, big.isMatch);
    record("P1", small, big);
  }, 60_000);

  it("P2: 250 / 500 distinct class attributes x 1,999 methods, with --classSatisfies and with --inClassDecorator: isMatch <= 2 x (attributes + methods) + c", async () => {
    const build = (forge: Forge, attributes: number) => {
      oneClass(forge, "c.cs", "C", 1999);
      for (let i = 0; i < attributes; i += 1) forge.application({ file: "c.cs", ordinal: i, target: "class", line: 1, name: `Attr${i}` });
      forge.application({ file: "c.cs", ordinal: attributes, target: "method", line: 2, name: "Zed" });
    };
    for (const options of [{ classSatisfies: true }, { inClassDecorator: "Attr7" }]) {
      const query = { require: "Zed", scope: "**", target: "method" as const, ...options };
      const small = await probe(build, query, 250);
      const big = await probe(build, query, 500);
      expect(small.isMatch).toBeLessThanOrEqual(2 * (250 + 1999) + 16);
      expect(big.isMatch).toBeLessThanOrEqual(2 * (500 + 1999) + 16);
      expect(big.stats.judgeCalls).toBe(1999);
      record(`P2 ${Object.keys(options)[0]}`, small, big);
    }
  }, 60_000);

  it("P3: a partial class of 32 / 64 parts, 499 attributes and 1,999 methods each: one merge per key, isMatch <= 2 x rows + c", async () => {
    const key = JSON.stringify(["N", "P", 0]);
    const build = (forge: Forge, parts: number) => {
      for (let part = 0; part < parts; part += 1) {
        const file = `p${part}.cs`;
        forge.classRow({ file, ordinal: 0, name: "P", container: "N", partialKey: key, line: 1 });
        for (let i = 0; i < 1998; i += 1) forge.method({ file, ordinal: 1 + i, name: `M${part}_${i}`, className: "P", classLine: 1, line: i + 2 });
        for (let i = 0; i < 499; i += 1) forge.application({ file, ordinal: i, target: "class", line: 1, name: `A${part}_${i}` });
      }
      forge.application({ file: "p0.cs", ordinal: 499, target: "method", line: 2, name: "Zed" });
    };
    const query = { require: "Zed", scope: "**", target: "method" as const, classSatisfies: true };
    const small = await probe(build, query, 32);
    const big = await probe(build, query, 64);
    expect([small.stats.partialGroups, big.stats.partialGroups]).toEqual([1, 1]);
    expect(big.isMatch).toBeLessThanOrEqual(2 * 64 * 499 + 64 * 1998 + 16);
    linear(small.stats.judgeCalls, big.stats.judgeCalls);
    record("P3", small, big);
  }, 120_000);

  it("P4: a base chain of 10,000 / 20,000 classes (--target class, all missing): expansions = N, statements constant", async () => {
    const build = (forge: Forge, n: number) => {
      for (let i = 0; i < n; i += 1) forge.classRow({ file: `f${Math.floor(i / 1000)}.cs`, ordinal: i % 1000, name: `C${i}`, bases: i === 0 ? [] : [{ name: `C${i - 1}` }], line: 1 + (i % 1000) });
      forge.application({ file: "tag.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
      forge.classRow({ file: "tag.cs", ordinal: 0, name: "Tag", line: 1 });
    };
    const query = { require: "Tag", scope: "**", target: "class" as const };
    const small = await probe(build, query, 10_000);
    const big = await probe(build, query, 20_000);
    expect([small.stats.expansions, big.stats.expansions]).toEqual([10_000, 20_000]);
    expect(big.statements).toBe(small.statements);
    expect(big.result.counts.missing).toBe(20_000);
    record("P4", small, big);
  }, 120_000);

  it("P5: a diamond ladder of 2,500 / 5,000 levels (2 bases per class): expansions <= 2 x classes", async () => {
    const build = (forge: Forge, levels: number) => {
      let at = 0;
      const add = (name: string, bases: string[]) => {
        forge.classRow({ file: `f${Math.floor(at / 1000)}.cs`, ordinal: at % 1000, name, bases: bases.map((base) => ({ name: base })), line: 1 + (at % 1000) });
        at += 1;
      };
      add("L0", []);
      add("R0", []);
      for (let i = 1; i < levels; i += 1) {
        add(`L${i}`, [`L${i - 1}`, `R${i - 1}`]);
        add(`R${i}`, [`L${i - 1}`, `R${i - 1}`]);
      }
      forge.classRow({ file: "tag.cs", ordinal: 0, name: "Tag", line: 1 });
      forge.application({ file: "tag.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
    };
    const query = { require: "Tag", scope: "**", target: "class" as const };
    const small = await probe(build, query, 2500);
    const big = await probe(build, query, 5000);
    expect(small.stats.expansions).toBeLessThanOrEqual(2 * 2500 * 2);
    expect(big.stats.expansions).toBeLessThanOrEqual(2 * 5000 * 2);
    linear(small.stats.expansions, big.stats.expansions);
    record("P5", small, big);
  }, 120_000);

  it("P6: 300,000 forged partial rows of one key (past the 200,000 class cap): the read is bounded by the cap, LIM4 is set", async () => {
    const key = JSON.stringify(["N", "P", 0]);
    const build = (forge: Forge, rows: number) => {
      for (let i = 0; i < rows; i += 1) forge.classRow({ file: `f${Math.floor(i / 1000)}.cs`, ordinal: i % 1000, name: "P", container: "N", partialKey: key, line: 1 + (i % 1000), bases: [] });
      forge.application({ file: "f0.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
    };
    const query = { require: "Tag", scope: "f0.cs", target: "class" as const };
    const small = await probe(build, query, 300_000);
    expect(small.result.limitations).toContain("C# class index over its read limit; inheritance or partial parts not read for some declarations.");
    expect(small.result.counts.missing).toBe(0);
    record("P6", small, small);
  }, 300_000);

  it("P7: N / 2N classes named Foo in distinct namespaces and as many written `: Foo`: candidate visits <= 8 x refs + c", async () => {
    const build = (forge: Forge, n: number) => {
      for (let i = 0; i < n; i += 1) forge.classRow({ file: `a${Math.floor(i / 1000)}.cs`, ordinal: i % 1000, name: "Foo", container: `A${i}`, line: 1 + (i % 1000) });
      for (let i = 0; i < n; i += 1) forge.classRow({ file: `b${Math.floor(i / 1000)}.cs`, ordinal: i % 1000, name: `D${i}`, container: `B${i}`, bases: [{ name: "Foo" }], line: 1 + (i % 1000) });
      forge.classRow({ file: "tag.cs", ordinal: 0, name: "Tag", line: 1 });
      forge.application({ file: "tag.cs", ordinal: 0, target: "class", line: 1, name: "Tag" });
    };
    const query = { require: "Tag", scope: "b*.cs", target: "class" as const };
    const small = await probe(build, query, 10_000);
    const big = await probe(build, query, 20_000);
    expect(small.stats.edgeVisits).toBeLessThanOrEqual(8 * 10_000 + 16);
    expect(big.stats.edgeVisits).toBeLessThanOrEqual(8 * 20_000 + 16);
    linear(small.stats.edgeVisits, big.stats.edgeVisits);
    expect(big.result.counts.incomplete).toBe(20_000);
    record("P7", small, big);
  }, 120_000);
});
