import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileLinks } from "@/analyzer/architecture/dotnetProjectLinks";
import { MAX_SOLUTION_ENTRIES, MAX_SOLUTION_ENTRIES_TOTAL, readDotnetGraph, shown, type DotnetGraph, type ProjectLink } from "@/analyzer/architecture/dotnetProjects";

// #958: the file-to-file links of the .NET project model and the notes beside them.
let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const CSHARP = "FAE04EC0-301F-11D3-BF4B-00C04F79EFBC";
const SHARED = "D954291E-2A0B-460D-934E-DC6B0785DB48";
const FOLDER = "2150E333-8FDC-42A3-9474-1A3956D46DE8";
const FSHARP = "F2A71F9B-5D33-465A-A702-920D77279786";
const guid = (index: number) => `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`;
// A solution folder's name is its label; its path field is the name again in Visual Studio files, kept short here.
const sln = (entries: [type: string, file: string][], nested = "") =>
  `Microsoft Visual Studio Solution File, Format Version 12.00\n${entries.map(([type, file], index) => {
    const [name, written] = type === FOLDER ? [file, "F"] : [`P${index}`, file.replaceAll("/", "\\")];
    return `Project("{${type}}") = "${name}", "${written}", "{${guid(index)}}"\nEndProject\n`;
  }).join("")}Global\n${nested}EndGlobal\n`;
const csproj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">\n${body}</Project>\n`;
const ref = (include: string) => `  <ItemGroup><ProjectReference Include="${include}" /></ItemGroup>\n`;

const show = (link: ProjectLink) => `${link.kind}${link.implicit ? "*" : ""}${link.missing ? "!" : ""}${link.conditional ? "?" : ""} ${link.to}`;
const linksOf = (graph: DotnetGraph, file: string) => createFileLinks(graph).linksOf(file).map(show);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dotnet-links-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("solution", () => {
  it("lists projects and shared projects; solution folders are no link; units keep the first solution", () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Common/Common.shproj", "<Project>\n</Project>\n");
    write("Shop.sln", sln([[FOLDER, "Libs"], [CSHARP, "src/Core/Core.csproj"], [SHARED, "src/Common/Common.shproj"]]));
    write("Other.slnx", '<Solution>\n  <Folder Name="/Libs/">\n    <Project Path="src/Core/Core.csproj" />\n  </Folder>\n</Solution>\n');
    const graph = readDotnetGraph(root);
    expect(linksOf(graph, "Shop.sln")).toEqual(["solution src/Common/Common.shproj", "solution src/Core/Core.csproj"]);
    expect(linksOf(graph, "Other.slnx")).toEqual(["solution src/Core/Core.csproj"]);
    expect(graph.projects.find((project) => project.file === "src/Core/Core.csproj")?.solution).toBe("Other.slnx");
    expect([...graph.known!].sort()).toEqual(["other.slnx", "shop.sln", "src/common/common.shproj", "src/core/core.csproj"]);
  });

  it("counts other project types in one note, never a link", () => {
    write("src/Core/Core.csproj", csproj());
    write("All.sln", sln([[CSHARP, "src/Core/Core.csproj"], [FSHARP, "a/A.fsproj"], [FSHARP, "b/B.fsproj"], ["F184B08F-C81C-45F6-A57F-5ABD9991F28F", "c/C.vbproj"], [CSHARP, "d/site.esproj"]]));
    const graph = readDotnetGraph(root);
    expect(linksOf(graph, "All.sln")).toEqual(["solution src/Core/Core.csproj"]);
    expect(createFileLinks(graph).notesOf("All.sln").info).toEqual(["2 .fsproj entries, 1 .vbproj entry, 1 other entry not listed"]);
  });

  it("keeps a contains link to an unreadable or malformed listed project (on-disk casing), and a missing one for an absent file", () => {
    write("src/Bad/Bad.csproj", "<Project>\n  <ItemGroup>\n");
    write("src/Core/Core.csproj", csproj());
    write("Shop.sln", sln([[CSHARP, "SRC/BAD/bad.csproj"], [CSHARP, "src/Core/Core.csproj"], [CSHARP, "src/Gone/Gone.csproj"]]));
    const graph = readDotnetGraph(root);
    expect(linksOf(graph, "Shop.sln")).toEqual(["solution src/Bad/Bad.csproj", "solution src/Core/Core.csproj", "solution! src/Gone/Gone.csproj"]);
    const notes = createFileLinks(graph).notesOf("Shop.sln");
    expect(notes.problems).toContain("1 listed projects unreadable: src/Bad/Bad.csproj");
    expect(notes.problems.some((line) => line.includes("Gone.csproj not found"))).toBe(true);
  });

  it("cuts the unreadable names at five, through shown", () => {
    const names = Array.from({ length: 7 }, (_, index) => `src/B${index}\u202E/B${index}.csproj`);
    for (const name of names) write(name, "<Project>");
    write("Shop.sln", sln(names.map((name) => [CSHARP, name])));
    const problem = createFileLinks(readDotnetGraph(root)).notesOf("Shop.sln").problems.find((line) => line.startsWith("7 listed projects unreadable"))!;
    expect(problem.split(", ")).toHaveLength(6);
    expect(problem).toContain(String.raw`\u{202E}`);
    expect(problem.endsWith(", ...")).toBe(true);
  });
});

