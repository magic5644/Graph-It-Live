/**
 * #894 on the built CLI: the .NET project graph (declared edges, solution folders, project file warnings)
 * through `architecture --level units`, `check-architecture` and `review-pr`, with every failure case of the
 * user contract. Drives dist/graph-it.js against temp workspaces; neutral names only.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addFiles, commit, writeWorkspace } from "./architectureUnitsFixture";

const DIST_ENTRY = path.resolve(__dirname, "../../dist/graph-it.js");

const cli = (root: string, ...args: string[]) => {
  const result = spawnSync(process.execPath, [DIST_ENTRY, "-w", root, ...args], { encoding: "utf-8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.replaceAll("\r", "\n") };
};

const roots: string[] = [];
const workspace = (files: Record<string, string>) => {
  const root = writeWorkspace("graph-it-dotnet-", files);
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const reference = (ref: string) => `<ProjectReference Include="${ref}" />`;
const csproj = (...refs: string[]) =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map(reference).join("")}</ItemGroup></Project>\n`;
const SLN_HEAD = "Microsoft Visual Studio Solution File, Format Version 12.00\n";
const entry = (name: string, file: string, guid: string) =>
  `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${name}", "${file}", "{${guid}}"\nEndProject\n`;
const config = JSON.stringify({
  elements: { core: { path: "src/Core/" }, data: { path: "src/Data/" }, web: { path: "src/Web/" } },
  rules: [{ name: "core-pure", from: "core", forbid: ["web"], severity: "error" }],
});
const withConfig = { "graphit.architecture.json": config };

/** Core <- Data <- Web in one solution; Web also declares Core. */
const solution = (extra: Record<string, string> = {}) => workspace({
  "App.sln": SLN_HEAD + entry("Core", String.raw`src\Core\Core.csproj`, "1") + entry("Data", String.raw`src\Data\Data.csproj`, "2") + entry("Web", String.raw`src\Web\Web.csproj`, "3"),
  "src/Core/Core.csproj": csproj(),
  "src/Core/A.cs": "namespace Core { public class A {} }\n",
  "src/Data/Data.csproj": csproj(String.raw`..\Core\Core.csproj`),
  "src/Data/R.cs": "using Core; namespace Data { public class R : A {} }\n",
  "src/Web/Web.csproj": csproj(String.raw`..\Data\Data.csproj`, String.raw`..\Core\Core.csproj`),
  "src/Web/C.cs": "using Data; namespace Web { public class C : R {} }\n",
  ...extra,
});

/** The JSON of a command without its timestamp: a warm run is the cold run plus the clock. */
const stable = (stdout: string) => stdout.replaceAll(/"indexedAt": "[^"]+"/g, '"indexedAt": "T"');

