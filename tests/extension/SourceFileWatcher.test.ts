import { beforeEach, describe, expect, it, vi } from "vitest";
import { SourceFileWatcher } from "../../src/extension/services/SourceFileWatcher";
import type { FileChangeScheduler } from "../../src/extension/services/FileChangeScheduler";
import { DOTNET_BUILD_FILE_GLOB, PROJECT_MARKER_GLOB } from "../../src/analyzer/utils/workspaceBoundary";
import { ARCHITECTURE_RULES_GLOB, RESOLVER_CONFIG_GLOB, WATCH_GLOB } from "../../src/shared/constants";

const IGNORE_RULES_GLOB = "**/{.gitignore,.graphitignore}";

type Listener = (uri: { fsPath: string }) => void;

const watchers = vi.hoisted(() => [] as Array<{
  glob: string;
  listeners: Record<"create" | "change" | "delete", Listener>;
  dispose: ReturnType<typeof vi.fn>;
}>);

const folder = vi.hoisted(() => ({ root: "/workspace" as string | undefined }));
// The disk as stat and findFiles see it: directories and, per directory, the files under it.
const disk = vi.hoisted(() => ({ directories: new Set<string>(), files: new Map<string, string[]>(), findCalls: [] as Array<{ base: string; glob: string; exclude: string }> }));

vi.mock("vscode", () => ({
  workspace: {
    fs: {
      stat: vi.fn(async (uri: { fsPath: string }) => {
        if (disk.directories.has(uri.fsPath)) return { type: 2 };
        if ([...disk.files.values()].flat().includes(uri.fsPath)) return { type: 1 };
        throw new Error("ENOENT");
      }),
    },
    findFiles: vi.fn(async (pattern: { base: { fsPath: string }; pattern: string }, exclude: string) => {
      disk.findCalls.push({ base: pattern.base.fsPath, glob: pattern.pattern, exclude });
      return pattern.pattern === "**/*.{ts,tsx,js,jsx,mjs,cjs,vue,svelte,gql,graphql,py,pyi,rs,toml,cs,csproj,sln,slnx,props,targets,projitems,shproj,go,java,html}"
        ? (disk.files.get(pattern.base.fsPath) ?? []).map((fsPath) => ({ fsPath }))
        : [];
    }),
    getWorkspaceFolder: () => (folder.root === undefined ? undefined : { uri: { fsPath: folder.root } }),
    createFileSystemWatcher: vi.fn((glob: string) => {
      const watcher = { glob, listeners: {} as Record<"create" | "change" | "delete", Listener>, dispose: vi.fn() };
      watchers.push(watcher);
      return {
        onDidCreate: (listener: Listener) => { watcher.listeners.create = listener; },
        onDidChange: (listener: Listener) => { watcher.listeners.change = listener; },
        onDidDelete: (listener: Listener) => { watcher.listeners.delete = listener; },
        dispose: watcher.dispose,
      };
    }),
  },
  FileType: { File: 1, Directory: 2 },
  RelativePattern: class { constructor(public base: { fsPath: string }, public pattern: string) {} },
}));

