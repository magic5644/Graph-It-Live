import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerState } from "../../../src/mcp/shared/state";
import { normalizePath } from "../../../src/shared/path";
import { estimateTokens } from "../../../src/shared/toon";
import {
    executeCrawlDependencyGraph,
    executeFindReferencingFiles,
} from "../../../src/mcp/tools/graph";

const createTempFile = async (dir: string, name: string, content = ""): Promise<string> => {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, content, "utf-8");
  return filePath;
};

describe("graph tools", () => {
  let tempDir: string;

  const setupWorkerState = (spiderMock: any) => {
    workerState.spider = spiderMock;
    workerState.parser = {} as any;
    workerState.resolver = {} as any;
    workerState.config = {
      rootDir: tempDir,
      excludeNodeModules: false,
      maxDepth: 3,
    };
    workerState.isReady = true;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gitl-graph-"));
  });

  afterEach(async () => {
    workerState.reset();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("executeCrawlDependencyGraph", () => {
    it("answers a skipped entry file whose name holds a control character with the skipped error, not an empty graph", async () => {
      // Windows refuses control characters in file names; U+202E is a legal format character there.
      const [odd, shown] = process.platform === "win32" ? ["\u202E", String.raw`\u{202E}`] : ["\u001B", String.raw`\u{1B}`];
      const entryFile = await createTempFile(tempDir, `Odd${odd}[31m.cs`, "class A {}");
      const spiderMock = {
        getSkippedFiles: () => [{ file: `Odd${shown}[31m.cs`, reason: "nested too deep" }],
        crawl: vi.fn(),
      };
      setupWorkerState(spiderMock);

      await expect(executeCrawlDependencyGraph({ entryFile })).rejects.toThrow(`Odd${shown}[31m.cs was skipped by the analysis: nested too deep`);
      expect(spiderMock.crawl).not.toHaveBeenCalled();
    });

    it("should crawl graph and return nodes/edges", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const depFile = path.join(tempDir, "dep.ts");

      const spiderMock = {
        config: { maxDepth: 5 },
        updateConfig: vi.fn(),
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, depFile],
          edges: [{ source: entryFile, target: depFile }],
        })),
        verifyDependencyUsage: vi.fn(async () => true),
      };

      setupWorkerState(spiderMock);

      const result = await executeCrawlDependencyGraph({
        entryFile,
        maxDepth: 2,
      });

      expect(spiderMock.updateConfig).not.toHaveBeenCalled();
      expect(spiderMock.crawl).toHaveBeenCalledWith(entryFile, { maxDepth: 2, projectLinks: true });
      expect(result.nodeCount).toBe(2);
      expect(result.edgeCount).toBe(1);
      expect(result.nodes).toHaveLength(2);
      expect(result.edges).toHaveLength(1);
      expect(result.circularDependencies).toEqual([]);
      expect(result.cycleKinds).toEqual([]);
    });

    it("tags each cycle runtime or type-only (#745)", async () => {
      const a = normalizePath(await createTempFile(tempDir, "a.ts", ""));
      const b = normalizePath(path.join(tempDir, "b.ts"));
      const c = normalizePath(path.join(tempDir, "c.ts"));
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [a, b, c],
          edges: [
            { source: a, target: b, typeOnly: true }, { source: b, target: a, typeOnly: true },
            { source: b, target: c }, { source: c, target: b, typeOnly: true },
          ],
        })),
      });

      const result = await executeCrawlDependencyGraph({ entryFile: a });

      const kinds = Object.fromEntries(result.circularDependencies.map((cycle, index) => [cycle.map((file) => path.basename(file)).join(">"), result.cycleKinds[index]]));
      expect(kinds).toEqual({ "a.ts>b.ts>a.ts": "type-only", "b.ts>c.ts>b.ts": "runtime" });
    });

    it("should populate hubScore on each returned node", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const depFile = await createTempFile(tempDir, "dep.ts", "");

      const spiderMock = {
        config: { maxDepth: 5 },
        updateConfig: vi.fn(),
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, depFile],
          edges: [{ source: entryFile, target: depFile }],
        })),
        verifyDependencyUsage: vi.fn(async () => true),
      };

      setupWorkerState(spiderMock);

      const result = await executeCrawlDependencyGraph({ entryFile });

      // computeNodeMetadata attache toujours hubScore (même 0)
      for (const node of result.nodes) {
        expect(node).toHaveProperty("hubScore");
        expect(typeof node.hubScore).toBe("number");
      }
    });

    it("should assign distinct communityIds to nodes in different directories", async () => {
      // Crée deux fichiers dans des sous-dossiers différents pour forcer des communautés distinctes
      const subDirA = path.join(tempDir, "moduleA");
      const subDirB = path.join(tempDir, "moduleB");
      await fs.mkdir(subDirA);
      await fs.mkdir(subDirB);

      const fileA = await createTempFile(subDirA, "index.ts", "");
      const fileB = await createTempFile(subDirB, "index.ts", "");

      const spiderMock = {
        config: { maxDepth: 5 },
        updateConfig: vi.fn(),
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [fileA, fileB],
          edges: [],
        })),
        verifyDependencyUsage: vi.fn(async () => true),
      };

      setupWorkerState(spiderMock);

      const result = await executeCrawlDependencyGraph({ entryFile: fileA });

      // Les deux nodes doivent avoir un communityId défini
      for (const node of result.nodes) {
        expect(node).toHaveProperty("communityId");
        expect(typeof node.communityId).toBe("number");
      }

      // Les communityIds des deux nodes doivent être distincts (dossiers différents)
      const communityIds = result.nodes.map((n) => n.communityId);
      expect(communityIds[0]).not.toBe(communityIds[1]);
    });

    it("should group imported files together with communityMode louvain", async () => {
      const subDirA = path.join(tempDir, "moduleA");
      const subDirB = path.join(tempDir, "moduleB");
      await fs.mkdir(subDirA);
      await fs.mkdir(subDirB);
      const fileA = await createTempFile(subDirA, "index.ts", "");
      const fileB = await createTempFile(subDirB, "index.ts", "");
      setupWorkerState({
        config: { maxDepth: 5 },
        updateConfig: vi.fn(),
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({ nodes: [fileA, fileB], edges: [{ source: fileA, target: fileB }] })),
        verifyDependencyUsage: vi.fn(async () => true),
      });

      const byFolder = await executeCrawlDependencyGraph({ entryFile: fileA });
      const structural = await executeCrawlDependencyGraph({ entryFile: fileA, communityMode: "louvain" });

      expect(byFolder.nodes[0].communityId).not.toBe(byFolder.nodes[1].communityId);
      expect(structural.nodes.map((node) => node.communityId)).toEqual([1, 1]);
      expect(structural.nodes[0].communityKey).toBe(structural.nodes[1].communityKey);
    });

    it("should bound concurrent usage verification and preserve edge order", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const nodes = Array.from({ length: 21 }, (_, index) =>
        index === 0 ? entryFile : path.join(tempDir, `dep-${index}.ts`),
      );
      const edges = nodes.slice(1).map((target) => ({ source: entryFile, target }));
      let active = 0;
      let maximumActive = 0;
      const spiderMock = {
        config: { maxDepth: 5 },
        updateConfig: vi.fn(),
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({ nodes, edges })),
        verifyDependencyUsage: vi.fn(async () => {
          active++;
          maximumActive = Math.max(maximumActive, active);
          await Promise.resolve();
          active--;
          return true;
        }),
      };
      setupWorkerState(spiderMock);

      const result = await executeCrawlDependencyGraph({ entryFile, onlyUsed: true });

      expect(maximumActive).toBeLessThanOrEqual(8);
      expect(result.edges.map((edge) => edge.target)).toEqual(edges.map((edge) => edge.target));
    });

    it("should reject onlyUsed before verifying an unbounded graph", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const edges = Array.from({ length: 5_001 }, (_, index) => ({
        source: entryFile,
        target: path.join(tempDir, `dep-${index}.ts`),
      }));
      const spiderMock = {
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, ...edges.map((edge) => edge.target)],
          edges,
        })),
        verifyDependencyUsage: vi.fn(),
      };
      setupWorkerState(spiderMock);

      await expect(
        executeCrawlDependencyGraph({ entryFile, onlyUsed: true }),
      ).rejects.toThrow("onlyUsed supports at most 5000 edges");
      expect(spiderMock.verifyDependencyUsage).not.toHaveBeenCalled();
    });
  });

  describe("tokenBudget", () => {
    const manyFiles = () => Array.from({ length: 300 }, (_, i) => path.join(tempDir, `dep-${i}.ts`));

    it("cuts crawl nodes to the budget and keeps only edges between kept nodes", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const deps = manyFiles();
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, ...deps],
          edges: deps.map((dep) => ({ source: entryFile, target: dep })),
        })),
      });

      const result = await executeCrawlDependencyGraph({ entryFile, tokenBudget: 1_000 });

      expect(result.truncated).toBe(true);
      expect(result.nodeCount).toBe(301);
      expect(result.nodes.length).toBeGreaterThan(0);
      expect(result.nodes.length).toBeLessThan(301);
      expect(result.nodes[0]?.path).toBe(normalizePath(entryFile));
      expect(result.omitted).toEqual({
        nodes: 301 - result.nodes.length,
        edges: 300 - result.edges.length,
        cycles: 0,
      });
      const kept = new Set(result.nodes.map((node) => node.path));
      expect(result.edges.length).toBe(result.nodes.length - 1);
      expect(result.edges.every((edge) => (
        kept.has(normalizePath(edge.source)) && kept.has(normalizePath(edge.target))
      ))).toBe(true);
      expect(estimateTokens(JSON.stringify(result))).toBeLessThanOrEqual(1_000);
    });

    it("keeps edges whose raw paths differ from the normalized node paths", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const windowsStyle = (filePath: string) => filePath.replaceAll("/", "\\");
      const deps = manyFiles().slice(0, 3);
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, ...deps],
          edges: deps.map((dep) => ({ source: windowsStyle(entryFile), target: windowsStyle(dep) })),
        })),
      });

      const result = await executeCrawlDependencyGraph({ entryFile, tokenBudget: 4_000 });

      expect(result.truncated).toBe(false);
      expect(result.edges).toHaveLength(3);
    });

    it("returns every node and edge once across nextOffset pages", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const deps = manyFiles();
      const graphEdges = [
        ...deps.map((dep) => ({ source: entryFile, target: dep })),
        ...deps.slice(1).map((dep, index) => ({ source: dep, target: deps[index] })),
      ];
      setupWorkerState({ getSkippedFiles: () => [], getFileOwners: () => undefined, crawl: vi.fn(() => Promise.resolve({ nodes: [entryFile, ...deps], edges: graphEdges })) });

      const seenNodes: string[] = [];
      const seenEdges: string[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const page = await executeCrawlDependencyGraph({ entryFile, offset, tokenBudget: 1_000 });
        expect(estimateTokens(JSON.stringify(page))).toBeLessThanOrEqual(1_000);
        seenNodes.push(...page.nodes.map((node) => node.path));
        seenEdges.push(...page.edges.map((edge) => `${edge.source}>${edge.target}`));
        offset = page.nextOffset;
        pages += 1;
      }

      expect(pages).toBeGreaterThan(1);
      expect(new Set(seenNodes).size).toBe(301);
      expect(seenNodes).toHaveLength(301);
      expect(new Set(seenEdges).size).toBe(graphEdges.length);
      expect(seenEdges).toHaveLength(graphEdges.length);
    });

    it("returns the whole crawl with tokenBudget 0", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const deps = manyFiles();
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, ...deps],
          edges: deps.map((dep) => ({ source: entryFile, target: dep })),
        })),
      });

      const result = await executeCrawlDependencyGraph({ entryFile, tokenBudget: 0 });

      expect(result.nodes).toHaveLength(301);
      expect(result.edges).toHaveLength(300);
      expect(result.nextOffset).toBeUndefined();
      expect(result.truncated).toBe(false);
    });

    it("throws when the budget cannot hold a single node", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const cycle = Array.from({ length: 200 }, (_, i) => path.join(tempDir, `long-cycle-member-${i}.ts`));
      setupWorkerState({
        // The cycle members are not crawl nodes, so the cycle stays on the first page.
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile],
          edges: cycle.map((file, i) => ({ source: file, target: cycle[(i + 1) % cycle.length] })),
        })),
      });

      await expect(executeCrawlDependencyGraph({ entryFile, tokenBudget: 500 })).rejects.toThrow(RangeError);
    });

    it("pages cycles with their last listed file so a long cycle does not block the first page (#769)", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const cycle = Array.from({ length: 200 }, (_, i) => path.join(tempDir, `long-cycle-member-${i}.ts`));
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, ...cycle],
          edges: [
            { source: entryFile, target: cycle[0] },
            ...cycle.map((file, i) => ({ source: file, target: cycle[(i + 1) % cycle.length] })),
          ],
        })),
      });

      const first = await executeCrawlDependencyGraph({ entryFile, tokenBudget: 4000 });
      expect(first).toMatchObject({ cycleCount: 1, circularDependencies: [], cycleKinds: [], truncated: true });
      expect(first.omitted?.cycles).toBe(1);

      const pages = [first];
      while (pages.at(-1)!.nextOffset !== undefined) {
        pages.push(await executeCrawlDependencyGraph({ entryFile, offset: pages.at(-1)!.nextOffset, limit: 300, tokenBudget: 0 }));
      }
      expect(pages.flatMap((page) => page.circularDependencies)).toHaveLength(1);
      expect(pages.flatMap((page) => page.cycleKinds)).toEqual(["runtime"]);
    });

    it("marks a limited page truncated with its nextOffset, and refuses an offset past the end (#769)", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const deps = manyFiles().slice(0, 3);
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({ nodes: [entryFile, ...deps], edges: deps.map((dep) => ({ source: entryFile, target: dep })) })),
      });

      expect(await executeCrawlDependencyGraph({ entryFile, limit: 1 })).toMatchObject({ truncated: true, nextOffset: 1 });
      expect(await executeCrawlDependencyGraph({ entryFile, offset: 3 })).toMatchObject({ truncated: false });
      await expect(executeCrawlDependencyGraph({ entryFile, offset: 4 }))
        .rejects.toThrow("offset 4 is past the end: 4 nodes, last offset 3.");
    });

    it("reports truncated=false when the crawl fits the budget", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      setupWorkerState({ getSkippedFiles: () => [], getFileOwners: () => undefined, crawl: vi.fn(() => Promise.resolve({ nodes: [entryFile], edges: [] })) });

      const result = await executeCrawlDependencyGraph({ entryFile, tokenBudget: 4_000 });

      expect(result.truncated).toBe(false);
      expect(result.omitted).toEqual({ nodes: 0, edges: 0, cycles: 0 });
    });

    it("returns the full crawl without budget metadata when no tokenBudget is given", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const deps = manyFiles();
      setupWorkerState({
        getSkippedFiles: () => [], getFileOwners: () => undefined,
        crawl: vi.fn(async () => ({
          nodes: [entryFile, ...deps],
          edges: deps.map((dep) => ({ source: entryFile, target: dep })),
        })),
      });

      const result = await executeCrawlDependencyGraph({ entryFile });

      expect(result.nodes).toHaveLength(301);
      expect(result.truncated).toBe(false);
      expect(result.omitted).toBeUndefined();
    });
  });

  describe("executeFindReferencingFiles", () => {
    it("should return empty array when reverse index has no entries for target", async () => {
      const targetFile = await createTempFile(tempDir, "target.ts", "");

      const spiderMock = {
        findReferencingFilesThroughBarrels: vi.fn(async () => []),
      };

      setupWorkerState(spiderMock);

      const result = await executeFindReferencingFiles({ targetPath: targetFile });

      expect(result.referencingFileCount).toBe(0);
      expect(result.referencingFiles).toEqual([]);
    });

    it("should return referencing files with relative paths", async () => {
      const targetFile = await createTempFile(tempDir, "target.ts", "");
      const refFile = path.join(tempDir, "ref.ts");

      const spiderMock = {
        findReferencingFilesThroughBarrels: vi.fn(async () => [
          {
            path: refFile,
            type: "import",
            line: 1,
            module: "./target",
            typeOnly: true,
          },
          { path: path.join(tempDir, "main.ts"), type: "import", line: 2, module: "./ref", via: refFile },
        ]),
      };

      setupWorkerState(spiderMock);

      const result = await executeFindReferencingFiles({ targetPath: targetFile });

      expect(result.referencingFileCount).toBe(2);
      expect(result.referencingFiles).toEqual([
        { path: refFile, relativePath: "ref.ts", type: "import", line: 1, module: "./target", typeOnly: true },
        { path: path.join(tempDir, "main.ts"), relativePath: "main.ts", type: "import", line: 2, module: "./ref", via: "ref.ts" },
      ]);
    });
  });
});
