import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  window: { createOutputChannel: () => ({ appendLine: vi.fn(), dispose: vi.fn() }) },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), workspaceFolders: undefined },
  commands: { executeCommand: vi.fn() },
}));

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { CallGraphViewService } from "@/extension/services/CallGraphViewService";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "../analyzer/callgraph/treeSitterHarness";

let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
beforeAll(async () => { harness = await createTreeSitterHarness("gil-ext-excluded-"); });
afterAll(() => harness.dispose());

// #1037: the workspace pass leaves an ignored file out; writing it must not bring it in.
it.each([
  ["gen.ts", false],
  ["kept.ts", true],
  // The import plugins write their declarations into ignored files: the extractor needs them.
  ["auto-imports.d.ts", true],
])("a written %s enters the call graph when it is not ignored: %s", async (name, entered) => {
  const indexer = await harness.newIndexer();
  await harness.indexInto(indexer, { "use.ts": "export function use() {}\n" });
  await fs.writeFile(path.join(harness.root, ".gitignore"), "gen.ts\nauto-imports.d.ts\n");
  const service = new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => []);
  const internals = service as unknown as {
    workspaceIndexedRoot: string | null;
    ensureExtractor(root: string): GraphExtractor;
    applyChangedFiles(root: string, indexer: CallGraphIndexer, extractor: GraphExtractor): Promise<void>;
  };
  internals.workspaceIndexedRoot = normalizePath(harness.root);
  const extract = vi.spyOn(internals.ensureExtractor(harness.root), "extractFile");
  const file = normalizePath(path.join(harness.root, name));
  await fs.writeFile(file, "export function made() {}\n");
  try {
    service.markFileChanged(file, "create");
    await internals.applyChangedFiles(harness.root, indexer, internals.ensureExtractor(harness.root));
    expect(extract.mock.calls.some((call) => JSON.stringify(call).includes(name))).toBe(entered);
  } finally {
    await fs.rm(file);
    indexer.dispose();
  }
});
