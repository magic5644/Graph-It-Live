import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFileOwners } from "@/analyzer/architecture/dotnetFileOwners";
import { dotnetReferenceFindings } from "@/analyzer/architecture/dotnetReferences";
import { getDotnetGraph } from "@/analyzer/architecture/dotnetProjects";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { LanguageService } from "@/analyzer/LanguageService";
import { Spider } from "@/analyzer/Spider";
import { normalizePath } from "@/shared/path";
import { coldEdges, csFiles as csFilesOf, forwardEdges, removeCopies, tempFolder, writeFiles } from "./csharpHarness";

/** #898: a name binds among the projects of the file (owners + ProjectReference closure) first; the whole workspace second. */
const project = (references: string[] = []) =>
  `<Project Sdk="Microsoft.NET.Sdk">${references.length ? `<ItemGroup>${references.map((ref) => `<ProjectReference Include="${ref}" />`).join("")}</ItemGroup>` : ""}</Project>\n`;
const some = "namespace N;\npublic class Some { }\n";
const use = "using N;\nnamespace App;\npublic class Use { Some s; }\n";

const LAYOUT: Record<string, string> = {
  "app/App.csproj": project(["../lib/Lib.csproj"]),
  "app/Use.cs": use,
  "lib/Lib.csproj": project(),
  "lib/Some.cs": some,
  "other/Other.csproj": project(),
  "other/Some.cs": some,
  "loner/Loner.csproj": project(),
  "loner/Loner.cs": "using N;\nnamespace Loner;\npublic class Loner { Lib2 x; }\n",
  "lib/Lib2.cs": "namespace N;\npublic class Lib2 { }\n",
};

const relatives = (root: string, files: readonly string[]) => files.map((file) => normalizePath(path.relative(root, file))).sort();
const EVERY_CS = ["app/Use.cs", "lib/Lib2.cs", "lib/Some.cs", "loner/Loner.cs", "other/Some.cs"];

