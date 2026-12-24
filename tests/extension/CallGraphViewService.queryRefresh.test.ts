/**
 * What a query reads after a save (#985): the refreshed index holds the edges a cold rebuild finds, with or without a
 * Show Call Graph around it. Real service, extractor and reverse index on a throwaway workspace.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => ({ current: undefined as unknown, root: "" }));

vi.mock("vscode", () => ({
  Uri: { file: (p: string) => ({ fsPath: p }) },
  window: {
    createOutputChannel: () => ({ appendLine: vi.fn(), dispose: vi.fn() }),
    get activeTextEditor() { return editor.current; },
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    get workspaceFolders() { return [{ uri: { fsPath: editor.root } }]; },
    getWorkspaceFolder: () => undefined,
    asRelativePath: (p: string) => p,
    fs: { delete: ({ fsPath }: { fsPath: string }) => fs.rm(fsPath) },
    onDidSaveTextDocument: () => ({ dispose: vi.fn() }),
  },
  commands: { executeCommand: vi.fn() },
}));

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { SourceFileCollector } from "@/analyzer/SourceFileCollector";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import { CallGraphViewService } from "@/extension/services/CallGraphViewService";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness, writeFiles } from "../analyzer/callgraph/treeSitterHarness";

interface Case {
  language: string;
  callee: string;
  callers: [string, string];
  created: string;
  /** A comment line of the language. */
  comment: string;
  files: Record<string, string>;
}

const CASES: Case[] = [
  {
    language: "TypeScript", callee: "a.ts", callers: ["v1.ts", "v2.ts"], created: "v3.ts", comment: "// moved\n",
    files: {
      "a.ts": "export class A { run(): void {} }\nexport class B { run(): void {} }\nexport function free(): void {}\n",
      "v1.ts": "import { A, free } from './a';\nexport function one(a: A): void { a.run(); free(); }\n",
      "v2.ts": "import { A, B } from './a';\nexport function two(a: A, b: B): void { a.run(); b.run(); }\n",
      "v3.ts": "import { A } from './a';\nexport function three(a: A): void { a.run(); }\n",
    },
  },
  {
    language: "Python", callee: "a.py", callers: ["v1.py", "v2.py"], created: "v3.py", comment: "# moved\n",
    files: {
      "a.py": "class A:\n    def run(self):\n        pass\n\ndef free():\n    pass\n",
      "v1.py": "from a import A, free\n\ndef one(a: A):\n    a.run()\n    free()\n",
      "v2.py": "from a import free\n\ndef two():\n    free()\n",
      "v3.py": "from a import free\n\ndef three():\n    free()\n",
    },
  },
  {
    language: "Go", callee: "store/a.go", callers: ["store/v1.go", "app/v2.go"], created: "app/v3.go", comment: "// moved\n",
    files: {
      "go.mod": "module example.com/demo\n\ngo 1.22\n",
      "store/a.go": "package store\n\nfunc Open() {}\n",
      "store/v1.go": "package store\n\nfunc One() {\n\tOpen()\n}\n",
      "app/v2.go": "package app\n\nimport \"example.com/demo/store\"\n\nfunc Two() {\n\tstore.Open()\n}\n",
      "app/v3.go": "package app\n\nimport \"example.com/demo/store\"\n\nfunc Three() {\n\tstore.Open()\n}\n",
    },
  },
  {
    language: "Java", callee: "store/Repo.java", callers: ["store/One.java", "app/Two.java"], created: "app/Three.java", comment: "// moved\n",
    files: {
      "store/Repo.java": "package store;\npublic class Repo {\n  public static void open() {}\n}\n",
      "store/One.java": "package store;\npublic class One {\n  void one() { Repo.open(); }\n}\n",
      "app/Two.java": "package app;\nimport store.Repo;\npublic class Two {\n  void two() { Repo.open(); }\n}\n",
      "app/Three.java": "package app;\nimport store.Repo;\npublic class Three {\n  void three() { Repo.open(); }\n}\n",
    },
  },
];

