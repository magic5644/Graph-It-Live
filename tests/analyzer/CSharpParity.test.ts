import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { treeAnalyzer } from "@/analyzer/architecture/architectureReview";
import { LanguageService } from "@/analyzer/LanguageService";
import { Spider } from "@/analyzer/Spider";
import { workerState } from "@/mcp/shared/state";
import { executeAnalyzeDependencies } from "@/mcp/tools/analysis";
import { CSHARP_FIXTURES, csFiles, fixturePath, reverseEdges } from "./csharpHarness";

/** AC21.1: the main thread, the index worker, the review-pr tree reader and the MCP tool give the same C# edges (the CLI: tests/cli/csharpTypes.e2e.test.ts). */
const WORKER = path.resolve(__dirname, "../../dist/indexerWorker.js");
const byName = (a: string, b: string) => a.localeCompare(b);
const fixtures = fs.readdirSync(CSHARP_FIXTURES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

const rel = (root: string, file: string) => path.relative(root, file).replaceAll("\\", "/");

describe.skipIf(!fs.existsSync(WORKER))("C# edges are the same on every process (AC21.1)", { timeout: 120_000 }, () => {
  const open: Spider[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((spider) => spider.dispose()));
    workerState.reset();
  });

  it("covers the fixtures", () => {
    expect(fixtures.length).toBeGreaterThan(30);
  });

  it.each(fixtures)("%s", async (name) => {
    const root = fixturePath(name);
    const files = csFiles(root);
    const pairsOf = (entries: Array<[string, string[]]>) => entries.flatMap(([source, targets]) => targets.map((target) => `${source} -> ${target}`)).sort(byName);

    const main = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: false });
    open.push(main);
    const mainThread = pairsOf(await Promise.all(files.map(async (file): Promise<[string, string[]]> => [file, (await main.analyze(path.join(root, file))).map((dep) => rel(root, dep.path))])));

    const tree = treeAnalyzer(root, process.cwd());
    const review = pairsOf(await Promise.all(files.map(async (file): Promise<[string, string[]]> => [file, (await tree(path.join(root, file))).map((dep) => rel(root, dep.path))])));

    const indexed = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    open.push(indexed);
    await indexed.buildFullIndexInWorker(WORKER);
    const reverse = await reverseEdges(indexed, root);
    const worker = pairsOf(Object.entries(reverse).flatMap(([target, sources]) => sources.map((source): [string, string[]] => [source, [target]])));

    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50, extensionPath: process.cwd() };
    workerState.spider = main;
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.isReady = true;
    const mcp = pairsOf(await Promise.all(files.map(async (file): Promise<[string, string[]]> => [file, (await executeAnalyzeDependencies({ filePath: path.join(root, file) })).dependencies.map((dep) => rel(root, dep.path))])));
    LanguageService.releaseWorkspace(root);

    expect(review).toEqual(mainThread);
    expect(worker).toEqual(mainThread);
    expect(mcp).toEqual(mainThread);
  });
});
