import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { scanUnreferencedFiles } from "@/analyzer/deadcode/DeadCodeScanner";
import { AMBIGUOUS_TYPES_NEXT, reportUnresolvedImports } from "@/analyzer/utils/unresolvedImports";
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

describe("Spider ambiguous C# type names (#886 S9)", { timeout: 60_000 }, () => {
  let spider: Spider | undefined;
  let root = "";
  afterEach(async () => {
    await spider?.dispose();
    spider = undefined;
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = "";
  });
  /** A temp copy of a fixture, indexed with the reverse index on. */
  const openCopy = async (name: string) => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "graph-it-ambiguous-")));
    fs.cpSync(fixture(name), root, { recursive: true });
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
    return spider;
  };
  const ambiguous = async () => ((await spider!.getUnresolvedImports()) ?? []).filter((item) => item.ambiguous);
  const rel = (file: string) => path.relative(root, file).replaceAll("\\", "/");

  it("reports the ambiguous names apart, with candidates, never as a missing file", async () => {
    await openCopy("ambiguous");
    const found = await ambiguous();
    expect(found.map((item) => [rel(item.importer), item.specifier, item.ambiguous?.name])).toEqual(expect.arrayContaining([
      ["Use.cs", "A.User | B.User", "User"],
      ["UseD.cs", "D.Dup", "Dup"],
    ]));
    expect(found).toHaveLength(2);
    const report = reportUnresolvedImports((await spider!.getUnresolvedImports())!, root);
    expect(report.count).toBe(0);
    expect(report.ambiguousCount).toBe(2);
    expect(report.ambiguousExamples).toEqual([
      { file: "Use.cs", specifier: "A.User | B.User", name: "User", line: 4, candidates: ["A.User", "B.User"], candidateFiles: ["A/User.cs", "B/User.cs"] },
      { file: "UseD.cs", specifier: "D.Dup", name: "Dup", line: 1, candidates: ["D.Dup"], candidateFiles: ["D1.cs", "D2.cs"] },
    ]);
    expect(report.next).toBe(AMBIGUOUS_TYPES_NEXT);
  });

  it("stays silent for a name no workspace file declares (external), and for an alias that resolves", async () => {
    await openCopy("external");
    expect(await ambiguous()).toEqual([]);
    await spider?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    await openCopy("ambiguous");
    expect((await ambiguous()).some((item) => rel(item.importer) === "Fixed.cs")).toBe(false);
  });

  it("parses again only the files of the examples, and ambiguityOf parses nothing", async () => {
    await openCopy("ambiguous");
    const languages = (spider as unknown as { languageService: { getAnalyzer(file: string): { parseImports: (f: string) => Promise<unknown>; ambiguityOf: (f: string, s: string) => Promise<unknown> } } }).languageService;
    const analyzer = languages.getAnalyzer(path.join(root, "Use.cs"));
    const parse = vi.spyOn(analyzer, "parseImports");
    expect(await analyzer.ambiguityOf(path.join(root, "Use.cs"), "A.User | B.User")).not.toBeNull();
    expect(parse).not.toHaveBeenCalled();
    await spider!.getUnresolvedImports();
    expect(parse.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it("refreshes candidateFiles when a candidate moves between two files of its namespace", async () => {
    await openCopy("ambiguous");
    const before = (await ambiguous()).find((item) => item.specifier === "D.Dup")!;
    expect(before.ambiguous?.candidateFiles.map(rel).sort((a, b) => a.localeCompare(b))).toEqual(["D1.cs", "D2.cs"]);
    fs.writeFileSync(path.join(root, "D3.cs"), "namespace D { public class Dup { } }\n");
    fs.writeFileSync(path.join(root, "D2.cs"), "namespace D { }\n");
    await spider!.reindexStaleFiles([path.join(root, "D2.cs"), path.join(root, "D3.cs")]);
    const after = (await ambiguous()).find((item) => item.specifier === "D.Dup")!;
    expect(after.ambiguous?.candidateFiles.map(rel).sort((a, b) => a.localeCompare(b))).toEqual(["D1.cs", "D3.cs"]);
  });

  it("names the attribute as written: Foo for [Foo], FooAttribute when written in full", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "graph-it-ambiguous-")));
    fs.writeFileSync(path.join(root, "A.cs"), "namespace A { public class FooAttribute : System.Attribute { } }\n");
    fs.writeFileSync(path.join(root, "B.cs"), "namespace B { public class FooAttribute : System.Attribute { } }\n");
    fs.writeFileSync(path.join(root, "Short.cs"), "using A;\nusing B;\n\n[Foo]\npublic class Short { }\n");
    fs.writeFileSync(path.join(root, "Long.cs"), "using A;\nusing B;\n\n[FooAttribute]\npublic class Long { }\n");
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
    const names = Object.fromEntries((await ambiguous()).map((item) => [rel(item.importer), [item.ambiguous?.name, item.ambiguous?.line]]));
    expect(names).toEqual({ "Short.cs": ["Foo", 4], "Long.cs": ["FooAttribute", 4] });
  });

  it("a dead-file scan lowers the candidates of an ambiguous use, not its other files", async () => {
    await openCopy("ambiguous");
    const result = await scanUnreferencedFiles(spider!, root, {});
    const byFile = Object.fromEntries(result.unreferencedFiles.map((file) => [file.relativePath, file]));
    expect(byFile["D1.cs"]?.reasons).toContain("unresolved-import-in-workspace");
    expect(byFile["D2.cs"]?.reasons).toContain("unresolved-import-in-workspace");
    expect(byFile["Fixed.cs"]?.reasons ?? []).not.toContain("unresolved-import-in-workspace");
    expect(result.unresolvedImports).toMatchObject({ ambiguousCount: 2 });
  });
});
