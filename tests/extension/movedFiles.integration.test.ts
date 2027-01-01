import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Spider } from "../../src/analyzer/Spider";
import { SpiderBuilder } from "../../src/analyzer/SpiderBuilder";
import { ExtensionEventHub, type EventHubOptions } from "../../src/extension/services/ExtensionEventHub";
import { FileChangeScheduler, type EventType } from "../../src/extension/services/FileChangeScheduler";
import { normalizePath } from "../../src/shared/path";

vi.mock("vscode", () => ({ window: {} }));
vi.mock("../../src/extension/extensionLogger", () => ({ getExtensionLogger: () => ({ debug: vi.fn() }) }));

const USE_X = 'import { x } from "./x";\nexport { x };\n';
interface Case { files: Record<string, string>; write?: Record<string, string>; remove?: string; event: [string, EventType]; asked: string }

const CASES: Record<string, Case> = {
  "a file takes over a folder": {
    files: { "x/index.ts": "export const x = 1;\n", "use.ts": USE_X },
    write: { "x.ts": "export const x = 2;\n" }, event: ["x.ts", "create"], asked: "x.ts",
  },
  "an excluded file takes over a folder": {
    files: { ".gitignore": "x.ts\n", "x/index.ts": "export const x = 1;\n", "use.ts": USE_X },
    write: { "x.ts": "export const x = 2;\n" }, event: ["x.ts", "create"], asked: "x.ts",
  },
  "an excluded file that imports is written": {
    files: { ".gitignore": "gen.ts\n", "x.ts": "export const x = 1;\n", "use.ts": USE_X },
    write: { "gen.ts": USE_X }, event: ["gen.ts", "create"], asked: "x.ts",
  },
  "an ignore rule now names an importer": {
    files: { "x.ts": "export const x = 1;\n", "use.ts": USE_X, "gen.ts": USE_X },
    write: { ".gitignore": "gen.ts\n" }, event: [".gitignore", "create"], asked: "x.ts",
  },
  "an imported asset leaves": {
    files: { "data.json": "{}\n", "use.ts": 'import d from "./data.json";\nexport { d };\n' },
    remove: "data.json", event: ["data.json", "delete"], asked: "data.json",
  },
};

/** #1037: after a burst of events the open window answers like an index built from nothing. */
describe("moved files, events to answer", () => {
  let root: string;
  const spiders: Spider[] = [];
  const write = (files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
  };
  const index = async (): Promise<Spider> => {
    const spider = new SpiderBuilder().withRootDir(root).withReverseIndex(true).withExtensionPath(process.cwd()).build();
    spiders.push(spider);
    await spider.buildFullIndex();
    return spider;
  };
  const importers = async (spider: Spider, file: string): Promise<string[]> =>
    (await spider.findReferencingFiles(path.join(root, file))).map((found) => path.posix.relative(normalizePath(root), normalizePath(found.path))).sort();

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-moved-")));
    write({ "package.json": "{}\n" });
  });
  afterEach(async () => {
    await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(Object.entries(CASES))("%s", async (_name, { files, write: written, remove, event: [file, eventType], asked }) => {
    write(files);
    const spider = await index();
    const hub = new ExtensionEventHub({
      spider,
      stateManager: { currentSymbol: undefined, invalidateSymbolCache: vi.fn() },
      updateGraph: vi.fn(async () => {}),
      logger: { debug: vi.fn(), warn: vi.fn() },
    } as unknown as EventHubOptions);
    const scheduler = new FileChangeScheduler({
      processHandler: (changed, type) => hub.handleFileChange(changed, type),
      debounceDelay: 5,
      onBurstEnd: () => hub.handleBurstEnd(),
    });

    if (written) write(written);
    if (remove) fs.rmSync(path.join(root, remove));
    scheduler.enqueue(path.join(root, file), eventType);
    await scheduler.whenIdle();

    expect(await importers(spider, asked)).toEqual(await importers(await index(), asked));
    expect(spider.hasMovedFiles).toBe(false);
    await scheduler.dispose();
  }, 30_000);
});