describe("C# project scope (#898)", { timeout: 60_000 }, () => {
  const spiders: Spider[] = [];
  afterEach(async () => {
    await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
    removeCopies();
  });

  async function indexed(files: Record<string, string>): Promise<{ root: string; spider: Spider }> {
    const root = tempFolder();
    writeFiles(root, files);
    const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    spiders.push(spider);
    await spider.buildFullIndex();
    return { root, spider };
  }

  const edgesOf = async (spider: Spider, root: string, file: string) => (await forwardEdges(spider, root)).filter((edge) => edge.startsWith(`${file} -> `));

  it("binds a namesake to the one in the file's projects, never ambiguous", async () => {
    const { root, spider } = await indexed(LAYOUT);
    expect(await edgesOf(spider, root, "app/Use.cs")).toEqual(["app/Use.cs -> lib/Some.cs [N.Some]"]);
    expect((await spider.getUnresolvedImports())?.filter((item) => item.ambiguous)).toEqual([]);
  });

  it("pass 2: a name only another project declares still gets its edge", async () => {
    const { root, spider } = await indexed(LAYOUT);
    expect(await edgesOf(spider, root, "loner/Loner.cs")).toEqual(["loner/Loner.cs -> lib/Lib2.cs [N.Lib2]"]);
  });

  it("an ambiguous pass 1 stays ambiguous: two namesakes in scope are never settled by pass 2", async () => {
    const { root, spider } = await indexed({ ...LAYOUT, "app/App.csproj": project(["../lib/Lib.csproj", "../other/Other.csproj"]) });
    expect(await edgesOf(spider, root, "app/Use.cs")).toEqual([]);
    const ambiguous = (await spider.getUnresolvedImports())?.filter((item) => item.ambiguous) ?? [];
    expect(ambiguous.map((item) => normalizePath(path.relative(root, item.importer)))).toEqual(["app/Use.cs"]);
  });

  it("a type reached through the closure of a reference is in scope (A -> B -> C)", async () => {
    const files = { ...LAYOUT, "app/App.csproj": project(["../mid/Mid.csproj"]), "mid/Mid.csproj": project(["../lib/Lib.csproj"]), "mid/M.cs": "namespace M;\npublic class M { }\n" };
    const { root, spider } = await indexed(files);
    expect(await edgesOf(spider, root, "app/Use.cs")).toEqual(["app/Use.cs -> lib/Some.cs [N.Some]"]);
  });

  it("without any .NET project nothing is narrowed and nothing is reported", async () => {
    const { root, spider } = await indexed({ "a/Some.cs": some, "b/Some.cs": some, "c/Use.cs": use });
    expect(spider.getFilesOutsideProjects()).toBeUndefined();
    expect((await spider.getUnresolvedImports())?.filter((item) => item.ambiguous)).toHaveLength(1);
    expect(spider.isOutsideAnyProject(path.join(root, "c/Use.cs"))).toBe(false);
  });

  it("a file below no project is reported with its reason and keeps the workspace-wide scope", async () => {
    const { root, spider } = await indexed({ ...LAYOUT, "free/Free.cs": use });
    expect(spider.getFilesOutsideProjects()).toEqual({ count: 1, examples: [{ file: "free/Free.cs", reason: "below no .csproj" }] });
    expect(spider.isOutsideAnyProject(path.join(root, "free/Free.cs"))).toBe(true);
    expect(spider.isOutsideAnyProject(path.join(root, "app/Use.cs"))).toBe(false);
    expect(spider.isOutsideAnyProject(path.join(root, "app/App.csproj"))).toBe(false);
  });

  it("getFileOwners (#899): a key per .cs file, [] when unowned, none for other files, undefined without a model", async () => {
    const { root, spider } = await indexed({ ...LAYOUT, "free/Free.cs": use });
    const abs = (file: string) => normalizePath(path.join(root, file));
    const owners = spider.getFileOwners([abs("app/Use.cs"), abs("lib/Some.cs"), abs("free/Free.cs"), abs("app/App.csproj"), abs("ui/app.ts")]);
    expect(owners).toEqual({ [abs("app/Use.cs")]: ["app"], [abs("lib/Some.cs")]: ["lib"], [abs("free/Free.cs")]: [] });
    expect(spider.getFileOwners([abs("ui/app.ts")])).toBeUndefined();
    // a linked or outside file is unowned, never silently owned
    expect(spider.getFileOwners([normalizePath(path.join(path.dirname(root), "elsewhere/X.cs"))])).toEqual({ [normalizePath(path.join(path.dirname(root), "elsewhere/X.cs"))]: [] });
    const plain = await indexed({ "a/Some.cs": some });
    expect(plain.spider.getFileOwners([normalizePath(path.join(plain.root, "a/Some.cs"))])).toBeUndefined();
  });

  it("getFileOwners keys are normalized (Windows separators and drive case)", async () => {
    const { root, spider } = await indexed(LAYOUT);
    const raw = path.join(root, "app/Use.cs").replaceAll("/", "\\");
    expect(spider.getFileOwners([raw])).toBeDefined();
    expect(Object.keys(spider.getFileOwners([raw]) ?? {})).toEqual([normalizePath(raw)]);
  });

  it("getUnreadableProjects (#899 F1): a truncated .csproj is listed with its reason, a read one is not", async () => {
    const { spider } = await indexed({ ...LAYOUT, "broken/Broken.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>', "broken/B.cs": use });
    const unreadable = spider.getUnreadableProjects();
    expect(unreadable.map(({ file }) => file)).toEqual(["broken/Broken.csproj"]);
    expect(unreadable[0].reason).toContain("malformed .csproj");
    const clean = await indexed(LAYOUT);
    expect(clean.spider.getUnreadableProjects()).toEqual([]);
    expect((await indexed({ "a/Some.cs": some })).spider.getUnreadableProjects()).toEqual([]);
  });

  it("every file owned: the count is 0, not absent", async () => {
    const { spider } = await indexed(LAYOUT);
    expect(spider.getFilesOutsideProjects()).toEqual({ count: 0, examples: [] });
  });

  it("a .NET model with no indexed .cs gives count 0, never the absent field of a workspace with no project", () => {
    const root = tempFolder();
    writeFiles(root, LAYOUT);
    const notIndexed = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    spiders.push(notIndexed);
    expect(notIndexed.getFilesOutsideProjects()).toEqual({ count: 0, examples: [] });
    const noCs = tempFolder();
    writeFiles(noCs, { "App/App.csproj": project() });
    const empty = new Spider({ rootDir: noCs, extensionPath: process.cwd(), enableReverseIndex: false });
    spiders.push(empty);
    expect(empty.getFilesOutsideProjects()).toEqual({ count: 0, examples: [] });
  });

  describe("a .csproj event", () => {
    it("re-resolves the files whose scope changed, and the result equals a cold build", async () => {
      const { root, spider } = await indexed({ ...LAYOUT, "app/App.csproj": project(["../lib/Lib.csproj", "../other/Other.csproj"]) });
      // Ambiguous at first; dropping the second reference settles it.
      writeFiles(root, { "app/App.csproj": project(["../lib/Lib.csproj"]) });
      const queued = await spider.reanalyzeDependentsOf(path.join(root, "app/App.csproj"), "change");
      expect(queued.map((file) => normalizePath(path.relative(root, file)))).toContain("app/Use.cs");
      expect((await spider.getUnresolvedImports())?.filter((item) => item.ambiguous)).toEqual([]);
      const cold = await coldEdges(root);
      expect(await forwardEdges(spider, root)).toEqual(cold.forward);
    });

    it("a reference added makes a pass-2 edge in scope and equals a cold build", async () => {
      const { root, spider } = await indexed(LAYOUT);
      writeFiles(root, { "loner/Loner.csproj": project(["../lib/Lib.csproj"]) });
      await spider.reanalyzeDependentsOf(path.join(root, "loner/Loner.csproj"), "change");
      expect(await forwardEdges(spider, root)).toEqual((await coldEdges(root)).forward);
    });

    it("a project deleted turns its files into unowned ones", async () => {
      const { root, spider } = await indexed(LAYOUT);
      fs.rmSync(path.join(root, "loner/Loner.csproj"));
      spider.handleFileDeleted(path.join(root, "loner/Loner.csproj"));
      await spider.reanalyzeDependentsOf(path.join(root, "loner/Loner.csproj"), "delete");
      expect(spider.getFilesOutsideProjects()?.examples).toEqual([{ file: "loner/Loner.cs", reason: "below no .csproj" }]);
      expect(await forwardEdges(spider, root)).toEqual((await coldEdges(root)).forward);
    });

    it("a project created in a folder with no known file is seen (the model is walked again)", async () => {
      const { root, spider } = await indexed({ ...LAYOUT, "fresh/Fresh.cs": "using N;\nnamespace Fresh;\npublic class Fresh { Some s; }\n" });
      expect(spider.getFilesOutsideProjects()?.count).toBe(1);
      writeFiles(root, { "fresh/Fresh.csproj": project(["../other/Other.csproj"]) });
      await spider.reanalyzeDependentsOf(path.join(root, "fresh/Fresh.csproj"), "create");
      expect(spider.getFilesOutsideProjects()?.count).toBe(0);
      expect(await edgesOf(spider, root, "fresh/Fresh.cs")).toEqual(["fresh/Fresh.cs -> other/Some.cs [N.Some]"]);
    });

    it("an unchanged project file queues nothing once the baseline is known", async () => {
      const root = tempFolder();
      writeFiles(root, LAYOUT);
      const parser = new CSharpParser(root, process.cwd());
      await parser.parseImports(path.join(root, "app/Use.cs"));
      // A fresh scan is an untrusted baseline: the first project event returns every file, the second none.
      const first = await parser.affectedBy(path.join(root, "app/App.csproj"));
      expect(relatives(root, first)).toEqual(EVERY_CS);
      expect(await parser.affectedBy(path.join(root, "app/App.csproj"))).toEqual([]);
    });

    it("the first event after restoring declarations returns every file; the next unchanged one none", async () => {
      const root = tempFolder();
      writeFiles(root, LAYOUT);
      const source = new CSharpParser(root, process.cwd());
      await source.parseImports(path.join(root, "app/Use.cs"));
      const saved = source.serializeDeclarations();
      expect(saved).not.toBeNull();

      const restored = new CSharpParser(root, process.cwd());
      expect(restored.restoreDeclarations(saved as string)).toBe(true);
      const projects = Object.keys(LAYOUT).filter((file) => file.endsWith("proj"));
      expect(relatives(root, await restored.affectedBy(path.join(root, "app/App.csproj")))).toEqual([...EVERY_CS, ...projects].sort());
      expect(await restored.affectedBy(path.join(root, "app/App.csproj"))).toEqual([]);
    });

    it("a full build clears the unknown baseline", async () => {
      const root = tempFolder();
      writeFiles(root, LAYOUT);
      const source = new CSharpParser(root, process.cwd());
      await source.affectedBy(path.join(root, "app/Use.cs"));
      const saved = (await source.parseImports(path.join(root, "app/Use.cs")), source.serializeDeclarations()) as string;
      const restored = new CSharpParser(root, process.cwd());
      expect(restored.restoreDeclarations(saved)).toBe(true);
      await restored.affectedBy(path.join(root, "app/Use.cs"));
      restored.bindingsCurrent();
      expect(await restored.affectedBy(path.join(root, "app/App.csproj"))).toEqual([]);
    });

    it("bumps the revision the unresolved report is keyed on when the model changes", async () => {
      const root = tempFolder();
      writeFiles(root, LAYOUT);
      const parser = new CSharpParser(root, process.cwd());
      await parser.affectedBy(path.join(root, "app/Use.cs"));
      await parser.parseImports(path.join(root, "app/Use.cs"));
      await parser.affectedBy(path.join(root, "app/App.csproj"));
      const before = parser.indexRevision();
      writeFiles(root, { "app/App.csproj": project() });
      await parser.affectedBy(path.join(root, "app/App.csproj"));
      expect(parser.indexRevision()).toBeGreaterThan(before);
    });

    it("a project file outside the workspace queues nothing", async () => {
      const root = tempFolder();
      writeFiles(root, LAYOUT);
      const parser = new CSharpParser(root, process.cwd());
      expect(await parser.affectedBy(path.join(tempFolder(), "X.csproj"))).toEqual([]);
    });
  });

  it("resolvePaths and ambiguityOf read the importing file: its projects first, all sites when none is in scope", async () => {
    const root = tempFolder();
    writeFiles(root, LAYOUT);
    const parser = new CSharpParser(root, process.cwd());
    const file = (name: string) => path.join(root, name);
    const rel = (files: string[]) => files.map((item) => normalizePath(path.relative(root, item)));
    expect(rel(await parser.resolvePaths(file("app/Use.cs"), "N.Some"))).toEqual(["lib/Some.cs"]);
    // The loner sees neither namesake: all sites, two files declare it, none resolves.
    expect(await parser.resolvePaths(file("loner/Loner.cs"), "N.Some")).toEqual([]);
    expect(await parser.ambiguityOf(file("app/Use.cs"), "N.Some")).toBeNull();
    expect(rel((await parser.ambiguityOf(file("loner/Loner.cs"), "N.Some")) ?? [])).toEqual(["lib/Some.cs", "other/Some.cs"]);
    expect(rel((await parser.ambiguityOf(file("app/Use.cs"), "N.Some | N.Lib2")) ?? [])).toEqual(["lib/Lib2.cs", "lib/Some.cs"]);
  });

  it("releaseWorkspace drops the model: a project added afterwards is read fresh", async () => {
    const { root, spider } = await indexed({ ...LAYOUT });
    expect(spider.getFilesOutsideProjects()?.count).toBe(0);
    LanguageService.releaseWorkspace(root);
    writeFiles(root, { "extra/Extra.cs": use });
    const again = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    spiders.push(again);
    await again.buildFullIndex();
    expect(again.getFilesOutsideProjects()?.count).toBe(1);
  });

  describe("compile items and shared files", () => {
    it("a Compile edit that moves a declaring file without a scope change equals a cold build", async () => {
      const { root, spider } = await indexed({ ...LAYOUT });
      expect(await edgesOf(spider, root, "app/Use.cs")).toEqual(["app/Use.cs -> lib/Some.cs [N.Some]"]);
      // lib/Some.cs leaves lib and other/Some.cs joins it: app still sees {app, lib}, but the declaring sites changed.
      writeFiles(root, { "lib/Lib.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Remove="Some.cs" /><Compile Include="../other/Some.cs" /></ItemGroup></Project>\n' });
      await spider.reanalyzeDependentsOf(path.join(root, "lib/Lib.csproj"), "change");
      const cold = await coldEdges(root);
      expect(await forwardEdges(spider, root)).toEqual(cold.forward);
      expect(await edgesOf(spider, root, "app/Use.cs")).toEqual([]);
      expect((await spider.getUnresolvedImports())?.filter((item) => item.ambiguous).map((item) => normalizePath(path.relative(root, item.importer)))).toContain("app/Use.cs");
    });

    it("a linked file with two owners sees the union of their closures (two namesakes: ambiguous), a one-owner file only its own", async () => {
      const link = (ref: string) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="${ref}" /><Compile Include="../shared/Shared.cs" /></ItemGroup></Project>\n`;
      const files: Record<string, string> = {
        "lib1/Lib1.csproj": project(),
        "lib1/Some.cs": some,
        "lib2/Lib2.csproj": project(),
        "lib2/Some.cs": some,
        "p1/P1.csproj": link("../lib1/Lib1.csproj"),
        "p1/Own.cs": use,
        "p2/P2.csproj": link("../lib2/Lib2.csproj"),
        "shared/Shared.cs": "using N;\nnamespace Shared;\npublic class Shared { Some s; }\n",
      };
      const { root, spider } = await indexed(files);
      expect(await edgesOf(spider, root, "p1/Own.cs")).toEqual(["p1/Own.cs -> lib1/Some.cs [N.Some]"]);
      expect(await edgesOf(spider, root, "shared/Shared.cs")).toEqual([]);
      const ambiguous = (await spider.getUnresolvedImports())?.filter((item) => item.ambiguous) ?? [];
      expect(ambiguous.map((item) => normalizePath(path.relative(root, item.importer)))).toEqual(["shared/Shared.cs"]);
      expect(await forwardEdges(spider, root)).toEqual((await coldEdges(root)).forward);
    });

    it("a framework name (Task) also declared in a project nobody references gives no edge and no undeclared finding", async () => {
      const files: Record<string, string> = {
        "app/App.csproj": project(),
        "app/Work.cs": "using System.Threading.Tasks;\nnamespace App;\npublic class Work { Task t; }\n",
        "other/Other.csproj": project(),
        "other/Task.cs": "namespace Other;\npublic class Task { }\n",
      };
      const { root, spider } = await indexed(files);
      const edges = (await Promise.all(csFilesOf(root).map(async (file) => (await spider.analyze(path.join(root, file))).map((dep) => ({ source: file, target: normalizePath(path.relative(root, dep.path)) }))))).flat();
      const graph = getDotnetGraph(root);
      const found = dotnetReferenceFindings(edges, createFileOwners(graph, csFilesOf(root)), graph, { ownedFiles: csFilesOf(root) });
      expect(edges).toEqual([]);
      expect(found.undeclared).toEqual([]);
    });
  });
});
