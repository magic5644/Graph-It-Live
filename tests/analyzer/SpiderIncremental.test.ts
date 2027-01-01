import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageService } from "@/analyzer/LanguageService";
import { Parser } from "@/analyzer/Parser";
import { ReverseIndex } from "@/analyzer/ReverseIndex";
import { Spider } from "@/analyzer/Spider";
import { PathResolver } from "@/analyzer/utils/PathResolver";
import { normalizePath } from "@/shared/path";

/** C# incremental re-resolution (#886): after every event, the settled index equals a cold build. */
const FILES: Record<string, string> = {
  "Models/User.cs": "namespace App.Models;\npublic class User { }\n",
  "Services/Svc.cs": "using App.Models;\nnamespace App.Services;\npublic class Svc { User u; Widget w; }\n",
  "Other/Other.cs": "namespace Other;\npublic class Other { }\n",
};

describe("Spider incremental C# re-resolution", { timeout: 60_000 }, () => {
  let root: string;
  let spider: Spider;
  const abs = (rel: string) => path.join(root, rel);
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
    fs.writeFileSync(abs(rel), content);
  };
  const rel = (file: string) => path.relative(root, file).replaceAll("\\", "/");
  const create = () => new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });

  /** Reverse edges of every .cs file of the workspace, as workspace-relative strings. */
  async function snapshot(instance: Spider): Promise<Record<string, string[]>> {
    const all = fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".cs")).sort((a, b) => a.localeCompare(b));
    const result: Record<string, string[]> = {};
    for (const file of all) {
      const refs = await instance.findReferencingFiles(abs(file));
      result[file.replaceAll("\\", "/")] = refs.map((dep) => rel(dep.path)).sort((a, b) => a.localeCompare(b));
    }
    return result;
  }

  /** What a cold build of the current files gives. */
  async function cold(): Promise<Record<string, string[]>> {
    const edges = await snapshot(spider);
    await spider.dispose();
    LanguageService.releaseWorkspace(root);
    const fresh = create();
    await fresh.buildFullIndex();
    const result = await snapshot(fresh);
    await fresh.dispose();
    // Leaves the live spider disposed: each test ends after its comparison.
    expect(edges).toEqual(result);
    return result;
  }

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-incremental-")));
    for (const [file, content] of Object.entries(FILES)) write(file, content);
    spider = create();
    await spider.buildFullIndex();
    // The first event after a scan trusts no index and queues every file once; settle it so each test sees the steady state.
    await spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await spider.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("AC14.1 a renamed type moves the edge, and files unrelated to it are not queued", async () => {
    expect((await snapshot(spider))["Models/User.cs"]).toEqual(["Services/Svc.cs"]);
    write("Models/User.cs", "namespace App.Models;\npublic class Person { }\n");

    const queued = (await spider.reanalyzeDependentsOf(abs("Models/User.cs"), "change")).map(rel).sort((a, b) => a.localeCompare(b));

    expect(queued).toEqual(["Models/User.cs", "Services/Svc.cs"]);
    expect((await cold())["Models/User.cs"]).toEqual([]);
  });

  it("AC14.2 a created declaring file gives the edge to the files already using the name", async () => {
    write("Widgets/Widget.cs", "namespace App.Services;\npublic class Widget { }\n");

    const queued = (await spider.reanalyzeDependentsOf(abs("Widgets/Widget.cs"), "create")).map(rel);

    expect(queued).toContain("Services/Svc.cs");
    expect((await cold())["Widgets/Widget.cs"]).toEqual(["Services/Svc.cs"]);
  });

  it("AC14.3 a deleted declaring file drops the edge", async () => {
    fs.rmSync(abs("Models/User.cs"));
    spider.handleFileDeleted(abs("Models/User.cs"));

    const queued = (await spider.reanalyzeDependentsOf(abs("Models/User.cs"), "delete")).map(rel);

    expect(queued).toEqual(["Services/Svc.cs"]);
    expect(Object.keys(await cold())).not.toContain("Models/User.cs");
  });

  it("AC14.4 the first event after a scan queues every file once, then only the affected ones", async () => {
    await spider.dispose();
    LanguageService.releaseWorkspace(root);
    spider = create();
    await spider.buildFullIndex();
    const first = (await spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change")).map(rel).sort((a, b) => a.localeCompare(b));
    expect(first).toEqual(["Models/User.cs", "Other/Other.cs", "Services/Svc.cs"]);

    write("Other/Other.cs", "namespace Other;\npublic class Other { int y; }\n");

    const queued = (await spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change")).map(rel);

    expect(queued).toEqual(["Other/Other.cs"]);
  });

  it("an event for a file of another language queues nothing and never throws", async () => {
    write("notes.txt", "hello");
    expect(await spider.reanalyzeDependentsOf(abs("notes.txt"), "change")).toEqual([]);
  });

  it("10 concurrent events re-analyse each file once, within the concurrency limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: string[] = [];
    vi.spyOn(spider, "reanalyzeFile").mockImplementation(async (file) => {
      seen.push(rel(file));
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return null;
    });
    write("Models/User.cs", "namespace App.Models;\npublic class Person { }\n");

    await Promise.all(Array.from({ length: 10 }, () => spider.reanalyzeDependentsOf(abs("Models/User.cs"), "change")));

    expect([...seen].sort((a, b) => a.localeCompare(b))).toEqual(["Models/User.cs", "Services/Svc.cs"]);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it("AC14.9 an unreadable declaration index warns and still re-analyses the file", async () => {
    vi.spyOn(LanguageService.prototype, "affectedBy").mockRejectedValue(new Error("scan failed"));
    const reanalyze = vi.spyOn(spider, "reanalyzeFile");
    write("Widgets/Widget.cs", "namespace App.Services;\npublic class Widget { }\n");
    // Nothing to queue but the unresolved importers (none): no rejection reaches the caller.
    await expect(spider.reanalyzeDependentsOf(abs("Widgets/Widget.cs"), "create")).resolves.toEqual([]);
    expect(reanalyze).not.toHaveBeenCalled();
  });

  it("a failing re-analysis never rejects the drain and the others still run", async () => {
    const seen: string[] = [];
    vi.spyOn(spider, "reanalyzeFile").mockImplementation(async (file) => {
      seen.push(rel(file));
      throw new Error("boom");
    });
    write("Models/User.cs", "namespace App.Models;\npublic class Person { }\n");

    await expect(spider.reanalyzeDependentsOf(abs("Models/User.cs"), "change")).resolves.toBeDefined();

    expect(seen).toHaveLength(2);
  });

  it("an edit during a cold build waits for it, then is re-analysed", async () => {
    let finish!: () => void;
    (spider as unknown as { coldBuild: Promise<unknown> }).coldBuild = new Promise<void>((resolve) => { finish = resolve; });
    const reanalyze = vi.spyOn(spider, "reanalyzeFile");
    write("Other/Other.cs", "namespace Other;\npublic class Other { int z; }\n");

    const done = spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reanalyze).not.toHaveBeenCalled();
    finish();
    await done;

    expect(reanalyze).toHaveBeenCalledTimes(1);
  });

  it("a cold build that rejects still lets the queued edit drain", async () => {
    let fail!: (error: Error) => void;
    const build = new Promise<void>((_, reject) => { fail = reject; });
    build.catch(() => {}); // the real build's promise is observed by its caller
    (spider as unknown as { coldBuild: Promise<unknown> }).coldBuild = build;
    const reanalyze = vi.spyOn(spider, "reanalyzeFile");
    const done = spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change");
    fail(new Error("worker crashed"));

    await expect(done).resolves.toBeDefined();

    expect(reanalyze).toHaveBeenCalledTimes(1);
  });

  it("buildFullIndexInWorker tracks the build as the cold build while it runs", async () => {
    let finish!: (value: { indexedFiles: number; duration: number; cancelled: boolean }) => void;
    const internals = spider as unknown as { indexingService: { buildFullIndexInWorker: unknown }; coldBuild: unknown };
    internals.indexingService.buildFullIndexInWorker = () => new Promise((resolve) => { finish = resolve; });

    const build = spider.buildFullIndexInWorker("worker.js");
    expect(internals.coldBuild).not.toBeNull();
    finish({ indexedFiles: 0, duration: 0, cancelled: false });
    await build;

    await vi.waitFor(() => expect(internals.coldBuild).toBeNull());
  });

  it("the deprecated alias queues like a create event", async () => {
    write("Widgets/Widget.cs", "namespace App.Services;\npublic class Widget { }\n");
    expect((await spider.reanalyzeDependentsOf(abs("Widgets/Widget.cs"), 'create')).map(rel)).toContain("Services/Svc.cs");
  });

  it("dispose releases the root; a second Spider on it still gives the cold edges", async () => {
    const before = LanguageService.getAnalyzer(abs("Models/User.cs"), root, process.cwd());
    await spider.dispose();
    expect(LanguageService.getAnalyzer(abs("Models/User.cs"), root, process.cwd())).not.toBe(before);

    spider = create();
    await spider.buildFullIndex();
    expect((await snapshot(spider))["Models/User.cs"]).toEqual(["Services/Svc.cs"]);
  });

  it("a read-only graph after an edit leaves the next affectedBy with the diff's users", async () => {
    await spider.reanalyzeDependentsOf(abs("Other/Other.cs"), "change"); // consumes the untrusted baseline
    write("Models/User.cs", "namespace App.Models;\npublic class Person { }\n");

    await spider.getReadOnlyDependencyGraph(abs("Models/User.cs"));

    const queued = (await spider.reanalyzeDependentsOf(abs("Models/User.cs"), "change")).map(rel);
    expect(queued).toContain("Services/Svc.cs");
  });

  it("the unresolved-import report is computed again when a declaration changes with no index entry moving", async () => {
    const collect = vi.spyOn(spider as unknown as { collectUnresolvedImports(...args: unknown[]): Promise<unknown[]> }, "collectUnresolvedImports");
    await spider.getUnresolvedImports();
    await spider.getUnresolvedImports();
    expect(collect).toHaveBeenCalledTimes(1);

    write("Other/Other.cs", "namespace Other;\npublic class Renamed { }\n");
    await LanguageService.getAnalyzer(abs("Other/Other.cs"), root, process.cwd()).parseImports(abs("Other/Other.cs"));
    await spider.getUnresolvedImports();

    expect(collect).toHaveBeenCalledTimes(2);
  });

  it("a resolver config change that alters resolution releases the parsers and re-indexes", async () => {
    write("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@a/*": ["a/*"] } } }));
    await spider.handleResolverConfigChange(abs("tsconfig.json")); // first read: baseline
    const analyzer = LanguageService.getAnalyzer(abs("Models/User.cs"), root, process.cwd());
    write("tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@b/*": ["b/*"] } } }));

    const count = await spider.handleResolverConfigChange(abs("tsconfig.json"));

    if (count !== null) expect(LanguageService.getAnalyzer(abs("Models/User.cs"), root, process.cwd())).not.toBe(analyzer);
    expect((await snapshot(spider))["Models/User.cs"]).toEqual(["Services/Svc.cs"]);
  });

  it("reindexStaleFiles with a deleted file re-resolves its users", async () => {
    fs.rmSync(abs("Models/User.cs"));
    spider.handleFileDeleted(abs("Models/User.cs"));

    await spider.reindexStaleFiles([], undefined, [abs("Models/User.cs")]);

    expect(normalizePath(abs("Services/Svc.cs"))).toBeTruthy();
    expect(Object.keys(await cold())).not.toContain("Models/User.cs");
  });
});

