import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { IndexCache } from "@/analyzer/cache/IndexCache";
import { ensureCallGraphReady } from "@/mcp/tools/callgraph";
import { workerState } from "@/mcp/shared/state";
import { normalizePath } from "@/shared/path";

/** Package root holding dist/wasm and dist/queries. */
const EXTENSION_PATH = path.resolve(__dirname, "..", "..");
const HAS_WASM = fs.existsSync(path.join(EXTENSION_PATH, "dist", "wasm", "sqljs.wasm"));

describe.runIf(HAS_WASM)("call graph cache", () => {
  let tmpDir: string;
  let cacheDir: string;

  const write = (relPath: string, content: string): void => {
    const filePath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  };

  const configure = async (withCache: boolean): Promise<void> => {
    workerState.callGraphIndexer = null;
    workerState.callGraphIndexedRoot = null;
    workerState.config = {
      rootDir: tmpDir,
      excludeNodeModules: true,
      maxDepth: 50,
      extensionPath: EXTENSION_PATH,
    };
    workerState.indexCache = withCache ? await IndexCache.open(tmpDir) : null;
  };

  /** One process: index and let the call-graph service persist its database. */
  const indexOnce = async (withCache = true): Promise<void> => {
    await configure(withCache);
    await ensureCallGraphReady();
  };

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cg-")));
    cacheDir = path.join(tmpDir, ".graph-it", "cache");
    write("package.json", "{}");
    write("src/b.ts", "export function b() { return 1; }\n");
    for (let i = 0; i < 12; i++) {
      write(`src/f${i}.ts`, `import { b } from "./b";\nexport function f${i}() { return b(); }\n`);
    }
  });

  afterEach(() => {
    workerState.reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists a reloadable database", async () => {
    await indexOnce();

    expect(fs.existsSync(path.join(cacheDir, "callgraph.db"))).toBe(true);
    const before = workerState.callGraphIndexer?.getIndexSnapshot().files.length ?? 0;
    expect(before).toBe(13);

    await indexOnce();
    expect(workerState.callGraphIndexer?.getIndexSnapshot().files).toHaveLength(13);
  });

  it("keeps the in-memory index usable when cache persistence fails", async () => {
    // A plain file where .graph-it/ belongs makes every write fail on every OS.
    fs.writeFileSync(path.dirname(cacheDir), "file");

    await expect(indexOnce()).resolves.toBeUndefined();

    expect(workerState.callGraphIndexer?.getIndexSnapshot().files).toHaveLength(13);
    expect(fs.existsSync(path.join(cacheDir, "callgraph.db"))).toBe(false);
  });

  it("re-extracts only what changed on a warm run", async () => {
    await indexOnce();

    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    try {
      await indexOnce();
      expect(extractFile).not.toHaveBeenCalled();

      extractFile.mockClear();
      write("src/f0.ts", 'import { b } from "./b";\nexport function f0() { return b() + 1; }\n');
      await indexOnce();
      // The changed file, plus any importer of it (none here).
      expect(extractFile).toHaveBeenCalledTimes(1);
    } finally {
      extractFile.mockRestore();
    }
  });

  it("also re-extracts importers of a changed file", async () => {
    await indexOnce();
    // Stand in for the warm Spider reverse index: f1.ts imports f0.ts.
    const importer = path.join(tmpDir, "src/f1.ts");
    const findImportersOfFiles = async (files: readonly string[]) => (files.some((file) => file.endsWith("f0.ts")) ? [normalizePath(importer)] : []);
    workerState.spider = { findImportersOfFiles } as unknown as typeof workerState.spider;

    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    try {
      write("src/f0.ts", 'import { b } from "./b";\nexport function f0() { return b() + 1; }\n');
      await indexOnce();

      const extracted = extractFile.mock.calls.map(([filePath]) => filePath);
      expect(extracted).toHaveLength(2);
      expect(extracted).toContain(normalizePath(importer));
    } finally {
      extractFile.mockRestore();
    }
  });

  it("searches the importers of all the changed files once (#997)", async () => {
    await indexOnce();
    const findImportersOfFiles = vi.fn(async (_files: readonly string[]) => []);
    workerState.spider = { findImportersOfFiles } as unknown as typeof workerState.spider;
    const changed = ["src/f0.ts", "src/f2.ts"];
    for (const file of changed) write(file, "export const edited = true;\n");

    await indexOnce();

    expect(findImportersOfFiles).toHaveBeenCalledTimes(1);
    expect(findImportersOfFiles.mock.calls[0][0]).toEqual(changed.map((file) => normalizePath(path.join(tmpDir, file))));
  });

  it("drops a file deleted between runs", async () => {
    await indexOnce();
    fs.rmSync(path.join(tmpDir, "src/f0.ts"));

    await indexOnce();

    const files = workerState.callGraphIndexer?.getIndexSnapshot().files ?? [];
    expect(files).toHaveLength(12);
    expect(files.some((f) => f.path.endsWith("f0.ts"))).toBe(false);
  });

  it("removes old symbols when a changed file becomes empty", async () => {
    await indexOnce();
    write("src/f0.ts", "// no symbols remain\n");
    const changedAt = new Date(Date.now() + 1_000);
    fs.utimesSync(path.join(tmpDir, "src/f0.ts"), changedAt, changedAt);

    await indexOnce();

    const snapshot = workerState.callGraphIndexer!.getIndexSnapshot();
    expect(snapshot.nodes.some(node => node.name === "f0")).toBe(false);
    expect(snapshot.edges.some(edge => edge.sourceId.includes("f0.ts"))).toBe(false);
    expect(workerState.callGraphIndexer!.getFileRecord(normalizePath(path.join(tmpDir, "src/f0.ts")))).not.toBeNull();
  });

  it("rebuilds everything when churn passes the threshold", async () => {
    await indexOnce();
    for (let i = 0; i < 6; i++) {
      write(`src/extra${i}.ts`, `import { b } from "./b";\nexport function e${i}() { return b(); }\n`);
    }

    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    try {
      await indexOnce();
      expect(extractFile).toHaveBeenCalledTimes(19);
    } finally {
      extractFile.mockRestore();
    }
  });

  it("indexes from scratch when no cache is configured", async () => {
    await indexOnce();

    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    try {
      await indexOnce(false);
      expect(extractFile).toHaveBeenCalledTimes(13);
    } finally {
      extractFile.mockRestore();
    }
  });

  it("waits for another process indexing the call graph, then restores its database", async () => {
    await indexOnce();
    const lockPath = path.join(cacheDir, "index.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, acquiredAt: Date.now() }));
    setTimeout(() => fs.rmSync(lockPath), 300);

    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    try {
      await indexOnce();
      expect(extractFile).not.toHaveBeenCalled();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      extractFile.mockRestore();
    }
  });

  it("does not restore a database written under another guard", async () => {
    await indexOnce();
    const metaPath = path.join(cacheDir, "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, version: "999.0.0" }));

    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    try {
      await indexOnce();
      expect(extractFile).toHaveBeenCalledTimes(13);
    } finally {
      extractFile.mockRestore();
    }
  });

  it("rebuilds instead of throwing when the persisted database is corrupt", async () => {
    await indexOnce();
    fs.writeFileSync(path.join(cacheDir, "callgraph.db"), "not a database");

    await indexOnce();

    expect(workerState.callGraphIndexer?.getIndexSnapshot().files).toHaveLength(13);
  });
});
