/**
 * #958 on the built CLI: `graph-it tool analyze_dependencies` and `find_referencing_files` on solution and project
 * files, in every output format, with the failure rows of the user contract and hostile file names.
 * Drives dist/graph-it.js against a copy of tests/dotnet-links; neutral names only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, DIST_ENTRY } from "./dotnetCli";
import { writeWorkspace } from "./architectureUnitsFixture";

const FORMATS = ["text", "json", "markdown", "toon"] as const;
const BIDI = "\u202E";
const JOINER = "\u200D";
const sln = (name: string, file: string, guid: string) =>
  `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${name}", "${file}", "{${guid}}"\nEndProject\n`;

describe.skipIf(!fs.existsSync(DIST_ENTRY))("CLI project links on solution and project files (#958)", { timeout: 120_000 }, () => {
  let root: string;
  let hostile: string;
  const tool = (name: string, args: string[], format = "json", workspace = root) => cli(workspace, "tool", name, ...args, "--format", format);

  beforeAll(() => {
    root = writeWorkspace("graph-it-links-", { "package.json": "{}\n" });
    fs.cpSync(path.resolve(__dirname, "../dotnet-links"), root, { recursive: true });
    hostile = writeWorkspace("graph-it-links-bidi-", {
      "package.json": "{}\n",
      [`A/A.csproj`]: `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\${BIDI}Evil${JOINER}.csproj" /></ItemGroup></Project>\n`,
      [`Hos${BIDI}tile.sln`]: sln("A", "A\\A.csproj", "00000000-0000-0000-0000-000000000001") + sln("B", `B${JOINER}\\B${BIDI}.csproj`, "00000000-0000-0000-0000-000000000002"),
    });
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(hostile, { recursive: true, force: true });
  });

  it("analyze_dependencies on a .sln lists its projects", () => {
    const result = tool("analyze_dependencies", [`--filePath=${path.join(root, "Shop.sln")}`]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    expect(json.dependencies.map((dep: { relativePath: string; type: string }) => `${dep.relativePath}|${dep.type}`)).toEqual([
      "src/App/App.csproj|contains",
      "src/Broken/Broken.csproj|contains",
      "src/Common/Common.shproj|contains",
      "src/Core/Core.csproj|contains",
    ]);
  });

  it.each(FORMATS)("analyze_dependencies on a .csproj answers in %s: references, imports, sources and the missing reference", (format) => {
    const result = tool("analyze_dependencies", [`--filePath=${path.join(root, "src/App/App.csproj")}`], format);
    expect(result.status).toBe(0);
    for (const expected of ["src/Core/Core.csproj", "src/App/Checkout.cs", "Ghost"]) expect(result.stdout).toContain(expected);
  });

  it("find_referencing_files names the solution and project that reference a project", () => {
    const result = tool("find_referencing_files", [`--targetPath=${path.join(root, "src/Core/Core.csproj")}`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Shop.sln");
    expect(result.stdout).toContain("src/App/App.csproj");
  });

  it("find_referencing_files on a project nobody names says so", () => {
    const result = tool("find_referencing_files", [`--targetPath=${path.join(root, "Shop.sln")}`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no solution, project or import names Shop.sln");
  });

  it("refuses a missing solution with a message and exit 1", () => {
    const result = tool("analyze_dependencies", [`--filePath=${path.join(root, "nope.sln")}`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("File not found: nope.sln");
    expect(result.stdout).toBe("");
  });

  it("refuses a solution outside the workspace with exit 5", () => {
    const result = tool("analyze_dependencies", ["--filePath=/etc/outside.sln"]);
    expect(result.status).toBe(5);
    expect(result.stderr).toContain("outside workspace");
  });

  it("refuses an unknown option", () => {
    const result = tool("analyze_dependencies", [`--filePath=${path.join(root, "Shop.sln")}`, "--bogus=1"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("bogus");
  });

  it.each(FORMATS)("never prints a bidi or zero-width character from a hostile file name (%s)", (format) => {
    for (const target of ["A/A.csproj", `Hos${BIDI}tile.sln`]) {
      const result = tool("analyze_dependencies", [`--filePath=${path.join(hostile, target)}`], format, hostile);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(target.startsWith("A/") ? "A" : "tile.sln");
      expect(result.stdout).not.toContain(BIDI);
      expect(result.stdout).not.toContain(JOINER);
    }
  });
});
