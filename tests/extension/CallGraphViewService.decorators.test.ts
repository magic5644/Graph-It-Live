import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const appendLine = vi.fn();
vi.mock("vscode", () => ({
  Uri: { file: (p: string) => ({ fsPath: p }) },
  window: { createOutputChannel: () => ({ appendLine, dispose: vi.fn() }) },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), workspaceFolders: undefined },
  commands: { executeCommand: vi.fn() },
}));

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { CallGraphViewService } from "@/extension/services/CallGraphViewService";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "../analyzer/callgraph/treeSitterHarness";

type Internals = {
  indexer: CallGraphIndexer | null;
  workspaceIndexedRoot: string | null;
  currentFilePath: string | null;
  indexWorkspace(root: string, indexer: CallGraphIndexer, extractor: GraphExtractor, skipPath?: string, silent?: boolean): Promise<void>;
  ensureExtractor(root: string): GraphExtractor;
  refreshFile(filePath: string, languageId: string, workspaceRoot: string): Promise<void>;
  getWorkspaceRoot(): string | undefined;
};

const FILES = {
  "src/auth.ts": "export function Auth() { return () => {}; }\n",
  "src/other-auth.ts": "export function Auth() { return () => {}; }\n",
  "src/index.ts": 'export { Auth } from "./auth";\n',
  "src/service.ts": 'import { Auth } from "./index";\n@Auth() export class Service {}\n',
  "src/late.ts": 'import { Late } from "./late-deco";\n@Late() export class Waiting {}\n',
};

