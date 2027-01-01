import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventHubOptions } from "../../src/extension/services/ExtensionEventHub";
import { ExtensionEventHub } from "../../src/extension/services/ExtensionEventHub";
import type { EventType } from "../../src/extension/services/FileChangeScheduler";

const vscodeWindow = vi.hoisted(() => ({ activeTextEditor: undefined as unknown }));

vi.mock("vscode", () => ({
  window: vscodeWindow,
}));

const fileDocument = (fsPath: string, scheme = "file") => ({ uri: { scheme, fsPath } }) as unknown as import("vscode").TextDocument;

function createOptions(overrides: Partial<EventHubOptions> = {}): EventHubOptions {
  const spider = {
    workspaceRoot: "/workspace",
    noteMovedFile: vi.fn(),
    reviewMovedFiles: vi.fn(async () => ({ reread: [] as string[], removed: [] as string[] })),
    invalidateFile: vi.fn(),
    reanalyzeFile: vi.fn(),
    reanalyzeDependentsOf: vi.fn(async () => []),
    handleResolverConfigChange: vi.fn(),
    isResolverConfig: vi.fn((file: string) => /(?:package|tsconfig[^\\/]*)\.json$/.test(file) || file.endsWith("base.json")),
    handleFileDeleted: vi.fn(),
    getExternalTemplateOwners: vi.fn((file: string) => (file.endsWith("host.html") ? ["/workspace/src/Host.vue"] : [])),
  };
  const stateManager = {
    currentSymbol: undefined,
    selectedSymbolId: undefined,
    invalidateSymbolCache: vi.fn(),
    getLastActiveFilePath: vi.fn().mockReturnValue("/workspace/src/index.ts"),
    setViewMode: vi.fn(),
  } as unknown as EventHubOptions["stateManager"];

  return {
    spider: spider as unknown as EventHubOptions["spider"],
    unusedAnalysisCache: { invalidate: vi.fn() } as unknown as EventHubOptions["unusedAnalysisCache"],
    stateManager,
    navigationService: undefined,
    viewProvider: () => undefined,
    updateGraph: vi.fn(),
    handleDrillDown: vi.fn(),
    logger: {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      setLevel: vi.fn(),
      level: "info",
      show: vi.fn(),
    } as unknown as EventHubOptions["logger"],
    ...overrides,
  };
}

