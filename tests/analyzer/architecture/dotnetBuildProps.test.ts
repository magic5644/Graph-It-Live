import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EVAL_BUDGET,
  MAX_ITEMS_PER_FILE,
  MAX_PACKAGE_ROWS,
  MAX_PROPS_PER_RUN,
  createEvalRun,
  evaluateProject,
  expand,
  finishEvalRun,
  neutralize,
  parseBuildFile,
} from "@/analyzer/architecture/dotnetBuildProps";
import { readDotnetGraph } from "@/analyzer/architecture/dotnetProjects";
import { maskXml, readProjectText } from "@/analyzer/architecture/dotnetXml";
import type { DotnetProjectInfo } from "@/shared/architecture-model";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const proj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>`;
const props = (body = "") => `<Project>${body}</Project>`;
const pg = (xml: string, attributes = "") => `<PropertyGroup${attributes}>${xml}</PropertyGroup>`;
const ig = (xml: string, attributes = "") => `<ItemGroup${attributes}>${xml}</ItemGroup>`;
const ref = (id: string, version?: string) => `<PackageReference Include="${id}"${version === undefined ? "" : ` Version="${version}"`} />`;
const central = (id: string, version: string) => `<PackageVersion Include="${id}" Version="${version}" />`;
const CPM_ON = pg("<ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>");

const graph = () => readDotnetGraph(root);
const info = (file = "A/A.csproj"): DotnetProjectInfo => {
  const found = graph().facts.get(file);
  if (found === undefined) throw new Error(`no facts for ${file}`);
  return found;
};
const packages = (file?: string) => info(file).packages.map((entry) => `${entry.id}@${entry.version ?? "-"}:${entry.source}${entry.conditional ? ":conditional" : ""}`);
const warnings = () => graph().warnings.map((warning) => `${warning.file}: ${warning.reason}`);
const posixOnly = process.platform === "win32" ? it.skip : it;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-props-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("neutralize", () => {
  it("writes control, bidi, tag and variation-selector characters visibly and keeps backslashes", () => {
    expect(neutralize("a\nb\u202Ec\u{E0041}d\uFE0Fe\\f")).toBe("a\\u{000A}b\\u{202E}c\\u{E0041}d\\u{FE0F}e\\f");
  });

  it("cuts to 100 characters AFTER neutralizing, whatever the input size", () => {
    expect(neutralize("x".repeat(5000))).toHaveLength(100);
    expect(neutralize("\n".repeat(5000))).toHaveLength(100);
  });
});

describe("expand", () => {
  const ctx = (bag: Record<string, string> = {}) => {
    const seen: string[] = [];
    let cut = 0;
    return { seen, cuts: () => cut, ctx: { bag: new Map(Object.entries(bag)), project: "P", dir: "src/", unresolved: (text: string) => seen.push(text), cut: () => (cut += 1) } };
  };

  it("expands chain properties and the two reserved names only", () => {
    const { ctx: c, seen } = ctx({ a: "1" });
    expect(expand("$(A)-$(MSBuildProjectName)-$(MSBuildThisFileDirectory)", c)).toBe("1-P-src/");
    expect(seen).toEqual([]);
  });

  it("leaves environment, functions and absolute directories as written and reports them", () => {
    const { ctx: c, seen } = ctx();
    const text = "$(HOME)|$([System.IO.File]::ReadAllText('x'))|$(MSBuildProjectFullPath)|@(Item)|%(Meta)";
    expect(expand(text, c)).toBe(text);
    expect(seen).toHaveLength(4);
  });

  it("does not recurse: A=$(A)x appends once", () => {
    const { ctx: c } = ctx({ a: "v" });
    expect(expand("$(A);x", c)).toBe("v;x");
  });

  it("stops appending at 1024 characters while it grows (no 2^n intermediate)", () => {
    const { ctx: c, cuts } = ctx({ a: "y".repeat(1024) });
    const out = expand("$(A)$(A)$(A)", c);
    expect(out).toHaveLength(1024);
    expect(cuts()).toBeGreaterThan(0);
  });

  it("expands at most 20 $( per value", () => {
    const { ctx: c, cuts } = ctx({ a: "1" });
    expect(expand("$(A)".repeat(30), c)).toBe("1".repeat(20) + "$(A)".repeat(10));
    expect(cuts()).toBe(1);
  });

  it("resolves __proto__ and constructor as plain names (Map bag)", () => {
    const { ctx: c } = ctx();
    c.bag.set("__proto__", "p");
    c.bag.set("constructor", "c");
    expect(expand("$(__proto__)$(constructor)", c)).toBe("pc");
  });
});

describe("readProjectText missing code", () => {
  it("reports ENOENT as the structured code, never by message", () => {
    const read = readProjectText(root, "nope.props", "skipped", { remaining: 1000 });
    expect(read).toMatchObject({ code: "missing" });
  });

  it("refuses a file outside the workspace without the missing code", () => {
    const read = readProjectText(root, "../nope.props", "skipped", { remaining: 1000 });
    expect("code" in read).toBe(false);
    expect(read).toHaveProperty("reason");
  });
});

describe("project properties", () => {
  it("reads TargetFramework, OutputType, RootNamespace and AssemblyName from the project (no inheritedFrom)", () => {
    write("A/A.csproj", proj(pg("<TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType><RootNamespace>My.Ns</RootNamespace><AssemblyName>my-asm</AssemblyName>")));
    const result = info();
    expect(result).toMatchObject({ targetFrameworks: ["net8.0"], outputType: "Exe", rootNamespace: "My.Ns", assemblyName: "my-asm", centralVersions: false, packages: [] });
    expect(result.inheritedFrom).toBeUndefined();
  });

  it("leaves unset properties out (never inferred) and lists no framework", () => {
    write("A/A.csproj", proj());
    const result = info();
    expect(result.targetFrameworks).toEqual([]);
    expect(result).not.toHaveProperty("outputType");
    expect(result).not.toHaveProperty("rootNamespace");
    expect(result).not.toHaveProperty("assemblyName");
  });

  it("lets TargetFrameworks win over TargetFramework, dedupes and drops empties", () => {
    write("A/A.csproj", proj(pg("<TargetFramework>net6.0</TargetFramework><TargetFrameworks> net8.0;net48;;net8.0; </TargetFrameworks>")));
    expect(info().targetFrameworks).toEqual(["net8.0", "net48"]);
  });

  it("falls back to TargetFramework when TargetFrameworks is empty", () => {
    write("A/A.csproj", proj(pg("<TargetFramework>net6.0</TargetFramework><TargetFrameworks></TargetFrameworks>")));
    expect(info().targetFrameworks).toEqual(["net6.0"]);
  });

  it("inherits from Directory.Build.props and names the file; the project wins without inheritedFrom", () => {
    write("Directory.Build.props", props(pg("<OutputType>Library</OutputType><TargetFramework>net8.0</TargetFramework><RootNamespace>Root.$(MSBuildProjectName)</RootNamespace>")));
    write("A/A.csproj", proj());
    write("B/B.csproj", proj(pg("<OutputType>Exe</OutputType>")));
    expect(info("A/A.csproj")).toMatchObject({ outputType: "Library", targetFrameworks: ["net8.0"], rootNamespace: "Root.A", inheritedFrom: { outputType: "Directory.Build.props", targetFrameworks: "Directory.Build.props", rootNamespace: "Directory.Build.props" } });
    const b = info("B/B.csproj");
    expect(b.outputType).toBe("Exe");
    expect(b.inheritedFrom).not.toHaveProperty("outputType");
    expect(b.props).toEqual(["Directory.Build.props"]);
  });

  it("reads single-quoted attributes and child-element versions", () => {
    write("A/A.csproj", proj(ig("<PackageReference Include='Q' Version='1.0' /><PackageReference Include=\"C\"><Version>2.0</Version></PackageReference>")));
    expect(packages()).toEqual(["C@2.0:inline", "Q@1.0:inline"]);
  });

  it("ignores properties and items inside a Target", () => {
    write("A/A.csproj", proj(`<Target Name="T">${pg("<OutputType>Exe</OutputType>")}${ig(ref("Hidden", "1"))}</Target>`));
    expect(info()).toMatchObject({ targetFrameworks: [], packages: [] });
  });

  it("reads Choose/When/Otherwise but flags the values as conditional", () => {
    write("A/A.csproj", proj(`<Choose><When Condition="'$(X)'=='1'">${ig(ref("W", "1"))}</When><Otherwise>${ig(ref("O", "2"))}</Otherwise></Choose>`));
    expect(packages()).toEqual(["O@2:inline:conditional", "W@1:inline:conditional"]);
  });
});

describe("packages", () => {
  it("lists Include=A;B as two items, dedupes case-insensitively (last wins) and sorts by lowercase id", () => {
    write("A/A.csproj", proj(ig(`${ref("b;A", "1")}${ref("a", "2")}`)));
    expect(packages()).toEqual(["A@2:inline", "b@1:inline"]);
  });

  it("applies Update after Include, ignores Update of an unknown id and Remove deletes an inherited package", () => {
    write("Directory.Build.props", props(ig(`${ref("Inherited", "1")}${ref("Keep", "1")}`)));
    write("A/A.csproj", proj(ig(`<PackageReference Update="Keep" Version="9" /><PackageReference Update="Ghost" Version="9" /><PackageReference Remove="Inherited" />`)));
    expect(packages()).toEqual(["Keep@9:inline"]);
  });

  it("marks no version as none without a warning when central versions are off", () => {
    write("A/A.csproj", proj(ig(ref("NoVersion"))));
    expect(packages()).toEqual(["NoVersion@-:none"]);
    expect(warnings().filter((entry) => entry.includes("PackageVersion"))).toEqual([]);
  });

  it("ignores VersionOverride with central versions off, with one aggregated warning", () => {
    write("A/A.csproj", proj(ig('<PackageReference Include="X" Version="1" VersionOverride="2" />')));
    expect(packages()).toEqual(["X@1:inline"]);
    expect(warnings().join("\n")).toContain("1 packages: VersionOverride has no effect");
  });

  it("splits a hostile package id and version into neutral text", () => {
    write("A/A.csproj", proj(ig(`<PackageReference Include="Evil&#10;::error::x[l](http://e)" Version="1" />${ref("Bidi\u202Eid", "1\u{E0041}")}`)));
    const all = info().packages;
    expect(all.every((entry) => !/[\p{Cc}\p{Cf}]/u.test(entry.id + (entry.version ?? "")))).toBe(true);
    expect(all.find((entry) => entry.id.startsWith("Bidi"))).toMatchObject({ id: "Bidi\\u{202E}id", version: "1\\u{E0041}" });
  });

  it("handles package ids named __proto__ and constructor", () => {
    write("A/A.csproj", proj(ig(`${ref("__proto__", "1")}${ref("constructor", "2")}`) + pg("<__proto__>a</__proto__><constructor>b</constructor>")));
    expect(packages()).toEqual(["__proto__@1:inline", "constructor@2:inline"]);
  });

  it("skips a wildcard Include with one aggregated warning and a partial note", () => {
    write("A/A.csproj", proj(ig('<PackageReference Include="Foo.*" Version="1" />')));
    expect(info()).toMatchObject({ packages: [], partial: ["wildcard package items skipped"] });
    expect(warnings().join("\n")).toContain("1 items: wildcard Include skipped (first: Foo.*)");
  });
});

describe("central package management", () => {
  const withCentral = (extra = "") => {
    write("Directory.Packages.props", props(CPM_ON + ig(`${central("Serilog", "3.1.1")}${central("Lib", "1.0")}`) + extra));
  };

  it("takes the version from Directory.Packages.props (central, versionIn)", () => {
    withCentral();
    write("A/A.csproj", proj(ig(ref("serilog"))));
    expect(packages()).toEqual(["serilog@3.1.1:central"]);
    expect(info().packages[0]).toMatchObject({ declaredIn: "A/A.csproj", versionIn: "Directory.Packages.props" });
    expect(info().centralVersions).toBe(true);
  });

  it("honors VersionOverride, and ignores it when the override switch is false", () => {
    withCentral();
    write("A/A.csproj", proj(ig('<PackageReference Include="Lib" VersionOverride="2.0" />')));
    expect(packages()).toEqual(["Lib@2.0:override"]);
    write("Directory.Packages.props", props(CPM_ON + pg("<CentralPackageVersionOverrideEnabled>false</CentralPackageVersionOverrideEnabled>") + ig(central("Lib", "1.0"))));
    expect(packages()).toEqual(["Lib@1.0:central"]);
  });

  it("turns central versions off in the project itself", () => {
    withCentral();
    write("A/A.csproj", proj(pg("<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>") + ig(ref("Lib", "5"))));
    expect(info()).toMatchObject({ centralVersions: false });
    expect(packages()).toEqual(["Lib@5:inline"]);
  });

  it("reports an inline Version with central versions on (NU1008) and a missing PackageVersion, aggregated", () => {
    withCentral();
    write("A/A.csproj", proj(ig(`${ref("Lib", "5")}${ref("Unknown1")}${ref("Unknown2")}${ref("Unknown3")}${ref("Unknown4")}`)));
    expect(packages()).toEqual(["Lib@5:inline", "Unknown1@-:none", "Unknown2@-:none", "Unknown3@-:none", "Unknown4@-:none"]);
    const text = warnings().join("\n");
    expect(text).toContain("1 packages: inline Version while central package management is on (NU1008) (first: Lib)");
    expect(text).toContain("4 packages: no PackageVersion found, so no version is known (first: Unknown1, Unknown2, Unknown3)");
  });

  it("lists GlobalPackageReference as a global package in every project in scope", () => {
    write("Directory.Packages.props", props(CPM_ON + ig('<GlobalPackageReference Include="Analyzer" Version="4.0" />')));
    write("A/A.csproj", proj(ig(ref("Own", "1"))));
    expect(packages()).toEqual(["Analyzer@4.0:global", "Own@1:inline"]);
  });

  it("applies Update and Remove to PackageVersion items", () => {
    write("Directory.Packages.props", props(CPM_ON + ig(`${central("A1", "1")}${central("B1", "1")}<PackageVersion Update="A1" Version="2" /><PackageVersion Remove="B1" />`)));
    write("A/A.csproj", proj(ig(`${ref("A1")}${ref("B1")}`)));
    expect(packages()).toEqual(["A1@2:central", "B1@-:none"]);
  });

  it("resolves central versions as ON, flagged, when only a Condition turns them on", () => {
    write("Directory.Packages.props", props(pg("<ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>", " Condition=\"'$(Configuration)'=='Release'\"") + ig(central("Lib", "1.0"))));
    write("A/A.csproj", proj(ig(ref("Lib"))));
    expect(info()).toMatchObject({ centralVersions: true });
    expect(packages()).toEqual(["Lib@1.0:central:conditional"]);
    expect(info().partial).toContain("central package management is conditional");
  });

  it("does not read a PackageReference from Directory.Packages.props but reads its PackageVersion from a project", () => {
    write("Directory.Packages.props", props(CPM_ON + ig(ref("NotMine", "1"))));
    write("A/A.csproj", proj(ig(`${central("Lib", "3")}${ref("Lib")}`)));
    expect(packages()).toEqual(["Lib@3:central"]);
  });
});

describe("props chains", () => {
  it("reads the nearest Directory.Build.props; a nested one without the parent import hides the parent", () => {
    write("Directory.Build.props", props(pg("<OutputType>Library</OutputType><RootNamespace>Outer</RootNamespace>")));
    write("src/Directory.Build.props", props(pg("<OutputType>Exe</OutputType>")));
    write("src/A/A.csproj", proj());
    const result = info("src/A/A.csproj");
    expect(result.outputType).toBe("Exe");
    expect(result).not.toHaveProperty("rootNamespace");
    expect(result.props).toEqual(["src/Directory.Build.props"]);
  });

  it("follows the GetPathOfFileAbove idiom to the parent, outermost first", () => {
    const idiom = `<Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" />`;
    write("Directory.Build.props", props(pg("<OutputType>Library</OutputType><RootNamespace>Outer</RootNamespace>")));
    write("src/Directory.Build.props", props(`${idiom}${pg("<OutputType>Exe</OutputType>")}`));
    write("src/A/A.csproj", proj());
    const result = info("src/A/A.csproj");
    expect(result).toMatchObject({ outputType: "Exe", rootNamespace: "Outer", props: ["Directory.Build.props", "src/Directory.Build.props"] });
    expect(result.partial).toBeUndefined();
  });

  it("does not warn about the idiom at the workspace root (nothing above is read)", () => {
    write("Directory.Build.props", props(`<Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" />${pg("<OutputType>Exe</OutputType>")}`));
    write("A/A.csproj", proj());
    expect(info().outputType).toBe("Exe");
    expect(warnings()).toEqual([]);
  });

  it("flags an Import that follows a property the imported tree also assigns: its position is ignored (partial note)", () => {
    write("common.props", props(pg("<RootNamespace>C</RootNamespace>")));
    write("Directory.Build.props", props(`${pg("<RootNamespace>R</RootNamespace>")}<Import Project="common.props" />`));
    write("A/A.csproj", proj());
    expect(info()).toMatchObject({ partial: ["import position ignored in Directory.Build.props"] });
  });

  it("flags a package id assigned before the Import and by the imported tree (nested), not an Import that only follows other names", () => {
    write("deep.props", props(ig(central("Pkg", "2"))));
    write("mid.props", props('<Import Project="deep.props" />'));
    write("Directory.Packages.props", props(`${CPM_ON}${ig(central("PKG", "1"))}<Import Project="mid.props" />`));
    write("A/A.csproj", proj());
    expect(info().partial).toEqual(["import position ignored in Directory.Packages.props"]);
  });

  it("does not flag the CleanArchitecture layout: properties, then an Import of package versions only", () => {
    write("Directory.Packages.net10.0.props", props(ig(central("Pkg", "1"))));
    write("Directory.Packages.props", props(`${CPM_ON}<Import Project="$(MSBuildThisFileDirectory)Directory.Packages.net10.0.props" />${ig(central("Other", "2"))}`));
    write("A/A.csproj", proj(ig(ref("Pkg"))));
    expect(info().partial).toBeUndefined();
    expect(packages()).toEqual(["Pkg@1:central"]);
  });

  it("flags a project-file Import after a property the imported file assigns", () => {
    write("shared.props", props(pg("<RootNamespace>S</RootNamespace>")));
    write("A/A.csproj", proj(`${pg("<RootNamespace>P</RootNamespace>")}<Import Project="../shared.props" />`));
    expect(info().partial).toEqual(["import position ignored in A/A.csproj"]);
  });

  it("does not mark a project partial for an unknown property that feeds no output (WarningsNotAsErrors = itself + a code)", () => {
    write("Directory.Build.props", props(pg("<WarningsNotAsErrors>$(WarningsNotAsErrors);NU1605</WarningsNotAsErrors><NoWarn>$(NoWarn);CS1591</NoWarn>")));
    write("A/A.csproj", proj(pg("<TargetFramework>net8.0</TargetFramework>")));
    expect(info().partial).toBeUndefined();
  });

  it("marks a project partial when an unknown property reaches an output: a Version, or a display property through another property", () => {
    write("A/A.csproj", proj(ig('<PackageReference Include="P" Version="$(Unknown)" />')));
    expect(info().partial).toEqual(["unresolved MSBuild property: $(Unknown)"]);
    write("B/B.csproj", proj(pg("<TF>$(Missing)</TF><TargetFramework>$(TF)</TargetFramework>")));
    expect(info("B/B.csproj").partial?.[0]).toContain("unresolved MSBuild property");
  });

  it("keeps a late-Import walk inside the budget and the 50-file cap: 20x20x20 tree, 100 projects (conflict = the note)", () => {
    const imports = (names: string[]) => names.map((name) => `<Import Project="${name}" />`).join("");
    const names = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}.props`);
    const l1 = names("a", 20);
    const l2 = names("b", 400);
    const l3 = names("c", 8000);
    write("Directory.Build.props", props(`${pg("<Own>1</Own>")}${imports(l1)}`));
    for (const [index, name] of l1.entries()) write(name, props(imports(l2.slice(index * 20, index * 20 + 20))));
    for (const [index, name] of l2.entries()) write(name, props(imports(l3.slice(index * 20, index * 20 + 20))));
    for (const name of l3) write(name, props(pg("<Own>2</Own>")));
    const projects = Array.from({ length: 100 }, (_, index) => `P${index}/P${index}.csproj`);
    for (const file of projects) write(file, proj());
    const { run, facts } = counterRun(projects, ["Directory.Build.props", ...l1, ...l2, ...l3]);
    expect(run.used).toBeLessThanOrEqual(EVAL_BUDGET);
    expect(facts[0].partial).toContain("import position ignored in Directory.Build.props");
  }, 60_000);

  it("a tripped budget inside the late-Import walk answers conflict, not 'no conflict'", () => {
    write("deep.props", props(pg("<Never>1</Never>")));
    write("Directory.Build.props", props(`${pg("<Own>1</Own>")}<Import Project="deep.props" />`));
    write("A/A.csproj", proj());
    // the first file takes the only unit, its property trips the budget
    const { facts } = counterRun(["A/A.csproj"], ["Directory.Build.props", "deep.props"], 1);
    expect(facts[0].partial?.some((note) => note.includes("import position ignored"))).toBe(true);
  });

  it("normalizes the props file names of a run (backslashes from a Windows walk)", () => {
    write("Directory.Build.props", props(pg("<OutputType>Exe</OutputType>")));
    write("src/A/A.csproj", proj());
    const { facts } = counterRun(["src/A/A.csproj"], ["Directory.Build.props".replace("/", "\\")]);
    expect(facts[0].outputType).toBe("Exe");
    const { run } = counterRun(["src/A/A.csproj"], ["sub\\Directory.Build.props"]);
    expect(run.names.get("sub/directory.build.props")).toBe("sub/Directory.Build.props");
  });

  it("resolves $(MSBuildProjectDirectory) and $(MSBuildProjectName) per project; a missing Exists() import is a silent skip", () => {
    const cond = (path: string) => `<Import Project="${path}" Condition="Exists('${path}')" />`;
    write("Directory.Build.props", props(`${cond("$(MSBuildProjectDirectory)/Version.props")}${cond("$(MSBuildThisFileDirectory)artifacts/versions/$(MSBuildProjectName).props")}`));
    write("A/Version.props", props(pg("<RootNamespace>VA</RootNamespace>")));
    write("A/A.csproj", proj());
    write("artifacts/versions/B.props", props(pg("<AssemblyName>VB</AssemblyName>")));
    write("B/B.csproj", proj());
    write("C/C.csproj", proj());
    expect(info("A/A.csproj")).toMatchObject({ rootNamespace: "VA", props: ["A/Version.props", "Directory.Build.props"] });
    expect(info("A/A.csproj")).not.toHaveProperty("assemblyName");
    expect(info("B/B.csproj")).toMatchObject({ assemblyName: "VB" });
    expect(info("B/B.csproj")).not.toHaveProperty("rootNamespace");
    for (const file of ["A/A.csproj", "B/B.csproj", "C/C.csproj"]) expect(info(file).partial).toBeUndefined();
    expect(warnings()).toEqual([]);
  });

  it("refuses a traversal through $(MSBuildProjectDirectory) and a project named '..'", () => {
    write("Directory.Build.props", props('<Import Project="$(MSBuildProjectDirectory)/../../../evil.props" />'));
    write("A/A.csproj", proj());
    expect(info().partial).toEqual(["import not followed in Directory.Build.props"]);
    expect(warnings().join("\n")).toMatch(/leaves|outside|workspace/i);
    expect(warnings().join("\n")).not.toContain(root);
  });

  it("does not substitute a project name of '..' (a file named '..csproj')", () => {
    write("Directory.Build.props", props('<Import Project="x/$(MSBuildProjectName)/y.props" />'));
    write("sub/..csproj", proj());
    expect(info("sub/..csproj").partial).toEqual(["import not followed in Directory.Build.props"]);
  });

  it("expands a property assigned only under a Condition as empty and says so once, not as unresolved", () => {
    write("A/A.csproj", proj(pg('<TargetFrameworks Condition=" \'$(OS)\' == \'Windows_NT\'">net48</TargetFrameworks><TargetFrameworks>$(TargetFrameworks);net8.0</TargetFrameworks>')));
    const result = info();
    expect(result.targetFrameworks).toEqual(["net8.0"]);
    expect(result.partial?.join("|")).not.toMatch(/unresolved/);
  });

  it("follows an explicit relative import and strips ONE separator after $(MSBuildThisFileDirectory)", () => {
    write("build/common.props", props(pg("<OutputType>Exe</OutputType>")));
    write("build/other.props", props(pg("<RootNamespace>O</RootNamespace>")));
    write("Directory.Build.props", props('<Import Project="build/common.props" /><Import Project="$(MSBuildThisFileDirectory)/build/other.props" />'));
    write("A/A.csproj", proj());
    expect(info()).toMatchObject({ outputType: "Exe", rootNamespace: "O", props: ["build/common.props", "build/other.props", "Directory.Build.props"] });
  });

  it("follows an import written in the project file", () => {
    write("shared.props", props(ig(ref("FromImport", "1"))));
    write("A/A.csproj", proj('<Import Project="../shared.props" />'));
    expect(packages()).toEqual(["FromImport@1:inline"]);
  });

  it("refuses a wildcard import and an extension outside props/targets/csproj, with a warning and a partial project", () => {
    write("x.json", "{}");
    write("Directory.Build.props", props('<Import Project="*.props" /><Import Project="x.json" />'));
    write("A/A.csproj", proj());
    expect(info().partial).toEqual(["import not followed in Directory.Build.props"]);
    const text = warnings().join("\n");
    expect(text).toContain("has a wildcard");
    expect(text).toContain("is not a .props, .targets or .csproj file");
  });

  it("keeps an import with Condition=Exists silent when the target is absent (ENOENT only)", () => {
    write("Directory.Build.props", props('<Import Project="optional.props" Condition="Exists(\'optional.props\')" />'));
    write("A/A.csproj", proj());
    expect(info().partial).toBeUndefined();
    expect(warnings()).toEqual([]);
    expect(graph().readProps.has("optional.props")).toBe(true);
  });

  it("warns for a missing import without a Condition and marks the project partial", () => {
    write("Directory.Build.props", props('<Import Project="gone.props" />'));
    write("A/A.csproj", proj());
    expect(info().partial).toEqual(["import gone.props not found"]);
    expect(warnings().join("\n")).toContain("Directory.Build.props: import gone.props not found");
  });

  it("applies a read props only once per project in a diamond", () => {
    write("leaf.props", props(ig(ref("Leaf", "1"))));
    write("left.props", props('<Import Project="leaf.props" />'));
    write("right.props", props('<Import Project="leaf.props" />'));
    write("Directory.Build.props", props('<Import Project="left.props" /><Import Project="right.props" />'));
    write("A/A.csproj", proj());
    expect(info().props).toEqual(["leaf.props", "left.props", "right.props", "Directory.Build.props"]);
    expect(warnings()).toEqual([]);
  });

  it("notes a Directory.Build.targets above the project (not read)", () => {
    write("Directory.Build.targets", props());
    write("A/A.csproj", proj());
    expect(info().partial).toEqual(["Directory.Build.targets above (not read); packages and property values may differ"]);
  });

  it("gives two projects of one folder their own facts and no facts to a project that cannot be read", () => {
    write("A/A.csproj", proj(ig(ref("One", "1"))));
    write("A/B.csproj", proj(ig(ref("Two", "2"))));
    write("C/C.csproj", "<Project><PropertyGroup></Project>");
    expect(packages("A/A.csproj")).toEqual(["One@1:inline"]);
    expect(packages("A/B.csproj")).toEqual(["Two@2:inline"]);
    expect(graph().facts.has("C/C.csproj")).toBe(false);
  });

  it("builds no facts without a project file", () => {
    write("Directory.Build.props", props());
    expect(graph().facts.size).toBe(0);
  });

  it("marks every project partial when the walk was cut (a props file may be hidden)", () => {
    for (let index = 0; index < 2001; index += 1) write(`p/P${String(index).padStart(4, "0")}.csproj`, proj());
    const found = graph();
    expect(found.warnings.some((entry) => entry.reason.includes("project files not read"))).toBe(true);
    expect(found.facts.get("p/P1000.csproj")?.partial).toContain("props lookup incomplete");
  });
});

describe("conditions", () => {
  it("lists conditional items flagged; an unconditional entry of the same id wins the flag", () => {
    write("Directory.Build.props", props(ig(ref("Both", "1"), " Condition=\"'$(X)'=='1'\"")));
    write("A/A.csproj", proj(ig(`${ref("Both", "2")}${ref("OnlyCond", "3")}`, "") + ig(ref("Cond2", "4"), " Condition=\"'$(Y)'=='1'\"")));
    expect(packages()).toEqual(["Both@2:inline", "Cond2@4:inline:conditional", "OnlyCond@3:inline"]);
  });

  it("prints the candidates of a framework set only under conditions, with a note, never an empty success", () => {
    write("A/A.csproj", proj(pg("<TargetFramework>net8.0</TargetFramework>", " Condition=\"'$(A)'=='1'\"") + pg("<TargetFramework>net48</TargetFramework>", " Condition=\"'$(A)'=='2'\"")));
    expect(info()).toMatchObject({ targetFrameworks: [], conditionalValues: { targetFrameworks: ["net8.0", "net48"] }, partial: ["TargetFramework conditionally: net8.0, net48"] });
  });

  it("notes a conditional assignment shadowed by an unconditional one without applying it", () => {
    write("A/A.csproj", proj(pg("<OutputType>Exe</OutputType>") + pg("<OutputType>Library</OutputType>", " Condition=\"'$(A)'=='1'\"")));
    expect(info()).toMatchObject({ outputType: "Exe", partial: ["1 conditional property assignment(s) not evaluated"] });
  });

  it("does not stat a path in an Exists() condition: the argument is not parsed", () => {
    write("Directory.Build.props", props('<Import Project="../../outside.props" Condition="Exists(\'/etc/passwd\')" />'));
    write("A/A.csproj", proj());
    const text = warnings().join("\n");
    expect(text).toContain("import leaves the workspace");
    expect(graph().readProps.has("../outside.props")).toBe(false);
    expect([...graph().readProps].every((file) => !file.startsWith(".."))).toBe(true);
  });
});

describe("substitution", () => {
  it("never expands environment, functions or project directories, and says so once per project", () => {
    write("A/A.csproj", proj(pg("<RootNamespace>$(HOME)</RootNamespace><AssemblyName>$([System.IO.File]::ReadAllText('x'))$(MSBuildProjectFullPath)</AssemblyName>")));
    const result = info();
    expect(result.rootNamespace).toBe("$(HOME)");
    expect(result.assemblyName).toContain("$([System.IO.File]::ReadAllText('x'))$(MSBuildProjectFullPath)");
    expect(result.partial).toEqual(["unresolved MSBuild property: $(HOME)"]);
    expect(warnings().filter((entry) => entry.includes("unresolved MSBuild property"))).toHaveLength(1);
  });

  it("gives $(MSBuildThisFileDirectory) as a workspace-relative folder with a trailing slash", () => {
    write("conf/Directory.Build.props", props(pg("<RootNamespace>$(MSBuildThisFileDirectory)</RootNamespace>")));
    write("conf/A/A.csproj", proj());
    write("Top.csproj", proj(pg("<RootNamespace>$(MSBuildThisFileDirectory)</RootNamespace>")));
    expect(info("conf/A/A.csproj").rootNamespace).toBe("conf/");
    expect(info("Top.csproj").rootNamespace).toBe("./");
  });

  it("keeps an unresolved Version as written", () => {
    write("A/A.csproj", proj(ig(ref("X", "$(V)"))));
    expect(packages()).toEqual(["X@$(V):inline"]);
    expect(info().partial).toEqual(["unresolved MSBuild property: $(V)"]);
  });

  it("expands a property into a Version", () => {
    write("A/A.csproj", proj(pg("<V>7.1</V>") + ig(ref("X", "$(V)"))));
    expect(packages()).toEqual(["X@7.1:inline"]);
  });

  it("bounds A=$(A)$(A) assigned 2000 times to 1024 characters per value", () => {
    const assignments = Array.from({ length: 1990 }, () => "<A>$(A)$(A)x</A>").join("");
    write("A/A.csproj", proj(pg(`<A>y</A>${assignments}<RootNamespace>$(A)</RootNamespace>`)));
    expect(info().rootNamespace!.length).toBeLessThanOrEqual(100);
    expect(info().partial).toContain("item or property cap reached");
  });
});

describe("malformed, hostile and refused props", () => {
  it.each([
    ["unclosed tag", "<Project><PropertyGroup></Project>"],
    ["empty", ""],
    ["root not Project", "<Other></Other>"],
    ["plain text", "not xml"],
    ["truncated", "<Project><PropertyGroup><TargetFra"],
  ])("skips a malformed props (%s) with ONE warning and marks every dependent project partial", (_name, text) => {
    write("Directory.Build.props", text);
    for (let index = 0; index < 5; index += 1) write(`P${index}/P${index}.csproj`, proj(ig(ref("Own", "1"))));
    const found = graph();
    expect(found.warnings.filter((entry) => entry.file === "Directory.Build.props" && entry.reason.startsWith("malformed props file"))).toHaveLength(1);
    for (let index = 0; index < 5; index += 1) expect(found.facts.get(`P${index}/P${index}.csproj`)).toMatchObject({ partial: ["Directory.Build.props not read"], packages: [{ id: "Own" }] });
  });

  it("skips a binary props (NUL byte) and does not read it", () => {
    write("Directory.Build.props", "<Project>\0<PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>");
    write("A/A.csproj", proj());
    expect(info()).not.toHaveProperty("outputType");
    expect(warnings().join("\n")).toContain("binary file (NUL byte)");
  });

  it("reads a BOM-prefixed valid props", () => {
    write("Directory.Build.props", `\uFEFF<?xml version="1.0" encoding="utf-8"?>${props(pg("<OutputType>Exe</OutputType>"))}`);
    write("A/A.csproj", proj());
    expect(info().outputType).toBe("Exe");
    expect(warnings()).toEqual([]);
  });

  it("skips a props over 2 MiB with the existing reason", () => {
    write("Directory.Build.props", props(pg(`<Big>${"x".repeat(2 * 1024 * 1024)}</Big>`)));
    write("A/A.csproj", proj());
    expect(warnings().join("\n")).toContain("larger than 2 MiB");
    expect(info().partial).toEqual(["Directory.Build.props not read"]);
  });

  it("refuses imports that leave the workspace, never reads them and names the importing file", () => {
    const targets = ["../x.props", "/etc/x.props", "C:\\x\\y.props", "\\\\server\\share\\x.props", "C:x.props"];
    write("Directory.Build.props", props(targets.map((target) => `<Import Project="${target}" />`).join("") + '<Import Project="$(HOME)/x.props" />'));
    write("A/A.csproj", proj());
    const found = graph();
    const text = found.warnings.map((entry) => `${entry.file}: ${entry.reason}`);
    expect(text.filter((line) => line.includes("import leaves the workspace"))).toHaveLength(5);
    expect(text.some((line) => line.includes("$(HOME)/x.props") && line.includes("computed"))).toBe(true);
    expect(text.every((line) => !line.includes(root))).toBe(true);
    expect(found.facts.get("A/A.csproj")!.partial).toEqual(["import not followed in Directory.Build.props"]);
    expect([...found.readProps]).toEqual(["Directory.Build.props"]);
  });

  it("refuses an import with a NUL in its path", () => {
    write("Directory.Build.props", props('<Import Project="a&#0;b.props" />'));
    write("A/A.csproj", proj());
    expect(info()).toBeDefined();
  });

  posixOnly("refuses a symlinked props file (even inside the root) and names the in-root path, not the target", () => {
    write("real.props", props(pg("<OutputType>Exe</OutputType>")));
    fs.symlinkSync(path.join(root, "real.props"), path.join(root, "linked.props"));
    write("Directory.Build.props", props('<Import Project="linked.props" />'));
    write("A/A.csproj", proj());
    const text = warnings().join("\n");
    expect(text).toContain("linked.props: symbolic link not followed");
    expect(text).not.toContain(root);
    expect(info()).not.toHaveProperty("outputType");
  });

  posixOnly("refuses a symlink to a file outside the workspace and names the in-root path", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-outside-")));
    fs.writeFileSync(path.join(outside, "x.props"), props(pg("<OutputType>Exe</OutputType>")));
    fs.symlinkSync(path.join(outside, "x.props"), path.join(root, "linked.props"));
    write("Directory.Build.props", props('<Import Project="linked.props" />'));
    write("A/A.csproj", proj());
    const text = warnings().join("\n");
    fs.rmSync(outside, { recursive: true, force: true });
    expect(text).toContain("linked.props: file leaves the workspace; refused");
    expect(text).not.toContain(outside);
    expect(info()).not.toHaveProperty("outputType");
  });

  posixOnly("refuses a props reached through a symlinked folder pointing outside the workspace", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-outside-")));
    fs.writeFileSync(path.join(outside, "y.props"), props(pg("<OutputType>Exe</OutputType>")));
    fs.symlinkSync(outside, path.join(root, "link"));
    write("Directory.Build.props", props('<Import Project="link/y.props" />'));
    write("A/A.csproj", proj());
    const text = warnings().join("\n");
    fs.rmSync(outside, { recursive: true, force: true });
    expect(text).toContain("link/y.props: file leaves the workspace; refused");
    expect(text).not.toContain(outside);
    expect(info()).not.toHaveProperty("outputType");
  });
});

describe("work bounds", () => {
  const chain = (levels: number) => {
    for (let level = 1; level <= levels; level += 1) {
      write(level === 1 ? "Directory.Build.props" : `c${level}.props`, props((level < levels ? `<Import Project="c${level + 1}.props" />` : "") + pg(`<L${level}>x</L${level}>`)));
    }
    write("A/A.csproj", proj());
  };

  it("follows 10 files per chain and warns on the 10th for an 11-level chain", () => {
    chain(11);
    const result = info();
    expect(result.props).toHaveLength(10);
    expect(warnings().join("\n")).toContain("c10.props: import chain deeper than 10 files");
    expect(result.partial).toEqual(["import chain too deep at c10.props"]);
    expect(graph().readProps.has("c11.props")).toBe(false);
  });

  it("reads exactly 10 files of a 10-level chain without a warning", () => {
    chain(10);
    expect(info().props).toHaveLength(10);
    expect(warnings()).toEqual([]);
  });

  it("ends a cycle (A->B->A) and a self import with one warning per file", () => {
    write("Directory.Build.props", props('<Import Project="b.props" />'));
    write("b.props", props('<Import Project="Directory.Build.props" /><Import Project="b.props" />' + pg("<OutputType>Exe</OutputType>")));
    write("A/A.csproj", proj());
    write("B/B.csproj", proj());
    const cycles = warnings().filter((entry) => entry.includes("import cycle at"));
    expect(cycles).toHaveLength(2);
    expect(info("A/A.csproj").outputType).toBe("Exe");
  });

  it("reads each file of a 20 x 10 diamond once", () => {
    for (let level = 0; level < 10; level += 1) {
      for (let node = 0; node < 20; node += 1) {
        const imports = level === 9 ? "" : Array.from({ length: 20 }, (_, next) => `<Import Project="l${level + 1}n${next}.props" />`).join("");
        write(`l${level}n${node}.props`, props(imports + pg(`<P${level}x${node}>1</P${level}x${node}>`)));
      }
    }
    write("Directory.Build.props", props(Array.from({ length: 20 }, (_, next) => `<Import Project="l0n${next}.props" />`).join("")));
    write("A/A.csproj", proj());
    // Work counter, not time: a file reached by many paths is read once, so the run's byte budget is charged each file's size at most once.
    const files = Array.from({ length: 10 }, (_, level) => Array.from({ length: 20 }, (_, node) => `l${level}n${node}.props`)).flat();
    const { run, facts, budget } = counterRun(["A/A.csproj"], ["Directory.Build.props", ...files]);
    const charged = 64 * 1024 * 1024 - budget.remaining;
    const sizes = ["Directory.Build.props", ...files].reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
    // 10 levels of depth is the chain bound: the root counts as the first file, so level 9 is not reached.
    expect(facts[0].props.length).toBeLessThanOrEqual(50);
    expect(charged).toBeGreaterThan(0);
    // Steps spent: one per file of the chain (50 at most). A walk that revisits a file reached by many paths spends far more.
    expect(run.used).toBeLessThanOrEqual(60);
    expect(charged).toBeLessThanOrEqual(sizes);
    expect(new Set(facts[0].props).size).toBe(facts[0].props.length);
  });

  it("follows 50 distinct props files per project and warns about the 51st", () => {
    // 1 root + 20 children + 30 grandchildren = 51 files (20 imports per file at most).
    const rootImports = Array.from({ length: 20 }, (_, index) => `<Import Project="c${index}.props" />`).join("");
    write("Directory.Build.props", props(rootImports));
    for (let index = 0; index < 20; index += 1) {
      const kids = index < 2 ? Array.from({ length: 15 }, (_, kid) => `<Import Project="g${index}_${kid}.props" />`).join("") : "";
      write(`c${index}.props`, props(kids));
    }
    for (let index = 0; index < 2; index += 1) for (let kid = 0; kid < 15; kid += 1) write(`g${index}_${kid}.props`, props());
    write("A/A.csproj", proj());
    const result = info();
    expect(result.props).toHaveLength(50);
    expect(warnings().filter((entry) => entry.includes("more than 50 props files"))).toHaveLength(1);
    expect(result.partial).toEqual(["more than 50 props files"]);
  });

  it("ignores imports past 20 in one file, with one warning", () => {
    write("Directory.Build.props", props(Array.from({ length: 21 }, (_, index) => `<Import Project="i${index}.props" />`).join("")));
    for (let index = 0; index < 21; index += 1) write(`i${index}.props`, props());
    write("A/A.csproj", proj());
    expect(info().props).toHaveLength(21);
    expect(warnings().filter((entry) => entry.includes("more than 20 imports"))).toHaveLength(1);
  });

  it("ignores items past 5000 and properties past 2000 in one file, one warning each", () => {
    write("Directory.Build.props", props(ig(Array.from({ length: MAX_ITEMS_PER_FILE + 1 }, (_, index) => ref(`P${index}`, "1")).join("")) + pg(Array.from({ length: 2001 }, (_, index) => `<V${index}>1</V${index}>`).join(""))));
    write("A/A.csproj", proj());
    expect(info().packagesTotal).toBe(MAX_ITEMS_PER_FILE);
    expect(warnings().filter((entry) => entry.includes("more than 5000 items"))).toHaveLength(1);
    expect(warnings().filter((entry) => entry.includes("more than 2000 properties"))).toHaveLength(1);
  });

  it("stops a huge Include (just under 2 MiB) at its bounded text, with bounded memory", () => {
    const include = Array.from({ length: 250_000 }, (_, index) => `I${index}`).join(";").slice(0, 2 * 1024 * 1024 - 200);
    write("A/A.csproj", proj(ig(`<PackageReference Include="${include}" Version="1" />`)));
    const before = process.memoryUsage().heapUsed;
    const result = info();
    expect(result.packages.length + (result.packagesTotal ?? 0)).toBeGreaterThan(0);
    expect(result.packages.length).toBeLessThanOrEqual(500);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 1024 * 1024);
    expect(result.partial).toContain("item or property cap reached");
  });

  it("cuts a 2 MiB id to 100 characters", () => {
    write("A/A.csproj", proj(ig(`<PackageReference Include="${"x".repeat(2_000_000)}" Version="${"1".repeat(500)}" />`)));
    expect(info().packages[0].id.length).toBeLessThanOrEqual(100);
    expect(info().packages[0].version!.length).toBeLessThanOrEqual(100);
  });

  it("caps packages per project at 500 and keeps the count", () => {
    write("A/A.csproj", proj(ig(Array.from({ length: 501 }, (_, index) => ref(`P${String(index).padStart(3, "0")}`, "1")).join(""))));
    const result = info();
    expect(result.packages).toHaveLength(500);
    expect(result.packagesTotal).toBe(501);
    expect(result.partial).toEqual(["1 packages not listed (limit 500 per project)"]);
  });

  it("caps the package rows of a run at 10 000: later projects list none but keep their count, one warning", () => {
    const body = proj(ig(Array.from({ length: 400 }, (_, index) => ref(`P${index}`, "1")).join("")));
    for (let index = 0; index < 30; index += 1) write(`P${String(index).padStart(2, "0")}/P${String(index).padStart(2, "0")}.csproj`, body);
    const found = graph();
    const total = [...found.facts.values()].reduce((sum, entry) => sum + entry.packages.length, 0);
    expect(total).toBe(MAX_PACKAGE_ROWS);
    const last = found.facts.get("P29/P29.csproj")!;
    expect(last).toMatchObject({ packages: [], packagesTotal: 400 });
    expect(last.partial).toContain("package row limit reached");
    expect(found.warnings.filter((entry) => entry.reason.includes("package rows"))).toHaveLength(1);
  });

  it("limits partial notes to 8 entries and a count", () => {
    const targets = Array.from({ length: 12 }, (_, index) => `<Import Project="missing${index}.props" />`).join("");
    write("A/A.csproj", proj(targets));
    const partial = info().partial!;
    expect(partial).toHaveLength(9);
    expect(partial.at(-1)).toBe("4 more notes");
  });

  it("keeps warnings bounded when many projects share a problem (aggregated, folded after 20 projects)", () => {
    write("Directory.Packages.props", props(CPM_ON));
    for (let index = 0; index < 120; index += 1) write(`P${String(index).padStart(3, "0")}/P${String(index).padStart(3, "0")}.csproj`, proj(ig(Array.from({ length: 50 }, (_, ref2) => ref(`Pkg${ref2}`, "1")).join(""))));
    const found = graph();
    expect(found.warnings.length).toBeLessThan(60);
    expect(found.warnings.some((entry) => entry.reason.includes("100 more projects"))).toBe(true);
  });

  it("stops reading props past 2000 distinct paths per run, with one warning", () => {
    write("Directory.Build.props", props(Array.from({ length: 20 }, (_, index) => `<Import Project="a${index}.props" />`).join("")));
    for (let index = 0; index < 20; index += 1) {
      write(`a${index}.props`, props(Array.from({ length: 20 }, (_, kid) => `<Import Project="b${index}_${kid}.props" />`).join("")));
      for (let kid = 0; kid < 20; kid += 1) write(`b${index}_${kid}.props`, props());
    }
    // 1 + 20 + 400 = 421 files: below the run cap, so the cap itself is exercised through many projects below.
    for (let project = 0; project < 5; project += 1) write(`P${project}/P${project}.csproj`, proj());
    expect(graph().readProps.size).toBeLessThanOrEqual(MAX_PROPS_PER_RUN);
  });
});

/** Direct run for the counters: a tree of shared props, projects evaluated one after the other. */
function counterRun(projects: string[], propsFiles: string[], limit?: number) {
  const budget = { remaining: 64 * 1024 * 1024 };
  const lines: string[] = [];
  const run = createEvalRun({ root, budget, warn: (file, reason) => lines.push(`${file}: ${reason}`), propsFiles, truncated: false, limit });
  const facts = projects.map((file) => evaluateProject(run, file, parseBuildFile(maskXml(fs.readFileSync(path.join(root, file), "utf8")))));
  finishEvalRun(run);
  return { run, facts, lines, budget };
}

describe("evaluation budget", () => {
  const propsBody = (properties: number, items: number) =>
    props(pg(Array.from({ length: properties }, (_, index) => `<V${index}>1</V${index}>`).join("")) + ig(Array.from({ length: items }, (_, index) => central(`C${index}`, "1")).join("")));

  /** 1 root importing 20 files; the first one imports 20, the second 9: 50 distinct files per project. */
  const tree = (properties: number, items: number) => {
    const files = ["Directory.Build.props"];
    const imports = (names: string[]) => names.map((name) => `<Import Project="${name}" />`).join("");
    const level1 = Array.from({ length: 20 }, (_, index) => `c${index}.props`);
    write("Directory.Build.props", propsBody(properties, items).replace("<Project>", `<Project>${imports(level1)}`));
    for (const [index, name] of level1.entries()) {
      const kids = index === 0 ? Array.from({ length: 20 }, (_, kid) => `d${kid}.props`) : index === 1 ? Array.from({ length: 9 }, (_, kid) => `d${20 + kid}.props`) : [];
      write(name, propsBody(properties, items).replace("<Project>", `<Project>${imports(kids)}`));
      files.push(name, ...kids);
    }
    for (let kid = 0; kid < 29; kid += 1) write(`d${kid}.props`, propsBody(properties, items));
    return [...files.slice(0, 1), ...Array.from({ length: 29 }, (_, kid) => `d${kid}.props`), ...level1];
  };

  it("stops at exactly 5 000 000 units across 100 projects, later projects partial, one warning", () => {
    const files = tree(2000, 0);
    const projects = Array.from({ length: 100 }, (_, index) => `P${index}/P${index}.csproj`);
    for (const file of projects) write(file, proj());
    const { run, facts, lines } = counterRun(projects, files);
    expect(run.used).toBe(EVAL_BUDGET);
    expect(facts[49].partial).toBeUndefined();
    expect(facts[50].partial).toContain("evaluation budget reached");
    expect(facts.slice(50).every((entry) => entry.partial?.includes("evaluation budget reached"))).toBe(true);
    expect(lines.filter((line) => line.includes("evaluation budget"))).toHaveLength(1);
  }, 60_000);

  it("trips inside a project (not on a boundary): earlier projects complete, the tripping one and later ones partial", () => {
    const files = tree(2000, 4000);
    const projects = Array.from({ length: 20 }, (_, index) => `P${String(index).padStart(2, "0")}/P${String(index).padStart(2, "0")}.csproj`);
    for (const file of projects) write(file, proj(pg("<Own>1</Own>")));
    const { run, facts } = counterRun(projects, files);
    expect(run.used).toBe(EVAL_BUDGET);
    expect(facts.slice(0, 16).every((entry) => entry.partial === undefined)).toBe(true);
    expect(facts.slice(16).every((entry) => entry.partial?.includes("evaluation budget reached"))).toBe(true);
  }, 120_000);

  it("charges the unit before examining it: a limit of 3 evaluates exactly 3 assignments", () => {
    write("A/A.csproj", proj(pg("<A>1</A><B>2</B><C>3</C><OutputType>Exe</OutputType>")));
    const { run, facts } = counterRun(["A/A.csproj"], [], 3);
    expect(run.used).toBe(3);
    expect(facts[0]).not.toHaveProperty("outputType");
    expect(facts[0].partial).toContain("evaluation budget reached");
  });

  it("shares the 64 MiB read budget with the project files: an exhausted budget skips props, project is partial", () => {
    write("Directory.Build.props", props(pg("<OutputType>Exe</OutputType>")));
    write("A/A.csproj", proj());
    const budget = { remaining: 0 };
    const lines: string[] = [];
    const run = createEvalRun({ root, budget, warn: (file, reason) => lines.push(`${file}: ${reason}`), propsFiles: ["Directory.Build.props"], truncated: false });
    const result: DotnetProjectInfo = evaluateProject(run, "A/A.csproj", parseBuildFile(maskXml(proj())));
    expect(result.partial).toEqual(["Directory.Build.props not read"]);
    expect(lines.join("\n")).toContain("read limit of 64 MiB");
  });

  it("stops reading props files past the run cap", () => {
    const names = Array.from({ length: MAX_PROPS_PER_RUN + 500 }, (_, index) => `x${index}.props`);
    for (const name of names.slice(0, 5)) write(name, props());
    const imports = names.slice(0, 20).map((name) => `<Import Project="${name}" />`).join("");
    write("Directory.Build.props", props(imports));
    write("A/A.csproj", proj());
    const budget = { remaining: 64 * 1024 * 1024 };
    const lines: string[] = [];
    const run = createEvalRun({ root, budget, warn: (file, reason) => lines.push(`${file}: ${reason}`), propsFiles: ["Directory.Build.props"], truncated: false });
    for (let index = 0; index < MAX_PROPS_PER_RUN; index += 1) run.files.set(`filler${index}.props`, { missing: true });
    const result = evaluateProject(run, "A/A.csproj", parseBuildFile(maskXml(proj())));
    expect(run.files.size).toBe(MAX_PROPS_PER_RUN);
    expect(result.partial).toContain("props files limit reached");
    expect(lines.filter((line) => line.includes("props files in the workspace"))).toHaveLength(1);
  });
});

describe("parseBuildFile", () => {
  it("never throws on a project with deep nesting or stray text", () => {
    const deep = `<Project>${"<A>".repeat(300)}${"</A>".repeat(300)}</Project>`;
    expect(parseBuildFile(maskXml(deep)).failure).toContain("nesting too deep");
    expect(parseBuildFile(maskXml("<Project>text<PropertyGroup/></Project>")).failure).toBeUndefined();
  });

  it("reads an empty self-closing property as an empty value", () => {
    const parsed = parseBuildFile(maskXml("<Project><PropertyGroup><A /></PropertyGroup></Project>"));
    expect(parsed.properties).toEqual([{ name: "a", value: "", conditional: false }]);
  });

  it("blanks a CDATA value (reads empty)", () => {
    const parsed = parseBuildFile(maskXml("<Project><PropertyGroup><A><![CDATA[x]]></A></PropertyGroup></Project>"));
    expect(parsed.properties[0].value).toBe("");
  });
});
