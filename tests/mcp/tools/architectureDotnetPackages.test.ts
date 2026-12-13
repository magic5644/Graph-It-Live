/**
 * #896 on the MCP surface: NuGet packages and build props in explore_architecture (json and markdown) and in
 * generate_codemap. The real analyzer reads temp workspaces; neutral names only, no vscode.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatToolResponse } from "../../../src/mcp/responseFormatter";
import { renderToolMarkdown } from "../../../src/mcp/markdownViews";
import { workerState } from "../../../src/mcp/shared/state";
import { executeExploreArchitecture } from "../../../src/mcp/tools/architecture";
import { CODEMAP_PACKAGES_CAP, CODEMAP_PROJECTS_CAP, executeGenerateCodemap } from "../../../src/mcp/tools/codemap";
import { mcpToolDescription } from "../../../src/mcp/toolDescriptions";
import { DOTNET_PACKAGES_CAP, DOTNET_PROJECTS_CAP, DOTNET_PROPS_ROOT_NOTE } from "../../../src/shared/architecture-model";

let root: string;

const write = (relative: string, content = "") => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const project = (...items: string[]) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items.join("")}</ItemGroup></Project>`;
const pkg = (id: string, version?: string) => `<PackageReference Include="${id}"${version === undefined ? "" : ` Version="${version}"`} />`;
const central = (...pairs: [string, string][]) =>
  `<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup>${pairs.map(([id, version]) => `<PackageVersion Include="${id}" Version="${version}" />`).join("")}</ItemGroup></Project>`;

const units = () => executeExploreArchitecture({ level: "units" } as never) as Promise<Record<string, any>>;
const markdown = (result: object) => renderToolMarkdown("graphitlive_explore_architecture", result) ?? "";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-mcp-packages-")));
  workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 3, extensionPath: process.cwd() };
  vi.spyOn(workerState, "getSpider").mockReturnValue({ analyzeFromIndex: () => Promise.resolve([]) } as never);
});
afterEach(() => {
  workerState.reset();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function small(): void {
  write("Directory.Build.props", "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>");
  write("Directory.Packages.props", central(["Alpha.Pkg", "1.0.0"], ["Beta.Pkg", "[2.0,3.0)"]));
  write("App/App.csproj", project(pkg("Alpha.Pkg"), pkg("Beta.Pkg")));
  write("App/A.cs", "namespace App { public class A {} }");
  write("Lib/Lib.csproj", project(pkg("Alpha.Pkg")));
  write("Lib/L.cs", "namespace Lib { public class L {} }");
}

describe("explore_architecture level units: .NET projects and packages", () => {
  it("returns projects with effective versions, sources, inherited properties and the root note", async () => {
    small();
    const result = await units();
    const app = result.dotnetProjects.find((p: any) => p.file === "App/App.csproj");
    expect(app).toMatchObject({ targetFrameworks: ["net8.0"], centralVersions: true, inheritedFrom: { targetFrameworks: "Directory.Build.props" } });
    expect(app.packages).toEqual([
      expect.objectContaining({ id: "Alpha.Pkg", version: "1.0.0", source: "central", declaredIn: "App/App.csproj" }),
      expect.objectContaining({ id: "Beta.Pkg", version: "[2.0,3.0)", source: "central" }),
    ]);
    expect(result.dotnetNote).toBe(DOTNET_PROPS_ROOT_NOTE);
    expect(result).not.toHaveProperty("dotnetProjectsTruncated");
  });

  it("caps projects and packages per project, says what was left out and how to read the rest", async () => {
    write("Directory.Packages.props", central(...Array.from({ length: DOTNET_PACKAGES_CAP + 10 }, (_, i): [string, string] => [`P${i}`, "1.0.0"])));
    for (let i = 0; i < DOTNET_PROJECTS_CAP + 3; i++) {
      write(`P${i}/P${i}.csproj`, project(...Array.from({ length: i === 0 ? DOTNET_PACKAGES_CAP + 10 : 1 }, (_, n) => pkg(`P${n}`))));
      write(`P${i}/F.cs`, "class F {}");
    }
    const result = await units();
    expect(result.dotnetProjects).toHaveLength(DOTNET_PROJECTS_CAP);
    expect(result).toMatchObject({ dotnetProjectsTotal: DOTNET_PROJECTS_CAP + 3, dotnetProjectsTruncated: true });
    expect(result.dotnetProjectsNext).toContain("graph-it architecture --level units --format json");
    const first = result.dotnetProjects[0];
    expect(first.packages).toHaveLength(DOTNET_PACKAGES_CAP);
    expect(first).toMatchObject({ packagesTotal: DOTNET_PACKAGES_CAP + 10, packagesTruncated: true });
    expect(result.dotnetProjects[1]).not.toHaveProperty("packagesTruncated");
    const text = markdown(result);
    expect(text).toContain(`## Projects (${DOTNET_PROJECTS_CAP + 3})`);
    expect(text).toContain(result.dotnetProjectsNext);
    expect(text).toMatch(/Showing \d+ of \d+ packages: run graph-it architecture --level units --format json/);
  });

  it("renders Projects and Packages in Markdown with the version in a code span and the note", async () => {
    small();
    write("Lib/Lib.csproj", project(pkg("Alpha.Pkg"), `<PackageReference Include="Gamma" Version="2.0" Condition="'$(X)'=='1'" />`));
    const text = markdown(await units());
    expect(text).toContain("## Projects (2)");
    expect(text).toContain("| App/App.csproj | net8.0 |");
    expect(text).toContain("| App/App.csproj | Beta.Pkg | `[2.0,3.0)` (central) | central | App/App.csproj |");
    expect(text).toContain("| Lib/Lib.csproj | Gamma | `2.0` (conditional) | inline | Lib/Lib.csproj |");
    expect(text).toContain(`_${DOTNET_PROPS_ROOT_NOTE}_`);
  });

  it("escapes hostile ids and paths in Markdown", async () => {
    write("Bad/Bad.csproj", project(pkg("[x](http://e)@user<img>|y", "1`2")));
    write("Bad/B.cs", "class B {}");
    const text = markdown(await units());
    expect(text).not.toMatch(/(?<!\\)\]\(http/);
    expect(text).not.toContain("<img>");
    expect(text).toContain("@​user");
  });

  it("shows a version `-` when none is found, never an empty cell", async () => {
    write("App/App.csproj", project(pkg("NoVersion")));
    write("App/A.cs", "class A {}");
    expect(markdown(await units())).toContain("| App/App.csproj | NoVersion | - | none |");
  });

  it("keeps a malformed props visible: warning, partial project, never an empty success", async () => {
    small();
    write("Directory.Packages.props", "<Project><ItemGroup>");
    const result = await units();
    expect(result.projectWarnings.some((w: any) => w.file === "Directory.Packages.props")).toBe(true);
    expect(result.dotnetProjects.every((p: any) => Array.isArray(p.partial) && p.partial.length > 0)).toBe(true);
    const text = markdown(result);
    expect(text).toContain("Directory.Packages.props");
    expect(text).toContain("Partial:");
  });

  it("refuses an import outside the workspace with a warning that names the importing file, no absolute path", async () => {
    small();
    write("Directory.Build.props", `<Project><Import Project="../../outside.props" /></Project>`);
    const result = await units();
    const warning = result.projectWarnings.find((w: any) => w.reason.includes("leaves the workspace"));
    expect(warning).toMatchObject({ file: "Directory.Build.props" });
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("adds none of the .NET keys on a non-.NET workspace", async () => {
    write("src/a.ts", "export const a = 1;");
    const result = await units();
    for (const key of ["dotnetProjects", "dotnetNote", "dotnetProjectsTotal"]) expect(result).not.toHaveProperty(key);
    expect(markdown(result)).not.toContain("## Projects");
  });

  it("encodes toon with the packages as their own flat rows, same set as json", async () => {
    small();
    const data = await units();
    const text = formatToolResponse({ success: true, data, metadata: { workspaceRoot: root } } as never, "toon", "graphitlive_explore_architecture").content[0].text;
    const lines = text.split("\n");
    const start = lines.findIndex((line) => line.startsWith("dotnetPackages("));
    expect(start).toBeGreaterThan(-1);
    const rows = lines.slice(start + 1).filter((line) => line.startsWith("[")).slice(0, 3);
    expect(rows).toHaveLength(3);
    expect(rows.join("\n")).toContain(String.raw`App/App.csproj,Beta.Pkg,\[2.0\,3.0)`);
    expect(text).not.toContain('{"id"');
  });

  it("names every new field in the tool description", () => {
    const description = mcpToolDescription("explore_architecture");
    for (const field of ["dotnetProjects", "dotnetProjectsTotal", "dotnetProjectsTruncated", "dotnetProjectsNext", "dotnetNote", "packagesTotal", "packagesTruncated", "inheritedFrom", "conditionalValues", "centralVersions", "versionIn"]) {
      expect(description, field).toContain(field);
    }
    const codemap = mcpToolDescription("generate_codemap");
    for (const field of ["projects", "projectsTotal", "note", "packagesTotal"]) expect(codemap, field).toContain(field);
  });
});

const DIST = path.resolve(__dirname, "../../../dist/graph-it.js");

describe.skipIf(!fs.existsSync(DIST))("parity with the CLI units json", () => {
  it("reports the same projects and package counts", async () => {
    small();
    write("Extra/Extra.csproj", project(pkg("Gamma", "3.0.0")));
    write("Extra/E.cs", "class E {}");
    const run = spawnSync(process.execPath, [DIST, "-w", root, "--no-cache", "architecture", "--level", "units", "--format", "json"], { encoding: "utf-8" });
    const cli = JSON.parse(run.stdout) as { dotnetProjects: { file: string; packages: { id: string; version?: string }[] }[] };
    const mcp = (await units()).dotnetProjects as typeof cli.dotnetProjects;
    const key = (projects: typeof cli.dotnetProjects) => projects.map((p) => [p.file, ...p.packages.map((q) => `${q.id}@${q.version}`)]);
    expect(key(mcp)).toEqual(key(cli.dotnetProjects));
    expect(mcp.reduce((n, p) => n + p.packages.length, 0)).toBe(4);
  });
});

describe("generate_codemap on a .cs file", () => {
  const codemap = (file: string) => {
    vi.spyOn(workerState, "getSpider").mockReturnValue({ getSymbolGraph: vi.fn(async () => ({ symbols: [], dependencies: [] })), analyze: vi.fn(async () => []), findReferencingFiles: vi.fn(async () => []) } as never);
    return executeGenerateCodemap({ filePath: path.join(root, file) } as never);
  };

  it("lists the owning project with its packages", async () => {
    small();
    const result = await codemap("App/A.cs");
    expect(result.projects).toHaveLength(1);
    expect(result.projects?.[0]).toMatchObject({ file: "App/App.csproj", targetFrameworks: ["net8.0"], centralVersions: true });
    expect(result.projects?.[0].packages.map((p) => p.id)).toEqual(["Alpha.Pkg", "Beta.Pkg"]);
    expect(result).not.toHaveProperty("note");
    const text = renderToolMarkdown("graphitlive_generate_codemap", result) ?? "";
    expect(text).toContain("## Owning projects (1)");
    expect(text).toContain("`[2.0,3.0)` (central)");
  });

  it("says so for a .cs file no project owns, never an absent key", async () => {
    small();
    write("Loose/L.cs", "class L {}");
    const result = await codemap("Loose/L.cs");
    expect(result).toMatchObject({ projects: [], note: "no .csproj owns this file" });
    expect(renderToolMarkdown("graphitlive_generate_codemap", result)).toContain("no .csproj owns this file");
  });

  it("cuts packages at the cap with the total", async () => {
    write("App/App.csproj", project(...Array.from({ length: CODEMAP_PACKAGES_CAP + 5 }, (_, i) => pkg(`P${i}`, "1.0"))));
    write("App/A.cs", "class A {}");
    const result = await codemap("App/A.cs");
    expect(result.projects?.[0].packages).toHaveLength(CODEMAP_PACKAGES_CAP);
    expect(result.projects?.[0].packagesTotal).toBe(CODEMAP_PACKAGES_CAP + 5);
  });

  it("cuts owning projects at the cap with projectsTotal", async () => {
    for (let i = 0; i < CODEMAP_PROJECTS_CAP + 2; i++) write(`App/P${i}.csproj`, project(pkg("X", "1.0")));
    write("App/A.cs", "class A {}");
    const result = await codemap("App/A.cs");
    expect(result.projects).toHaveLength(CODEMAP_PROJECTS_CAP);
    expect(result.projectsTotal).toBe(CODEMAP_PROJECTS_CAP + 2);
  });

  it("leaves the key out of a non-.NET workspace and of a .ts file", async () => {
    write("a.ts", "export const a = 1;");
    expect(await codemap("a.ts")).not.toHaveProperty("projects");
    small();
    expect(await codemap("a.ts")).not.toHaveProperty("projects");
  });
});