describe.each(CASES)("a query after a save reads the edges of a cold index: $language (#985)", ({ language, callee, callers, created, comment, files }) => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let spider: ReturnType<SpiderBuilder["build"]>;
  let service: CallGraphViewService;
  const file = (name: string) => normalizePath(path.join(harness.root, name));
  const newService = () => new CallGraphViewService(
    { subscriptions: [], extensionPath: harness.root } as never,
    async (f) => (await spider.findReferencingFilesThroughBarrels(f)).map((reference) => reference.path),
    () => harness.root,
  );
  const describeEdges = (indexer: CallGraphIndexer) => {
    const snapshot = indexer.getIndexSnapshot();
    expect(new Set(snapshot.nodes.map((node) => node.id)).size).toBe(snapshot.nodes.length);
    return { nodes: snapshot.nodes.map((node) => node.id).sort(), edges: snapshot.edges.map((e) => `${e.sourceId} ${e.typeRelation}@${e.sourceLine} ${e.targetId} ${e.isCyclic}`).sort() };
  };
  const query = (of: CallGraphViewService = service) => of.withFreshIndex(harness.root, describeEdges);
  async function cold() {
    const other = newService();
    try {
      await other.invalidateIndex(); // or it restores the index `service` saved
      return await query(other);
    } finally {
      await other.disposeAsync();
    }
  }
  /** Show Call Graph on `name`, cursor on its first line. */
  async function show(name: string) {
    editor.current = {
      document: { uri: { fsPath: file(name) }, languageId: { ts: "typescript", py: "python", go: "go", java: "java" }[name.split(".")[1]] },
      selection: { active: { line: 0 } },
    };
    await service.show();
  }
  async function save(name: string, source = files[name]) {
    await fs.writeFile(file(name), source);
    service.markFileChanged(file(name), "change");
  }

  beforeEach(async () => {
    harness = await createTreeSitterHarness("gil-query-");
    editor.root = harness.root;
    await fs.copyFile("node_modules/sql.js/dist/sql-wasm.wasm", path.join(harness.root, "dist/wasm/sqljs.wasm"));
    await writeFiles(harness.root, Object.fromEntries(Object.entries(files).filter(([name]) => name !== created)));
    spider = new SpiderBuilder().withRootDir(harness.root).withReverseIndex(true).withExtensionPath(harness.root).build();
    await spider.buildFullIndex();
    service = newService();
  }, 120_000);
  afterEach(async () => {
    await service.disposeAsync();
    await spider.dispose();
    await harness.dispose();
  });

  const scenarios: Array<[string, () => Promise<void>]> = [
    ["one caller saved unchanged", () => save(callers[0])],
    ["both callers saved unchanged", async () => { await save(callers[0]); await save(callers[1]); }],
    ["the called file saved unchanged", () => save(callee)],
    ["the called file saved with its declarations moved down", () => save(callee, comment + files[callee])],
    ["a caller created then deleted", async () => {
      await fs.writeFile(file(created), files[created]);
      service.markFileChanged(file(created), "create");
      const withCaller = await query();
      expect(withCaller).toEqual(await cold());
      await fs.rm(file(created));
      service.markFileChanged(file(created), "delete");
    }],
  ];

  describe.each([
    ["no Show Call Graph", undefined, ""],
    ["a caller shown before", "before", callers[0]],
    ["a caller shown after", "after", callers[0]],
    ["a caller shown at the same time", "during", callers[0]],
    ["the called file shown before", "before", callee],
    ["the called file shown after", "after", callee],
    ["the called file shown at the same time", "during", callee],
  ])("%s", (_title, when, shown) => {
    it.each(scenarios)("%s", async (_name, change) => {
      expect((await query()).edges.length).toBeGreaterThan(1);
      if (when === "before") await show(shown);
      await change();
      if (when === "after") await show(shown);
      if (when === "during") await Promise.all([show(shown), query()]);
      const refreshed = await query();
      expect(refreshed).toEqual(await cold());
      expect(refreshed.edges.length).toBeGreaterThan(1);
    }, 120_000);
  });

  it.each(scenarios.slice(0, -1))("VS Code closed: %s", async (_name, change) => {
    await query();
    await service.disposeAsync();
    await change();
    service = newService();
    expect(await query()).toEqual(await cold());
  }, 120_000);

  it("VS Code closed: a caller created, then deleted", async () => {
    const reopened = async () => {
      await service.disposeAsync();
      service = newService();
      const refreshed = await query();
      const fresh = await cold();
      return { refreshed, fresh };
    };
    const before = await query();
    await fs.writeFile(file(created), files[created]);
    const added = await reopened();
    expect(added.refreshed).toEqual(added.fresh);
    expect(added.refreshed).not.toEqual(before);
    await fs.rm(file(created));
    const removed = await reopened();
    expect(removed.refreshed).toEqual(before);
    expect(removed.fresh).toEqual(before);
  }, 120_000);

  it("VS Code closed: the called file deleted, then created again while the first query lists the files", async () => {
    const before = await query();
    await service.disposeAsync();
    await fs.rm(file(callee));
    service = newService();
    const collect = SourceFileCollector.prototype.collectAllSourceFiles;
    const listed = vi.spyOn(SourceFileCollector.prototype, "collectAllSourceFiles").mockImplementationOnce(async function (this: SourceFileCollector, root) {
      const found = await collect.call(this, root);
      await fs.writeFile(file(callee), files[callee]);
      service.markFileChanged(file(callee), "create");
      return found;
    });
    try {
      expect(await query()).toEqual(before);
      expect(listed).toHaveBeenCalledTimes(1);
    } finally {
      listed.mockRestore();
    }
  }, 120_000);

  // Go and Java callers of one package have no import to follow: without the event, the file stays unknown.
  it.runIf(["TypeScript", "Python"].includes(language))("the called file created without a file event, a query answered in the middle of Show Call Graph", async () => {
    await fs.rm(file(callee));
    await query();
    await fs.writeFile(file(callee), files[callee]);
    // The query resolves the stubs of the shown file before their target is indexed.
    const steps = service as unknown as { indexImportTargets: (...args: unknown[]) => Promise<number> };
    const index = steps.indexImportTargets.bind(service);
    const indexed = vi.spyOn(steps, "indexImportTargets").mockImplementationOnce(async (...args) => {
      await query();
      return index(...args);
    });
    await show(callers[0]);
    expect(indexed).toHaveBeenCalledTimes(1);
    const ofCaller = ({ edges }: { edges: string[] }) => edges.filter((edge) => edge.startsWith(file(callers[0])));
    const refreshed = ofCaller(await query());
    expect(refreshed).toEqual(ofCaller(await cold()));
    expect(refreshed.length).toBeGreaterThan(0);
  }, 120_000);
});
