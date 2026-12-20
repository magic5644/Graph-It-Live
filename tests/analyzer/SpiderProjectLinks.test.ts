import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROJECT_LINKS_INCOMPLETE, Spider } from "@/analyzer/Spider";
import { SpiderGraphCrawler } from "@/analyzer/spider/SpiderGraphCrawler";
import type { SpiderDependencyAnalyzer } from "@/analyzer/spider/SpiderDependencyAnalyzer";
import { isProjectLink, SpiderError, SpiderErrorCode, type Dependency } from "@/analyzer/types";
import { detectCycles } from "@/shared/cycleUtils";
import { MAX_PROJECT_CRAWL_NODES, MAX_PROJECT_LINKS_SHOWN } from "@/shared/constants";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "./csharpHarness";

const FIXTURE = path.resolve(__dirname, "../dotnet-links");

/** #958 D4: project links come out of the opt-in readers only. */
describe("Spider project links", { timeout: 120_000 }, () => {
  let root: string;
  let spider: Spider;
  const abs = (relative: string) => normalizePath(path.join(root, relative));
  const rel = (file: string) => normalizePath(path.relative(root, file));
  const files = () => fs.readdirSync(root, { recursive: true }).map(String).filter((file) => fs.statSync(path.join(root, file)).isFile()).map((file) => abs(file));

  beforeAll(async () => {
    root = tempFolder();
    // A CLI run on the fixture leaves its index cache in it: never copy it as a fixture file.
    fs.cpSync(FIXTURE, root, { recursive: true, filter: (source) => path.basename(source) !== ".graph-it" });
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
  });

  it("indexes the project-family files, never the ones under obj", () => {
    const indexed = new Set(spider["reverseIndexManager"].getIndexedFiles().map(rel));
    for (const file of ["Shop.sln", "Directory.Build.props", "src/Directory.Build.props", "src/App/app.targets", "src/Common/Common.projitems", "src/Common/Common.shproj", "src/App/App.csproj"]) expect(indexed.has(file)).toBe(true);
    expect(indexed.has("src/App/obj/App.nuget.g.props")).toBe(false);
    // `build/` is skipped for every file, as on main: the link to it is still drawn.
    expect(indexed.has("build/Common.props")).toBe(false);
  });

  describe("read boundary", () => {
    it("no default read method returns a project link (invariants)", async () => {
      const report: string[] = [];
      const check = (method: string, file: string, deps: readonly Pick<Dependency, "type">[]) => {
        if (deps.some(isProjectLink)) report.push(`${method}(${rel(file)})`);
      };
      for (const file of files()) {
        check("analyze", file, await spider.analyze(file));
        check("analyzeFromIndex", file, await spider.analyzeFromIndex(file));
        check("findReferencingFiles", file, await spider.findReferencingFiles(file));
        check("findReferencingFilesWithFallback", file, await spider.findReferencingFilesWithFallback(file));
        check("findReferencingFilesThroughBarrels", file, await spider.findReferencingFilesThroughBarrels(file));
        check("getIndexedReferencingFiles", file, spider.getIndexedReferencingFiles(file));
        check("reanalyzeFile", file, (await spider.reanalyzeFile(file)) ?? []);
        const readOnly = await spider.getReadOnlyDependencyGraph(file);
        if (readOnly.edges.some((edge) => edge.relationType === "containment" || /\.(?:csproj|sln|props|targets|projitems|shproj)$/i.test(edge.target))) report.push(`getReadOnlyDependencyGraph(${rel(file)})`);
        const crawled = await spider.crawl(file);
        if (crawled.edges.some((edge) => edge.relationType === "containment") || crawled.notes !== undefined) report.push(`crawl(${rel(file)})`);
        const expanded = await spider.crawlFrom(file, new Set());
        if (expanded.edges.length > 0 && rel(file).endsWith(".csproj")) report.push(`crawlFrom(${rel(file)})`);
      }
      const many = await spider.findManyReferencingFilesWithFallback(files());
      for (const [file, deps] of many) check("findManyReferencingFilesWithFallback", file, deps);
      expect(spider.getCallerCount(abs("src/Common/Guard.cs"))).toBe(0);
      expect(spider.getCallerCount(abs("src/Core/Order.cs"))).toBe(1);
      // Printed for the PR (D4 invariants output).
      console.info(`D4 invariants: ${files().length} files x 12 read methods, ${report.length} returned a project link`);
      expect(report).toEqual([]);
    });

    it("the opt-in readers return them, sorted, with notes", async () => {
      const app = await spider.getProjectLinks(abs("src/App/App.csproj"));
      expect(app.complete).toBe(true);
      expect(app.links.map((link) => `${link.type} ${rel(link.path)}`)).toEqual([
        "project src/App/app.targets",
        "project src/Core/Core.csproj",
        "project src/Directory.Build.props",
        "contains src/App/Checkout.cs",
        "contains src/Common/Guard.cs",
      ]);
      expect(app.notes.info).toContain("conditional import (not evaluated): src/App/app.targets");
      const owners = spider.findProjectLinksTo(abs("src/Common/Guard.cs"));
      expect(owners.links.map((link) => rel(link.path))).toEqual(["src/App/App.csproj", "src/Core/Core.csproj"]);
      expect(owners.complete).toBe(true);
      expect(spider.getProjectLinkCount(abs("src/Core/Core.csproj"))).toBe(2);
      expect(spider.getProjectLinkCount(abs("src/Core/Order.cs"))).toBe(1);
      expect((await spider.getProjectLinks(abs("src/App/Checkout.cs"))).links).toEqual([]);
    });

    it("lists the missing links as unresolved rows, without a reach", async () => {
      const rows = (await spider.getUnresolvedImports())!.filter((row) => /\.(?:sln|csproj)$/i.test(row.importer));
      expect(rows.map((row) => `${rel(row.importer)} ${row.specifier} ${row.reach === undefined ? "no-reach" : "reach"}`).sort()).toEqual([
        "Shop.sln tests/Missing/Missing.csproj no-reach",
        "src/App/App.csproj src/Ghost/Ghost.csproj no-reach",
      ]);
    });

    it("keeps resolver configs and outside-project counts as on main (project-family files ignored)", () => {
      expect(spider.getFilesOutsideProjects()).toEqual({ count: 2, examples: expect.any(Array) });
      expect(spider.getFilesOutsideProjects()!.examples.map((item) => item.file).sort()).toEqual(["src/Broken/B.cs", "src/Core/Old.cs"]);
    });
  });

  describe("crawl", () => {
    it("draws contains targets as containment leaves and follows project links", async () => {
      const graph = await spider.crawl(abs("Shop.sln"), { projectLinks: true, maxDepth: 5 });
      const edges = graph.edges.map((edge) => `${rel(edge.source)} -> ${rel(edge.target)}${edge.relationType === "containment" ? " [contains]" : ""}`);
      expect(edges).toContain("Shop.sln -> src/App/App.csproj [contains]");
      // A contains target is not expanded: App.csproj's own links are not drawn from the solution.
      expect(edges.some((edge) => edge.startsWith("src/App/App.csproj -> "))).toBe(false);
      const project = await spider.crawl(abs("src/App/App.csproj"), { projectLinks: true, maxDepth: 5 });
      const fromApp = project.edges.map((edge) => `${rel(edge.source)} -> ${rel(edge.target)}`);
      expect(fromApp).toEqual(expect.arrayContaining(["src/App/App.csproj -> src/Core/Core.csproj", "src/Core/Core.csproj -> src/Core/Order.cs", "src/App/App.csproj -> src/App/Checkout.cs"]));
      // Checkout.cs is a contains leaf: its code edge to Order.cs is not followed from the project.
      expect(fromApp).not.toContain("src/App/Checkout.cs -> src/Core/Order.cs");
      expect(project.notes).toBeUndefined();
    });

    it("reports the contains leaves as unexpanded, never a followed project target", async () => {
      const project = await spider.crawl(abs("src/App/App.csproj"), { projectLinks: true, maxDepth: 5 });
      const unexpanded = (project.unexpandedNodes ?? []).map(rel).sort();
      expect(unexpanded).toEqual(expect.arrayContaining(["src/App/Checkout.cs", "src/Common/Guard.cs", "src/Core/Order.cs"]));
      for (const followed of ["src/App/App.csproj", "src/Core/Core.csproj", "src/Directory.Build.props"]) expect(unexpanded).not.toContain(followed);
      expect(project.unexpandedNodes!.every((node) => node === normalizePath(node))).toBe(true);
    });

    it("reports a node left unanalysed (depth cut) and leaves out an analysed one, an ignored one and a TS root's", async () => {
      const deps: Record<string, Dependency[]> = {
        "/ws/a.ts": [{ path: "/ws/b.ts", type: "import", line: 1, module: "./b" }, { path: "/ws/node_modules/x/index.js", type: "import", line: 2, module: "x" }],
        "/ws/b.ts": [{ path: "/ws/c.ts", type: "import", line: 1, module: "./c" }],
      };
      const analyzer = { analyze: async (file: string) => deps[file] ?? [] } as unknown as SpiderDependencyAnalyzer;
      const crawler = new SpiderGraphCrawler(analyzer, () => ({ rootDir: "/ws" }));
      // c.ts is analysed with no dependency: no entry, and the field is absent.
      expect(await crawler.crawl("/ws/a.ts", { maxDepth: 5 })).not.toHaveProperty("unexpandedNodes");
      expect((await crawler.crawl("/ws/a.ts", { maxDepth: 1 })).unexpandedNodes).toEqual(["/ws/c.ts"]);
      expect((await crawler.crawlFrom("/ws/a.ts", new Set(["/ws/a.ts"]), 0)).unexpandedNodes).toEqual(["/ws/b.ts"]);
      expect(await crawler.crawlFrom("/ws/a.ts", new Set(["/ws/a.ts"]), 5)).not.toHaveProperty("unexpandedNodes");
    });

    it.each([
      [new SpiderError("ENOENT: no such file or directory, open '/ws/secret/a.ts'", SpiderErrorCode.FILE_NOT_FOUND, { filePath: "/ws/secret/a.ts" }), "file not found"],
      [new SpiderError("EACCES: permission denied, open '/ws/secret/a.ts'", SpiderErrorCode.PERMISSION_DENIED, { filePath: "/ws/secret/a.ts" }), "permission denied"],
      [new SpiderError("Unexpected token in /ws/secret/a.ts", SpiderErrorCode.PARSE_ERROR, { filePath: "/ws/secret/a.ts" }), "parse error"],
      [new Error("EIO: i/o error, read '/ws/secret/a.ts'"), "see the Graph-It-Live output for details"],
      ["EIO /ws/secret/a.ts", "see the Graph-It-Live output for details"],
      [{ path: "/ws/secret/a.ts" }, "see the Graph-It-Live output for details"],
    ])("an expansion failure names the reason, never the absolute path of the raw message (%#) (#958)", async (failure, reason) => {
      const crawler = new SpiderGraphCrawler({ analyze: async () => { throw failure; } } as unknown as SpiderDependencyAnalyzer, () => ({ rootDir: "/ws" }));
      const error: Error = await crawler.crawlFrom("/ws/secret/a.ts", new Set(["/ws/secret/a.ts"]), 3).catch((caught: Error) => caught);
      expect(error.message).toBe(`Could not analyse a.ts: ${reason}`);
      expect(error.message).not.toContain("/ws/");
      // The thrown value stays reachable for the log, even when it is not an Error.
      expect(error.cause).toBe(failure);
    });

    it("an expansion whose start file cannot be analysed fails with the file name; a deeper failure is skipped (#958)", async () => {
      const failing = (bad: string) => new SpiderGraphCrawler({ analyze: async (file: string) => {
        if (file === bad) throw new Error("boom");
        return file === "/ws/a.ts" ? [{ path: "/ws/b.ts", type: "import", line: 1, module: "./b" }] : [];
      } } as unknown as SpiderDependencyAnalyzer, () => ({ rootDir: "/ws" }));
      await expect(failing("/ws/a.ts").crawlFrom("/ws/a.ts", new Set(["/ws/a.ts"]), 3)).rejects.toThrow("Could not analyse a.ts: see the Graph-It-Live output for details");
      expect((await failing("/ws/b.ts").crawlFrom("/ws/a.ts", new Set(["/ws/a.ts"]), 3)).nodes).toEqual(["/ws/b.ts"]);
      // Cancelled while a.ts is analysed: the child crawl throws AbortError inside a.ts's catch, which must not wrap it.
      const controller = new AbortController();
      const cancelling = new SpiderGraphCrawler({ analyze: async (file: string) => {
        controller.abort();
        return file === "/ws/a.ts" ? [{ path: "/ws/b.ts", type: "import", line: 1, module: "./b" }] : [];
      } } as unknown as SpiderDependencyAnalyzer, () => ({ rootDir: "/ws" }));
      await expect(cancelling.crawlFrom("/ws/a.ts", new Set(["/ws/a.ts"]), 3, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    });

    const mockCrawler = (deps: Record<string, Dependency[]>) =>
      new SpiderGraphCrawler({ analyze: async (file: string) => deps[file] ?? [] } as unknown as SpiderDependencyAnalyzer, () => ({ rootDir: "/ws" }));
    const dep = (target: string, type: Dependency["type"] = "import"): Dependency => ({ path: target, type, line: 1, module: target });

    it.each([
      ["a Windows path, mixed-case drive letter", { "C:\\ws\\a.ts": [dep("C:\\ws\\b.ts")], "C:\\ws\\b.ts": [dep("c:\\WS\\c.ts")] }, "C:\\ws\\a.ts", ["c:/WS/c.ts"]],
      ["a cycle", { "/ws/a.ts": [dep("/ws/b.ts")], "/ws/b.ts": [dep("/ws/a.ts"), dep("/ws/c.ts")] }, "/ws/a.ts", ["/ws/c.ts"]],
    ])("lists only the unanalysed nodes of %s, normalized (#958)", async (_name, deps, start, cutAtOne) => {
      const crawler = mockCrawler(deps);
      // Fully crawled: every drawn node was analysed, whatever its spelling.
      expect(await crawler.crawl(start, { maxDepth: 5 })).not.toHaveProperty("unexpandedNodes");
      expect(await crawler.crawlFrom(start, new Set([start]), 5)).not.toHaveProperty("unexpandedNodes");
      expect((await crawler.crawl(start, { maxDepth: 1 })).unexpandedNodes).toEqual(cutAtOne);
    });

    it("leaves out a node reached by both a project link and a code edge, in either order (#958)", async () => {
      const project = { "/ws/P.csproj": [dep("/ws/A.cs", "contains"), dep("/ws/B.cs", "contains")] };
      for (const main of [[dep("/ws/P.csproj", "project"), dep("/ws/A.cs")], [dep("/ws/A.cs"), dep("/ws/P.csproj", "project")]]) {
        const graph = await mockCrawler({ ...project, "/ws/Main.cs": main }).crawl("/ws/Main.cs", { projectLinks: true, maxDepth: 5 });
        expect(graph.nodes).toEqual(expect.arrayContaining(["/ws/A.cs", "/ws/B.cs"]));
        expect(graph.unexpandedNodes).toEqual(["/ws/B.cs"]);
      }
    });

    it("lists a compiled code leaf, never a resource, data or image leaf that would expand to nothing (#958)", async () => {
      const leaves = ["/ws/B.cs", "/ws/Strings.resx", "/ws/MainWindow.xaml", "/ws/appsettings.json", "/ws/logo.png"];
      const crawler = mockCrawler({ "/ws/P.csproj": leaves.map((leaf) => dep(leaf, "contains")) });
      const graph = await crawler.crawl("/ws/P.csproj", { projectLinks: true });
      expect(graph.nodes).toEqual(expect.arrayContaining(leaves));
      expect(graph.unexpandedNodes).toEqual(["/ws/B.cs"]);
      expect((await crawler.crawlFrom("/ws/P.csproj", new Set(), 10, { projectLinks: true })).unexpandedNodes).toEqual(["/ws/B.cs"]);
    });

    it("draws no cycle from contains links: a solution, its projects and their files stay acyclic", async () => {
      for (const start of ["Shop.sln", "src/App/App.csproj", "src/Directory.Build.props"]) {
        const graph = await spider.crawl(abs(start), { projectLinks: true, maxDepth: 10 });
        expect(graph.edges.length, start).toBeGreaterThan(0);
        expect([...detectCycles(graph.edges)], start).toEqual([]);
      }
    });

    it(`stops adding nodes through project links past ${MAX_PROJECT_CRAWL_NODES}, with the note`, async () => {
      const many: Dependency[] = Array.from({ length: MAX_PROJECT_CRAWL_NODES + 5 }, (_, index) => ({ path: `/ws/F${index}.cs`, type: "contains", line: 1, module: `F${index}.cs` }));
      const analyzer = { analyze: async (file: string, options?: { projectLinks?: boolean }) => (file === "/ws/P.csproj" && options?.projectLinks ? [{ path: "/ws/a.ts", type: "import", line: 1, module: "./a" }, ...many] : []) } as unknown as SpiderDependencyAnalyzer;
      const crawler = new SpiderGraphCrawler(analyzer, () => ({ rootDir: "/ws" }));
      const graph = await crawler.crawl("/ws/P.csproj", { projectLinks: true });
      expect(graph.nodes).toHaveLength(MAX_PROJECT_CRAWL_NODES + 2);
      expect(graph.notes).toEqual([`crawl stopped at ${MAX_PROJECT_CRAWL_NODES} files reached through project links (limit); open one project for the rest`]);
      // The drawn contains leaves stay expandable; a.ts was analysed (no dependency) and the cut files are not drawn.
      expect(graph.unexpandedNodes).toHaveLength(MAX_PROJECT_CRAWL_NODES);
      expect(graph.unexpandedNodes).not.toContain("/ws/a.ts");
      const expanded = await crawler.crawlFrom("/ws/P.csproj", new Set(), 10, { projectLinks: true });
      expect(expanded.notes).toEqual(graph.notes);
      expect(expanded.unexpandedNodes).toEqual(graph.unexpandedNodes);
      expect((await crawler.crawl("/ws/P.csproj")).nodes).toEqual(["/ws/P.csproj"]);
    });
  });

  it(`cuts forward contains links at ${MAX_PROJECT_LINKS_SHOWN} with the note`, async () => {
    const big = tempFolder();
    writeFiles(big, { "p/P.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n' });
    for (let index = 0; index < MAX_PROJECT_LINKS_SHOWN + 3; index++) writeFiles(big, { [`p/F${String(index).padStart(4, "0")}.cs`]: `namespace N { class C${index} {} }\n` });
    const other = new Spider({ rootDir: big, extensionPath: process.cwd(), enableReverseIndex: true });
    try {
      await other.buildFullIndex();
      const result = await other.getProjectLinks(path.join(big, "p/P.csproj"));
      expect(result.links).toHaveLength(MAX_PROJECT_LINKS_SHOWN);
      expect(result.links.at(-1)!.path.endsWith("F0999.cs")).toBe(true);
      expect(result.notes.problems).toContain(`3 compiled files not listed (limit ${MAX_PROJECT_LINKS_SHOWN}); find_referencing_files on a .cs still returns its project`);
    } finally {
      await other.dispose();
    }
  });

  it("says the reverse list is incomplete when the index is off", async () => {
    const off = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: false });
    try {
      expect(off.findProjectLinksTo(abs("src/Core/Order.cs"))).toEqual({ links: [], notes: { problems: [PROJECT_LINKS_INCOMPLETE], info: [] }, complete: false });
    } finally {
      await off.dispose();
    }
  });

  afterAll(async () => {
    await spider.dispose();
    removeCopies();
  });
});