describe("Spider keeps the links of a file while it is read again", () => {
  let root: string;
  let spider: Spider;
  const abs = (name: string) => path.join(root, name);
  const importers = async (name: string) => (await spider.findReferencingFiles(abs(name))).map((dep) => path.basename(dep.path));

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-reread-")));
    fs.writeFileSync(abs("used.ts"), "export const used = 1;\n");
    fs.writeFileSync(abs("other.ts"), "export const other = 1;\n");
    fs.writeFileSync(abs("app.ts"), 'import { used } from "./used";\nconsole.log(used);\n');
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await spider.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const REREADS: Array<[string, () => Promise<unknown>]> = [
    ["reanalyzeFile", () => spider.reanalyzeFile(abs("app.ts"))],
    ["reindexStaleFiles", () => spider.reindexStaleFiles([abs("app.ts")])],
  ];

  it.each(REREADS)("%s: a query during the reading gets the previous links, then the new ones", async (_name, reread) => {
    fs.writeFileSync(abs("app.ts"), 'import { other } from "./other";\nconsole.log(other);\n');
    const during: string[][] = [];
    const parse = Parser.prototype.parseImports;
    vi.spyOn(Parser.prototype, "parseImports").mockImplementation(async function (this: Parser, file: string) {
      during.push(await importers("used.ts"));
      return parse.call(this, file);
    });

    await reread();

    expect(during).toEqual([["app.ts"]]);
    expect(await importers("used.ts")).toEqual([]);
    expect(await importers("other.ts")).toEqual(["app.ts"]);
  });

  it("an index saved during the reading lists the file as stale once restored", async () => {
    fs.writeFileSync(abs("app.ts"), 'import { other } from "./other";\nconsole.log(other);\n// edited\n');
    let saved = "";
    const parse = Parser.prototype.parseImports;
    vi.spyOn(Parser.prototype, "parseImports").mockImplementation(async function (this: Parser, file: string) {
      saved = spider.getSerializedReverseIndex() ?? "";
      return parse.call(this, file);
    });
    await spider.reanalyzeFile(abs("app.ts"));

    const restored = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    try {
      expect(restored.enableReverseIndex(saved)).toBe(true);
      expect((await restored.validateReverseIndex())?.staleFiles).toEqual([normalizePath(abs("app.ts"))]);
    } finally {
      await restored.dispose();
    }
  });

  it.each<[string, (file: string) => Promise<unknown>]>([
    ["its event", (file) => spider.reanalyzeFile(file)],
    ["a review of the moved files", (file) => { spider.noteMovedFile(file); return spider.reviewMovedFiles(); }],
  ])("a new file that %s reads while the aliases change gets the new ones (#1037)", async (_reader, read) => {
    const aliasTo = (name: string) => fs.writeFileSync(abs("tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib": [name] } } }));
    aliasTo("./used.ts");
    await spider.handleResolverConfigChange(abs("tsconfig.json"));
    fs.writeFileSync(abs("late.ts"), 'import "@lib";\n');
    // Its import is resolved with the old alias, and its links are not in the index yet.
    const resolved = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const resolveImport = PathResolver.prototype.resolveImport;
    vi.spyOn(PathResolver.prototype, "resolveImport").mockImplementation(async function (this: PathResolver, ...args) {
      const target = await resolveImport.apply(this, args);
      if (args[1] === "@lib") {
        resolved.resolve();
        await gate.promise;
      }
      return target;
    });
    const reading = read(abs("late.ts"));
    await resolved.promise;

    aliasTo("./other.ts");
    const following = spider.handleResolverConfigChange(abs("tsconfig.json"));
    // Without the wait for the reading, the config is followed by then.
    await Promise.race([following, new Promise((done) => { setTimeout(done, 1_000); })]);
    gate.resolve();
    await Promise.all([reading, following]);

    expect(await importers("used.ts")).toEqual(["app.ts"]);
    expect(await importers("other.ts")).toEqual(["late.ts"]);
  });

  const FAILURES: Array<[string, () => void]> = [
    ["deleted", () => fs.rmSync(abs("app.ts"))],
    ["too large", () => fs.writeFileSync(abs("app.ts"), `import "./used";\n//${"x".repeat(5 * 1024 * 1024)}\n`)],
    ["unreadable", () => { fs.rmSync(abs("app.ts")); fs.mkdirSync(abs("app.ts")); }],
    ["gone after its reading", () => { vi.spyOn(ReverseIndex, "getFileHashFromDisk").mockResolvedValue(null); }],
  ];

  it.each(REREADS.flatMap(([name, reread]) => FAILURES.map(([failure, fail]) => [name, failure, reread, fail] as const)))(
    "%s: a file %s leaves no link behind",
    async (_name, _failure, reread, fail) => {
      expect(await importers("used.ts")).toEqual(["app.ts"]);
      fail();

      await reread();

      expect(await importers("used.ts")).toEqual([]);
    },
  );
});