describe("CallGraphViewService keeps decorator rows fresh and records failures (#867)", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-ext-decorators-");
  });
  afterAll(() => harness.dispose());

  const abs = (relative: string) => normalizePath(path.join(harness.root, relative));

  async function indexedService() {
    await fs.rm(path.join(harness.root, "src"), { recursive: true, force: true });
    const indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
    const service = new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => []);
    const internals = service as unknown as Internals;
    internals.indexer = indexer;
    internals.workspaceIndexedRoot = normalizePath(harness.root);
    internals.getWorkspaceRoot = () => harness.root;
    const show = () => internals.indexWorkspace(normalizePath(harness.root), indexer, internals.ensureExtractor(harness.root));
    const identity = (relative: string) =>
      indexer.getDb().exec("SELECT identity_kind, identity_module, identity_reason FROM decorator_applications WHERE path = ?", [abs(relative)])[0]?.values ?? [];
    return { service, internals, indexer, show, identity };
  }

  it("re-extracts the decorated file when its barrel changes (applyChangedFiles)", async () => {
    const { service, indexer, show, identity } = await indexedService();
    try {
      expect(identity("src/service.ts")).toEqual([["imported", abs("src/auth.ts"), null]]);
      await fs.writeFile(abs("src/index.ts"), 'export { Auth } from "./other-auth";\n');
      service.markFileChanged(abs("src/index.ts"), "change");
      await show();

      expect(identity("src/service.ts")).toEqual([["imported", abs("src/other-auth.ts"), null]]);
    } finally {
      indexer.dispose();
    }
  });

  it("re-extracts the decorated file when the declaring file is deleted", async () => {
    const { service, indexer, show, identity } = await indexedService();
    try {
      await fs.rm(abs("src/auth.ts"));
      service.markFileChanged(abs("src/auth.ts"), "delete");
      await show();

      expect(identity("src/service.ts")).toEqual([["imported", abs("src/index.ts"), '"src/index.ts" does not export "Auth"']]);
    } finally {
      indexer.dispose();
    }
  });

  it("re-extracts an unresolved decorated file when the missing module is created", async () => {
    const { service, indexer, show, identity } = await indexedService();
    try {
      await fs.writeFile(abs("src/late-deco.ts"), "export function Late() { return () => {}; }\n");
      service.markFileChanged(abs("src/late-deco.ts"), "create");
      await show();

      expect(identity("src/late.ts")).toEqual([["imported", abs("src/late-deco.ts"), null]]);
    } finally {
      indexer.dispose();
    }
  });

  it("does not mark a dependent deleted in the same batch", async () => {
    const { service, indexer, show } = await indexedService();
    try {
      await fs.rm(abs("src/service.ts"));
      await fs.writeFile(abs("src/index.ts"), 'export { Auth } from "./other-auth";\n');
      service.markFileChanged(abs("src/service.ts"), "delete");
      service.markFileChanged(abs("src/index.ts"), "change");
      await show();

      expect(indexer.getNotIndexedFiles()).toEqual([]);
      expect(indexer.getIndexedPaths()).not.toContain(abs("src/service.ts"));
    } finally {
      indexer.dispose();
    }
  });

  it("re-extracts dependents after a save (refreshFile)", async () => {
    const { internals, indexer, identity } = await indexedService();
    try {
      internals.currentFilePath = abs("src/index.ts");
      await fs.writeFile(abs("src/index.ts"), 'export { Auth } from "./other-auth";\n');
      await internals.refreshFile(abs("src/index.ts"), "typescript", harness.root);

      expect(identity("src/service.ts")).toEqual([["imported", abs("src/other-auth.ts"), null]]);
    } finally {
      indexer.dispose();
    }
  });


  it("records a failed extraction with a fixed word and logs no message or path (F-06)", async () => {
    const { service, indexer, show } = await indexedService();
    const real = GraphExtractor.prototype.extractFile;
    const spy = vi.spyOn(GraphExtractor.prototype, "extractFile").mockImplementation(function (this: GraphExtractor, filePath, ...rest) {
      if (filePath === abs("src/late.ts") || filePath === abs("src/main.py")) return Promise.reject(new Error(`parse ${filePath}: secret source`));
      if (filePath === abs("src/auth.ts")) return Promise.reject(Object.assign(new Error(`EACCES ${filePath}`), { code: "EACCES" }));
      return real.call(this, filePath, ...rest);
    });
    appendLine.mockClear();
    try {
      await fs.writeFile(abs("src/main.py"), "def main():\n    return 1\n");
      for (const file of ["src/late.ts", "src/auth.ts", "src/main.py"]) service.markFileChanged(abs(file), "change");
      await show();

      // Every language records its failures (#913): the Python file is listed too.
      expect(indexer.getNotIndexedFiles().map(({ path: file, reason }) => [file, reason])).toEqual([
        [abs("src/auth.ts"), "read failed"],
        [abs("src/late.ts"), "extraction failed"],
        [abs("src/main.py"), "extraction failed"],
      ]);
      const logged = appendLine.mock.calls.map(([line]) => String(line)).join("\n");
      expect(logged).toContain("A file was not indexed (extraction failed)");
      expect(logged).not.toContain("late.ts");
      expect(logged).not.toContain("secret");
      expect(logged).not.toContain(normalizePath(harness.root));
    } finally {
      spy.mockRestore();
      indexer.dispose();
    }
  });

  it("ensureFreshForQuery applies a pending edit before answering, and refuses during a re-index (B6)", async () => {
    const { service, indexer, identity } = await indexedService();
    const internals = service as unknown as { reindexing: boolean; disposed: boolean };
    try {
      await fs.writeFile(abs("src/service.ts"), 'import { Auth } from "./other-auth";\n@Auth() export class Service {}\n');
      service.markFileChanged(abs("src/service.ts"), "change");

      await expect(service.ensureFreshForQuery(harness.root)).resolves.toBe(indexer);
      expect(identity("src/service.ts")).toEqual([["imported", abs("src/other-auth.ts"), null]]);

      internals.reindexing = true;
      await expect(service.ensureFreshForQuery(harness.root)).rejects.toThrow("call graph is re-indexing, retry");
      internals.reindexing = false;
      internals.disposed = true;
      await expect(service.ensureFreshForQuery(harness.root)).rejects.toThrow("call graph is not available");
    } finally {
      internals.disposed = false;
      indexer.dispose();
    }
  });
});
