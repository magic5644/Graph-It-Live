/**
 * #896 on the built CLI: NuGet packages, central package management and build props through
 * `architecture --level units` in text, markdown, json and toon, with the failure cases of the user
 * contract. Drives dist/graph-it.js against temp workspaces; neutral names only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { cli, DIST_ENTRY, workspaceFactory } from "./dotnetCli";

const workspace = workspaceFactory("graph-it-packages-");

const project = (...items: string[]) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items.join("")}</ItemGroup></Project>\n`;
const reference = (id: string, version?: string) => `<PackageReference Include="${id}"${version === undefined ? "" : ` Version="${version}"`} />`;
const central = (...pairs: [string, string][]) =>
  `<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup>${pairs
    .map(([id, version]) => `<PackageVersion Include="${id}" Version="${version}" />`).join("")}</ItemGroup></Project>\n`;

const base = (extra: Record<string, string> = {}) => workspace({
  "Directory.Build.props": "<Project><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n",
  "Directory.Packages.props": central(["Alpha.Pkg", "1.0.0"], ["Beta.Pkg", "[2.0,3.0)"]),
  "src/App/App.csproj": project(reference("Alpha.Pkg"), reference("Beta.Pkg")),
  "src/App/A.cs": "namespace App { public class A {} }\n",
  "src/Lib/Lib.csproj": project(reference("Alpha.Pkg")),
  "src/Lib/L.cs": "namespace Lib { public class L {} }\n",
  ...extra,
});

const units = (root: string, format: string, ...more: string[]) => cli(root, "--no-cache", "architecture", "--level", "units", "--format", format, ...more);
const stable = (stdout: string) => stdout.replaceAll(/"indexedAt": "[^"]+"/g, '"indexedAt": "T"');
const json = (stdout: string) => JSON.parse(stdout) as { dotnetProjects?: { file: string; packages: { id: string; version?: string }[]; packagesTotal?: number; partial?: string[] }[]; projectWarnings?: { file: string; reason: string }[] };

/** The rows of one toon section, each cell unescaped (`\,` and `\[` are literal). */
function toonRows(stdout: string, section: string): string[][] {
  const lines = stdout.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${section}(`));
  if (start < 0) return [];
  const rows: string[][] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue;
    if (!line.startsWith("[")) break;
    rows.push(line.slice(1, -1).split(/(?<!\\),/).map((cell) => cell.replaceAll(/\\(.)/g, "$1")));
  }
  return rows;
}

describe.skipIf(!fs.existsSync(DIST_ENTRY))("CLI on NuGet packages and build props (#896)", { timeout: 120_000 }, () => {
  it("prints the .NET projects and NuGet packages tables with versions, sources and the root note", () => {
    const { status, stdout } = units(base(), "text");
    expect(status).toBe(0);
    expect(stdout).toContain(".NET projects:");
    expect(stdout).toMatch(/src\/App\/App\.csproj\s+net8\.0\s+-\s+-\s+-\s+2\s+targetFrameworks: Directory\.Build\.props/);
    expect(stdout).toMatch(/src\/App\/App\.csproj\s+Beta\.Pkg\s+\[2\.0,3\.0\)\s+central\s+src\/App\/App\.csproj/);
    expect(stdout).toContain("Build props above the workspace root are not read.");
  });

  it("renders the same tables in markdown", () => {
    const { stdout } = units(base(), "markdown");
    expect(stdout).toContain("### NuGet packages");
    expect(stdout).toContain("| src/Lib/Lib.csproj | Alpha.Pkg | 1.0.0 | central | src/Lib/Lib.csproj |");
  });

  it("json lists every package nested in its project, toon the same rows in a flat dotnetPackages section", () => {
    const root = base({ "src/Big/Big.csproj": project(...Array.from({ length: 100 }, (_, i) => reference(`Pkg.N${String(i).padStart(3, "0")}`, "1.0.0"))) });
    const data = json(units(root, "json").stdout);
    const rows = data.dotnetProjects?.flatMap((p) => p.packages.map((pkg) => `${p.file}|${pkg.id}|${pkg.version ?? ""}`)) ?? [];
    expect(rows).toHaveLength(103);
    const toon = units(root, "toon").stdout;
    const flat = toonRows(toon, "dotnetPackages").map(([p, id, version]) => `${p}|${id}|${version}`);
    expect(flat.toSorted()).toEqual(rows.toSorted());
    expect(toonRows(toon, "dotnetProjects")).toHaveLength(3);
    expect(toon).not.toContain('{"id"');
  });

  it("501 packages: json keeps 500 and the count, text caps at 200 rows and says where the rest is", () => {
    const root = workspace({ "Big/Big.csproj": project(...Array.from({ length: 501 }, (_, i) => reference(`Pkg.N${String(i).padStart(3, "0")}`, "1.0.0"))) });
    const [big] = json(units(root, "json").stdout).dotnetProjects ?? [];
    expect(big.packages).toHaveLength(500);
    expect(big.packagesTotal).toBe(501);
    expect(big.partial?.join(" ")).toBeTruthy();
    const text = units(root, "text").stdout;
    expect(text).toContain("… 300 more");
    expect(text).toContain("--format json lists every package.");
    expect(toonRows(units(root, "toon").stdout, "dotnetPackages")).toHaveLength(500);
  });

  it("warm == cold == --reindex, and a Directory.Packages.props edit shows on the next run", () => {
    const root = base();
    const cold = stable(units(root, "json").stdout);
    const warm = stable(cli(root, "architecture", "--level", "units", "--format", "json").stdout);
    expect(warm).toBe(stable(cli(root, "architecture", "--level", "units", "--format", "json").stdout));
    expect(stable(cli(root, "--reindex", "architecture", "--level", "units", "--format", "json").stdout)).toBe(warm);
    expect(warm).toBe(cold);
    fs.writeFileSync(path.join(root, "Directory.Packages.props"), central(["Alpha.Pkg", "9.9.9"], ["Beta.Pkg", "1.0.0"]));
    expect(cli(root, "architecture", "--level", "units", "--format", "text").stdout).toContain("9.9.9");
  });

  it("an import outside the workspace is refused with a warning naming the importing file, no absolute path", () => {
    const root = base({ "Directory.Build.props": '<Project><Import Project="../../outside.props" /></Project>\n' });
    const { status, stdout } = units(root, "json");
    expect(status).toBe(0);
    const data = json(stdout);
    expect(data.projectWarnings?.some((w) => w.file === "Directory.Build.props" && w.reason.includes("leaves the workspace"))).toBe(true);
    expect(stdout).not.toContain(root);
    expect(data.dotnetProjects?.every((p) => (p.partial ?? []).length > 0)).toBe(true);
  });

  it("a malformed Directory.Packages.props gives one warning and partial projects, never an empty success", () => {
    const { status, stdout } = units(base({ "Directory.Packages.props": "<Project><ItemGroup>" }), "json");
    expect(status).toBe(0);
    const data = json(stdout);
    expect(data.projectWarnings?.filter((w) => w.file === "Directory.Packages.props")).toHaveLength(1);
    expect(data.dotnetProjects?.every((p) => (p.partial ?? []).length > 0)).toBe(true);
    expect(units(base({ "Directory.Packages.props": "<Project><ItemGroup>" }), "text").stdout).toContain("Incomplete project facts:");
  });

  it("an import cycle warns once and still lists the packages", () => {
    const root = base({
      "Directory.Packages.props": '<Project><Import Project="b.props" /></Project>\n',
      "b.props": '<Project><Import Project="Directory.Packages.props" /></Project>\n',
    });
    const data = json(units(root, "json").stdout);
    expect(data.projectWarnings?.filter((w) => w.reason.includes("import cycle"))).toHaveLength(1);
    expect(data.dotnetProjects).toHaveLength(2);
  });

  it("a workspace with no .NET project prints no .NET table and no dotnetProjects key", () => {
    const root = workspace({ "src/a.ts": "export const a = 1;\n", "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n' });
    for (const format of ["text", "json", "toon"]) {
      const { status, stdout } = units(root, format);
      expect(status).toBe(0);
      expect(stdout).not.toMatch(/dotnet|NuGet|\.NET projects/i);
    }
  });
});
