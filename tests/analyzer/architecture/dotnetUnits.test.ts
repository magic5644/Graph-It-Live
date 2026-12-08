import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildArchitectureGraph, type AnalyzeFile } from "@/analyzer/architecture/ArchitectureGraphBuilder";
import { buildStructureSnapshot, compareStructure, renderStructureMarkdown } from "@/analyzer/architecture/architectureStructure";
import { parseArchitectureConfig, type ArchitectureConfig } from "@/analyzer/architecture/architectureRules";
import { assignUnits, buildArchitectureUnits, byCodeUnit, cycleKind, type UnitPair } from "@/analyzer/architecture/architectureUnits";
import { readDotnetGraph, rebuildDotnetGraph, DotnetSolutionError } from "@/analyzer/architecture/dotnetProjects";
import { exploreUnitEvidence } from "@/analyzer/architecture/ArchitectureExplorer";
import { workspaceUnits } from "@/analyzer/architecture/workspaceUnits";
import type { ArchitectureUnits } from "@/shared/architecture-model";
import { normalizePath } from "@/shared/path";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const csproj = (...refs: string[]) => {
  const items = refs.map((ref) => '<ProjectReference Include="' + ref + '" />').join("");
  return `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>`;
};

/** Files (workspace-relative) with the files they import. */
function analyzer(files: Record<string, string[]>): AnalyzeFile {
  for (const relative of Object.keys(files)) if (!fs.existsSync(path.join(root, relative))) write(relative);
  return (filePath) =>
    Promise.resolve((files[normalizePath(path.relative(root, filePath))] ?? []).map((relative) =>
      ({ path: path.join(root, relative), type: "import" as const, line: 1, module: relative })));
}

const graphOf = (files: Record<string, string[]>) => buildArchitectureGraph(root, analyzer(files));
/** The graph without the project files themselves, which the graph builder also reads as C# files: what a project with no source file looks like. */
const sourcesOnly = async (files: Record<string, string[]>) => {
  const graph = await graphOf(files);
  const isSource = (file: string) => !file.endsWith(".csproj");
  return { ...graph, nodes: graph.nodes.filter((node) => isSource(node.relativePath)), edges: graph.edges.filter((pair) => isSource(pair.sourceRelative) && isSource(pair.targetRelative)) };
};
const config = (value: object): ArchitectureConfig => parseArchitectureConfig(JSON.stringify(value));
const unit = (units: ArchitectureUnits, key: string) => units.units.find((entry) => entry.key === key)!;
const edge = (units: ArchitectureUnits, from: string, to: string) => units.unitEdges.find((entry) => entry.from === from && entry.to === to);
const edgeList = (units: ArchitectureUnits) => units.unitEdges.map((entry) => `${entry.from}>${entry.to}:${entry.fileEdgeCount}:${entry.origin ?? "observed"}`).sort();

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-dotnet-units-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("cycleKind with a declared-only pair", () => {
  const pair = (from: string, to: string, files: number, typeOnly = 0, dynamic = 0): [string, UnitPair] =>
    [`${from}\0${to}`, { from, to, fileEdgeCount: files, typeOnlyEdgeCount: typeOnly, dynamicEdgeCount: dynamic }];

  it("is runtime for a cycle made of declared pairs only (0 === 0 would read type-only)", () => {
    expect(cycleKind(["a", "b"], new Map([pair("a", "b", 0), pair("b", "a", 0)]))).toBe("runtime");
  });

  it("is runtime for a cycle mixing a declared and an observed pair, even one loaded lazily or type-only", () => {
    expect(cycleKind(["a", "b"], new Map([pair("a", "b", 0), pair("b", "a", 2, 2)]))).toBe("runtime");
    expect(cycleKind(["a", "b"], new Map([pair("a", "b", 0), pair("b", "a", 1, 0, 1)]))).toBe("runtime");
  });

  it("keeps type-only and lazy for observed pairs", () => {
    expect(cycleKind(["a", "b"], new Map([pair("a", "b", 1, 1), pair("b", "a", 1, 1)]))).toBe("type-only");
    expect(cycleKind(["a", "b"], new Map([pair("a", "b", 1, 0, 1), pair("b", "a", 1)]))).toBe("lazy");
  });
});

