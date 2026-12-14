import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewGateAnalyzer } from "@/analyzer/ReviewGateAnalyzer";
import { provider, repo, review } from "./csharpReviewHarness";

afterEach(() => vi.restoreAllMocks());

type Spied = { readHeadContent(ref: string, absolute: string, relative: string): Promise<string | null>; getContractImpact(...args: unknown[]): Promise<unknown> };

/** Reads of each consumer file and the most changed symbols reported at once, for one review. */
async function measure(root: string, dependents: ReturnType<typeof provider>): Promise<{ reads: Map<string, number>; peak: number; result: Awaited<ReturnType<typeof review>> }> {
  const analyzer = new ReviewGateAnalyzer(root, dependents, undefined, process.cwd());
  const spied = analyzer as unknown as Spied;
  const reads = new Map<string, number>();
  const readHead = spied.readHeadContent.bind(analyzer);
  vi.spyOn(spied, "readHeadContent").mockImplementation((ref, absolute, relative) => {
    reads.set(relative, (reads.get(relative) ?? 0) + 1);
    return readHead(ref, absolute, relative);
  });
  let running = 0;
  let peak = 0;
  const impact = spied.getContractImpact.bind(analyzer);
  vi.spyOn(spied, "getContractImpact").mockImplementation(async (...args) => {
    running++;
    peak = Math.max(peak, running);
    try { return await impact(...args); } finally { running--; }
  });
  const result = await analyzer.analyze({ baseRef: "main" });
  return { reads, peak, result };
}

const members = (count: number, prefix: string, suffix = ""): string => Array.from({ length: count }, (_unused, index) => `  ${suffix}public int ${prefix}${index}() => ${index};`).join("\n");
const consumerFiles = (count: number, size: number, extension: string): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_unused, index) => [`consumers/K${String(index).padStart(4, "0")}.${extension}`, `// ${"x".repeat(size)}\nexport const k${index} = 1;\n`]));

describe("fan-out of a review with many changed members and many consumers (#920 R8, S7)", { timeout: 120_000 }, () => {
  it("TypeScript: reads each consumer once for all the changed members of a class, and reports at most 8 symbols at once", async () => {
    const consumers = consumerFiles(40, 20_000, "ts");
    const before = `export class Big {\n${members(60, "m").replaceAll("public int ", "").replaceAll("() =>", "(): number { return").replaceAll(/;$/gm, "; }")}\n}\n`;
    const after = before.replaceAll(/\bm(\d+)\(\)/g, "n$1()");
    const root = repo({ "big.ts": before, ...consumers }, { "big.ts": after });
    const dependents = provider(root, { Big: Object.keys(consumers) });
    const { reads, peak, result } = await measure(root, dependents);
    expect(result.symbols.length).toBeGreaterThanOrEqual(60);
    for (const file of Object.keys(consumers)) expect(reads.get(file) ?? 0, file).toBeLessThanOrEqual(1);
    expect(peak).toBeLessThanOrEqual(8);
    // The dependents of the class are walked once, not once per member.
    expect(dependents.lookups.filter((symbol) => symbol === "Big")).toHaveLength(1);
  });

  it("C#: one walk of the type for 2,000 changed members, and no consumer read at all", async () => {
    const before = `namespace App;\npublic class Big\n{\n${members(2000, "M")}\n}\n`;
    const after = before.replaceAll(/\bM(\d+)\(\)/g, "N$1()");
    const consumers = Object.fromEntries(Array.from({ length: 50 }, (_unused, index) => [`K${index}.cs`, "namespace App;\npublic class K { Big b; }\n"]));
    const root = repo({ "Big.cs": before, ...consumers }, { "Big.cs": after });
    const dependents = provider(root, { Big: Object.keys(consumers) });
    const { reads, peak, result } = await measure(root, dependents);
    expect(result.symbols.filter((symbol) => symbol.breakingChanges.some((change) => change.severity === "error"))).toHaveLength(2000);
    expect(dependents.lookups.filter((symbol) => symbol === "Big")).toHaveLength(1);
    for (const file of Object.keys(consumers)) expect(reads.get(file) ?? 0).toBe(0);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it("keeps a consumer unverified, and says so once, when the text of the review's consumers outgrows the budget", async () => {
    // 700 consumers of 50,000 characters are over the 32 MiB a review keeps.
    const consumers = consumerFiles(700, 50_000, "ts");
    const before = "export class Big {\n  a(): number { return 1; }\n  b(): number { return 1; }\n}\n";
    const root = repo({ "big.ts": before, ...consumers }, { "big.ts": before.replace("a():", "aa():").replace("b():", "bb():") });
    const dependents = provider(root, { Big: Object.keys(consumers) });
    const { reads, peak, result } = await measure(root, dependents);
    for (const file of Object.keys(consumers)) expect(reads.get(file) ?? 0).toBeLessThanOrEqual(1);
    const symbol = result.symbols.find((item) => item.name === "Big.a");
    // The consumers read before the budget ran out do not name the member and drop out; the ones left unread are kept: unknown is not unaffected.
    const [line] = result.limitations.filter((item) => item.includes("text budget of one review, kept unverified"));
    expect(line).toBeDefined();
    const unread = Number(/^(\d+) consumer file/.exec(line)?.[1]);
    expect(unread).toBeGreaterThan(0);
    expect(unread).toBeLessThan(700);
    expect(symbol?.consumers.unverified).toHaveLength(unread);
  });

  it.each([
    ["TypeScript: 60 changed files", () => {
      const base = Object.fromEntries(Array.from({ length: 60 }, (_unused, index) => [`f${index}.ts`, "export function f(a: number) { return a; }\n"]));
      return repo(base, Object.fromEntries(Object.keys(base).map((file) => [file, "export function f(a: number, b: number) { return a; }\n"])));
    }],
    ["C#: a deleted file declaring 1,000 types, and 30 consumers", () => {
      const types = Array.from({ length: 1000 }, (_unused, index) => `public class T${index} { }`).join("\n");
      const consumers = Object.fromEntries(Array.from({ length: 30 }, (_unused, index) => [`C${index}.cs`, "namespace App;\npublic class C { T1 t; }\n"]));
      return repo({ "Big.cs": `namespace App;\n${types}\n`, ...consumers }, { "Big.cs": null });
    }],
  ])("%s: never more than 8 git processes at once", async (_name, build) => {
    const root = build();
    const analyzer = new ReviewGateAnalyzer(root, provider(root), undefined, process.cwd());
    // Counted inside the limiter: every git process of the review (show, diff, rev-parse, grep) is admitted by it.
    const gate = analyzer as unknown as { limitGit: <T>(fn: () => Promise<T>) => Promise<T> };
    const limit = gate.limitGit;
    let running = 0;
    let peak = 0;
    let total = 0;
    gate.limitGit = (fn) => limit(async () => {
      running++;
      total++;
      peak = Math.max(peak, running);
      try { return await fn(); } finally { running--; }
    });
    const result = await analyzer.analyze({ baseRef: "main" });
    expect(total).toBeGreaterThanOrEqual(5);
    expect(peak).toBeLessThanOrEqual(8);
    expect(result.symbols.length).toBeGreaterThan(0);
  });
});