describe("SourceFileWatcher", () => {
  const enqueue = vi.fn();
  // As the scheduler does: each listed file is enqueued as a create.
  const enqueueListed = vi.fn(async (_folder: string, list: () => Promise<string[]>) => { for (const file of await list()) enqueue(file, "create"); });
  const subscriptions: unknown[] = [];
  let sourceWatcher: SourceFileWatcher;

  beforeEach(() => {
    watchers.length = 0;
    subscriptions.length = 0;
    enqueue.mockClear();
    enqueueListed.mockClear();
    sourceWatcher = new SourceFileWatcher({
      context: { subscriptions } as never,
      logger: { debug: vi.fn(), error: vi.fn() },
      fileChangeScheduler: { enqueue, enqueueListed } as unknown as FileChangeScheduler,
    });
  });

  it("watches source files, architecture rules, resolver configs (#419), project markers (#758) and ignore files (#1037)", () => {
    expect(watchers.map(watcher => watcher.glob)).toEqual([WATCH_GLOB, ARCHITECTURE_RULES_GLOB, RESOLVER_CONFIG_GLOB, PROJECT_MARKER_GLOB, IGNORE_RULES_GLOB, "**/*"]);
    expect(subscriptions).toHaveLength(6);
  });

  describe("created folders (#960)", () => {
    const created = (fsPath: string) => watchers.find(watcher => watcher.glob === "**/*")!.listeners.create({ fsPath });
    beforeEach(() => {
      disk.directories.clear();
      disk.files.clear();
      disk.findCalls.length = 0;
    });

    it("lists a created folder and enqueues its files as creates, without the ignored directories", async () => {
      disk.directories.add("/workspace/src/App");
      disk.files.set("/workspace/src/App", ["/workspace/src/App/App.csproj", "/workspace/src/App/Program.cs", "/workspace/src/App/dist/x.js"]);
      created("/workspace/src/App");
      await vi.waitFor(() => expect(enqueue.mock.calls).toEqual([
        ["/workspace/src/App/App.csproj", "create"],
        ["/workspace/src/App/Program.cs", "create"],
      ]));
      expect(new Set(disk.findCalls.map((call) => call.glob))).toEqual(new Set([WATCH_GLOB, ARCHITECTURE_RULES_GLOB, RESOLVER_CONFIG_GLOB, PROJECT_MARKER_GLOB, IGNORE_RULES_GLOB]));
      expect(disk.findCalls.every((call) => call.base === "/workspace/src/App" && call.exclude.includes("node_modules"))).toBe(true);
    });

    it("a created file, a folder already gone, or an ignored folder lists nothing", async () => {
      disk.files.set("/workspace/src", ["/workspace/src/a.ts"]);
      created("/workspace/src/a.ts");
      created("/workspace/src/Gone");
      created("/workspace/node_modules/pkg");
      await vi.waitFor(() => expect(enqueueListed).toHaveBeenCalledTimes(2));
      await Promise.all(enqueueListed.mock.results.map((result) => result.value));
      expect(enqueue).not.toHaveBeenCalled();
      expect(disk.findCalls).toEqual([]);
    });

    it("lists nothing when the folder is deleted between the stat and the search", async () => {
      const vs = await import("vscode");
      disk.directories.add("/workspace/gone");
      vi.mocked(vs.workspace.findFiles).mockImplementationOnce(async () => { disk.directories.delete("/workspace/gone"); throw new Error("spawn rg ENOENT"); });
      created("/workspace/gone");
      await vi.waitFor(() => expect(enqueueListed).toHaveBeenCalled());
      await expect(enqueueListed.mock.results[0].value).resolves.toBeUndefined();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("reports a search failure while the folder still exists", async () => {
      const vs = await import("vscode");
      disk.directories.add("/workspace/pkg");
      vi.mocked(vs.workspace.findFiles).mockRejectedValueOnce(new Error("search broke"));
      created("/workspace/pkg");
      await vi.waitFor(() => expect(enqueueListed).toHaveBeenCalled());
      await expect(enqueueListed.mock.results[0].value).rejects.toThrow("search broke");
    });
  });

  it("enqueues create, change and delete events", () => {
    const resolverConfig = watchers[2].listeners;
    resolverConfig.create({ fsPath: "/workspace/tsconfig.json" });
    resolverConfig.change({ fsPath: String.raw`C:\workspace\pkg\package.json` });
    resolverConfig.delete({ fsPath: "/workspace/tsconfig.app.json" });

    expect(enqueue.mock.calls).toEqual([
      ["/workspace/tsconfig.json", "create"],
      [String.raw`C:\workspace\pkg\package.json`, "change"],
      ["/workspace/tsconfig.app.json", "delete"],
    ]);
  });

  it("enqueues a solution or project file, and ignores one in build output relative to its workspace folder (#958)", () => {
    const { create, change } = watchers[0].listeners;
    create({ fsPath: "/workspace/App.sln" });
    change({ fsPath: "/workspace/src/Lib/Shared.projitems" });
    create({ fsPath: "/workspace/src/Lib/obj/Lib.nuget.g.props" });
    change({ fsPath: "/workspace/src/bin/Debug/App.csproj" });
    expect(enqueue.mock.calls).toEqual([
      ["/workspace/App.sln", "create"],
      ["/workspace/src/Lib/Shared.projitems", "change"],
    ]);
  });

  it("keeps a project file whose workspace folder itself sits under bin (#958)", () => {
    folder.root = "/home/bin/ws";
    watchers[0].listeners.create({ fsPath: "/home/bin/ws/App.sln" });
    folder.root = "/workspace";
    expect(enqueue).toHaveBeenCalledWith("/home/bin/ws/App.sln", "create");
  });

  it("ignores events inside excluded directories, on both separators", () => {
    const { create, change, delete: remove } = watchers[2].listeners;
    create({ fsPath: "/workspace/node_modules/lib/package.json" });
    change({ fsPath: String.raw`C:\workspace\dist\tsconfig.json` });
    remove({ fsPath: "/workspace/.git/package.json" });
    // #1037: saving the index is no file that moved, a review would answer it each time.
    watchers[5].listeners.create({ fsPath: "/workspace/.graph-it/cache/reverse-index.json" });

    expect(enqueue).not.toHaveBeenCalled();
  });

  it("disposes every watcher", () => {
    sourceWatcher.dispose();
    expect(watchers.every(watcher => watcher.dispose.mock.calls.length === 1)).toBe(true);
  });

  describe("props and targets watcher (#896)", () => {
    const onBuildFileEvent = vi.fn();
    const props = () => watchers.find(watcher => watcher.glob === DOTNET_BUILD_FILE_GLOB)!;

    beforeEach(() => {
      watchers.length = 0;
      subscriptions.length = 0;
      onBuildFileEvent.mockClear();
      folder.root = "/workspace";
      sourceWatcher = new SourceFileWatcher({
        context: { subscriptions } as never,
        logger: { debug: vi.fn(), error: vi.fn() },
        fileChangeScheduler: { enqueue, enqueueListed } as unknown as FileChangeScheduler,
        onBuildFileEvent,
      });
      enqueue.mockClear();
    });

    it("has its own watcher, disposed and subscribed like the others", () => {
      expect(watchers).toHaveLength(7);
      expect(subscriptions).toHaveLength(7);
      sourceWatcher.dispose();
      expect(props().dispose).toHaveBeenCalledTimes(1);
    });

    it("reports create, change and delete to the callback and never enqueues them", () => {
      props().listeners.create({ fsPath: "/workspace/Directory.Packages.props" });
      props().listeners.change({ fsPath: "/workspace/build/Common.props" });
      props().listeners.delete({ fsPath: "/workspace/src/x.targets" });
      expect(onBuildFileEvent.mock.calls).toEqual([
        ["/workspace/Directory.Packages.props", "create"],
        ["/workspace/build/Common.props", "change"],
        ["/workspace/src/x.targets", "delete"],
      ]);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("ignores obj, bin, node_modules and .git below the workspace, on both separators", () => {
      props().listeners.create({ fsPath: "/workspace/src/App/obj/App.csproj.nuget.g.props" });
      props().listeners.change({ fsPath: String.raw`/workspace/bin/y.g.targets` });
      props().listeners.delete({ fsPath: "/workspace/node_modules/p/a.props" });
      props().listeners.change({ fsPath: "/workspace/.git/x.props" });
      expect(onBuildFileEvent).not.toHaveBeenCalled();
    });

    it("keeps watching a workspace that itself sits under bin/, and ignores a file outside any folder", () => {
      folder.root = "/home/me/bin/proj";
      props().listeners.change({ fsPath: "/home/me/bin/proj/Directory.Packages.props" });
      expect(onBuildFileEvent).toHaveBeenCalledTimes(1);
      folder.root = undefined;
      props().listeners.change({ fsPath: "/elsewhere/x.props" });
      expect(onBuildFileEvent).toHaveBeenCalledTimes(1);
    });
  });
});