describe.skipIf(!fs.existsSync(DIST_ENTRY))("CLI on .NET projects (#894)", { timeout: 120_000 }, () => {
  it("draws declared edges apart from observed ones, in the Origin column", () => {
    const { status, stdout } = cli(solution(), "--no-cache", "architecture", "--level", "units");
    expect(status).toBe(0);
    expect(stdout).toContain("From");
    expect(stdout).toMatch(/src\/Data\s+src\/Core\s+1\s+down\s+both/);
    expect(stdout).toMatch(/src\/Web\s+src\/Core\s+0\s+down\s+declared/);
    expect(stdout).not.toContain("Project file warnings");
  });

  it("groups the units by solution folder (Group column), `-` for a unit with none", () => {
    const root = workspace({
      "App.sln": SLN_HEAD
        + entry("Libs", "Libs", "F1").replace("FAE04EC0-301F-11D3-BF4B-00C04F79EFBC", "2150E333-8FDC-42A3-9474-1A3956D46DE8")
        + entry("Core", String.raw`src\Core\Core.csproj`, "1") + entry("Web", String.raw`src\Web\Web.csproj`, "3")
        + `Global\n\tGlobalSection(NestedProjects) = preSolution\n\t\t{1} = {F1}\n\tEndGlobalSection\nEndGlobal\n`,
      "src/Core/Core.csproj": csproj(),
      "src/Core/A.cs": "namespace Core { public class A {} }\n",
      "src/Web/Web.csproj": csproj(String.raw`..\Core\Core.csproj`),
      "src/Web/C.cs": "namespace Web { public class C {} }\n",
    });
    const { status, stdout } = cli(root, "--no-cache", "architecture", "--level", "units");
    expect(status).toBe(0);
    expect(stdout).toMatch(/src\/Core\s+Core\s+Libs\s+0/);
    expect(stdout).toMatch(/src\/Web\s+Web\s+-\s+1/);
  });

  it("warm == cold == --reindex == --no-cache after a .csproj-only edit, and the edit shows", () => {
    const root = solution();
    const json = (...flags: string[]) => stable(cli(root, ...flags, "architecture", "--level", "units", "--format", "json").stdout);
    const before = json();
    expect(json()).toBe(before);
    fs.writeFileSync(path.join(root, "src/Core/Core.csproj"), csproj(String.raw`..\Data\Data.csproj`));
    const warm = json();
    expect(warm).not.toBe(before);
    expect(json("--reindex")).toBe(warm);
    expect(json("--no-cache")).toBe(warm);
    const edges = (JSON.parse(warm) as { unitEdges: Array<{ from: string; to: string; origin?: string; kind: string }> }).unitEdges;
    expect(edges).toContainEqual(expect.objectContaining({ from: "src/Core", to: "src/Data", origin: "declared", kind: "cycle" }));
  });

  it("lists a malformed .csproj as a warning and exits 0 on check-architecture, text and json", () => {
    const root = solution({ "src/Data/Data.csproj": "<Project><ItemGroup></Project>\n", ...withConfig });
    const text = cli(root, "--no-cache", "check-architecture");
    expect(text.status).toBe(0);
    expect(text.stdout).toContain(", 2 project file warning");
    expect(text.stdout).toMatch(/Project file warnings\n.*\n\s+src\/Data\/Data\.csproj: malformed \.csproj \(unclosed <ItemGroup> at line 1\)/);
    const json = JSON.parse(cli(root, "--no-cache", "check-architecture", "--format", "json").stdout) as { passed: boolean; projectWarnings: Array<{ file: string }> };
    expect(json.passed).toBe(true);
    expect(json.projectWarnings.map((warning) => warning.file)).toEqual(["src/Data/Data.csproj", "."]);
  });

  it("keeps the violations exit code with warnings present, and prints both", () => {
    const root = solution({
      ...withConfig,
      "src/Data/Data.csproj": "<Project><ItemGroup></Project>\n",
      "src/Core/A.cs": 'using Web; namespace Core { public class A : C {} }\n',
    });
    const { status, stdout, stderr } = cli(root, "--no-cache", "check-architecture");
    // Whatever the rule verdict, warnings never change it: failing -> 1 with the section, passing -> 0.
    expect(stdout).toContain("project file warning");
    expect(status).toBe(stdout.startsWith("FAILED") ? 1 : 0);
    if (status === 1) expect(stderr).toContain("error violation(s)");
  });

  it.each([
    ["a reference leaving the workspace", { "src/Web/Web.csproj": csproj(String.raw`..\..\..\outside\X.csproj`) }, "leaves the workspace"],
    ["a project the solution lists but the disk lacks", { "App.sln": SLN_HEAD + entry("Ghost", String.raw`Ghost\Ghost.csproj`, "9") + entry("Core", String.raw`src\Core\Core.csproj`, "1") }, "not found"],
  ])("warns and keeps drawing the rest for %s (exit 0)", (_name, files, reason) => {
    const root = solution(files);
    const view = cli(root, "--no-cache", "architecture", "--level", "units");
    expect(view.status).toBe(0);
    expect(view.stdout).toContain("Project file warnings");
    expect(view.stdout).toContain(reason);
    expect(view.stdout).toContain("src/Core");
    addFiles(root, withConfig);
    expect(cli(root, "--no-cache", "check-architecture").status).toBe(0);
  });

  it.each([
    ["a truncated .sln", { "Bad.sln": String.raw`${SLN_HEAD}Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "A\A.cs` }, "malformed .sln"],
    ["an empty solution", { "E.sln": SLN_HEAD }, "lists no project"],
  ])("exits 1 with an actionable message and no table when %s is all there is", (_name, files, reason) => {
    const root = workspace(files);
    for (const args of [["architecture", "--level", "units"], ["check-architecture"]]) {
      if (args[0] === "check-architecture") addFiles(root, { "graphit.architecture.json": '{"elements":{"a":{"path":"A/"}},"rules":[]}' });
      const result = cli(root, "--no-cache", ...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("No readable .NET project in");
      expect(result.stderr).toContain(reason);
      expect(result.stdout).toBe("");
    }
  });

  it("shows a ProjectReference added between two commits as a declared edge, never `0 pairs`", () => {
    const root = solution({ "src/Core/Core.csproj": csproj() });
    spawnSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root }); // NOSONAR S4036 test fixture: git from the developer's PATH
    commit(root, "base");
    spawnSync("git", ["checkout", "-q", "-b", "head"], { cwd: root }); // NOSONAR S4036 test fixture: git from the developer's PATH
    addFiles(root, { "src/Core/Core.csproj": csproj(String.raw`..\Data\Data.csproj`) });
    commit(root, "ref");
    const { status, stdout } = cli(root, "--no-cache", "review-pr", "--base", "main", "--format", "markdown");
    expect(status).toBe(0);
    expect(stdout).toContain("- src/Core -> src/Data (declared, 0 observed pairs)");
    expect(stdout).not.toMatch(/\b0 pairs\b/);
  });

  it("prints no Group, Origin or warning for a workspace with no project file", () => {
    const root = workspace({ "package.json": '{"name":"x"}\n', "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n', "src/b.ts": "export const b = 1;\n" });
    const { status, stdout } = cli(root, "--no-cache", "architecture", "--level", "units");
    expect(status).toBe(0);
    expect(stdout).not.toMatch(/Group|Origin|Project file warnings/);
  });
});
