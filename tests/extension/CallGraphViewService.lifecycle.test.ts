import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ saveListener: null as null | ((doc: { uri: { fsPath: string }; languageId: string }) => void), deleted: vi.fn() }));

vi.mock("vscode", () => ({
  Uri: { file: (p: string) => ({ fsPath: p }) },
  window: { createOutputChannel: () => ({ appendLine: vi.fn(), dispose: vi.fn() }) },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    workspaceFolders: undefined,
    onDidSaveTextDocument: (listener: typeof mocks.saveListener) => { mocks.saveListener = listener; return { dispose: vi.fn() }; },
    fs: { delete: mocks.deleted },
  },
  commands: { executeCommand: vi.fn() },
}));

import { IndexCache } from "@/analyzer/cache/IndexCache";
import { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { CallGraphViewService } from "@/extension/services/CallGraphViewService";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "../analyzer/callgraph/treeSitterHarness";

type Internals = {
  indexer: CallGraphIndexer | null;
  workspaceIndexedRoot: string | null;
  currentFilePath: string | null;
  currentNeighbourhoodPaths: Set<string>;
  registerSaveListener(root: string): void;
};

describe("CallGraphViewService workspace lifecycle", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-lifecycle-");
    await fs.copyFile("node_modules/sql.js/dist/sql-wasm.wasm", path.join(harness.root, "dist/wasm/sqljs.wasm"));
    await fs.mkdir(path.join(harness.root, "src"), { recursive: true });
    await fs.writeFile(path.join(harness.root, "package.json"), "{}");
    await fs.writeFile(path.join(harness.root, "src/a.ts"), "export function a() { return 1; }\n");
  });
  afterAll(() => harness.dispose());
  beforeEach(() => { mocks.saveListener = null; vi.clearAllMocks(); });

  const root = () => normalizePath(harness.root);
  const make = () => new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => [], () => harness.root);
  const names = (service: CallGraphViewService) => (service as unknown as Internals).indexer!.getIndexSnapshot().nodes.map((n) => n.name);

  it("indexes the workspace once, then refreshes a saved file of the shown neighbourhood", async () => {
    const service = make();
    const internals = service as unknown as Internals;
    try {
      await service.indexWorkspaceIfNeeded(harness.root);
      expect(internals.workspaceIndexedRoot).toBe(root());
      expect(names(service)).toEqual(["a"]);
      await service.indexWorkspaceIfNeeded(harness.root);

      const file = path.join(harness.root, "src/a.ts");
      internals.currentFilePath = normalizePath(file);
      internals.currentNeighbourhoodPaths = new Set([normalizePath(file)]);
      internals.registerSaveListener(root());
      await fs.writeFile(file, "export function a() { return 1; }\nexport function z() { return 2; }\n");
      vi.useFakeTimers();
      mocks.saveListener!({ uri: { fsPath: file }, languageId: "typescript" });
      mocks.saveListener!({ uri: { fsPath: file }, languageId: "typescript" });
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(names(service)).toContain("z"));
    } finally {
      vi.useRealTimers();
      await service.disposeAsync();
      await fs.writeFile(path.join(harness.root, "src/a.ts"), "export function a() { return 1; }\n");
    }
  });

  it("ignores a save outside the shown neighbourhood, and a disposed service", async () => {
    const service = make();
    const internals = service as unknown as Internals;
    await service.indexWorkspaceIfNeeded(harness.root);
    internals.registerSaveListener(root());
    mocks.saveListener!({ uri: { fsPath: path.join(harness.root, "src/other.ts") }, languageId: "typescript" });
    await service.disposeAsync();
    mocks.saveListener!({ uri: { fsPath: path.join(harness.root, "src/a.ts") }, languageId: "typescript" });

    expect(internals.indexer).toBeNull();
    expect(internals.workspaceIndexedRoot).toBeNull();
    await expect(service.indexWorkspaceIfNeeded(harness.root)).resolves.toBeUndefined();
  });

  it("drops the index on invalidate and on force reindex, deleting the persisted DB", async () => {
    const service = make();
    const internals = service as unknown as Internals;
    try {
      await service.indexWorkspaceIfNeeded(harness.root);
      await service.invalidateIndex();
      expect(internals.indexer).toBeNull();
      expect(internals.workspaceIndexedRoot).toBeNull();
      expect(mocks.deleted).toHaveBeenCalledTimes(1);

      const refused = service.forceReindex();
      expect(service.forceReindex()).toBe(refused);
      await refused.catch(() => undefined);
    } finally {
      await service.disposeAsync();
    }
  });

  it.each([["one", "two"], ["two", "one"]])("links the files of each workspace folder, %s indexed before %s (#995)", async (first, second) => {
    const service = make();
    const indexer = () => (service as unknown as Internals).indexer!;
    try {
      for (const name of [first, second]) {
        const folder = path.join(harness.root, `${first}-${second}`, name);
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(path.join(folder, "leaf.ts"), "export function leaf() { return 1; }\n");
        await fs.writeFile(path.join(folder, "use.ts"), 'import { leaf } from "./leaf";\nexport function use() { return leaf(); }\n');
        await service.indexWorkspaceIfNeeded(folder);
        expect(indexer().getIndexSnapshot().edges).toHaveLength(1);
        await service.invalidateIndex();
      }
    } finally {
      await service.disposeAsync();
      // The other tests index the whole harness root.
      await fs.rm(path.join(harness.root, `${first}-${second}`), { recursive: true, force: true });
    }
  });

  it("refuses a review target outside the workspace root", async () => {
    const service = make();
    try {
      await expect(service.showReviewTarget("../escape.ts", undefined, 1)).rejects.toThrow();
    } finally {
      await service.disposeAsync();
    }
  });

  describe("one shared index load (#985)", () => {
    const realInit = CallGraphIndexer.prototype.init;
    // No persisted DB: every load goes through init().
    beforeEach(() => fs.rm(path.join(harness.root, ".graph-it"), { recursive: true, force: true }));
    afterEach(() => vi.restoreAllMocks());

    /** Holds each load inside init() until the test releases or fails it. */
    function gateLoads() {
      const gates: Array<{ open: () => void; fail: (error: Error) => void }> = [];
      const init = vi.spyOn(CallGraphIndexer.prototype, "init").mockImplementation(async function (this: CallGraphIndexer) {
        await new Promise<void>((open, fail) => gates.push({ open, fail }));
        await realInit.call(this);
      });
      return { gates, init, started: (count: number) => vi.waitFor(() => expect(gates).toHaveLength(count)) };
    }
    const nodeNames = (indexer: CallGraphIndexer) => indexer.getIndexSnapshot().nodes.map((n) => n.name);

    it("answers five parallel cold calls from one load", async () => {
      const service = make();
      const init = vi.spyOn(CallGraphIndexer.prototype, "init");
      try {
        const answers = await Promise.all(Array.from({ length: 5 }, () => service.ensureFreshForQuery(harness.root)));
        expect(new Set(answers).size).toBe(1);
        expect(nodeNames(answers[0])).toEqual(["a"]);
        expect(init).toHaveBeenCalledTimes(1);
      } finally {
        await service.disposeAsync();
      }
    });

    it("frees a failed load, and the next call retries", async () => {
      const service = make();
      vi.spyOn(CallGraphIndexer.prototype, "init").mockRejectedValueOnce(new Error("boom"));
      const dispose = vi.spyOn(CallGraphIndexer.prototype, "dispose");
      try {
        await expect(service.ensureFreshForQuery(harness.root)).rejects.toThrow("boom");
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(nodeNames(await service.ensureFreshForQuery(harness.root))).toEqual(["a"]);
      } finally {
        await service.disposeAsync();
      }
    });

    it("gives a query started during an invalidation a usable index", async () => {
      const service = make();
      try {
        const dropping = service.invalidateIndex();
        const query = service.ensureFreshForQuery(harness.root);
        await dropping;
        const indexer = await query;
        expect(nodeNames(indexer)).toEqual(["a"]);
        expect(service.getCallGraphIndexerForLmTools()).toBe(indexer);
      } finally {
        await service.disposeAsync();
      }
    });

    it("ends a query being read, an invalidation and the query after it", async () => {
      const service = make();
      let release = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      try {
        await service.indexWorkspaceIfNeeded(harness.root);
        const read = service.withFreshIndex(harness.root, async (indexer) => { await gate; return nodeNames(indexer); });
        const dropped = service.invalidateIndex();
        const next = service.withFreshIndex(harness.root, nodeNames);
        // Long enough for a drop that would not wait for the read.
        await new Promise((resolve) => setTimeout(resolve, 50));
        release();
        expect(await Promise.all([read, dropped, next])).toEqual([["a"], undefined, ["a"]]);
      } finally {
        release();
        await service.disposeAsync();
      }
    });

    it("retries opening the cache after a failure", async () => {
      const open = vi.spyOn(IndexCache, "open").mockRejectedValueOnce(new Error("disk"));
      const service = make();
      try {
        await expect(service.ensureFreshForQuery(harness.root)).rejects.toThrow("disk");
        expect(nodeNames(await service.ensureFreshForQuery(harness.root))).toEqual(["a"]);
      } finally {
        open.mockRestore();
        await service.disposeAsync();
      }
    });

    it("frees a dropped load that ends last, and keeps the newer index", async () => {
      const service = make();
      const { gates, started } = gateLoads();
      const dispose = vi.spyOn(CallGraphIndexer.prototype, "dispose");
      try {
        const dropping = service.invalidateIndex();
        // A background index does not wait for the invalidation, so its load is dropped.
        const first = service.indexWorkspaceIfNeeded(harness.root);
        await dropping;
        await started(1);
        const second = service.ensureFreshForQuery(harness.root);
        await started(2);
        gates[1].open();
        const newer = await second;
        gates[0].open();
        await first;
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(await service.ensureFreshForQuery(harness.root)).toBe(newer);
      } finally {
        await service.disposeAsync();
      }
    });

    it("keeps the newer load when a dropped one fails", async () => {
      const service = make();
      const { gates, init, started } = gateLoads();
      try {
        const dropping = service.invalidateIndex();
        // A background index does not wait for the invalidation, so its load is dropped.
        const first = service.indexWorkspaceIfNeeded(harness.root);
        await dropping;
        await started(1);
        const second = service.ensureFreshForQuery(harness.root);
        await started(2);
        gates[0].fail(new Error("boom"));
        await expect(first).rejects.toThrow("boom");
        const third = service.ensureFreshForQuery(harness.root);
        gates[1].open();
        expect(await third).toBe(await second);
        expect(init).toHaveBeenCalledTimes(2);
      } finally {
        await service.disposeAsync();
      }
    });

    it("does not restore the persisted DB while its deletion is pending (#432)", async () => {
      const service = make();
      const other = make();
      let deleted = () => {};
      mocks.deleted.mockImplementationOnce(() => new Promise<void>((resolve) => { deleted = resolve; }));
      const restore = vi.spyOn(service as unknown as { restoreDb: () => Promise<boolean> }, "restoreDb");
      try {
        const dropping = service.invalidateIndex();
        await vi.waitFor(() => expect(mocks.deleted).toHaveBeenCalled());
        const query = service.ensureFreshForQuery(harness.root);
        // A whole load and walk of another service: an unguarded load would have restored by then.
        await other.ensureFreshForQuery(harness.root);
        expect(restore).not.toHaveBeenCalled();
        deleted();
        await dropping;
        expect(nodeNames(await query)).toEqual(["a"]);
        expect(restore).toHaveBeenCalledTimes(1);
      } finally {
        deleted();
        await service.disposeAsync();
        await other.disposeAsync();
      }
    });

    it("keeps nothing of a load still running at shutdown", async () => {
      const service = make();
      const query = service.ensureFreshForQuery(harness.root);
      await service.disposeAsync();
      await expect(query).resolves.toBeInstanceOf(CallGraphIndexer);
      expect(service.getCallGraphIndexerForLmTools()).toBeNull();
    });
  });
});
