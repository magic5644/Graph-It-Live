import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_COMPILE_LINKS_TOTAL } from "@/analyzer/architecture/dotnetProjects";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { CSharpProjects, skippedCompiledNote } from "@/analyzer/languages/csharpProjectScope";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "./csharpHarness";

/** Walks of the project model: an event on a file the model cannot gain must cost none (#958 D8). */
const rebuilds = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/analyzer/architecture/dotnetProjects", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/analyzer/architecture/dotnetProjects")>();
  return {
    ...actual,
    rebuildDotnetGraph: (root: string) => {
      rebuilds.count += 1;
      return actual.rebuildDotnetGraph(root);
    },
  };
});

/** Every file read through fs.readFileSync (the project model's one reader). */
const fileReads = vi.hoisted(() => ({ files: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    fileReads.files.push(String(file));
    return (real.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, default: { ...real, readFileSync }, readFileSync };
});

const FIXTURE = path.resolve(__dirname, "../dotnet-links");

/** #958: the C# parser reads the links of a project-family file from the held project model. */
describe("C# project links", { timeout: 60_000 }, () => {
  let root: string;
  let parser: CSharpParser;
  const abs = (relative: string) => normalizePath(path.join(root, relative));
  const rel = (files: readonly string[]) => files.map((file) => normalizePath(path.relative(root, file))).sort();

  beforeEach(() => {
    root = tempFolder();
    fs.cpSync(FIXTURE, root, { recursive: true });
    parser = new CSharpParser(root, process.cwd());
    rebuilds.count = 0;
  });

  afterEach(() => {
    parser.releaseKeptTrees();
    removeCopies();
  });

  describe("parseImports project-family", () => {
    it("gives one dependency per link: project or contains, line 1, workspace-relative module", async () => {
      const deps = await parser.parseImports(abs("src/App/App.csproj"));
      expect(deps.map((dep) => `${dep.type} ${dep.line} ${dep.module}`).sort()).toEqual([
        "contains 1 src/App/Checkout.cs",
        "contains 1 src/Common/Guard.cs",
        "project 1 src/App/app.targets",
        "project 1 src/App/missing.props",
        "project 1 src/Core/Core.csproj",
        "project 1 src/Directory.Build.props",
        "project 1 src/Ghost/Ghost.csproj",
      ].filter((line) => !line.includes("missing.props")));
      expect((await parser.parseImports(abs("Shop.sln"))).map((dep) => `${dep.type} ${dep.module}`)).toEqual([
        "contains src/App/App.csproj",
        "contains src/Broken/Broken.csproj",
        "contains src/Common/Common.shproj",
        "contains src/Core/Core.csproj",
        "contains tests/Missing/Missing.csproj",
      ]);
    });

    it("never parses a project-family file as C#: no symbols, no ambiguity", async () => {
      expect(await parser.symbolUses(abs("src/App/App.csproj"))).toEqual([]);
      expect(await parser.ambiguityOf(abs("src/App/App.csproj"), "src/Core/Core.csproj")).toBeNull();
    });

    it("resolves a link to a known project file or a compiled .cs only; a type name still resolves from a .cs", async () => {
      await parser.parseImports(abs("src/App/App.csproj"));
      const from = abs("src/App/App.csproj");
      expect(await parser.resolvePaths(from, "src/Core/Core.csproj")).toEqual([abs("src/Core/Core.csproj")]);
      expect(await parser.resolvePaths(from, "src/Core/Order.cs")).toEqual([abs("src/Core/Order.cs")]);
      // Indexed but compiled by no project (`Compile Remove`), absent, or outside: nothing.
      expect(await parser.resolvePaths(from, "src/Core/Old.cs")).toEqual([]);
      expect(await parser.resolvePaths(from, "src/Ghost/Ghost.csproj")).toEqual([]);
      expect(await parser.resolvePaths(from, "../outside.csproj")).toEqual([]);
      expect(await parser.resolvePaths(abs("src/App/Checkout.cs"), "Shop.Core.Order")).toEqual([abs("src/Core/Order.cs")]);
    });

    it("opens nothing outside the root for a symbolic-link import", async () => {
      const outside = tempFolder("graph-it-outside-");
      fs.writeFileSync(path.join(outside, "x.props"), "<Project>\n</Project>\n");
      fs.symlinkSync(path.join(outside, "x.props"), path.join(root, "src/Core/x.props"));
      writeFiles(root, { "src/Core/Core.csproj": '<Project Sdk="Microsoft.NET.Sdk">\n  <Import Project="x.props" />\n</Project>\n' });
      fileReads.files.length = 0;
      const deps = await parser.parseImports(abs("src/Core/Core.csproj"));
      expect(deps.some((dep) => dep.module.endsWith("x.props"))).toBe(false);
      expect(fileReads.files.length).toBeGreaterThan(0);
      expect(fileReads.files.some((file) => file.includes(outside) || file.endsWith("x.props"))).toBe(false);
    });
  });

  describe("localTargetOf", () => {
    it("returns the intended path of a missing link, null for a found one and for a .cs source", async () => {
      await parser.parseImports(abs("src/App/App.csproj"));
      expect(await parser.localTargetOf(abs("src/App/App.csproj"), "src/Ghost/Ghost.csproj")).toBe(abs("src/Ghost/Ghost.csproj"));
      expect(await parser.localTargetOf(abs("src/App/App.csproj"), "src/Core/Core.csproj")).toBeNull();
      expect(await parser.localTargetOf(abs("src/App/Checkout.cs"), "Shop.Missing")).toBeNull();
      expect(await parser.localTargetOf()).toBeNull();
    });
  });

  describe("projectNotes", () => {
    it("gives the file's problems and info; none for a .cs", async () => {
      const notes = await parser.projectNotes(abs("src/App/App.csproj"));
      expect(notes.problems.some((line) => line.includes("Ghost.csproj not found"))).toBe(true);
      expect(notes.info).toContain("implicit: src/Directory.Build.props");
      expect(await parser.projectNotes(abs("src/App/Checkout.cs"))).toEqual({ problems: [], info: [] });
    });
  });

  describe("affectedBy", () => {
    const edit = (relative: string, content: string) => writeFiles(root, { [relative]: content });

    beforeEach(async () => {
      // The held model, as after a first index.
      await parser.parseImports(abs("src/App/App.csproj"));
      // As after a full build: every edge bound against this model.
      parser.bindingsCurrent();
      rebuilds.count = 0;
    });

    it("csproj edit: the project itself (its links changed)", async () => {
      edit("src/App/App.csproj", '<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n    <ProjectReference Include="..\\Core\\Core.csproj" />\n  </ItemGroup>\n</Project>\n');
      expect(rel(await parser.affectedBy(abs("src/App/App.csproj"), "change"))).toContain("src/App/App.csproj");
    });

    it("sln edit: the solution", async () => {
      edit("Shop.sln", fs.readFileSync(path.join(FIXTURE, "Shop.sln"), "utf8").replace(/Project\([^\n]*Broken[^\n]*\r?\nEndProject\r?\n/, ""));
      expect(rel(await parser.affectedBy(abs("Shop.sln"), "change"))).toEqual(["Shop.sln"]);
    });

    it("props edit dropping a shared import: the props file and every project that compiled the shared files", async () => {
      edit("src/Directory.Build.props", "<Project>\n</Project>\n");
      const affected = rel(await parser.affectedBy(abs("src/Directory.Build.props"), "change"));
      expect(affected).toEqual(expect.arrayContaining(["src/App/App.csproj", "src/Core/Core.csproj", "src/Directory.Build.props"]));
    });

    it("projitems edit: the projects compiling its files", async () => {
      edit("src/Common/Common.projitems", "<Project>\n  <ItemGroup>\n  </ItemGroup>\n</Project>\n");
      expect(rel(await parser.affectedBy(abs("src/Common/Common.projitems"), "change"))).toEqual(expect.arrayContaining(["src/App/App.csproj", "src/Core/Core.csproj"]));
    });

    it.each([["create"], ["delete"], [undefined]] as const)(".cs %s: its projects; a change adds none", async (event) => {
      if (event === "delete") fs.rmSync(path.join(root, "src/Core/Order.cs"));
      else edit("src/Core/Order.cs", "namespace Shop.Core { public class Order { int x; } }\n");
      expect(rel(await parser.affectedBy(abs("src/Core/Order.cs"), event))).toContain("src/Core/Core.csproj");
      expect(rel(await parser.affectedBy(abs("src/Core/Order.cs"), "change"))).not.toContain("src/Core/Core.csproj");
    });

    it("20 obj/x.nuget.g.props events walk nothing and give nothing", async () => {
      for (let index = 0; index < 20; index++) {
        edit("src/App/obj/App.nuget.g.props", `<Project>${" ".repeat(index)}</Project>\n`);
        expect(await parser.affectedBy(abs("src/App/obj/App.nuget.g.props"), index === 0 ? "create" : "change")).toEqual([]);
      }
      expect(rebuilds.count).toBe(0);
    });

    it("an unknown file walks only when it is created and a missing link names it", async () => {
      expect(await parser.affectedBy(abs("src/App/later.props"), "create")).toEqual([]);
      expect(rebuilds.count).toBe(0);
      edit("src/App/App.csproj", '<Project Sdk="Microsoft.NET.Sdk">\n  <Import Project="later.props" />\n</Project>\n');
      await parser.affectedBy(abs("src/App/App.csproj"), "change");
      edit("src/App/later.props", "<Project>\n</Project>\n");
      const affected = rel(await parser.affectedBy(abs("src/App/later.props"), "create"));
      expect(rebuilds.count).toBe(1);
      // The link lost its `missing` flag: the importer is re-read.
      expect(affected).toContain("src/App/App.csproj");
    });

    it("a created walk name walks", async () => {
      edit("src/Ghost/Ghost.csproj", '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n');
      expect(rel(await parser.affectedBy(abs("src/Ghost/Ghost.csproj"), "create"))).toContain("src/App/App.csproj");
      expect(rebuilds.count).toBe(1);
    });
  });
});

describe("CSharpProjects.compileTable (#958)", () => {
  afterEach(() => removeCopies());

  /** A root with project folders `p0..`: owners come from paths, so the .cs files need not exist. */
  function projects(count: number): string {
    const root = tempFolder();
    for (let index = 0; index < count; index++) writeFiles(root, { [`p${index}/P${index}.csproj`]: '<Project Sdk="Microsoft.NET.Sdk"></Project>\n' });
    return root;
  }

  it("is built once per membership revision, never per declaration change", () => {
    const root = projects(1);
    const files = Array.from({ length: 10 }, (_, index) => normalizePath(path.join(root, `p0/F${index}.cs`)));
    const index = { indexedFiles: vi.fn(() => files), membershipRevision: 1 };
    const scope = new CSharpProjects(root);
    // 1000 content edits move `revision`, not `membershipRevision`.
    for (let edit = 0; edit < 1000; edit++) expect(scope.compileTable(index).get("p0/P0.csproj")).toHaveLength(10);
    expect(index.indexedFiles).toHaveBeenCalledTimes(1);
    index.membershipRevision = 2;
    scope.compileTable(index);
    expect(index.indexedFiles).toHaveBeenCalledTimes(2);
  });

  it("stops recording at the run cap and notes every project left out", { timeout: 60_000 }, () => {
    const root = projects(3);
    const big = Array.from({ length: MAX_COMPILE_LINKS_TOTAL }, (_, index) => normalizePath(path.join(root, `p0/F${index}.cs`)));
    const files = [...big, normalizePath(path.join(root, "p1/A.cs")), normalizePath(path.join(root, "p2/B.cs"))];
    const index = { indexedFiles: () => files, membershipRevision: 1 };
    const scope = new CSharpProjects(root);
    const table = scope.compileTable(index);
    expect(table.get("p0/P0.csproj")).toHaveLength(MAX_COMPILE_LINKS_TOTAL);
    expect(table.has("p1/P1.csproj")).toBe(false);
    for (const project of ["p1/P1.csproj", "p2/P2.csproj"]) {
      expect(scope.linksFor(normalizePath(path.join(root, project)), index).notes.problems).toContain(`compiled files not listed (run limit ${MAX_COMPILE_LINKS_TOTAL})`);
    }
  });

  it("turns compile items matching no analysed file into project notes", () => {
    const root = tempFolder();
    writeFiles(root, { "p/P.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Gone.cs" /></ItemGroup></Project>\n' });
    const scope = new CSharpProjects(root);
    const notes = scope.linksFor(normalizePath(path.join(root, "p/P.csproj")), { indexedFiles: () => [], membershipRevision: 0 }).notes;
    expect(notes.problems.some((line) => line.includes("match no analysed file"))).toBe(true);
  });

  it("notes the skipped .cs files a project compiles, with their reasons, and none it does not own (#960)", () => {
    const root = projects(2);
    const at = (name: string) => normalizePath(path.join(root, name));
    const skipped = new Map([[at("p0/Big.cs"), "too large"], [at("p0/Slow.cs"), "timed out"], [at("p1/Bad.cs"), "parse error"], [at("Loose.cs"), "too large"], [at("p0/notes.txt"), "unreadable"]]);
    const index = { indexedFiles: () => [at("p0/Small.cs")], membershipRevision: 1, skippedSources: () => skipped };
    const scope = new CSharpProjects(root);
    const p0 = scope.linksFor(at("p0/P0.csproj"), index);
    expect(p0.links.map((link) => link.to)).toEqual(["p0/Small.cs"]);
    expect(p0.notes.problems).toEqual(["2 compiled files not listed: p0/Big.cs (too large), p0/Slow.cs (timed out)"]);
    expect(scope.linksFor(at("p1/P1.csproj"), index).notes.problems).toEqual(["1 compiled file not listed: p1/Bad.cs (parse error)"]);
  });

  it("names at most five skipped files per project and counts the rest", () => {
    const root = projects(1);
    const skipped = new Map(Array.from({ length: 8 }, (_, item) => [normalizePath(path.join(root, `p0/F${item}.cs`)), "too large"] as const));
    const index = { indexedFiles: () => [], membershipRevision: 1, skippedSources: () => skipped };
    const [note] = new CSharpProjects(root).linksFor(normalizePath(path.join(root, "p0/P0.csproj")), index).notes.problems;
    expect(note).toBe("8 compiled files not listed: p0/F0.cs (too large), p0/F1.cs (too large), p0/F2.cs (too large), p0/F3.cs (too large), p0/F4.cs (too large), and 3 more");
    expect(skippedCompiledNote(["a.cs (too large)"])).toBe("1 compiled file not listed: a.cs (too large)");
  });

  it("gives nothing for a file outside the root", () => {
    const scope = new CSharpProjects(projects(1));
    expect(scope.linksFor("/elsewhere/X.csproj", { indexedFiles: () => [], membershipRevision: 0 })).toEqual({ links: [], notes: { problems: [], info: [] } });
    expect(scope.projectFilesOf("/elsewhere/X.cs")).toEqual([]);
  });
});
