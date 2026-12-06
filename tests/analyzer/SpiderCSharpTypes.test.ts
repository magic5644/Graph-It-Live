import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { normalizePath } from "@/shared/path";

/** C# file edges through Spider's call sites (#886): every part of a `partial` type is a target. */
const fixture = (name: string) => path.resolve(__dirname, "fixtures/csharp-types", name);

describe("Spider on C# types", { timeout: 60_000 }, () => {
  let spider: Spider | undefined;
  afterEach(async () => {
    await spider?.dispose();
    spider = undefined;
  });
  const open = (name: string) => {
    spider = new Spider({ rootDir: fixture(name), extensionPath: process.cwd(), enableReverseIndex: false });
    return spider;
  };
  const rel = (root: string, file: string) => path.relative(root, file).replaceAll("\\", "/");

  it("getReadOnlyDependencyGraph gives one edge per part of a partial type, with the first use line", async () => {
    const root = fixture("partial");
    const graph = await open("partial").getReadOnlyDependencyGraph(path.join(root, "Use.cs"));
    expect(graph.edges.map((edge) => [rel(root, edge.target), edge.sourceLine])).toEqual([["Order.Part1.cs", 3], ["Order.Part2.cs", 3]]);
  });

  it("getReadOnlyDependencyGraph keeps a file's own types out of its edges", async () => {
    const root = fixture("declared-target");
    const graph = await open("declared-target").getReadOnlyDependencyGraph(path.join(root, "Models/User.cs"));
    expect(graph.edges).toEqual([]);
  });

  it("analyze resolves the same edges as the read-only graph", async () => {
    const root = fixture("partial");
    const deps = await open("partial").analyze(path.join(root, "Use.cs"));
    expect(deps.map((dep) => rel(root, dep.path))).toEqual(["Order.Part1.cs", "Order.Part2.cs"]);
  });

  it("sideEffectTargets of a .cs source parses nothing", async () => {
    const root = fixture("partial");
    const service = (open("partial") as unknown as { symbolService: { sideEffectTargets(file: string): Promise<Set<string>> } }).symbolService;
    const parse = vi.fn();
    const languages = (spider as unknown as { languageService: { getAnalyzer(file: string): { parseImports: unknown } } }).languageService;
    languages.getAnalyzer(path.join(root, "Use.cs")).parseImports = parse;
    expect((await service.sideEffectTargets(normalizePath(path.join(root, "Use.cs")))).size).toBe(0);
    expect(parse).not.toHaveBeenCalled();
  });

  it("a file using a partial type keeps every part used in a symbol dependency check", async () => {
    const root = fixture("partial");
    const instance = open("partial");
    const used = await instance.verifyDependencyUsageBatch(path.join(root, "Use.cs"), [path.join(root, "Order.Part1.cs"), path.join(root, "Order.Part2.cs")]);
    expect([...used.values()]).toEqual([true, true]);
  });
});
