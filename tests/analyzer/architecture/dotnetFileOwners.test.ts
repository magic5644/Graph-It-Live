import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileOwners, filesOutsideProjects, matchGlob } from "@/analyzer/architecture/dotnetFileOwners";
import { CSharpProjects } from "@/analyzer/languages/csharpProjectScope";
import { normalizePath } from "@/shared/path";
import { readDotnetGraph } from "@/analyzer/architecture/dotnetProjects";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const sdk = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>`;
const legacy = (body = "") => `<Project ToolsVersion="15.0">${body}</Project>`;
const group = (body: string) => `<ItemGroup>${body}</ItemGroup>`;

/** Owners of `files` in the workspace written so far. */
function owners(files: string[]) {
  const graph = readDotnetGraph(root);
  return { graph, owners: createFileOwners(graph, files) };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-owners-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("matchGlob", () => {
  it.each([
    ["src/*.cs", "src/A.cs", true],
    ["src/*.cs", "src/sub/A.cs", false],
    ["src/**/*.cs", "src/A.cs", true],
    ["src/**/*.cs", "src/a/b/c/A.cs", true],
    ["**/*.Generated.cs", "x/y/A.Generated.cs", true],
    ["**", "a/b.cs", true],
    ["a/?.cs", "a/B.cs", true],
    ["a/?.cs", "a/BB.cs", false],
    ["SRC\\*.CS", "src/a.cs", true],
    ["a/*b*c.cs", "a/xbyc.cs", true],
    ["a/*b*c.cs", "a/xcyb.cs", false],
    ["a/b.cs", "a/b.cs", true],
    ["a/b.cs", "a/c.cs", false],
    ["bin/**", "bin/x.cs", true],
    ["a/**/b/**/c.cs", "a/x/b/y/z/c.cs", true],
  ])("%s against %s is %s", (pattern, file, expected) => {
    expect(matchGlob(pattern, file)).toBe(expected);
  });

  it("stays fast on a pattern built to make a backtracking matcher explode", () => {
    const started = Date.now();
    expect(matchGlob("a*a*a*a*a*a*a*a*a*a*b", `${"a".repeat(5000)}`)).toBe(false);
    expect(matchGlob(`${"**/".repeat(40)}x.cs`, `${"d/".repeat(300)}y.cs`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("createFileOwners", () => {
  it("gives a file to the closest SDK project by default", () => {
    write("src/A/A.csproj", sdk());
    write("src/A/X.cs");
    write("src/A/deep/Y.cs");
    const { owners: found } = owners(["src/A/X.cs", "src/A/deep/Y.cs"]);
    expect(found.ownersOf("src/A/X.cs")).toEqual(["src/A"]);
    expect(found.ownersOf("src/A/deep/Y.cs")).toEqual(["src/A"]);
    expect(found.reason("src/A/X.cs")).toBeUndefined();
  });

  it("never owns bin/ or obj/ of the project by default", () => {
    write("A/A.csproj", sdk());
    const { owners: found } = owners(["A/bin/G.cs", "A/obj/G.cs", "A/Obj2/G.cs"]);
    expect(found.ownersOf("A/bin/G.cs")).toEqual([]);
    expect(found.ownersOf("A/obj/G.cs")).toEqual([]);
    expect(found.reason("A/bin/G.cs")).toBe("removed by A/A.csproj");
    expect(found.ownersOf("A/Obj2/G.cs")).toEqual(["A"]);
  });

  it("applies Compile Remove, in document order with Include", () => {
    write("A/A.csproj", sdk(group('<Compile Remove="Gen/**" /><Compile Include="Gen/Keep.cs" />')));
    const { owners: found } = owners(["A/Gen/Drop.cs", "A/Gen/Keep.cs", "A/Ok.cs"]);
    expect(found.ownersOf("A/Gen/Drop.cs")).toEqual([]);
    expect(found.reason("A/Gen/Drop.cs")).toBe("removed by A/A.csproj");
    expect(found.ownersOf("A/Gen/Keep.cs")).toEqual(["A"]);
    expect(found.ownersOf("A/Ok.cs")).toEqual(["A"]);
  });

  it("lets a later Remove win over an earlier Include", () => {
    write("A/A.csproj", sdk(group('<Compile Include="Gen/K.cs" /><Compile Remove="Gen/K.cs" />')));
    expect(owners(["A/Gen/K.cs"]).owners.ownersOf("A/Gen/K.cs")).toEqual([]);
  });

  it("keeps a file owned when a Remove has an unresolved property (skipped)", () => {
    write("A/A.csproj", sdk(group('<Compile Remove="$(Gen)/**" />')));
    const { graph, owners: found } = owners(["A/Gen/X.cs"]);
    expect(found.ownersOf("A/Gen/X.cs")).toEqual(["A"]);
    expect(graph.warnings.map((warning) => warning.reason)).toContainEqual(expect.stringContaining("unresolved MSBuild property"));
  });

  it("gives a linked file (Include outside the project folder) to every includer and to its default owner", () => {
    write("src/A/A.csproj", sdk(group('<Compile Include="..\\Shared\\S.cs" />')));
    write("src/B/B.csproj", sdk(group('<Compile Include="../Shared/S.cs" />')));
    write("src/Shared/Shared.csproj", sdk());
    const { owners: found } = owners(["src/Shared/S.cs"]);
    expect(found.ownersOf("src/Shared/S.cs")).toEqual(["src/A", "src/B", "src/Shared"]);
  });

  it("stops the outer default glob at a nested project", () => {
    write("Outer/Outer.csproj", sdk());
    write("Outer/Inner/Inner.csproj", sdk());
    const { owners: found } = owners(["Outer/Top.cs", "Outer/Inner/I.cs"]);
    expect(found.ownersOf("Outer/Top.cs")).toEqual(["Outer"]);
    expect(found.ownersOf("Outer/Inner/I.cs")).toEqual(["Outer/Inner"]);
  });

  it("does not pass a file to the outer project when the closest project has its defaults off", () => {
    write("Outer/Outer.csproj", sdk());
    write("Outer/Inner/Inner.csproj", sdk("<PropertyGroup><EnableDefaultCompileItems>FALSE</EnableDefaultCompileItems></PropertyGroup>"));
    const { owners: found } = owners(["Outer/Inner/I.cs"]);
    expect(found.ownersOf("Outer/Inner/I.cs")).toEqual([]);
    expect(found.reason("Outer/Inner/I.cs")).toBe("default items off in Outer/Inner/Inner.csproj");
  });

  it("owns a file through Include when the defaults are off", () => {
    write("A/A.csproj", sdk(`<PropertyGroup><EnableDefaultItems>false</EnableDefaultItems></PropertyGroup>${group('<Compile Include="One.cs" />')}`));
    const { owners: found } = owners(["A/One.cs", "A/Two.cs"]);
    expect(found.ownersOf("A/One.cs")).toEqual(["A"]);
    expect(found.ownersOf("A/Two.cs")).toEqual([]);
  });

  it("gives a legacy (non-SDK) project only its literal Includes, matched case-insensitively with backslashes", () => {
    write("L/L.csproj", legacy(group('<Compile Include="Sub\\One.cs" /><Compile Include="Two.CS" />')));
    const { owners: found } = owners(["L/sub/one.cs", "L/two.cs", "L/Three.cs"]);
    expect(found.ownersOf("L/sub/one.cs")).toEqual(["L"]);
    expect(found.ownersOf("L/two.cs")).toEqual(["L"]);
    expect(found.ownersOf("L/Three.cs")).toEqual([]);
    expect(found.reason("L/Three.cs")).toBe("default items off in L/L.csproj");
  });

  it("treats an <Import Sdk> or <Sdk Name> project as SDK-style", () => {
    write("I/I.csproj", `<Project><Import Project="Sdk.props" Sdk="Microsoft.NET.Sdk" /></Project>`);
    write("N/N.csproj", `<Project><Sdk Name="Microsoft.NET.Sdk" /></Project>`);
    const { owners: found } = owners(["I/X.cs", "N/X.cs"]);
    expect(found.ownersOf("I/X.cs")).toEqual(["I"]);
    expect(found.ownersOf("N/X.cs")).toEqual(["N"]);
  });

  it("honours Exclude on an Include and ignores Update", () => {
    write("L/L.csproj", legacy(group('<Compile Include="*.cs" Exclude="Skip*.cs" /><Compile Update="Nope.cs" />')));
    const { owners: found } = owners(["L/A.cs", "L/Skip1.cs", "L/Nope.cs"]);
    expect(found.ownersOf("L/A.cs")).toEqual(["L"]);
    expect(found.ownersOf("L/Skip1.cs")).toEqual([]);
    expect(found.ownersOf("L/Nope.cs")).toEqual(["L"]);
  });

  it("splits ; separated items", () => {
    write("L/L.csproj", legacy(group('<Compile Include="A.cs;B.cs" />')));
    const { owners: found } = owners(["L/A.cs", "L/B.cs", "L/C.cs"]);
    expect(found.ownersOf("L/B.cs")).toEqual(["L"]);
    expect(found.ownersOf("L/C.cs")).toEqual([]);
  });

  it("gives a file below no project a reason and no owner", () => {
    write("A/A.csproj", sdk());
    const { owners: found } = owners(["Loose.cs"]);
    expect(found.ownersOf("Loose.cs")).toEqual([]);
    expect(found.reason("Loose.cs")).toBe("below no .csproj");
  });

  it("owns nothing that is not a .cs file", () => {
    write("A/A.csproj", sdk());
    expect(owners(["A/A.csproj"]).owners.ownersOf("A/A.csproj")).toEqual([]);
  });

  it("gives a file of a shared folder to every project of that folder", () => {
    write("S/One.csproj", sdk());
    write("S/Two.csproj", sdk());
    expect(owners(["S/X.cs"]).owners.ownersOf("S/X.cs")).toEqual(["S"]);
  });

  it("owns a root-project file with folder \"\"", () => {
    write("R.csproj", sdk());
    expect(owners(["X.cs", "bin/Y.cs"]).owners.ownersOf("X.cs")).toEqual([""]);
    expect(owners(["X.cs", "bin/Y.cs"]).owners.ownersOf("bin/Y.cs")).toEqual([]);
  });

  it("memoizes owners and forgets them on clear", () => {
    write("A/A.csproj", sdk());
    const { owners: found } = owners(["A/X.cs"]);
    expect(found.ownersOf("A/X.cs")).toBe(found.ownersOf("A/X.cs"));
    found.clear();
    expect(found.ownersOf("A/X.cs")).toEqual(["A"]);
  });

  it("warns once per project about literal Includes matching no analysed file", () => {
    write("L/L.csproj", legacy(group('<Compile Include="Ghost1.cs" /><Compile Include="Ghost2.cs" /><Compile Include="Real.cs" />')));
    const { owners: found } = owners(["L/Real.cs"]);
    expect(found.warnings).toHaveLength(1);
    expect(found.warnings[0].file).toBe("L/L.csproj");
    expect(found.warnings[0].reason).toContain("2 compile item(s) match no analysed file");
  });
});

describe("compile item refusals", () => {
  const warningsOf = (body: string) => {
    write("A/A.csproj", sdk(group(body)));
    return readDotnetGraph(root).warnings.map((warning) => warning.reason);
  };

  it.each([
    ["absolute (slash)", "/etc/X.cs"],
    ["absolute (backslash)", "\\etc\\X.cs"],
    ["UNC backslashes", "\\\\host\\share\\X.cs"],
    ["UNC slashes", "//host/share/X.cs"],
    ["drive letter, backslash", "C:\\X.cs"],
    ["drive letter, slash", "C:/X.cs"],
    ["escaping the workspace", "../../../X.cs"],
    ["wildcard then ..", "**/../X.cs"],
    ["wildcard then .. deeper", "a/*/../../X.cs"],
  ])("refuses %s", (_name, pattern) => {
    expect(warningsOf(`<Compile Include="${pattern}" />`).join("\n")).toContain("compile item leaves the workspace");
  });

  it("treats a project file holding a NUL byte as binary, so no pattern of it is read", () => {
    expect(warningsOf('<Compile Include="a\u0000b.cs" />').join("\n")).toContain("binary file (NUL byte)");
  });

  it("skips $( @( %( patterns with a warning", () => {
    for (const property of ["$(Dir)/X.cs", "@(Files)", "%(Meta)/X.cs"]) {
      expect(warningsOf(`<Compile Include="${property}" />`).join("\n")).toContain("unresolved MSBuild property");
    }
  });

  it("skips a pattern longer than 1024 characters", () => {
    expect(warningsOf(`<Compile Include="${"a".repeat(1025)}.cs" />`).join("\n")).toContain("longer than 1024");
  });

  it("allows an inside ../ (a linked file)", () => {
    write("src/A/A.csproj", sdk(group('<Compile Include="..\\Shared\\X.cs" />')));
    const graph = readDotnetGraph(root);
    expect(graph.projects[0].compile.items).toEqual([{ op: "include", pattern: "src/Shared/X.cs" }]);
    expect(graph.warnings).toEqual([]);
  });

  it("keeps wildcard patterns workspace-relative", () => {
    write("src/A/A.csproj", sdk(group('<Compile Remove="Gen\\**\\*.cs" /><Compile Include="..\\Shared\\*.cs" />')));
    expect(readDotnetGraph(root).projects[0].compile.items.map((item) => item.pattern)).toEqual(["src/A/Gen/**/*.cs", "src/Shared/*.cs"]);
  });

  it("keeps a root project's patterns relative to the root", () => {
    write("R.csproj", sdk(group('<Compile Remove="obj\\**" />')));
    expect(readDotnetGraph(root).projects[0].compile.items.map((item) => item.pattern)).toEqual(["obj/**"]);
  });
});

describe("filesOutsideProjects", () => {
  it("counts the unowned .cs files and shows at most five", () => {
    write("A/A.csproj", sdk());
    const loose = Array.from({ length: 7 }, (_, index) => `Loose/F${index}.cs`);
    const { owners: found } = owners(["A/X.cs", ...loose, "A/A.csproj"]);
    const result = filesOutsideProjects(found, ["A/X.cs", ...loose, "A/A.csproj"]);
    expect(result.count).toBe(7);
    expect(result.examples).toHaveLength(5);
    expect(result.examples[0]).toEqual({ file: "Loose/F0.cs", reason: "below no .csproj" });
  });

  it("reports count 0 when every file is owned", () => {
    write("A/A.csproj", sdk());
    const { owners: found } = owners(["A/X.cs"]);
    expect(filesOutsideProjects(found, ["A/X.cs"])).toEqual({ count: 0, examples: [] });
  });
});

/** Hostile project files (CWE-400, #898): generated here, each read and matched inside a generous bound. */
describe("compile item limits", () => {
  // Catches a hang (unbounded shapes took minutes), not a speed: slowest CI runner and --coverage (about 7x slower) fit.
  const BOUND_MS = 10_000;
  const reasons = () => readDotnetGraph(root).warnings.map((warning) => warning.reason);
  const timed = <T,>(work: () => T): { value: T; ms: number } => {
    const start = Date.now();
    const value = work();
    return { value, ms: Date.now() - start };
  };

  it("drops consecutive identical items silently", () => {
    write("A/A.csproj", sdk(group('<Compile Include="**/*.cs" />'.repeat(40_000))));
    const graph = readDotnetGraph(root);
    expect(graph.projects[0].compile.items).toEqual([{ op: "include", pattern: "A/**/*.cs" }]);
    expect(graph.warnings).toEqual([]);
  });

  it("40 000 distinct wildcard items: the first 200 are kept, one warning counts the rest, matching stays fast", () => {
    write("A/A.csproj", sdk(group(Array.from({ length: 40_000 }, (_, i) => `<Compile Include="d${i % 100}/**/f${i}*.cs" />`).join(""))));
    const files = Array.from({ length: 5000 }, (_, i) => `A/d${i % 100}/s${i % 7}/f${i}.cs`);
    const { value, ms } = timed(() => {
      const found = owners(files);
      for (const file of files) found.owners.ownersOf(file);
      return found.graph;
    });
    expect(value.projects[0].compile.items).toHaveLength(200);
    expect(reasons().filter((reason) => reason.includes("39800 compile item(s) not read"))).toHaveLength(1);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("20 000 distinct literal items per project: the surplus is warned about once", () => {
    write("A/A.csproj", sdk(group(Array.from({ length: 25_000 }, (_, i) => `<Compile Include="f${i}.cs" />`).join(""))));
    const { value, ms } = timed(() => readDotnetGraph(root));
    expect(value.projects[0].compile.items).toHaveLength(20_000);
    expect(value.warnings.map((warning) => warning.reason).filter((reason) => reason.includes("5000 compile item(s) not read"))).toHaveLength(1);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("the total cap spans projects", () => {
    for (let at = 0; at < 6; at += 1) write(`P${at}/P${at}.csproj`, sdk(group(Array.from({ length: 20_000 }, (_, i) => `<Compile Include="f${i}.cs" />`).join(""))));
    const graph = readDotnetGraph(root);
    expect(graph.projects.reduce((sum, project) => sum + project.compile.items.length, 0)).toBe(100_000);
    expect(graph.warnings.filter((warning) => warning.reason.includes("compile item(s) not read")).map((warning) => warning.file)).toEqual(["P5/P5.csproj"]);
  });

  it("3000 Include parts x 3000 Exclude parts: 1000 parts of each are read, 2 items fit the 2000 Exclude budget, warnings, one shared Exclude array", () => {
    const list = (prefix: string) => Array.from({ length: 3000 }, (_, i) => `${prefix}${i}/**`).join(";");
    write("A/A.csproj", sdk(group(`<Compile Include="${list("y")}" Exclude="${list("x")}" />`)));
    const { value, ms } = timed(() => {
      const found = owners(["A/a.cs", "A/y1/b.cs"]);
      found.owners.ownersOf("A/y1/b.cs");
      return found.graph;
    });
    const items = value.projects[0].compile.items;
    expect(items).toHaveLength(2);
    expect(items[0].exclude).toHaveLength(1000);
    expect(items[1].exclude).toBe(items[0].exclude);
    expect(reasons().filter((reason) => reason.includes("2000 Include pattern(s)") || reason.includes("2000 Exclude pattern(s)"))).toHaveLength(2);
    expect(reasons().filter((reason) => reason.includes("998 compile item(s) not read"))).toHaveLength(1);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("many projects x many tags x 1000 Exclude parts: tags past 2000 parts per project and 20000 in all are dropped with one warning each", () => {
    const excl = Array.from({ length: 1000 }, (_, i) => `x${i}/**`).join(";");
    const tags = Array.from({ length: 40 }, (_, i) => `<Compile Include="d${i}/*.cs" Exclude="${excl}" />`).join("");
    for (let at = 0; at < 30; at += 1) write(`P${at}/P${at}.csproj`, sdk(group(tags)));
    const { value, ms } = timed(() => readDotnetGraph(root));
    const kept = value.projects.map((project) => project.compile.items.length);
    expect(Math.max(...kept)).toBe(2);
    // 20 tags in 10 projects pass the read limits; the 4000 Exclude parts kept items may carry in all keep 4 (2 projects), the other 8 projects warn.
    expect(kept.reduce((sum, count) => sum + count, 0)).toBe(4);
    expect(value.warnings.filter((warning) => warning.reason.includes("4000 in all); files"))).toHaveLength(8);
    const dropped = value.warnings.filter((warning) => warning.reason.includes("Exclude patterns pass the limit (2000 Exclude patterns per project, 20000 in all)"));
    expect(dropped).toHaveLength(30);
    expect(dropped[0].reason).toBe("38 compile item tag(s) not read: their Exclude patterns pass the limit (2000 Exclude patterns per project, 20000 in all); files they name may read as owned by no other project. Use fewer Exclude patterns.");
    expect(ms).toBeLessThan(BOUND_MS * 2);
  });

  it("10 projects x 200 wildcard items x 1000 Excludes with files inside the folders: matching stays linear", () => {
    const excl = Array.from({ length: 1000 }, (_, i) => `x${i}/**`).join(";");
    const files: string[] = [];
    for (let at = 0; at < 10; at += 1) {
      write(`P${at}/P${at}.csproj`, sdk(group(Array.from({ length: 200 }, (_, i) => `<Compile Include="**/f${i}*.cs" Exclude="${excl}" />`).join(""))));
      for (let i = 0; i < 500; i += 1) files.push(`P${at}/d${i % 20}/f${i % 200}x${i}.cs`);
    }
    const { value, ms } = timed(() => {
      const found = owners(files);
      for (const file of files) found.owners.ownersOf(file);
      return found.graph;
    });
    expect(value.projects.reduce((sum, project) => sum + project.compile.items.reduce((n, item) => n + (item.exclude?.length ?? 0), 0), 0)).toBeLessThanOrEqual(4000);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("nested projects with **/*.cs at each level: the shared Exclude budget bounds the work", () => {
    const excl = Array.from({ length: 1000 }, (_, i) => `x${i}/**`).join(";");
    const files: string[] = [];
    let dir = "";
    for (let level = 0; level < 12; level += 1) {
      dir = `${dir}n${level}/`;
      write(`${dir}N${level}.csproj`, sdk(group(`<Compile Include="**/*.cs" Exclude="${excl}" /><Compile Include="**/*.cs" Exclude="${excl}x" />`)));
      for (let i = 0; i < 300; i += 1) files.push(`${dir}f${i}.cs`);
    }
    const { value, ms } = timed(() => {
      const found = owners(files);
      for (const file of files) found.owners.ownersOf(file);
      return found.graph;
    });
    expect(value.projects.flatMap((project) => project.compile.items.map((item) => item.exclude?.length ?? 0)).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4000);
    expect(ms).toBeLessThan(BOUND_MS * 2);
  });

  it("at most 10 warnings per project for its compile items, then one counts the rest", () => {
    write("A/A.csproj", sdk(group(Array.from({ length: 50 }, (_, i) => `<Compile Include="/abs${i}/X.cs" />`).join(""))));
    const mine = reasons();
    expect(mine.filter((reason) => reason.includes("leaves the workspace"))).toHaveLength(10);
    expect(mine).toContain("40 more compile item warnings not shown (limit 10).");
  });

  it.each(["/**/*.cs", "\\**\\*.cs", "/etc/*.cs", "//srv/**"])("refuses a rooted wildcard pattern %s before it is split", (pattern) => {
    write("A/A.csproj", sdk(group(`<Compile Include="${pattern}" />`)));
    const graph = readDotnetGraph(root);
    expect(graph.projects[0].compile.items).toEqual([]);
    expect(reasons().join("\n")).toContain("compile item leaves the workspace");
  });

  describe("wildcard cost (CWE-400, round 4)", () => {
    // Generous for the slowest runner and for --coverage (about 7x slower); before the fix these shapes took minutes.
    const HOSTILE_MS = 20_000;
    const patternsOf = () => readDotnetGraph(root).projects.flatMap((project) => project.compile.items.map((item) => item.pattern));

    it("collapses `*` runs and `**` runs: 2000 star-run items read as one", () => {
      write("A/A.csproj", sdk(group(Array.from({ length: 2000 }, (_, i) => `<Compile Include="**/${"*".repeat(i + 1)}.cs" />`).join(""))));
      expect(patternsOf()).toEqual(["A/**/*.cs"]);
      write("B/B.csproj", sdk(group(`<Compile Include="${"**/".repeat(300)}f.cs" /><Compile Include="x/**/**/y/*****.cs" />`)));
      expect(patternsOf()).toEqual(["A/**/*.cs", "B/**/f.cs", "B/x/**/y/*.cs"]);
    });

    it("keeps what a collapsed glob means", () => {
      write("A/A.csproj", sdk(group('<Compile Include="**/**/a***b.cs" />')));
      const { owners: found } = owners(["A/x/y/aXXb.cs", "A/x/y/ab.cs", "A/x/y/ac.cs"]);
      expect(found.ownersOf("A/x/y/aXXb.cs")).toEqual(["A"]);
      expect(found.ownersOf("A/x/y/ab.cs")).toEqual(["A"]);
    });

    it("refuses a pattern with more than 32 segments after its wildcard, in an Include and in an Exclude", () => {
      const deep = `**/${"a/".repeat(40)}b.cs`;
      write("A/A.csproj", sdk(group(`<Compile Include="${deep}" /><Compile Include="**/*.cs" Exclude="${deep}" />`)));
      expect(reasons().filter((reason) => reason.includes("has more than 32 segments after its wildcard"))).toHaveLength(2);
      expect(patternsOf()).toEqual(["A/**/*.cs"]);
    });

    it("refuses a wildcard segment longer than 64 characters", () => {
      write("A/A.csproj", sdk(group(`<Compile Include="**/${"*a".repeat(40)}.cs" />`)));
      expect(reasons().join("\n")).toContain("has a wildcard segment longer than 64 characters");
      expect(patternsOf()).toEqual([]);
    });

    it("a file nested deeper than 128 segments matches no wildcard item, one warning, the default owner stays", () => {
      write("A/A.csproj", sdk(group('<Compile Remove="**/*.cs" />')));
      const deep = `A/${"d/".repeat(130)}x.cs`;
      const shallow = "A/s/y.cs";
      const found = owners([deep, shallow]);
      expect(found.owners.ownersOf(deep)).toEqual(["A"]);
      expect(found.owners.ownersOf(shallow)).toEqual([]);
      expect(found.owners.warnings.map((warning) => warning.reason)).toEqual(["1 file(s) nested deeper than 128 segments match no wildcard compile item."]);
    });

    it("star-run items x 3000 files inside the folders stay fast and warn nothing", () => {
      for (let p = 0; p < 10; p += 1) write(`P${p}/P${p}.csproj`, sdk(group(Array.from({ length: 200 }, (_, i) => `<Compile Include="**/${"*".repeat(i + 1)}.cs" />`).join(""))));
      const files = Array.from({ length: 3000 }, (_, i) => `P${i % 10}/a/b/s${i % 7}/f${i}.cs`);
      const { value, ms } = timed(() => {
        const found = owners(files);
        for (const file of files) found.owners.ownersOf(file);
        return found;
      });
      expect(value.owners.warnings).toEqual([]);
      expect(ms).toBeLessThan(HOSTILE_MS);
    });

    it("deep path items x deep file paths (450 segments) are refused or skipped, fast", () => {
      for (let p = 0; p < 10; p += 1) write(`P${p}/P${p}.csproj`, sdk(group(Array.from({ length: 200 }, (_, i) => `<Compile Include="**/${"a/".repeat(450 - (i % 3))}b${i}.cs" />`).join(""))));
      const files = Array.from({ length: 2000 }, (_, i) => `P0/${"a/".repeat(450)}f${i}.cs`);
      const { value, ms } = timed(() => {
        const found = owners(files);
        for (const file of files) found.owners.ownersOf(file);
        return found;
      });
      expect(value.graph.projects.every((project) => project.compile.items.length === 0)).toBe(true);
      expect(value.graph.warnings.some((warning) => warning.reason.includes("has more than 32 segments after its wildcard"))).toBe(true);
      expect(ms).toBeLessThan(HOSTILE_MS);
    });

    /** 10 projects x 200 distinct items reaching out of their folder (`..\\**`): empty literal prefix, so every file meets all 2000. */
    const writeHostile = () => {
      for (let p = 0; p < 10; p += 1) write(`P${p}/P${p}.csproj`, sdk(group(Array.from({ length: 200 }, (_, i) => `<Compile Remove="..\\**\\*?f${p}x${i}*.cs" />`).join(""))));
    };
    const hostileFiles = (count: number) => Array.from({ length: count }, (_, i) => `P${i % 10}/d0/d1/d2/d3/d4/d5/s${i % 7}/file${i}.cs`);

    it("2000 distinct wildcard items x many files: each file is decided without them past the step cap, one warning, owners still answer", () => {
      writeHostile();
      const files = hostileFiles(6000);
      const { value, ms } = timed(() => {
        const found = owners(files);
        for (const file of files) found.owners.ownersOf(file);
        return found;
      });
      const limit = value.owners.warnings.filter((warning) => warning.reason.includes("decided without their wildcard compile items"));
      expect(limit).toHaveLength(1);
      expect(limit[0].reason).toMatch(/^6000 file\(s\) were decided without their wildcard compile items: matching them passes the per-file work limit \(first project: P\d\/P\d\.csproj\)/);
      expect(limit[0].file).toMatch(/^P\d\/P\d\.csproj$/);
      expect(value.owners.ownersOf(files[0])).toEqual(["P0"]);
      expect(ms).toBeLessThan(HOSTILE_MS);
    });

    it("the parser path (csharpProjectScope) is bounded and names the same owners as the units path, also when the cap trips", () => {
      writeHostile();
      const files = hostileFiles(3000);
      const units = owners(files).owners;
      const scope = new CSharpProjects(root);
      const { ms } = timed(() => {
        for (const file of files) scope.ownersOf(normalizePath(path.join(root, file)));
      });
      expect(ms).toBeLessThan(HOSTILE_MS);
      for (const file of files) expect(scope.ownersOf(normalizePath(path.join(root, file)))).toEqual(units.ownersOf(file));
      expect(units.warnings.some((warning) => warning.reason.includes("decided without"))).toBe(true);
    });

    it("a file decided under the cap does not depend on which files were asked before", () => {
      writeHostile();
      const files = hostileFiles(50);
      const forward = owners(files).owners;
      const backward = owners(files).owners;
      const reversed = [...files].reverse().map((file) => backward.ownersOf(file)).reverse();
      expect(files.map((file) => forward.ownersOf(file))).toEqual(reversed);
    });

    it("a project with no match-anywhere item only meets the items under its own folders: 60 x 3 realistic globs at 20k files lose none", () => {
      for (let p = 0; p < 60; p += 1) write(`P${p}/P${p}.csproj`, sdk(group('<Compile Include="Shared/**/*.cs" /><Compile Include="..\\Common\\**\\*.cs" /><Compile Remove="Generated/*.cs" />')));
      const files = Array.from({ length: 20_000 }, (_, i) => (i % 100 === 0 ? `Common/c${i}.cs` : i % 10 === 0 ? `P${i % 60}/Generated/g${i}.cs` : `P${i % 60}/Shared/s${i % 5}/f${i}.cs`));
      const { value, ms } = timed(() => {
        const found = owners(files);
        for (const file of files) found.owners.ownersOf(file);
        return found;
      });
      expect(value.owners.warnings).toEqual([]);
      expect(value.owners.ownersOf("Common/c0.cs")).toHaveLength(60);
      expect(value.owners.ownersOf("P7/Generated/g10.cs")).toEqual([]);
      expect(value.owners.ownersOf("P11/Shared/s1/f11.cs")).toEqual(["P11"]);
      expect(ms).toBeLessThan(HOSTILE_MS);
    });

    it("ancestors of a 126-segment path are found without slicing: the closest project and a deep wildcard prefix both answer", () => {
      const deepDir = Array.from({ length: 124 }, (_, i) => `d${i}`).join("/");
      write("A/A.csproj", sdk(group('<Compile Remove="d0/**/*.g.cs" />')));
      write(`A/${deepDir}/B.csproj`, sdk(group('<Compile Remove="**/*.g.cs" />')));
      const files = [`A/${deepDir}/x.cs`, `A/${deepDir}/y.g.cs`, "A/d0/z.g.cs", "A/d0/z.cs"];
      const { owners: found } = owners(files);
      expect(found.ownersOf(files[0])).toEqual([`A/${deepDir}`]);
      expect(found.ownersOf(files[1])).toEqual([]);
      expect(found.ownersOf(files[2])).toEqual([]);
      expect(found.ownersOf(files[3])).toEqual(["A"]);
    });

    it("long names x long patterns (62-character segments against 240-character names) stay bounded", () => {
      for (let p = 0; p < 10; p += 1) write(`P${p}/P${p}.csproj`, sdk(group(Array.from({ length: 200 }, (_, i) => `<Compile Remove="**/${"*a".repeat(30)}b${"?".repeat(i % 3)}${i}.cs" />`).join(""))));
      const files = Array.from({ length: 4000 }, (_, i) => `P0/d/${"a".repeat(240)}${i}.cs`);
      const { ms } = timed(() => {
        const found = owners(files);
        for (const file of files) found.owners.ownersOf(file);
      });
      expect(ms).toBeLessThan(HOSTILE_MS);
    });

    it("a normal setup keeps every wildcard item: no budget warning", () => {
      write("A/A.csproj", sdk(group('<Compile Remove="**/Gen/**" /><Compile Include="../Shared/**/*.cs" /><Compile Remove="**/*.g.cs" />')));
      const files = Array.from({ length: 2000 }, (_, i) => `A/s${i % 9}/f${i}.cs`);
      expect(owners(files).owners.warnings).toEqual([]);
    });
  });
});