describe("sln caps", () => {
  it(`1500 projects: every one is still listed for units, ${MAX_SOLUTION_ENTRIES} links, the note names the 500 left`, () => {
    const files = Array.from({ length: 1500 }, (_, index) => `p/P${index}/P${index}.csproj`);
    for (const file of files) write(file, csproj());
    // A missing entry first: it counts against the per-solution cap too (nathan r2).
    write("Big.sln", sln([[CSHARP, "gone/Gone.csproj"], ...files.map((file): [string, string] => [CSHARP, file])]));
    const graph = readDotnetGraph(root);
    expect(graph.projects.filter((project) => project.solution === "Big.sln")).toHaveLength(1500);
    const links = createFileLinks(graph).linksOf("Big.sln");
    expect(links).toHaveLength(MAX_SOLUTION_ENTRIES);
    expect(links.filter((link) => link.missing)).toHaveLength(1);
    expect(createFileLinks(graph).notesOf("Big.sln").problems).toContain(`501 listed projects not linked (limit ${MAX_SOLUTION_ENTRIES} per solution, ${MAX_SOLUTION_ENTRIES_TOTAL} in all)`);
  });

  it("21 solutions x 1000 entries: the run cap cuts the last one, every ProjectReference is still read", () => {
    const files = Array.from({ length: 1000 }, (_, index) => `p/P${index}/P${index}.csproj`);
    for (const [index, file] of files.entries()) write(file, csproj(index === 0 ? ref("../P1/P1.csproj") : ""));
    for (let index = 0; index < 21; index++) write(`S${String(index).padStart(2, "0")}.sln`, sln(files.map((file): [string, string] => [CSHARP, file])));
    const graph = readDotnetGraph(root);
    const fileLinks = createFileLinks(graph);
    expect(fileLinks.linksOf("S19.sln")).toHaveLength(1000);
    expect(fileLinks.linksOf("S20.sln")).toHaveLength(0);
    expect(fileLinks.notesOf("S20.sln").problems).toContain(`1000 listed projects not linked (limit ${MAX_SOLUTION_ENTRIES} per solution, ${MAX_SOLUTION_ENTRIES_TOTAL} in all)`);
    expect(graph.refs).toEqual([{ fromFolder: "p/P0", toFolder: "p/P1", declaredIn: "p/P0/P0.csproj" }]);
    expect(graph.projects.every((project) => project.solution === "S00.sln")).toBe(true);
  });

  it("bounds solution-folder labels: 200 nested 3.8 KB folders over 6000 entries (2 MiB file cap) share one label cut with the ellipsis", () => {
    const folders = Array.from({ length: 200 }, (_, index) => `F${index}`.padEnd(3800, "x"));
    const entries: [string, string][] = folders.map((name) => [FOLDER, name]);
    const projects = Array.from({ length: 6000 }, (_, index) => `p${index}/P.csproj`);
    entries.push(...projects.map((file): [string, string] => [CSHARP, file]));
    const nested = folders.slice(1).map((_, index) => `\t\t{${guid(index + 1)}} = {${guid(index)}}\n`).join("")
      + projects.map((_, index) => `\t\t{${guid(200 + index)}} = {${guid(199)}}\n`).join("");
    write("p0/P.csproj", csproj());
    const text = sln(entries, `\tGlobalSection(NestedProjects) = preSolution\n${nested}\tEndGlobalSection\n`);
    expect(text.length).toBeLessThan(2 * 1024 * 1024);
    write("Deep.sln", text);
    const project = readDotnetGraph(root).projects.find((item) => item.file === "p0/P.csproj")!;
    // The same text `shown` gives the whole chain: the memo keeps only what it needs.
    expect(project.group).toBe(shown(folders.join(" / ")));
    expect(project.group!.endsWith("…")).toBe(true);
  });
});