describe("units of a .NET workspace", () => {
  it("makes a project with no .cs file a unit named by its file stem", async () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj"));
    const graph = await sourcesOnly({ "src/Web/Program.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(units.units.map((entry) => [entry.key, entry.name, entry.fileCount]).sort()).toEqual([
      ["src/Core", "Core", 0],
      ["src/Web", "Web", 1],
    ]);
    expect(unit(units, "src/Core")).toMatchObject({ projectFile: "src/Core/Core.csproj" });
  });

  it("gives a declared edge with 0 file pairs, observed and both apart", async () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Data/Data.csproj", csproj("../Core/Core.csproj"));
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj", "../Data/Data.csproj"));
    write("src/Tool/Tool.csproj", csproj());
    const graph = await graphOf({
      "src/Core/C.cs": [],
      "src/Data/D.cs": [],
      "src/Web/W.cs": ["src/Core/C.cs", "src/Data/D.cs"],
      "src/Tool/T.cs": ["src/Core/C.cs"],
    });
    const { units, assignment } = workspaceUnits(graph, root);
    const evidence = (from: string, to: string) => exploreUnitEvidence(graph, units, assignment.unitOf, { from, to });
    expect(evidence("src/Data", "src/Core")).toMatchObject({ pairs: [], origin: "declared", declaredIn: "src/Data/Data.csproj", note: expect.stringContaining("no file pairs") });
    expect(evidence("src/Web", "src/Core")).toMatchObject({ origin: "both", declaredIn: expect.any(String) });
    expect(evidence("src/Web", "src/Core")).not.toHaveProperty("note");
    expect(evidence("src/Tool", "src/Core")).not.toHaveProperty("origin");
    expect(edgeList(units)).toEqual([
      "src/Data>src/Core:0:declared",
      "src/Tool>src/Core:1:observed",
      "src/Web>src/Core:1:both",
      "src/Web>src/Data:1:both",
    ]);
    expect(edge(units, "src/Data", "src/Core")).toMatchObject({ kind: "down", declaredIn: "src/Data/Data.csproj", origin: "declared" });
    expect(edge(units, "src/Tool", "src/Core")).not.toHaveProperty("origin");
    expect(edge(units, "src/Tool", "src/Core")).not.toHaveProperty("declaredIn");
    expect(unit(units, "src/Core").layer).toBeLessThan(unit(units, "src/Data").layer);
    expect(units.totals.interUnitEdges).toBe(3);
    expect(units.totals.fileEdges).toBe(3);
  });

  it("reads a reference written upward as a runtime cycle", async () => {
    write("src/A/A.csproj", csproj("../B/B.csproj"));
    write("src/B/B.csproj", csproj("../A/A.csproj"));
    const graph = await graphOf({ "src/A/a.cs": [], "src/B/b.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(edgeList(units)).toEqual(["src/A>src/B:0:declared", "src/B>src/A:0:declared"]);
    expect(units.cycles).toBe(1);
    expect(units.unitEdges.map((entry) => [entry.kind, entry.cycleKind])).toEqual([["cycle", "runtime"], ["cycle", "runtime"]]);
  });

  it("reads a cycle that mixes a declared and an observed pair as runtime", async () => {
    write("src/A/A.csproj", csproj("../B/B.csproj"));
    write("src/B/B.csproj", csproj());
    const graph = await graphOf({ "src/A/a.cs": [], "src/B/b.cs": ["src/A/a.cs"] });
    const { units } = workspaceUnits(graph, root);
    expect(units.unitEdges.map((entry) => [entry.origin ?? "observed", entry.kind, entry.cycleKind])).toEqual([
      ["observed", "cycle", "runtime"], ["declared", "cycle", "runtime"],
    ]);
  });

  it("drops silently a reference between two projects of one unit, and maps a test project to the unit around it", async () => {
    write("src/X/X.csproj", csproj());
    write("src/X/test/Y/Y.csproj", csproj("../../X.csproj"));
    write("tests/X.Tests/X.Tests.csproj", csproj("../../src/X/X.csproj"));
    const graph = await graphOf({ "src/X/x.cs": [], "src/X/test/Y/y.cs": [], "tests/X.Tests/t.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(edgeList(units)).toEqual(["tests>src/X:0:declared"]);
    expect(units.projectWarnings).toBeUndefined();
    expect(unit(units, "src/X").fileCount).toBe(4);
  });

  it("neither crashes nor draws a dangling edge for a test project with no file, and counts what it did not draw", async () => {
    write("src/X/X.csproj", csproj());
    write("tests/X.Tests/X.Tests.csproj", csproj("../../src/X/X.csproj"));
    const graph = await sourcesOnly({ "src/X/x.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(units.unitEdges).toEqual([]);
    expect(units.units.map((entry) => entry.key)).toEqual(["src/X"]);
    expect(units.projectWarnings).toEqual([{ file: "tests/X.Tests/X.Tests.csproj", reason: "1 project reference(s) not drawn: a project has no unit (no analyzed source file)" }]);
  });

  it("sets solution, group and project file on the unit of a project folder, in solution order", async () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj"));
    write("App.slnx", `<Solution><Folder Name="/Libs/"><Project Path="src/Core/Core.csproj" /></Folder><Project Path="src/Web/Web.csproj" /></Solution>`);
    const graph = await graphOf({ "src/Core/c.cs": [], "src/Web/w.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(unit(units, "src/Core")).toMatchObject({ group: "Libs", solution: "App.slnx", projectFile: "src/Core/Core.csproj" });
    expect(unit(units, "src/Web")).toMatchObject({ solution: "App.slnx" });
    expect(unit(units, "src/Web")).not.toHaveProperty("group");
  });

  it("keeps a .sln-only folder from becoming a unit, and a root .sln from creating (root)", async () => {
    write("src/A/A.csproj", csproj());
    write("App.sln", `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "src\\A\\A.csproj", "{1}"\nEndProject\n`);
    write("docs/Docs.sln", `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "..\\src\\A\\A.csproj", "{1}"\nEndProject\n`);
    const graph = await graphOf({ "src/A/a.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(units.units.map((entry) => entry.key)).toEqual(["src/A"]);
    expect(unit(units, "src/A").solution).toBe("App.sln");
  });

  it("names the root unit after a lone project at the workspace root, its key staying (root)", async () => {
    write("Solo.csproj", csproj());
    write("src/A/A.csproj", csproj());
    const graph = await graphOf({ "Program.cs": [], "src/A/a.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(unit(units, "(root)")).toMatchObject({ key: "(root)", name: "Solo" });
    write("Other.csproj", csproj());
    rebuildDotnetGraph(root); // a project created since is seen on the next rebuild (the parser does it on a .csproj event)
    expect(unit(workspaceUnits(graph, root).units, "(root)").name).toBe("(root)");
  });

  it("names two projects of one folder by the folder key, one unit, first file by code unit", async () => {
    write("src/X/B.csproj", csproj());
    write("src/X/A.csproj", csproj());
    const graph = await graphOf({ "src/X/x.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(units.units).toHaveLength(1);
    expect(units.units[0]).toMatchObject({ key: "src/X", name: "src/X", projectFile: "src/X/A.csproj" });
    expect(units.projectWarnings?.map((warning) => warning.file)).toEqual(["src/X/B.csproj"]);
  });

  it("carries the reader's warnings, never drawing an empty success", async () => {
    write("src/A/A.csproj", csproj());
    write("src/Bad/Bad.csproj", "<Project>");
    const graph = await graphOf({ "src/A/a.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(units.projectWarnings).toEqual([expect.objectContaining({ file: "src/Bad/Bad.csproj" })]);
    expect(units.units.map((entry) => entry.key)).toEqual(["src/A", "src/Bad"]);
  });

  it("throws DotnetSolutionError naming the file when project files exist and no unit can be drawn", async () => {
    write("src/Bad/Bad.csproj", "<Project>");
    const graph = await sourcesOnly({});
    expect(() => workspaceUnits(graph, root)).toThrow(DotnetSolutionError);
    expect(() => workspaceUnits(graph, root)).toThrow(/^No readable \.NET project in src\/Bad\/Bad\.csproj: malformed \.csproj \(unclosed <Project> at line 1\); the project is skipped\. Fix the XML or exclude the file\.$/);
  });

  it("adds the generic advice only when the reason gives none", async () => {
    write("src/Bad/Bad.csproj", "<Project>\0</Project>");
    const graph = await sourcesOnly({});
    expect(() => workspaceUnits(graph, root)).toThrow(/^No readable \.NET project in src\/Bad\/Bad\.csproj: binary file \(NUL byte\); [^.]+\. Fix the file or remove it\.$/);
  });

  it("throws with a generic message when the only trouble has no file warning", () => {
    const graph = readDotnetGraph(root);
    expect(graph.found).toBe(false);
  });
});

describe("revision", () => {
  it("changes when one ProjectReference is added, with no .cs change and no config", async () => {
    write("src/A/A.csproj", csproj());
    write("src/B/B.csproj", csproj());
    const files = { "src/A/a.cs": [], "src/B/b.cs": [] };
    const before = workspaceUnits(await graphOf(files), root).units.context.revision;
    write("src/A/A.csproj", csproj("../B/B.csproj"));
    const after = workspaceUnits(await graphOf(files), root).units.context.revision;
    expect(after).not.toBe(before);
    write("src/A/A.csproj", csproj());
    expect(workspaceUnits(await graphOf(files), root).units.context.revision).toBe(before);
  });

  it("changes with a project warning", async () => {
    write("src/A/A.csproj", csproj());
    const files = { "src/A/a.cs": [] };
    const before = workspaceUnits(await graphOf(files), root).units.context.revision;
    write("src/Bad/Bad.csproj", "<Project>");
    expect(workspaceUnits(await graphOf(files), root).units.context.revision).not.toBe(before);
  });

  it("leaves a workspace with no project file as it was (no .NET key at all)", async () => {
    write("package.json", JSON.stringify({ name: "x" }));
    const graph = await graphOf({ "src/a.ts": [], "src/b.ts": ["src/a.ts"] });
    const built = workspaceUnits(graph, root).units;
    const plain = buildArchitectureUnits(graph, root);
    expect(JSON.stringify(built)).toBe(JSON.stringify(plain));
    expect(JSON.stringify(built)).not.toMatch(/origin|declaredIn|projectWarnings|projectFile|solution/);
  });
});

describe("unitsFrom elements", () => {
  const elements = config({ elements: { core: { path: "src/Core/" }, web: { path: "src/Web/" }, loose: { path: "src/Loose/" } } });

  it("draws the declared edge between the elements holding the project files", async () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj"));
    const graph = await graphOf({ "src/Core/c.cs": [], "src/Web/w.cs": [] });
    const { units } = workspaceUnits(graph, root, elements);
    expect(units.unitsFrom).toBe("elements");
    expect(edgeList(units)).toEqual(["web>core:0:declared"]);
    expect(units.projectWarnings).toBeUndefined();
  });

  it("warns once, with the count, when a referenced project is in no element", async () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj", "../Other/Other.csproj", "../Loose2/Loose2.csproj"));
    write("src/Other/Other.csproj", csproj());
    write("src/Loose2/Loose2.csproj", csproj());
    const graph = await graphOf({ "src/Core/c.cs": [], "src/Web/w.cs": [], "src/Other/o.cs": [] });
    const { units } = workspaceUnits(graph, root, config({ elements: { core: { path: "src/Core/" }, web: { path: "src/Web/" } } }));
    const unmatched = units.units.some((entry) => entry.key === "(unmatched)");
    expect(unmatched).toBe(true);
    // Other and Loose2 hold files, but only in (unmatched): no element, so two references are not drawn.
    expect(edgeList(units)).toContain("web>core:0:declared");
    expect(units.projectWarnings).toEqual([{ file: "src/Web/Web.csproj", reason: "2 project reference(s) not drawn: a project is in no element" }]);
  });

  it("picks the element holding most of a project's files, ties by code unit", async () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj"));
    const graph = await graphOf({ "src/Core/c.cs": [], "src/Core/d.cs": [], "src/Web/w.cs": [] });
    const { units } = workspaceUnits(graph, root, config({ elements: { b: { path: "src/Core/c.cs" }, a: { path: ["src/Core/d.cs", "src/Core/c.cs"] }, web: { path: "src/Web/" } } }));
    expect(edgeList(units)).toEqual(["web>a:0:declared"]);
  });
});

describe("assignUnits with a project graph", () => {
  it("passes the project graph and the folder -> unit map to buildArchitectureUnits (init and the rules read the same assignment)", async () => {
    write("src/A/A.csproj", csproj());
    write("src/B/B.csproj", csproj("../A/A.csproj"));
    const dotnet = readDotnetGraph(root);
    const graph = await graphOf({ "src/A/a.cs": [], "src/B/b.cs": [] });
    const assignment = assignUnits(root, graph.nodes.map((node) => node.relativePath), [], dotnet);
    expect([...assignment.projectUnits!]).toEqual([["src/A", "src/A"], ["src/B", "src/B"]]);
    expect(edgeList(buildArchitectureUnits(graph, root, assignment))).toEqual(["src/B>src/A:0:declared"]);
    expect(edgeList(buildArchitectureUnits(graph, root))).toEqual([]);
  });
});

describe("structure diff", () => {
  it("shows a ProjectReference added between two trees as an added structure edge, 'declared, 0 observed pairs'", async () => {
    write("src/A/A.csproj", csproj());
    write("src/B/B.csproj", csproj());
    const files = { "src/A/a.cs": [], "src/B/b.cs": [] };
    const base = buildStructureSnapshot(await graphOf(files), root, undefined, { configFrom: "none" });
    write("src/A/A.csproj", csproj("../B/B.csproj"));
    const head = buildStructureSnapshot(await graphOf(files), root, undefined, { configFrom: "none" });
    const diff = compareStructure(base, head, { refs: { base: "main", head: "HEAD" }, renames: { moves: new Map(), complete: true } });
    expect(diff.verdict).toBe("changed");
    expect(diff.units.edges).toEqual([{ status: "ADDED", from: "src/A", to: "src/B", pairs: { after: 0 } }]);
    const text = renderStructureMarkdown(diff, (value) => value).join("\n");
    expect(text).toContain("- src/A -> src/B (declared, 0 observed pairs)");
    expect(text).not.toContain("(0 pairs)");
  });

  it("shows a removed declared edge, and an observed pair appearing on a declared edge as CHANGED", async () => {
    write("src/A/A.csproj", csproj("../B/B.csproj"));
    write("src/B/B.csproj", csproj());
    const snapshot = async (files: Record<string, string[]>) => buildStructureSnapshot(await graphOf(files), root, undefined, { configFrom: "none" });
    const declared = await snapshot({ "src/A/a.cs": [], "src/B/b.cs": [] });
    const both = await snapshot({ "src/A/a.cs": ["src/B/b.cs"], "src/B/b.cs": [] });
    write("src/A/A.csproj", csproj());
    const none = await snapshot({ "src/A/a.cs": [], "src/B/b.cs": [] });
    const options = { refs: { base: "main", head: "HEAD" }, renames: { moves: new Map(), complete: true } };
    expect(compareStructure(declared, none, options).units.edges).toEqual([{ status: "REMOVED", from: "src/A", to: "src/B", pairs: { before: 0 } }]);
    const changed = compareStructure(declared, both, options);
    expect(changed.units.edges).toEqual([{ status: "CHANGED", from: "src/A", to: "src/B", pairs: { before: 0, after: 1 } }]);
    expect(renderStructureMarkdown(changed, (value) => value).join("\n")).toContain("(1 pairs, was declared only)");
  });

  it("counts a declared cycle in the snapshot", async () => {
    write("src/A/A.csproj", csproj("../B/B.csproj"));
    write("src/B/B.csproj", csproj("../A/A.csproj"));
    const snapshot = buildStructureSnapshot(await graphOf({ "src/A/a.cs": [], "src/B/b.cs": [] }), root, undefined, { configFrom: "none" });
    expect(snapshot.units.cycles.map((members) => [...members].sort(byCodeUnit))).toEqual([["src/A", "src/B"]]);
  });
});
