import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { workerState } from "@/mcp/shared/state";
import { executeAnalyzeDependencies } from "@/mcp/tools/analysis";
import { crawlDependencyGraph, executeCrawlDependencyGraph, executeFindReferencingFiles } from "@/mcp/tools/graph";
import { executeGetIndexStatus } from "@/mcp/tools/workspace";
import { projectNotesField } from "@/mcp/shared/helpers";
import { PROJECT_LINKS_INCOMPLETE } from "@/analyzer/Spider";
import { removeCopies, tempFolder } from "../analyzer/csharpHarness";

const FIXTURE = path.resolve(__dirname, "../dotnet-links");

/** #958: the project-link surfaces of the MCP tools, on the neutral .NET fixture. */
describe("MCP project links", { timeout: 120_000 }, () => {
  let root: string;
  let spider: Spider;
  const abs = (relative: string) => path.join(root, relative);

  beforeAll(async () => {
    root = tempFolder();
    fs.cpSync(FIXTURE, root, { recursive: true });
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
    workerState.spider = spider;
    workerState.config = { rootDir: root, excludeNodeModules: false, maxDepth: 3 };
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.isReady = true;
  });

  afterAll(async () => {
    workerState.reset();
    await spider.dispose();
    removeCopies();
  });

  it("analyze_dependencies on a .sln lists its projects (exact JSON)", async () => {
    const result = await executeAnalyzeDependencies({ filePath: abs("Shop.sln") });
    const relative = JSON.parse(JSON.stringify(result, (key, value) => (typeof value === "string" ? value.replaceAll(root.replaceAll("\\", "/"), "<root>") : value)));
    expect(relative.dependencies.map((dep: { relativePath: string; type: string; line: number; extension: string }) => `${dep.relativePath}|${dep.type}|${dep.line}|${dep.extension}`)).toMatchInlineSnapshot(`
      [
        "src/App/App.csproj|contains|1|csproj",
        "src/Broken/Broken.csproj|contains|1|csproj",
        "src/Common/Common.shproj|contains|1|shproj",
        "src/Core/Core.csproj|contains|1|csproj",
      ]
    `);
    expect(result.dependencyCount).toBe(result.dependencies.length);
  });

  it("analyze_dependencies on a .csproj: project links first, notes name the missing reference", async () => {
    const result = await executeAnalyzeDependencies({ filePath: abs("src/App/App.csproj") });
    const byType = (type: string) => result.dependencies.filter((dep) => dep.type === type).map((dep) => dep.relativePath);
    expect(byType("project")).toEqual(expect.arrayContaining(["src/Core/Core.csproj", "src/App/app.targets"]));
    expect(byType("contains")).toContain("src/App/Checkout.cs");
    expect(result.notes?.some((note) => note.includes("Ghost") && note.includes("not found"))).toBe(true);
  });

  it("analyze_dependencies on a .cs stays code-only, without notes", async () => {
    const result = await executeAnalyzeDependencies({ filePath: abs("src/App/Checkout.cs") });
    expect(result.dependencies.some((dep) => dep.type === "project" || dep.type === "contains")).toBe(false);
    expect(result.notes).toBeUndefined();
  });

  it("find_referencing_files on a project: its project links; a .cs: code-only counts plus owningProjects", async () => {
    const core = await executeFindReferencingFiles({ targetPath: abs("src/Core/Core.csproj") });
    expect(core.referencingFiles.map((ref) => ref.relativePath)).toEqual(expect.arrayContaining(["Shop.sln", "src/App/App.csproj"]));
    expect(core.referencingFileCount).toBe(core.referencingFiles.length);

    const order = await executeFindReferencingFiles({ targetPath: abs("src/Core/Order.cs") });
    expect(order.referencingFiles.every((ref) => ref.type !== "contains" && ref.type !== "project")).toBe(true);
    expect(order.owningProjects).toEqual(["src/Core/Core.csproj"]);
  });

  it("find_referencing_files on a project nobody names says so (no empty success)", async () => {
    const result = await executeFindReferencingFiles({ targetPath: abs("Shop.sln") });
    expect(result.referencingFiles).toEqual([]);
    expect(result.notes).toEqual(["no solution, project or import names Shop.sln"]);
  });

  it("find_referencing_files with the reverse index off carries the incomplete note", async () => {
    const off = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: false });
    workerState.spider = off;
    try {
      const project = await executeFindReferencingFiles({ targetPath: abs("src/Core/Core.csproj") });
      expect(project.notes).toEqual([PROJECT_LINKS_INCOMPLETE]);
      const cs = await executeFindReferencingFiles({ targetPath: abs("src/Core/Order.cs") });
      expect(cs.notes).toEqual([PROJECT_LINKS_INCOMPLETE]);
      expect(cs.owningProjects).toBeUndefined();
    } finally {
      workerState.spider = spider;
      await off.dispose();
    }
  });

  it("crawl_dependency_graph from a .sln draws the projects; onlyUsed keeps project links", async () => {
    const crawl = await executeCrawlDependencyGraph({ entryFile: abs("Shop.sln"), maxDepth: 2 });
    expect(crawl.nodes.map((node) => node.relativePath)).toEqual(expect.arrayContaining(["Shop.sln", "src/Core/Core.csproj", "src/App/App.csproj"]));
    const used = await executeCrawlDependencyGraph({ entryFile: abs("Shop.sln"), maxDepth: 2, onlyUsed: true });
    expect(used.edgeCount).toBe(crawl.edgeCount);
  });

  it("crawl notes pass through, capped at 20 lines", async () => {
    const notes = Array.from({ length: 30 }, (_, index) => `note ${index}`);
    const fake = { crawl: async () => ({ nodes: [abs("Shop.sln")], edges: [], notes }), getSkippedFiles: () => [], getFileOwners: () => undefined, getUnreadableProjects: () => [] } as unknown as Spider;
    const result = await crawlDependencyGraph({ spider: fake, rootDir: root }, { entryFile: abs("Shop.sln") });
    expect(result.notes).toHaveLength(21);
    expect(result.notes?.at(-1)).toBe("+10 more");
  });

  it("projectNotesField: absent when empty, joins lists in order", () => {
    expect(projectNotesField([], undefined)).toEqual({});
    expect(projectNotesField(["a"], ["b"])).toEqual({ notes: ["a", "b"] });
  });

  it("owningProjects is capped at 1000 with a note", async () => {
    const links = Array.from({ length: 1002 }, (_, index) => ({ path: abs(`p${index}/P.csproj`), type: "contains", line: 1, module: "x.cs" }));
    const fake = {
      findReferencingFilesThroughBarrels: async () => [],
      findProjectLinksTo: () => ({ links, notes: { problems: [], info: [] }, complete: true }),
    } as unknown as Spider;
    workerState.spider = fake;
    try {
      const result = await executeFindReferencingFiles({ targetPath: abs("src/Core/Order.cs") });
      expect(result.owningProjects).toHaveLength(1000);
      expect(result.notes).toEqual(["2 owning projects not listed (limit 1000)"]);
    } finally {
      workerState.spider = spider;
    }
  });

  it("get_index_status lists the missing project reference with no reach", async () => {
    const status = await executeGetIndexStatus();
    expect(status.unresolvedImports?.count).toBe(2);
    expect(status.unresolvedImports?.examples).toEqual([
      { file: "Shop.sln", specifier: "tests/Missing/Missing.csproj" },
      { file: "src/App/App.csproj", specifier: "src/Ghost/Ghost.csproj" },
    ]);
  });

  it("a missing .sln is an error naming the file, not an empty result", async () => {
    await expect(executeAnalyzeDependencies({ filePath: abs("Nope.sln") })).rejects.toThrow(/not found/i);
  });
});
