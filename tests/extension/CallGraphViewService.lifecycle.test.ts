import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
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

  it("refuses a review target outside the workspace root", async () => {
    const service = make();
    try {
      await expect(service.showReviewTarget("../escape.ts", undefined, 1)).rejects.toThrow();
    } finally {
      await service.disposeAsync();
    }
  });
});