describe("reference / import / shared / implicit", () => {
  beforeEach(() => {
    write("Directory.Build.props", '<Project>\n  <Import Project="build/Common.props" />\n</Project>\n');
    write("build/Common.props", "<Project>\n</Project>\n");
    write("src/Directory.Build.props", `<Project>\n  <Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" />\n  <Import Project="Common\\Common.projitems" Label="Shared" />\n</Project>\n`);
    write("src/Directory.Build.targets", "<Project>\n</Project>\n");
    write("src/Common/Common.shproj", '<Project>\n  <Import Project="$(MSBuildExtensionsPath)\\x.props" />\n  <Import Project="Common.projitems" Label="Shared" />\n</Project>\n');
    write("src/Common/Common.projitems", '<Project>\n  <ItemGroup>\n    <Compile Include="$(MSBuildThisFileDirectory)Guard.cs" />\n  </ItemGroup>\n</Project>\n');
    write("src/Core/Core.csproj", csproj());
    write("src/App/App.csproj", csproj(`${ref("..\\Core\\Core.csproj")}${ref("..\\Ghost\\Ghost.csproj")}${ref("$(Root)\\X.csproj")}${ref("..\\*\\*.csproj")}  <Import Project="app.targets" Condition="'$(C)' == 'R'" />\n  <Import Project="..\\..\\..\\outside.props" />\n  <Import Project="missing.props" />\n`));
    write("src/App/app.targets", "<Project>\n</Project>\n");
    write("Shop.sln", sln([[CSHARP, "src/Core/Core.csproj"], [CSHARP, "src/App/App.csproj"], [SHARED, "src/Common/Common.shproj"]]));
  });

  it("gives each kind its link, with implicit, conditional and missing flags", () => {
    const graph = readDotnetGraph(root);
    expect(linksOf(graph, "src/App/App.csproj")).toEqual([
      "import? src/App/app.targets",
      "import! src/App/missing.props",
      "reference src/Core/Core.csproj",
      "import* src/Directory.Build.props",
      "import* src/Directory.Build.targets",
      "reference! src/Ghost/Ghost.csproj",
    ]);
    expect(linksOf(graph, "src/Directory.Build.props")).toEqual(["import Directory.Build.props", "shared src/Common/Common.projitems"]);
    expect(linksOf(graph, "Directory.Build.props")).toEqual(["import build/Common.props"]);
    expect(linksOf(graph, "src/Common/Common.shproj")).toEqual(["shared src/Common/Common.projitems"]);
  });

  it("turns what gives no link into notes ($(Prop), wildcard, escape, computed, conditional, implicit, targets above)", () => {
    const fileLinks = createFileLinks(readDotnetGraph(root));
    const notes = fileLinks.notesOf("src/App/App.csproj");
    expect(notes.problems.some((line) => line.includes("$(Root)"))).toBe(true);
    expect(notes.problems.some((line) => line.includes("leaves the workspace"))).toBe(true);
    // Its own reason (the missing Ghost reference) is listed: no "run limit" note, which would be false.
    expect(notes.problems.some((line) => line.includes("Ghost.csproj not found"))).toBe(true);
    expect(notes.problems).not.toContain("project links incomplete (run limit); see graph-it summary");
    expect(notes.info).toEqual([
      "conditional import (not evaluated): src/App/app.targets",
      "implicit: src/Directory.Build.props",
      "implicit: src/Directory.Build.targets",
      "Directory.Build.targets above (not read)",
    ]);
    expect(fileLinks.notesOf("src/Common/Common.shproj").problems.some((line) => line.includes("is computed"))).toBe(true);
    expect(fileLinks.notesOf("src/Common/Common.projitems").info).toEqual(["its files are listed under each importing project"]);
  });

  it("notes a props file nobody imports; a missing target is no known file", () => {
    write("orphan/Directory.Build.targets", "<Project>\n</Project>\n");
    write("tools/extra.props", "<Project>\n</Project>\n");
    const graph = readDotnetGraph(root);
    const fileLinks = createFileLinks(graph);
    expect(fileLinks.notesOf("orphan/Directory.Build.targets").info).toEqual(["imported by no project or solution"]);
    expect(fileLinks.notesOf("build/Common.props").info).toEqual([]);
    expect(graph.known!.has("src/app/missing.props")).toBe(false);
    expect(fileLinks.files()).toContain("src/App/App.csproj");
  });

  it("is deterministic: one link per pair, explicit beats implicit, same order every run", () => {
    write("src/Core/Core.csproj", csproj('  <Import Project="..\\Directory.Build.props" Condition="true" />\n  <Import Project="..\\Directory.Build.props" />\n'));
    const first = readDotnetGraph(root);
    expect(linksOf(first, "src/Core/Core.csproj")).toEqual(["import src/Directory.Build.props", "import* src/Directory.Build.targets"]);
    const again = readDotnetGraph(root);
    for (const file of createFileLinks(first).files()) expect(createFileLinks(again).signature(file)).toBe(createFileLinks(first).signature(file));
  });

  it("records no missing link for a path longer than the link cap, the warning stays", () => {
    write("src/Core/Core.csproj", csproj(ref(`${"a".repeat(100_000)}.csproj`)));
    const fileLinks = createFileLinks(readDotnetGraph(root));
    expect(fileLinks.linksOf("src/Core/Core.csproj").filter((link) => link.kind === "reference")).toEqual([]);
    expect(fileLinks.notesOf("src/Core/Core.csproj").problems.some((line) => line.includes("not found"))).toBe(true);
  });

  it("gives no link for NUL, absolute and symbolic-link targets", () => {
    write("real/Real.csproj", csproj());
    fs.symlinkSync(path.join(root, "real/Real.csproj"), path.join(root, "src/Core/Link.csproj"));
    write("src/Core/Core.csproj", csproj(`${ref("Link.csproj")}${ref("/etc/x.csproj")}${ref("a\u0000.csproj")}`));
    const links = createFileLinks(readDotnetGraph(root)).linksOf("src/Core/Core.csproj").filter((link) => link.kind === "reference");
    expect(links).toEqual([]);
  });
});

