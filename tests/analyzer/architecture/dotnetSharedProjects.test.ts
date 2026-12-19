import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildArchitectureGraph, type AnalyzeFile } from "@/analyzer/architecture/ArchitectureGraphBuilder";
import { assignUnits } from "@/analyzer/architecture/architectureUnits";
import { createFileOwners, filesOutsideProjects } from "@/analyzer/architecture/dotnetFileOwners";
import { checkGraphArchitecture, parseArchitectureConfig } from "@/analyzer/architecture/architectureRules";
import { readDotnetGraph, type DotnetGraph, type DotnetProject, type DotnetRef } from "@/analyzer/architecture/dotnetProjects";
import { workspaceUnits } from "@/analyzer/architecture/workspaceUnits";
import type { ArchitectureUnits } from "@/shared/architecture-model";
import { normalizePath } from "@/shared/path";

/** Every file read through fs.readFileSync, for the complexity probe. */
const fileReads = vi.hoisted(() => ({ files: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    fileReads.files.push(String(file));
    return (real.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, default: { ...real, readFileSync }, readFileSync };
});

// #957: .NET test projects listed in a solution are units of their own; shared projects (.shproj + .projitems) are units with declared edges.
let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const csproj = (refs: string[] = [], imports: string[] = []) =>
  `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${refs.map((ref) => `    <ProjectReference Include="${ref}" />\n`).join("")}  </ItemGroup>\n${imports.map((item) => `  <Import Project="${item}" Label="Shared" />\n`).join("")}</Project>\n`;
const SHPROJ = '<Project ToolsVersion="15.0">\n  <Import Project="Common.projitems" Label="Shared" />\n</Project>\n';
const PROJITEMS = '<Project>\n  <ItemGroup>\n    <Compile Include="$(MSBuildThisFileDirectory)Util.cs" />\n  </ItemGroup>\n</Project>\n';
const CSHARP = "FAE04EC0-301F-11D3-BF4B-00C04F79EFBC";
const SHARED = "D954291E-2A0B-460D-934E-DC6B0785DB48";
const sln = (entries: [type: string, file: string][]) =>
  `Microsoft Visual Studio Solution File, Format Version 12.00\n${entries.map(([type, file], index) =>
    `Project("{${type}}") = "P${index}", "${file.replaceAll("/", "\\")}", "{00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}}"\nEndProject\n`).join("")}Global\nEndGlobal\n`;

/** The neutral layout: src/Core, src/App, shared src/Common, tests/Core.Tests (listed), tests/Helpers (reached), tests/data/Sample (neither). */
function layout(options: { solution?: boolean; shproj?: string; projitems?: string | null; listShared?: boolean } = {}): void {
  write("src/Core/Core.csproj", csproj());
  write("src/Core/Graph.cs");
  write("src/App/App.csproj", csproj(["../Core/Core.csproj"], ["..\\Common\\Common.projitems"]));
  write("src/App/Program.cs");
  write("src/Common/Common.shproj", options.shproj ?? SHPROJ);
  if (options.projitems !== null) write("src/Common/Common.projitems", options.projitems ?? PROJITEMS);
  write("src/Common/Util.cs");
  // A props file importing the shared project: every project below src/ compiles it.
  write("src/Directory.Build.props", '<Project>\n  <Import Project="Common\\Common.projitems" Label="Shared" />\n</Project>\n');
  write("tests/Core.Tests/Core.Tests.csproj", csproj(["../../src/Core/Core.csproj", "../Helpers/Helpers.csproj"]));
  write("tests/Core.Tests/GraphTests.cs");
  write("tests/Helpers/Helpers.csproj", csproj());
  write("tests/Helpers/Fake.cs");
  write("tests/data/Sample/Sample.csproj", csproj());
  write("tests/data/Sample/Sample.cs");
  if (options.solution === false) return;
  write("App.sln", sln([
    [CSHARP, "src/Core/Core.csproj"],
    [CSHARP, "src/App/App.csproj"],
    [CSHARP, "tests/Core.Tests/Core.Tests.csproj"],
    ...(options.listShared === false ? [] : [[SHARED, "src/Common/Common.shproj"] as [string, string]]),
  ]));
}

const IMPORTS: Record<string, string[]> = {
  "src/App/Program.cs": ["src/Common/Util.cs", "src/Core/Graph.cs"],
  "tests/Core.Tests/GraphTests.cs": ["src/Core/Graph.cs"],
};

function analyzer(): AnalyzeFile {
  return (filePath) =>
    Promise.resolve((IMPORTS[normalizePath(path.relative(root, filePath))] ?? []).map((relative) =>
      ({ path: path.join(root, relative), type: "import" as const, line: 1, module: relative })));
}

async function unitsOf(): Promise<ArchitectureUnits> {
  const graph = await buildArchitectureGraph(root, analyzer());
  const isSource = (file: string) => file.endsWith(".cs");
  return workspaceUnits({ ...graph, nodes: graph.nodes.filter((node) => isSource(node.relativePath)), edges: graph.edges.filter((pair) => isSource(pair.sourceRelative) && isSource(pair.targetRelative)) }, root).units;
}

const keys = (units: ArchitectureUnits) => units.units.map((unit) => `${unit.key}=${unit.name}:${unit.fileCount}`).sort();
const edges = (units: ArchitectureUnits) => units.unitEdges.map((edge) => `${edge.from}>${edge.to}:${edge.origin ?? "observed"}:${edge.declaredIn ?? ""}`).sort();
const reasons = (graph: { warnings: { file: string; reason: string }[] } | ArchitectureUnits) =>
  ("warnings" in graph ? graph.warnings : graph.projectWarnings ?? []).map((warning) => `${warning.file}: ${warning.reason}`);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-dotnet-shared-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("units of a solution with test and shared projects (#957)", () => {
  it("makes listed and reached test projects and the shared project units; an unlisted fixture still folds", async () => {
    layout();
    const units = await unitsOf();
    expect(keys(units)).toEqual([
      "src/App=App:1",
      "src/Common=Common:1",
      "src/Core=Core:1",
      "tests/Core.Tests=Core.Tests:1",
      "tests/Helpers=Helpers:1",
      // tests/data/Sample is in no solution and reached by no reference: a fixture of the folder around it.
      "tests=tests:1",
    ]);
    expect(units.units.find((unit) => unit.key === "src/Common")).toMatchObject({ projectFile: "src/Common/Common.shproj", solution: "App.sln" });
    expect(edges(units)).toEqual([
      "src/App>src/Common:both:src/App/App.csproj",
      "src/App>src/Core:both:src/App/App.csproj",
      "src/Core>src/Common:declared:src/Directory.Build.props",
      "tests/Core.Tests>src/Core:both:tests/Core.Tests/Core.Tests.csproj",
      "tests/Core.Tests>tests/Helpers:declared:tests/Core.Tests/Core.Tests.csproj",
    ]);
    // The .projitems imports are read, never warned about as "not a .props, .targets or .csproj file".
    expect(reasons(units).filter((reason) => reason.includes(".projitems"))).toEqual([]);
  });

  it("keeps today's fixture behavior without a solution: projects below tests/ fold into one unit", async () => {
    layout({ solution: false });
    const units = await unitsOf();
    expect(keys(units)).toEqual(["src/App=App:1", "src/Core=Core:1", "src=src:1", "tests=tests:3"]);
    // No solution lists the shared project: its import draws no edge and says why.
    expect(reasons(units)).toContain("src/App/App.csproj: shared project import ..\\Common\\Common.projitems names no shared project listed in a solution; no edge drawn. Add its .shproj to the solution.");
  });

  it("names the rule check's units the same way (check-architecture reads the project graph too)", async () => {
    layout();
    const graph = await buildArchitectureGraph(root, analyzer());
    const config = parseArchitectureConfig(JSON.stringify({ elements: {}, rules: [] }));
    const { assignment } = checkGraphArchitecture(graph, root, config);
    expect(assignment.unitOf.get("tests/Core.Tests/GraphTests.cs")).toBe("tests/Core.Tests");
    expect(assignment.unitOf.get("src/Common/Util.cs")).toBe("src/Common");
  });
});

describe("readDotnetGraph: shared projects (#957)", () => {
  it("reads a listed shared project and one edge per importing project, from its own file or a props file", () => {
    layout();
    const graph = readDotnetGraph(root);
    expect(graph.shared).toEqual([{ file: "src/Common/Common.shproj", name: "Common", folder: "src/Common", solution: "App.sln" }]);
    expect(graph.sharedRefs?.map((ref) => `${ref.fromFolder}>${ref.toFolder}@${ref.declaredIn}`).sort()).toEqual([
      "src/App>src/Common@src/App/App.csproj",
      "src/Core>src/Common@src/Directory.Build.props",
    ]);
    // Never a ProjectReference: undeclared/unused reference findings do not read shared edges.
    expect(graph.refs.some((ref) => ref.toFolder === "src/Common")).toBe(false);
    expect(graph.projects.map((project) => project.file)).not.toContain("src/Common/Common.shproj");
  });

  it("warns once per import when the .projitems is missing, and draws no edge", () => {
    layout({ projitems: null });
    const graph = readDotnetGraph(root);
    expect(graph.sharedRefs).toEqual([]);
    expect(reasons(graph)).toEqual(expect.arrayContaining([
      "src/App/App.csproj: shared project import ..\\Common\\Common.projitems: file not found; no edge drawn.",
      "src/Directory.Build.props: shared project import Common\\Common.projitems: file not found; no edge drawn.",
    ]));
    expect(reasons(graph).filter((reason) => reason.startsWith("src/Directory.Build.props"))).toHaveLength(1);
  });

  it("warns on a malformed .projitems and draws no edge", () => {
    layout({ projitems: "<Project><ItemGroup></Project>" });
    const graph = readDotnetGraph(root);
    expect(graph.sharedRefs).toEqual([]);
    expect(reasons(graph).some((reason) => /^src\/App\/App\.csproj: shared project import .*: malformed \.projitems \(.+\); no edge drawn\. Fix the XML\.$/.test(reason))).toBe(true);
  });

  it("skips a malformed .shproj with a warning: no unit, imports say no shared project is listed", async () => {
    layout({ shproj: "plain text" });
    const graph = readDotnetGraph(root);
    expect(graph.shared).toEqual([]);
    expect(reasons(graph)).toContain("src/Common/Common.shproj: malformed .shproj (no XML element, the file is empty or plain text); the shared project is skipped. Fix the XML.");
    const units = await unitsOf();
    expect(units.units.map((unit) => unit.key)).not.toContain("src/Common");
  });

  it("does not make an unlisted shared project a unit", async () => {
    layout({ listShared: false });
    expect(readDotnetGraph(root).shared).toEqual([]);
    const units = await unitsOf();
    expect(units.units.map((unit) => unit.key)).not.toContain("src/Common");
    expect(units.units.map((unit) => unit.key)).toContain("tests/Core.Tests");
  });

  it("warns on a solution entry naming a missing .shproj", () => {
    layout();
    write("Other.sln", sln([[SHARED, "src/Gone/Gone.shproj"]]));
    expect(reasons(readDotnetGraph(root))).toContain("Other.sln: project src\\Gone\\Gone.shproj not found; no unit is drawn for it. Fix the path or remove the entry.");
  });

  it("resolves $(MSBuildThisFileDirectory) and $(MSBuildProjectDirectory), refuses properties, wildcards and paths leaving the workspace", () => {
    layout();
    write("src/App/App.csproj", csproj([], [
      "$(MSBuildThisFileDirectory)..\\Common\\Common.projitems",
      "$(MSBuildProjectDirectory)/../Common/Common.projitems",
      "$(SharedRoot)\\Common.projitems",
      "..\\*\\Common.projitems",
      "..\\..\\..\\outside\\X.projitems",
      "C:\\abs\\X.projitems",
    ]));
    const graph = readDotnetGraph(root);
    expect(graph.sharedRefs?.map((ref) => `${ref.fromFolder}>${ref.toFolder}@${ref.declaredIn}`)).toContain("src/App>src/Common@src/App/App.csproj");
    const app = reasons(graph).filter((reason) => reason.startsWith("src/App/App.csproj:"));
    expect(app).toEqual([
      "src/App/App.csproj: shared project import $(SharedRoot)\\Common.projitems has an unresolved MSBuild property or wildcard; no edge drawn. Import the .projitems by a literal path.",
      "src/App/App.csproj: shared project import ..\\*\\Common.projitems has an unresolved MSBuild property or wildcard; no edge drawn. Import the .projitems by a literal path.",
      "src/App/App.csproj: shared project import leaves the workspace (..\\..\\..\\outside\\X.projitems); refused. Move the shared project inside the workspace.",
      "src/App/App.csproj: shared project import leaves the workspace (C:\\abs\\X.projitems); refused. Move the shared project inside the workspace.",
    ]);
  });

  it("draws no self edge for a project importing the shared project of its own folder", () => {
    layout();
    write("src/Common/Common.csproj", csproj([], ["Common.projitems"]));
    expect(readDotnetGraph(root).sharedRefs?.some((ref) => ref.fromFolder === "src/Common")).toBe(false);
  });
});

describe("shared project files are owned by every project importing the .projitems (#957)", () => {
  const ownersOf = (file: string) => createFileOwners(readDotnetGraph(root), [file]).ownersOf(file);

  it("owns a shared file by the project importing it directly and by the one importing it through a props file", async () => {
    layout();
    expect(ownersOf("src/Common/Util.cs")).toEqual(["src/App", "src/Core"]);
    // Not by a project outside the props file's folder that does not import it.
    expect(ownersOf("tests/Helpers/Fake.cs")).toEqual(["tests/Helpers"]);
    const units = await unitsOf();
    expect(reasons(units).filter((reason) => reason.includes("belong to no project"))).toEqual([]);
  });

  it("owns the shared file whether or not a solution lists the shared project", () => {
    layout({ listShared: false });
    expect(ownersOf("src/Common/Util.cs")).toEqual(["src/App", "src/Core"]);
  });

  it("leaves the shared file unowned, with the unowned warning, when the .projitems is missing or malformed", async () => {
    for (const projitems of [null, "<Project><ItemGroup></Project>"]) {
      layout({ projitems });
      expect(ownersOf("src/Common/Util.cs")).toEqual([]);
      const graph = readDotnetGraph(root);
      const owners = createFileOwners(graph, ["src/Common/Util.cs"]);
      expect(filesOutsideProjects(owners, ["src/Common/Util.cs"])).toEqual({ count: 1, examples: [{ file: "src/Common/Util.cs", reason: "below no .csproj" }] });
      expect(reasons(await unitsOf())).toContain(".: 1 C# file(s) belong to no project, resolved against the whole workspace");
    }
  });

  it("reads globs, Exclude and Remove of the .projitems from its folder; a property it cannot resolve is warned once", () => {
    layout({
      projitems: '<Project>\n  <ItemGroup>\n    <Compile Include="$(MSBuildThisFileDirectory)**/*.cs" Exclude="$(MSBuildThisFileDirectory)Gen/**" />\n'
        + '    <Compile Remove="$(MSBuildThisFileDirectory)Old.cs" />\n    <Compile Include="$(Other)X.cs" />\n  </ItemGroup>\n</Project>\n',
    });
    write("src/Common/Deep/More.cs");
    write("src/Common/Gen/Made.cs");
    write("src/Common/Old.cs");
    const graph = readDotnetGraph(root);
    const owners = createFileOwners(graph, []);
    expect(owners.ownersOf("src/Common/Deep/More.cs")).toEqual(["src/App", "src/Core"]);
    expect(owners.ownersOf("src/Common/Gen/Made.cs")).toEqual([]);
    expect(owners.ownersOf("src/Common/Old.cs")).toEqual([]);
    // Two importing projects, one warning on the .projitems.
    expect(reasons(graph).filter((reason) => reason.includes("$(Other)"))).toEqual([
      "src/Common/Common.projitems: compile item $(Other)X.cs has an unresolved MSBuild property; skipped.",
    ]);
  });

  it("reads a shared file's references as the importing projects' own: undeclared from each owner", async () => {
    layout();
    IMPORTS["src/Common/Util.cs"] = ["tests/Helpers/Fake.cs"];
    try {
      const graph = await buildArchitectureGraph(root, analyzer());
      const units = workspaceUnits(graph, root).units;
      expect(units.dotnetReferences?.undeclared.filter((item) => item.example.source === "src/Common/Util.cs").map((item) => `${item.sourceProject}>${item.targetProject}`).sort((left, right) => left.localeCompare(right)))
        .toEqual(["src/App>tests/Helpers", "src/Core>tests/Helpers"]);
    } finally {
      delete IMPORTS["src/Common/Util.cs"];
    }
  });

  it("adds the .projitems items once per project however often it is imported", () => {
    layout();
    write("src/App/App.csproj", csproj(["../Core/Core.csproj"], ["..\\Common\\Common.projitems", "$(MSBuildThisFileDirectory)..\\Common\\Common.projitems"]));
    const app = readDotnetGraph(root).projects.find((project) => project.file === "src/App/App.csproj")!;
    // Directly twice and through src/Directory.Build.props: one item.
    expect(app.compile.items).toEqual([{ op: "include", pattern: "src/Common/Util.cs" }]);
  });
});

describe("shared items follow MSBuild document order (#957)", () => {
  const REMOVE = '  <ItemGroup>\n    <Compile Remove="..\\Common\\Util.cs" />\n  </ItemGroup>\n';
  const IMPORT = '  <Import Project="..\\Common\\Common.projitems" Label="Shared" />\n';
  const project = (...parts: string[]) => `<Project Sdk="Microsoft.NET.Sdk">\n${parts.join("")}</Project>\n`;
  const ownersOf = (file: string) => createFileOwners(readDotnetGraph(root), [file]).ownersOf(file);
  const itemsOf = (file: string) => readDotnetGraph(root).projects.find((item) => item.file === file)!.compile.items.map((item) => `${item.op}:${item.pattern}`);

  it("keeps a shared file for a Remove written before a direct import, drops it for one written after", () => {
    layout();
    write("src/Directory.Build.props", "<Project />\n");
    write("src/App/App.csproj", project(REMOVE, IMPORT));
    expect(itemsOf("src/App/App.csproj")).toEqual(["remove:src/Common/Util.cs", "include:src/Common/Util.cs"]);
    expect(ownersOf("src/Common/Util.cs")).toEqual(["src/App"]);
    write("src/App/App.csproj", project(IMPORT, REMOVE));
    expect(itemsOf("src/App/App.csproj")).toEqual(["include:src/Common/Util.cs", "remove:src/Common/Util.cs"]);
    expect(ownersOf("src/Common/Util.cs")).toEqual([]);
  });

  it("places a direct import between the items written around it", () => {
    layout();
    write("src/Directory.Build.props", "<Project />\n");
    write("src/App/App.csproj", project('  <ItemGroup>\n    <Compile Remove="A.cs" />\n  </ItemGroup>\n', IMPORT, '  <ItemGroup>\n    <Compile Remove="B.cs" />\n  </ItemGroup>\n'));
    expect(itemsOf("src/App/App.csproj")).toEqual(["remove:src/App/A.cs", "include:src/Common/Util.cs", "remove:src/App/B.cs"]);
  });

  it("reads a props-file import before the project body: a project Remove drops the shared file wherever it is written", () => {
    layout();
    write("src/Core/Core.csproj", project(REMOVE));
    expect(itemsOf("src/Core/Core.csproj")).toEqual(["include:src/Common/Util.cs", "remove:src/Common/Util.cs"]);
    // App imports it directly after a Remove too, but the props file came first: the direct import is the skipped duplicate.
    write("src/App/App.csproj", project(REMOVE, IMPORT));
    expect(itemsOf("src/App/App.csproj")).toEqual(["include:src/Common/Util.cs", "remove:src/Common/Util.cs"]);
    expect(ownersOf("src/Common/Util.cs")).toEqual([]);
  });

  it("keeps the shared file through a props import when the project removes another file", () => {
    layout();
    write("src/Core/Core.csproj", project('  <ItemGroup>\n    <Compile Remove="Old.cs" />\n  </ItemGroup>\n'));
    expect(itemsOf("src/Core/Core.csproj")).toEqual(["include:src/Common/Util.cs", "remove:src/Core/Old.cs"]);
    expect(ownersOf("src/Common/Util.cs")).toEqual(["src/App", "src/Core"]);
  });
});

describe("complexity probes (#957): doubled input, work at most ~2x", () => {
  it("reads each .projitems once however many projects import it", () => {
    const reads = (count: number) => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.mkdirSync(root);
      write("src/Common/Common.shproj", SHPROJ);
      write("src/Common/Common.projitems", PROJITEMS);
      const entries: [string, string][] = [[SHARED, "src/Common/Common.shproj"]];
      for (let index = 0; index < count; index++) {
        write(`src/P${index}/P${index}.csproj`, csproj([], ["..\\Common\\Common.projitems"]));
        entries.push([CSHARP, `src/P${index}/P${index}.csproj`]);
      }
      write("All.sln", sln(entries));
      fileReads.files.length = 0;
      const graph = readDotnetGraph(root);
      expect(graph.sharedRefs).toHaveLength(count);
      expect(fileReads.files.filter((file) => file.endsWith(".projitems"))).toHaveLength(1);
      // Each importing project gets the .projitems items once: work grows with the projects only.
      expect(graph.projects.reduce((sum, project) => sum + project.compile.items.length, 0)).toBe(count);
      return fileReads.files.length;
    };
    const small = reads(50);
    const large = reads(100);
    expect(large / small).toBeLessThanOrEqual(2.1);
  });

  it("walks a reference chain below tests/ once: each reference read once", () => {
    const counted = (count: number) => {
      let reads = 0;
      const projects = Array.from({ length: count }, (_, index): DotnetProject => ({
        file: `tests/P${index}/P${index}.csproj`, name: `P${index}`, folder: `tests/P${index}`,
        ...(index === 0 ? { solution: "All.sln" } : {}),
        compile: { defaults: true, items: [] }, sdk: true, hasImport: false, incomplete: false,
      }));
      const refs = projects.slice(1).map((project, index): DotnetRef => {
        const target = project.folder;
        const from = projects[index].folder;
        return {
          fromFolder: from,
          get toFolder() {
            reads += 1;
            return target;
          },
          declaredIn: projects[index].file,
        };
      });
      for (const project of projects) write(project.file, csproj());
      const dotnet: DotnetGraph = { projects, refs, warnings: [], found: true, hasBuildProps: () => false, facts: new Map(), readProps: new Set() };
      const assignment = assignUnits(root, projects.map((project) => `${project.folder}/X.cs`), [], dotnet);
      // Every project of the chain is reached from the listed head: a unit of its own.
      expect(new Set(assignment.unitOf.values()).size).toBe(count);
      return reads;
    };
    expect(counted(400)).toBe(399);
    expect(counted(800) / counted(400)).toBeLessThanOrEqual(2.1);
  });
});