describe("projectFilesOf (#958)", () => {
  it("names the .csproj files, not the folders: two projects in one folder, Remove, nested, shared project", () => {
    write("src/Pair/A.csproj", sdk());
    write("src/Pair/B.csproj", sdk(group('<Compile Remove="Only.cs" />')));
    write("src/Pair/Both.cs");
    write("src/Pair/Only.cs");
    write("src/Pair/Inner/Inner.csproj", sdk());
    write("src/Pair/Inner/Deep.cs");
    write("src/Common/Common.projitems", '<Project><ItemGroup><Compile Include="$(MSBuildThisFileDirectory)Guard.cs" /></ItemGroup></Project>');
    write("src/Common/Common.shproj", '<Project><Import Project="Common.projitems" Label="Shared" /></Project>');
    write("src/Pair/Inner/Uses.csproj", sdk('<Import Project="..\\..\\Common\\Common.projitems" Label="Shared" />'));
    write("src/Common/Guard.cs");
    write("Shop.sln", 'Microsoft Visual Studio Solution File, Format Version 12.00\nProject("{D954291E-2A0B-460D-934E-DC6B0785DB48}") = "Common", "src\\Common\\Common.shproj", "{00000000-0000-0000-0000-000000000001}"\nEndProject\nGlobal\nEndGlobal\n');
    const { owners: found } = owners([]);
    expect(found.projectFilesOf("src/Pair/Both.cs")).toEqual(["src/Pair/A.csproj", "src/Pair/B.csproj"]);
    expect(found.ownersOf("src/Pair/Both.cs")).toEqual(["src/Pair"]);
    expect(found.projectFilesOf("src/Pair/Only.cs")).toEqual(["src/Pair/A.csproj"]);
    expect(found.projectFilesOf("src/Pair/Inner/Deep.cs")).toEqual(["src/Pair/Inner/Inner.csproj", "src/Pair/Inner/Uses.csproj"]);
    expect(found.projectFilesOf("src/Common/Guard.cs")).toEqual(["src/Pair/Inner/Uses.csproj"]);
    expect(found.projectFilesOf("elsewhere/X.cs")).toEqual([]);
    expect(found.projectFilesOf("src/Pair/A.csproj")).toEqual([]);
  });
});