describe("ExtensionEventHub", () => {
  it("reanalyzes and refreshes on file save", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileSaved("/workspace/src/index.ts");

    expect(options.unusedAnalysisCache?.invalidate).toHaveBeenCalled();
    expect(options.stateManager.invalidateSymbolCache).toHaveBeenCalled();
    expect(options.spider?.reanalyzeFile).toHaveBeenCalled();
    expect(options.updateGraph).toHaveBeenCalledWith(true, "fileSaved");
  });

  it("handles file change events", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("/workspace/src/index.ts", "change" as EventType);

    expect(options.spider?.reanalyzeFile).toHaveBeenCalled();
    expect(options.spider?.reanalyzeDependentsOf).toHaveBeenCalledWith("/workspace/src/index.ts", "change");
  });

  it("skips the refresh when a changed file is not in the drawn graph (it would drop the expansions)", async () => {
    const options = createOptions({ affectsFileGraph: (f) => f === "/workspace/src/drawn.ts" });
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("/workspace/src/other.ts", "change" as EventType);

    expect(options.spider?.reanalyzeFile).toHaveBeenCalled();
    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  it("refreshes when the changed file is drawn", async () => {
    const options = createOptions({ affectsFileGraph: (f) => f === "/workspace/src/drawn.ts" });
    await new ExtensionEventHub(options).handleFileChange("/workspace/src/drawn.ts", "change" as EventType);

    expect(options.updateGraph).toHaveBeenCalledWith(true, "fileChange");
  });

  it("refreshes when a re-analysed dependent is drawn", async () => {
    const options = createOptions({ affectsFileGraph: (f) => f === "/workspace/src/drawn.ts" });
    vi.mocked(options.spider!.reanalyzeDependentsOf).mockResolvedValueOnce(["/workspace/src/drawn.ts"]);
    await new ExtensionEventHub(options).handleFileChange("/workspace/src/new.ts", "create" as EventType);

    expect(options.updateGraph).toHaveBeenCalledWith(true, "fileChange");
  });

  // #886: the users of a deleted declaration lose their edge to it.
  it("re-analyses the dependents of a deleted file after dropping it from the index", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("/workspace/src/old.ts", "delete" as EventType);

    expect(options.spider?.handleFileDeleted).toHaveBeenCalledWith("/workspace/src/old.ts");
    expect(options.spider?.reanalyzeDependentsOf).toHaveBeenCalledWith("/workspace/src/old.ts", "delete");
  });

  // #1037: an import can lead to a file that came or left without its importer changing.
  it.each([
    ["/workspace/src/a.ts", "create", true],
    ["/workspace/src/a.ts", "delete", true],
    ["/workspace/src/a.ts", "change", false],
    ["/workspace/src/data.json", "create", true],
    ["/workspace/.gitignore", "change", true],
    ["/workspace/.graphitignore", "delete", true],
    ["/workspace/src/.gitignore", "change", false],
  ] as const)("notes %s for the next review on %s: %s", async (file, event, noted) => {
    const options = createOptions();

    await new ExtensionEventHub(options).handleFileChange(file, event);

    expect(vi.mocked(options.spider!.noteMovedFile).mock.calls).toEqual(noted ? [[file]] : []);
  });

  it.each(["create", "change"] as const)("never puts an excluded file into the index on %s, yet reviews its importers", async (event) => {
    const options = createOptions();
    const file = "/workspace/tests/fixtures/gen.ts";

    await new ExtensionEventHub(options).handleFileChange(file, event);
    await new ExtensionEventHub(options).handleFileSaved(file);

    expect(options.spider?.reanalyzeFile).not.toHaveBeenCalled();
    expect(options.spider?.invalidateFile).toHaveBeenCalledTimes(2);
    expect(options.spider?.reanalyzeDependentsOf).toHaveBeenCalledWith(file, event);
  });

  describe("review of the moved files (#1037)", () => {
    const review = { reread: ["/workspace/use.ts"], removed: ["/workspace/old.ts"] };

    it("drops the files read again or removed from every cache, then redraws", async () => {
      const onFileReviewed = vi.fn();
      const options = createOptions({ onFileReviewed, affectsFileGraph: (file) => file === "/workspace/old.ts" });
      vi.mocked(options.spider!.reviewMovedFiles).mockResolvedValueOnce(review);

      await new ExtensionEventHub(options).handleBurstEnd();

      expect(options.unusedAnalysisCache?.invalidate).toHaveBeenCalledWith(["/workspace/use.ts", "/workspace/old.ts"]);
      expect(vi.mocked(options.stateManager.invalidateSymbolCache).mock.calls).toEqual([["/workspace/use.ts"], ["/workspace/old.ts"]]);
      expect(onFileReviewed.mock.calls).toEqual([["/workspace/use.ts", "change"], ["/workspace/old.ts", "delete"]]);
      expect(options.updateGraph).toHaveBeenCalledExactlyOnceWith(true, "fileChange");
    });

    it.each([
      ["nothing moved", { reread: [], removed: [] }],
      ["no drawn file is concerned", review],
    ])("keeps the view as it is when %s", async (_case, result) => {
      const options = createOptions({ affectsFileGraph: () => false });
      vi.mocked(options.spider!.reviewMovedFiles).mockResolvedValueOnce(result);

      await new ExtensionEventHub(options).handleBurstEnd();

      expect(options.updateGraph).not.toHaveBeenCalled();
    });

    it("logs a failed review without rejecting, and reviews again the next time", async () => {
      const options = createOptions();
      vi.mocked(options.spider!.reviewMovedFiles).mockRejectedValueOnce(new Error("disk gone")).mockResolvedValueOnce(review);
      const hub = new ExtensionEventHub(options);

      expect(await hub.reviewMovedFiles()).toEqual([]);
      expect(options.logger.warn).toHaveBeenCalledWith(expect.stringContaining("next refresh tries again"), "disk gone");
      expect(options.unusedAnalysisCache?.invalidate).not.toHaveBeenCalled();
      expect(await hub.reviewMovedFiles()).toEqual(["/workspace/use.ts", "/workspace/old.ts"]);
    });

    it("reviews nothing without a spider or once disposed", async () => {
      expect(await new ExtensionEventHub(createOptions({ spider: undefined })).reviewMovedFiles()).toEqual([]);
      const options = createOptions();
      const hub = new ExtensionEventHub(options);
      await hub.dispose();
      await hub.handleBurstEnd();
      expect(await hub.reviewMovedFiles()).toEqual([]);
      expect(options.spider?.reviewMovedFiles).not.toHaveBeenCalled();
    });
  });

  // #387: importers of a file that did not exist yet never change themselves.
  it("re-analyses the importers waiting on a created file", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("/workspace/src/new.ts", "create" as EventType);

    expect(options.spider?.reanalyzeFile).toHaveBeenCalledWith("/workspace/src/new.ts");
    expect(options.spider?.reanalyzeDependentsOf).toHaveBeenCalledWith("/workspace/src/new.ts", "create");
  });

  // #419: a tsconfig / package.json change moves no importer's mtime.
  it.each(["tsconfig.json", "tsconfig.app.json", "package.json"])("re-indexes the workspace when %s is deleted", async (name) => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange(`C:\\workspace\\pkg\\${name}`, "delete" as EventType);

    expect(options.spider?.handleResolverConfigChange).toHaveBeenCalledWith(`C:\\workspace\\pkg\\${name}`);
    expect(options.spider?.handleFileDeleted).not.toHaveBeenCalled();
    expect(options.updateGraph).toHaveBeenCalledWith(true, "fileChange");
  });

  // #432: the call graph keeps cross-file edges resolved with the old configuration.
  it("drops the stores the Spider does not own before refreshing, only when the index was rebuilt", async () => {
    const onResolverConfigChanged = vi.fn().mockResolvedValue(undefined);
    const options = createOptions({ onResolverConfigChanged });
    vi.mocked(options.spider!.handleResolverConfigChange).mockResolvedValueOnce(3).mockResolvedValueOnce(null);
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("C:\\workspace\\tsconfig.json", "change" as EventType);
    expect(onResolverConfigChanged).toHaveBeenCalledTimes(1);
    expect(onResolverConfigChanged.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(options.updateGraph).mock.invocationCallOrder[0]);

    await hub.handleFileChange("C:\\workspace\\tsconfig.json", "change" as EventType);
    expect(onResolverConfigChanged).toHaveBeenCalledTimes(1);
  });

  // #431: an `extends` target named outside tsconfig*.json is a resolver config too.
  it("re-indexes the workspace when a config the Spider reports as an extends target changes", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("C:\\workspace\\config\\base.json", "change" as EventType);

    expect(options.spider?.handleResolverConfigChange).toHaveBeenCalledWith("C:\\workspace\\config\\base.json");
  });

  it("ignores a JSON file the Spider does not report as a resolver config", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("C:\\workspace\\data.json", "change" as EventType);

    expect(options.spider?.handleResolverConfigChange).not.toHaveBeenCalled();
    expect(options.spider?.reanalyzeFile).not.toHaveBeenCalled();
    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  // #430: an edit that keeps the effective resolver configuration re-indexes nothing.
  it("leaves the graph untouched when the resolver configuration is unchanged", async () => {
    const options = createOptions();
    vi.mocked(options.spider!.handleResolverConfigChange).mockResolvedValueOnce(null);
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("C:\\workspace\\package.json", "change" as EventType);

    expect(options.spider?.handleResolverConfigChange).toHaveBeenCalledWith("C:\\workspace\\package.json");
    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  it("throws when an existing changed file cannot be analysed, and ignores unsupported files", async () => {
    const options = createOptions();
    vi.mocked(options.spider!.reanalyzeFile).mockResolvedValueOnce(null);
    const hub = new ExtensionEventHub(options);

    // This test file exists on disk: its analysis failure is real.
    await expect(hub.handleFileChange(__filename, "change" as EventType)).rejects.toThrow(/ExtensionEventHub\.test\.ts/);
    await hub.handleFileChange("/workspace/README.md", "change" as EventType);
    await hub.handleFileSaved("/workspace/README.md");

    expect(options.spider?.reanalyzeFile).toHaveBeenCalledTimes(1);
    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  // A change or create event queued before the file was deleted: its delete event follows.
  it.each(["change", "create"])("skips a %s event for a file deleted before it ran", async (eventType) => {
    const options = createOptions();
    vi.mocked(options.spider!.reanalyzeFile).mockResolvedValueOnce(null);
    const hub = new ExtensionEventHub(options);

    await expect(hub.handleFileChange("/workspace/src/gone.ts", eventType as EventType)).resolves.toBeUndefined();

    expect(options.spider?.reanalyzeDependentsOf).not.toHaveBeenCalled();
    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  it("re-analyses the .vue owning a saved external template, and nothing for any other HTML file", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    await hub.handleFileSaved("/workspace/src/other.html");
    expect(options.spider?.reanalyzeFile).not.toHaveBeenCalled();

    await hub.handleFileSaved("/workspace/src/host.html");
    expect(options.spider?.reanalyzeFile).toHaveBeenCalledWith("/workspace/src/Host.vue");
    expect(options.unusedAnalysisCache?.invalidate).toHaveBeenCalledWith(["/workspace/src/Host.vue"]);
    expect(options.updateGraph).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a spider", async () => {
    const options = createOptions({ spider: undefined });
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("/workspace/src/index.ts", "create" as EventType);
    await hub.handleFileSaved("/workspace/src/index.ts");

    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  it("drills down again into the current symbol on save and change", async () => {
    const options = createOptions();
    Object.assign(options.stateManager, { currentSymbol: "/workspace/src/index.ts:main" });
    const hub = new ExtensionEventHub(options);

    await hub.handleFileSaved("/workspace/src/index.ts");
    await hub.handleFileChange("/workspace/src/index.ts", "change" as EventType);

    expect(options.handleDrillDown).toHaveBeenCalledTimes(2);
    expect(options.handleDrillDown).toHaveBeenCalledWith("/workspace/src/index.ts:main", true);
    expect(options.updateGraph).not.toHaveBeenCalled();
  });

  it("leaves the symbol view of a deleted file, and refreshes for any other deletion", async () => {
    const options = createOptions();
    Object.assign(options.stateManager, { selectedSymbolId: "/workspace/src/gone.ts" });
    const hub = new ExtensionEventHub(options);

    await hub.handleFileChange("/workspace/src/gone.ts", "delete" as EventType);
    expect(options.spider?.handleFileDeleted).toHaveBeenCalledWith("/workspace/src/gone.ts");
    expect(options.stateManager.setViewMode).toHaveBeenCalledWith("file");
    expect(options.stateManager.selectedSymbolId).toBeUndefined();
    expect(options.updateGraph).toHaveBeenCalledWith();

    await hub.handleFileChange("/workspace/src/other.ts", "delete" as EventType);
    expect(options.updateGraph).toHaveBeenLastCalledWith(true, "fileChange");
  });

  it("refreshes for the active file, in symbol mode or not, and ignores other editors", async () => {
    const options = createOptions();
    const hub = new ExtensionEventHub(options);

    vscodeWindow.activeTextEditor = undefined;
    await hub.handleActiveFileChanged();
    vscodeWindow.activeTextEditor = { document: { uri: { scheme: "file" }, fileName: "/workspace/notes.txt" } };
    await hub.handleActiveFileChanged();
    expect(options.updateGraph).not.toHaveBeenCalled();

    vscodeWindow.activeTextEditor = { document: { uri: { scheme: "file" }, fileName: "/workspace/src/a.ts" } };
    await hub.handleActiveFileChanged();
    expect(options.updateGraph).toHaveBeenCalledWith(true, "navigation");

    Object.assign(options.stateManager, { currentSymbol: "/workspace/src/index.ts:main" });
    await hub.handleActiveFileChanged();
    expect(options.handleDrillDown).toHaveBeenCalledWith("/workspace/src/a.ts", true);
    vscodeWindow.activeTextEditor = undefined;
  });

  describe("handleFileSaveDocument", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("debounces saves of the viewed file into one refresh", async () => {
      const options = createOptions();
      const postMessage = vi.fn();
      options.viewProvider = () => ({ webview: { postMessage } }) as unknown as import("vscode").WebviewView;
      const onFileSaved = vi.fn().mockResolvedValue(undefined);
      const hub = new ExtensionEventHub(options);

      hub.handleFileSaveDocument(fileDocument("/workspace/src/index.ts"), onFileSaved);
      hub.handleFileSaveDocument(fileDocument("/workspace/src/index.ts"), onFileSaved);
      await vi.advanceTimersByTimeAsync(500);

      expect(postMessage).toHaveBeenCalledWith({ command: "refreshing" });
      expect(onFileSaved).toHaveBeenCalledTimes(1);
      expect(onFileSaved).toHaveBeenCalledWith("/workspace/src/index.ts");
    });

    it("skips other files and non-file schemes, and logs a failed refresh", async () => {
      const options = createOptions();
      const onFileSaved = vi.fn().mockRejectedValue("boom");
      const hub = new ExtensionEventHub(options);

      hub.handleFileSaveDocument(fileDocument("/workspace/src/other.ts"), onFileSaved);
      hub.handleFileSaveDocument(fileDocument("/workspace/src/index.ts", "untitled"), onFileSaved);
      await vi.advanceTimersByTimeAsync(500);
      expect(onFileSaved).not.toHaveBeenCalled();

      hub.handleFileSaveDocument(fileDocument("/workspace/src/index.ts"), onFileSaved);
      await vi.advanceTimersByTimeAsync(500);
      expect(options.logger.error).toHaveBeenCalledWith("Error refreshing view after file save", new Error("boom"));
    });

    it("compares the saved file with the drilled-down symbol's file", async () => {
      const options = createOptions({
        navigationService: {
          parseFilePathAndSymbol: () => ({ actualFilePath: "/workspace/src/sym.ts" }),
        } as unknown as EventHubOptions["navigationService"],
      });
      Object.assign(options.stateManager, { currentSymbol: "/workspace/src/sym.ts:fn" });
      const onFileSaved = vi.fn().mockResolvedValue(undefined);
      const hub = new ExtensionEventHub(options);

      hub.handleFileSaveDocument(fileDocument("/workspace/src/sym.ts"), onFileSaved);
      await vi.advanceTimersByTimeAsync(500);
      expect(onFileSaved).toHaveBeenCalledWith("/workspace/src/sym.ts");
    });

    it("cancels a pending refresh and ignores events once disposed", async () => {
      const options = createOptions();
      const onFileSaved = vi.fn().mockResolvedValue(undefined);
      const hub = new ExtensionEventHub(options);

      hub.handleFileSaveDocument(fileDocument("/workspace/src/index.ts"), onFileSaved);
      await hub.dispose();
      await vi.advanceTimersByTimeAsync(500);
      hub.handleFileSaveDocument(fileDocument("/workspace/src/index.ts"), onFileSaved);
      await hub.handleFileSaved("/workspace/src/index.ts");
      await hub.handleFileChange("/workspace/src/index.ts", "change" as EventType);
      await hub.handleActiveFileChanged();

      expect(onFileSaved).not.toHaveBeenCalled();
      expect(options.spider?.reanalyzeFile).not.toHaveBeenCalled();
    });
  });
});
