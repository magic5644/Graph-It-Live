/** Which files are extracted again when files change together, by a file event, a restart of VS Code or a save (#985). */
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const open = vi.hoisted(() => ({ folders: [] as string[] }));

vi.mock("vscode", () => ({
  Uri: { file: (p: string) => ({ fsPath: p }) },
  window: { createOutputChannel: () => ({ appendLine: vi.fn(), dispose: vi.fn() }) },
  workspace: {
    get workspaceFolders() { return open.folders.map((fsPath) => ({ uri: { fsPath } })); },
    fs: { delete: ({ fsPath }: { fsPath: string }) => fs.rm(fsPath) },
  },
}));

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import type { Spider } from "@/analyzer/Spider";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import { CallGraphViewService } from "@/extension/services/CallGraphViewService";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness, writeFiles } from "../analyzer/callgraph/treeSitterHarness";

let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
let service: CallGraphViewService;
let root: string;
let made = 0;

beforeAll(async () => {
  harness = await createTreeSitterHarness("gil-link-again-");
  await fs.copyFile("node_modules/sql.js/dist/sql-wasm.wasm", path.join(harness.root, "dist/wasm/sqljs.wasm"));
}, 120_000);
afterAll(() => harness.dispose());
beforeEach(() => {
  made += 1;
  root = path.join(harness.root, `project${made}`, "app");
  open.folders = [root];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await service.disposeAsync();
});

const newService = (importers: (files: readonly string[]) => Promise<string[]>) =>
  new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, importers, () => root);
const inApp = (name: string) => normalizePath(path.join(root, name));

describe("changes made while VS Code was closed", () => {
  const BEFORE = {
    "package.json": "{}",
    "a.ts": "export function run(): void {}\n",
    "index.ts": "export * from './a';\nexport { later as renamed } from './b';\n",
    "outer.ts": "export * from './index';\n",
    "component.ts": "export { default as D } from './d';\n",
    "direct.ts": "import { added } from './a';\nexport function direct(): void { added(); }\n",
    "star.ts": "import { added } from './index';\nexport function star(): void { added(); }\n",
    "chained.ts": "import { added } from './outer';\nexport function chained(): void { added(); }\n",
    "alias.ts": "import { renamed } from './index';\nexport function alias(): void { renamed(); }\n",
    "aliasChained.ts": "import { renamed } from './outer';\nexport function aliasChained(): void { renamed(); }\n",
    "byDefault.ts": "import { D } from './component';\nexport function byDefault(): void { D(); }\n",
    "pkg/__init__.py": "",
    "pkg/mod.py": "def run():\n    pass\n",
    "through.py": "from pkg.mod import added\n\ndef through():\n    added()\n",
  };
  const AFTER = {
    "a.ts": `${BEFORE["a.ts"]}export function added(): void {}\n`,
    "b.ts": "export function later(): void {}\n",
    "d.ts": "export default function dd(): void {}\n",
    "pkg/mod.py": `${BEFORE["pkg/mod.py"]}\ndef added():\n    pass\n`,
  };
  let spider: Spider;
  const indexed = async () => {
    spider = new SpiderBuilder().withRootDir(root).withReverseIndex(true).withExtensionPath(harness.root).build();
    await spider.buildFullIndex();
  };
  const callers = () => service.withFreshIndex(root, (indexer: CallGraphIndexer) =>
    indexer.getIndexSnapshot().edges.map((edge) => `${path.basename(edge.sourceId.split(":").slice(0, -2).join(":"))} > ${edge.targetId}`).sort());

  afterEach(() => spider.dispose());

  it("links the callers a cold index finds, whatever the re-export, with one importer search for all the files", async () => {
    await writeFiles(root, BEFORE);
    await indexed();
    service = newService((files) => spider.findImportersOfFiles(files));
    expect(await callers()).toEqual([]);
    await service.disposeAsync();
    await spider.dispose();

    await writeFiles(root, AFTER);
    await indexed();
    const search = vi.fn((files: readonly string[]) => spider.findImportersOfFiles(files));
    service = newService(search);
    const refreshed = await callers();
    await service.invalidateIndex();
    const extract = vi.spyOn(GraphExtractor.prototype, "extractFile");
    const cold = await callers();
    expect(extract.mock.calls.map(([file]) => normalizePath(file))).toContain(inApp("star.ts")); // nothing was reused

    expect(refreshed.map((edge) => edge.split(" ")[0])).toEqual([
      "alias.ts", "aliasChained.ts", "byDefault.ts", "chained.ts", "direct.ts", "star.ts", "through.py",
    ]);
    expect(refreshed).toEqual(cold);
    expect(search.mock.calls.map(([files]) => [...files].sort())).toEqual([Object.keys(AFTER).map(inApp).sort()]);
  }, 120_000);
});

