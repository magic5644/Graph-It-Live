import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildArchitectureGraph, type AnalyzeFile } from "@/analyzer/architecture/ArchitectureGraphBuilder";
import { buildMatrix, unitMatrix } from "@/analyzer/architecture/architectureMatrix";
import { dropDotnetGraph, getDotnetGraph, readDotnetGraph, rebuildDotnetGraph } from "@/analyzer/architecture/dotnetProjects";
import { declaredStructure, workspaceUnits } from "@/analyzer/architecture/workspaceUnits";
import { normalizePath } from "@/shared/path";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const csproj = (...refs: string[]) =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map((ref) => `<ProjectReference Include="${ref}" />`).join("")}</ItemGroup></Project>`;

/** Files with the files they import; an import with no line leaves the edge without one. */
function analyzer(files: Record<string, string[]>, line: number | null = 3): AnalyzeFile {
  for (const relative of Object.keys(files)) if (!fs.existsSync(path.join(root, relative))) write(relative);
  return (filePath) =>
    Promise.resolve((files[normalizePath(path.relative(root, filePath))] ?? []).map((relative) =>
      ({ path: path.join(root, relative), type: "import" as const, ...(line === null ? {} : { line }), module: relative })));
}

const graphOf = (files: Record<string, string[]>, line?: number | null) => buildArchitectureGraph(root, analyzer(files, line));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-findings-")));
});

afterEach(() => {
  dropDotnetGraph(root);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the shared project model", () => {
  it("returns the same model while no project file changed, and no model for a workspace with no .NET file", () => {
    write("A/A.csproj", csproj());
    expect(getDotnetGraph(root)).toBe(getDotnetGraph(root));
    expect(getDotnetGraph(root)).not.toBe(readDotnetGraph(root));
    dropDotnetGraph(root);
    fs.rmSync(path.join(root, "A"), { recursive: true });
    expect(getDotnetGraph(root).found).toBe(false);
  });

  it("re-reads a project file that changed, and one that vanished", () => {
    write("A/A.csproj", csproj());
    write("B/B.csproj", csproj());
    const first = getDotnetGraph(root);
    expect(first.refs).toEqual([]);
    write("A/A.csproj", `${csproj("../B/B.csproj")}\n<!-- longer -->`);
    expect(getDotnetGraph(root).refs).toHaveLength(1);
    fs.rmSync(path.join(root, "B/B.csproj"));
    expect(getDotnetGraph(root).projects.map((item) => item.folder)).toEqual(["A"]);
  });

  it("sees a solution or project created beside a known file (its folder's stamp changed) with no rebuild", () => {
    write("A/A.csproj", csproj());
    getDotnetGraph(root);
    write("A/A2/A2.csproj", csproj()); // new folder under a known one: A's folder mtime changes
    write("S.sln", "");
    expect(getDotnetGraph(root).warnings.some((warning) => warning.file === "S.sln")).toBe(true);
  });

  it("sees a project created in a folder it does not stamp only after a rebuild, and forgets a dropped root", () => {
    write("A/A.csproj", csproj());
    write("A/sub/x.cs");
    getDotnetGraph(root);
    write("A/sub/Deep/D.csproj", csproj()); // only A/sub changes: neither it nor A/sub/Deep is a stamped folder
    expect(getDotnetGraph(root).projects).toHaveLength(1);
    expect(rebuildDotnetGraph(root).projects).toHaveLength(2);
    dropDotnetGraph(root);
    expect(getDotnetGraph(root).projects).toHaveLength(2);
  });

  it("sees a Directory.Build.props change through its stamp: hasBuildProps follows the ancestry", () => {
    write("src/A/A.csproj", csproj());
    write("Directory.Build.props", "<Project/>");
    write("other/Directory.Build.targets", "<Project/>");
    const graph = getDotnetGraph(root);
    expect(graph.hasBuildProps("src/A")).toBe(true);
    expect(graph.hasBuildProps("")).toBe(true);
    expect(graph.hasBuildProps("other/x")).toBe(true);
    fs.rmSync(path.join(root, "Directory.Build.props"));
    expect(getDotnetGraph(root).hasBuildProps("src/A")).toBe(false);
  });

  it("reads sdk, import and default-switch facts of a project", () => {
    write("A/A.csproj", csproj());
    write("L/L.csproj", `<Project><Import Project="x.props" /></Project>`);
    const [a, l] = readDotnetGraph(root).projects;
    expect([a.sdk, a.hasImport, a.compile.defaults, a.incomplete]).toEqual([true, false, true, false]);
    expect([l.sdk, l.hasImport, l.compile.defaults]).toEqual([false, true, false]);
  });
});

describe("workspaceUnits: C# findings", () => {
  const twoProjects = () => {
    write("A/A.csproj", csproj());
    write("B/B.csproj", csproj());
    return { "A/a.cs": ["B/b.cs"], "B/b.cs": [] as string[] };
  };

  it("attaches undeclared findings, the unit edge count and a revision of its own", async () => {
    const graph = await graphOf(twoProjects());
    const { units } = workspaceUnits(graph, root);
    expect(units.dotnetReferences?.undeclared).toMatchObject([{ sourceProject: "A", targetProject: "B", fileEdgeCount: 1, confidence: "high", example: { source: "A/a.cs", target: "B/b.cs", line: 3 } }]);
    expect(units.unitEdges.find((edge) => edge.from === "A" && edge.to === "B")?.undeclaredFileEdgeCount).toBe(1);
    const without = declaredStructure(graph, root, undefined, { findings: false }).units;
    expect(without.dotnetReferences).toBeUndefined();
    expect(without.context.revision).not.toBe(units.context.revision);
  });

  it("leaves the example line out when the edge has none", async () => {
    const graph = await graphOf(twoProjects(), null);
    const example = workspaceUnits(graph, root).units.dotnetReferences!.undeclared[0].example;
    expect(example).toEqual({ source: "A/a.cs", target: "B/b.cs" });
    expect("line" in example).toBe(false);
  });

  it("gives identical units with findings: false apart from dotnetReferences when there is nothing to find", async () => {
    write("A/A.csproj", csproj("../B/B.csproj"));
    write("B/B.csproj", csproj());
    const graph = await graphOf({ "A/a.cs": ["B/b.cs"], "B/b.cs": [] });
    const full = workspaceUnits(graph, root).units;
    const skipped = declaredStructure(graph, root, undefined, { findings: false }).units;
    expect(full.dotnetReferences).toBeUndefined();
    expect(full).toEqual(skipped);
  });

  it("a root project's undeclared finding names the unit of its unit edge", async () => {
    write("R.csproj", csproj());
    write("B/B.csproj", csproj());
    const graph = await graphOf({ "r.cs": ["B/b.cs"], "B/b.cs": [] });
    const { units } = workspaceUnits(graph, root);
    const finding = units.dotnetReferences!.undeclared[0];
    const edge = units.unitEdges.find((item) => item.from === finding.sourceProject && item.to === finding.targetProject);
    expect(edge?.undeclaredFileEdgeCount).toBe(1);
  });

  it("skips the unused pass above 5000 references and says so", async () => {
    const files: Record<string, string[]> = {};
    for (let i = 0; i < 100; i += 1) {
      write(`p${i}/p${i}.csproj`, csproj(...Array.from({ length: 52 }, (_, k) => `../p${(i + k + 1) % 100}/p${(i + k + 1) % 100}.csproj`)));
      files[`p${i}/c.cs`] = [];
    }
    const { units } = workspaceUnits(await graphOf(files), root);
    expect(units.dotnetReferences?.unused ?? []).toEqual([]);
    expect(units.projectWarnings?.some((warning) => warning.reason.includes("5200 project references: unused references were not computed (limit 5000)"))).toBe(true);
  });

  it("flags an unused reference and keeps the exit-neutral shape (no rules, no check)", async () => {
    write("A/A.csproj", csproj("../B/B.csproj", "../C/C.csproj"));
    write("B/B.csproj", csproj());
    write("C/C.csproj", csproj());
    const graph = await graphOf({ "A/a.cs": ["C/c.cs"], "B/b.cs": [], "C/c.cs": [] });
    const result = workspaceUnits(graph, root);
    expect(result.units.dotnetReferences?.unused).toMatchObject([{ sourceProject: "A", targetProject: "B", confidence: "low" }]);
    expect(result.units.dotnetReferences?.undeclared).toEqual([]);
    expect(result.check).toBeUndefined();
  });

  it("warns once about C# files no project owns, resolved against the whole workspace", async () => {
    write("A/A.csproj", csproj());
    const graph = await graphOf({ "A/a.cs": [], "Loose/x.cs": [], "Loose/y.cs": [] });
    const warnings = workspaceUnits(graph, root).units.projectWarnings ?? [];
    expect(warnings.filter((warning) => warning.reason.includes("belong to no project"))).toEqual([
      { file: ".", reason: "2 C# file(s) belong to no project, resolved against the whole workspace" },
    ]);
  });

  it("says nothing and adds no field in a workspace with no .NET project", async () => {
    const graph = await graphOf({ "src/a.cs": ["src/b.cs"], "src/b.cs": [] });
    const { units } = workspaceUnits(graph, root);
    expect(units.dotnetReferences).toBeUndefined();
    expect(units.projectWarnings).toBeUndefined();
  });

  it("does not run the pass for a workspace with findings: false (no owners, no warning)", async () => {
    write("A/A.csproj", csproj());
    const graph = await graphOf({ "A/a.cs": [], "Loose/x.cs": [] });
    expect(declaredStructure(graph, root, undefined, { findings: false }).units.projectWarnings ?? []).toEqual([]);
  });

  it("warns about a literal compile item matching no analysed file", async () => {
    write("L/L.csproj", `<Project ToolsVersion="15.0"><ItemGroup><Compile Include="Ghost.cs" /><Compile Include="Real.cs" /></ItemGroup></Project>`);
    const graph = await graphOf({ "L/Real.cs": [] });
    expect((workspaceUnits(graph, root).units.projectWarnings ?? []).map((warning) => warning.reason)).toContainEqual(expect.stringContaining("match no analysed file"));
  });
});

describe("matrix cells", () => {
  it("carry the undeclared count of their unit edge, and none when there is none", async () => {
    write("A/A.csproj", csproj());
    write("B/B.csproj", csproj());
    const graph = await graphOf({ "A/a.cs": ["B/b.cs"], "B/b.cs": [] });
    const matrix = unitMatrix(workspaceUnits(graph, root).units);
    expect(matrix.cells.find((cell) => cell.row !== cell.column)?.undeclaredFileEdgeCount).toBe(1);
  });

  it("leave the field out of a cell without undeclared pairs", () => {
    const matrix = buildMatrix(
      [{ id: "a", key: "a", label: "a", internalEdgeCount: 0 }, { id: "b", key: "b", label: "b", internalEdgeCount: 0 }],
      [{ from: "a", to: "b", fileEdgeCount: 2, undeclaredFileEdgeCount: 0 }],
    );
    expect(matrix.cells[0]).not.toHaveProperty("undeclaredFileEdgeCount");
  });
});

describe("a graph cut by --maxFiles (#898)", () => {
  it("does not claim unused references, unowned files or unmatched compile items: one warning says so", async () => {
    write("A/A.csproj", csproj("../B/B.csproj"));
    write("B/B.csproj", csproj());
    write("A/A.cs");
    write("B/B.cs");
    write("Free/F.cs");
    const files = { "A/A.cs": [], "B/B.cs": [], "Free/F.cs": [] };
    const whole = await graphOf(files);
    const cut = await buildArchitectureGraph(root, analyzer(files), { maxFiles: 2 });
    expect(cut.context.truncated).toBe(true);
    const full = declaredStructure(whole, root).units;
    expect(full.dotnetReferences?.unused).toHaveLength(1);
    expect(full.projectWarnings?.some((warning) => warning.reason.includes("belong to no project"))).toBe(true);
    const units = declaredStructure(cut, root).units;
    expect(units.dotnetReferences).toBeUndefined();
    expect(units.projectWarnings).toEqual([expect.objectContaining({ file: ".", reason: expect.stringContaining("--maxFiles") })]);
  });

  it("judges a project that owns files but sends no edge, and leaves one owning no file unjudged", async () => {
    write("A/A.csproj", csproj("../B/B.csproj", "../Empty/Empty.csproj"));
    write("B/B.csproj", csproj());
    write("Empty/Empty.csproj", csproj());
    write("A/A.cs");
    write("B/B.cs");
    const { units } = declaredStructure(await graphOf({ "A/A.cs": [], "B/B.cs": [] }), root);
    expect(units.dotnetReferences?.unused.map((item) => item.targetProject)).toEqual(["B", "Empty"].sort());
  });
});