describe("import link volume", () => {
  // nathan #958: per-project import keys (a `$(MSBuildProjectName)` import) repeat each link once per project; 500 projects spread 191k links and threw RangeError.
  it("600 projects x a per-project props chain of 19 files: one link per pair, the model survives", () => {
    const libs = Array.from({ length: 19 }, (_, index) => `lib/L${index}.props`);
    const imports = (from: string) => `<Project>\n${libs.map((lib) => `  <Import Project="${path.posix.relative(path.posix.dirname(from), lib)}" />\n`).join("")}  <Import Project="$(MSBuildProjectName).props" Condition="Exists('$(MSBuildProjectName).props')" />\n</Project>\n`;
    write("Directory.Build.props", imports("Directory.Build.props"));
    for (const lib of libs) write(lib, imports(lib));
    for (let index = 0; index < 600; index++) write(`p${index}/P${index}.csproj`, csproj());
    const graph = readDotnetGraph(root);
    expect(graph.projects).toHaveLength(600);
    const found = graph.links.filter((link) => !link.implicit && !link.missing);
    expect(found.filter((link) => link.from === "lib/L0.props").map((link) => link.to)).toEqual(libs);
    expect(found).toHaveLength(20 * 19);
    // The per-project target differs per project: one missing link per (file, project), never per (file, project, scope).
    expect(graph.links.filter((link) => link.from === "lib/L0.props" && link.missing)).toHaveLength(600);
  }, 120_000);
});

describe("notes", () => {
  it("adds run-wide warnings to every file and the 500 cut line", () => {
    for (let index = 0; index < 600; index++) write(`p${index}/P.csproj`, csproj(ref("../nowhere/X.csproj")));
    const fileLinks = createFileLinks(readDotnetGraph(root));
    const late = fileLinks.notesOf("p550/P.csproj").problems;
    expect(late).toContain("project links incomplete (run limit); see graph-it summary");
    expect(late.some((line) => /more project file warnings not shown \(limit 500\)/.test(line))).toBe(true);
  });

  it("keeps a malformed project file as a known file with its warning, never a throw", () => {
    write("src/Bad/Bad.csproj", "\u0000binary");
    const graph = readDotnetGraph(root);
    expect(createFileLinks(graph).notesOf("src/Bad/Bad.csproj").problems.some((line) => line.includes("binary"))).toBe(true);
    expect(createFileLinks(graph).linksOf("src/Bad/Bad.csproj")).toEqual([]);
  });
});