describe("files read again from the index stay in the open folders", () => {
  const CALLEE = "export function run(): void {}\n";
  const CALLER = "import { run } from './callee';\nexport function caller(): void { run(); }\n";

  /** A row of the index naming `file`: an edge to the callee, or a decorator read from it. */
  const rows: Record<string, (indexer: CallGraphIndexer, file: string) => void> = {
    caller: (indexer, file) => {
      const { nodes, edges } = indexer.getIndexSnapshot();
      const edge = edges.find((e) => e.sourceId.startsWith(inApp("caller.ts")));
      const node = nodes.find((n) => n.id === edge?.sourceId);
      if (!edge || !node) throw new Error("caller.ts is not linked");
      indexer.indexFile([{ ...node, id: `${file}:caller:1`, path: file }], [{ ...edge, sourceId: `${file}:caller:1` }], file, "typescript", Date.now(), null);
    },
    decorator: (indexer, file) => {
      indexer.indexFile([], [], file, "typescript", Date.now(), null);
      indexer.getDb().run(
        `INSERT INTO decorator_applications (path, ordinal, target, spelled, is_call, identity_kind, imported_from, decorator_line, decorator_col)
         VALUES (?, 0, 'class', 'run', 0, 'imported', ?, 0, 0)`,
        [file, inApp("callee.ts")],
      );
    },
  };
  const change = () => fs.writeFile(inApp("callee.ts"), `// moved\n${CALLEE}`);
  const query = () => service.withFreshIndex(root, () => undefined);
  const routes: Record<string, () => Promise<void>> = {
    "a file event": async () => {
      await change();
      service.markFileChanged(inApp("callee.ts"), "change");
      await query();
    },
    "a restart": async () => {
      await service.disposeAsync();
      await change();
      service = newService(async () => []);
      await query();
    },
    "a save": async () => {
      await change();
      const internals = service as unknown as { currentFilePath: string; refreshFile(file: string, language: string, folder: string): Promise<void> };
      internals.currentFilePath = inApp("callee.ts");
      await internals.refreshFile(inApp("callee.ts"), "typescript", root);
    },
  };
  /** Where a listed file is, whether it is read, and how the index spells it when not by its full path. */
  const places: Array<[string, string, boolean, (() => string)?]> = [
    ["outside every folder", "../other/caller.ts", false],
    ["behind a link of the folder that leads outside", "link/caller.ts", false],
    ["without its leading slash", "../other/caller.ts", false, () => inApp("../other/caller.ts").replace(/^(?:[a-z]:)?\//i, "")],
    ["spelled with a backslash", "../other/caller.ts", false, () => String.raw`${inApp("../second")}/..\other/caller.ts`],
    ["in a second open folder", "../second/caller.ts", true],
  ];
  const cases = Object.keys(routes).flatMap((route) =>
    Object.keys(rows).flatMap((row) => places.map(([place, file, kept, spell]) => ({ route, row, place, file, kept, spell }))));

  it.each(cases)("$route, a $row row $place: extracted $kept", async ({ route, row, file, kept, spell }) => {
    await writeFiles(root, { "callee.ts": CALLEE, "caller.ts": CALLER, "../other/caller.ts": CALLER, "../second/caller.ts": CALLER });
    await fs.symlink(path.join(root, "../other"), path.join(root, "link"), "junction");
    open.folders = [root, path.join(root, "../second")];
    service = newService(async () => []);
    const listed = spell?.() ?? inApp(file);
    await service.withFreshIndex(root, (indexer) => rows[row](indexer, listed));
    const extract = vi.spyOn(GraphExtractor.prototype, "extractFile");

    await routes[route]();

    // One spelling per file: a `..` left in the path read must not hide it from the checks below.
    const full = (name: string) => normalizePath(path.resolve(normalizePath(name)));
    const extracted = extract.mock.calls.map(([name]) => full(name));
    expect(extracted).toContain(inApp("caller.ts"));
    // A restart lists the files of the first folder only: a link inside it is not one of them, its rows go.
    expect(extracted.some((name) => name === inApp(file) || name === full(listed))).toBe(kept);
  }, 60_000);

  it("leaves out a file whose location cannot be read, and goes on with the others", async () => {
    await writeFiles(root, { "callee.ts": CALLEE, "caller.ts": CALLER, "../second/caller.ts": CALLER });
    open.folders = [root, path.join(root, "../second")];
    service = newService(async () => []);
    await service.withFreshIndex(root, (indexer) => rows.caller(indexer, inApp("../second/caller.ts")));
    const locate = realpathSync.native;
    const located = vi.spyOn(realpathSync, "native").mockImplementation(((file: string) => {
      if (normalizePath(file) === inApp("../second/caller.ts")) throw new Error("EACCES");
      return locate(file);
    }) as typeof realpathSync.native);
    const extract = vi.spyOn(GraphExtractor.prototype, "extractFile");

    await routes["a file event"]();
    located.mockRestore();

    const extracted = extract.mock.calls.map(([name]) => normalizePath(name));
    expect(extracted).toContain(inApp("caller.ts"));
    expect(extracted).not.toContain(inApp("../second/caller.ts"));
  }, 60_000);
});
