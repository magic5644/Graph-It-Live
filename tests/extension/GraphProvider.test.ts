import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { Spider } from "../../src/analyzer/Spider";
import { normalizePath, SpiderError, SpiderErrorCode } from "../../src/analyzer/types";
import { GraphProvider } from "../../src/extension/GraphProvider";
import { graphProviderServiceTokens } from "../../src/extension/services/graphProviderServiceContainer";
import { NO_DEPENDENCIES_FOUND } from "../../src/shared/constants";

const testRootDir = path.resolve(process.cwd(), "temp-test-root");
const np = (p: string) => normalizePath(p);


// Mock vscode
vi.mock("vscode", () => {
  const mockStatusBarItem = {
    text: "",
    tooltip: "",
    show: vi.fn(),
    hide: vi.fn(),
    dispose: vi.fn(),
  };

  const mockFileSystemWatcher = {
    onDidCreate: vi.fn(),
    onDidDelete: vi.fn(),
    onDidChange: vi.fn(),
    dispose: vi.fn(),
  };

  const mockOutputChannel = {
    appendLine: vi.fn(),
    show: vi.fn(),
    dispose: vi.fn(),
  };

  const mockRootDir = path.resolve(process.cwd(), "temp-test-root");
  return {
    Uri: {
      file: (p: string) => ({ fsPath: p }),
      joinPath: (...args: any[]) => ({ fsPath: args.join("/") }),
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: mockRootDir } }],
      getConfiguration: () => ({
        get: () => true,
      }),
      openTextDocument: vi.fn(),
      // Like VS Code: workspace-relative with "/" on every OS.
      asRelativePath: (p: string) => path.relative(mockRootDir, p).replaceAll("\\", "/"),
      createFileSystemWatcher: vi.fn().mockReturnValue(mockFileSystemWatcher),
      onDidSaveTextDocument: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    },
    window: {
      showTextDocument: vi.fn(),
      showErrorMessage: vi.fn(),
      showInformationMessage: vi.fn(),
      showWarningMessage: vi.fn(),
      showSaveDialog: vi.fn(),
      activeColorTheme: { kind: 2 },
      createStatusBarItem: vi.fn().mockReturnValue(mockStatusBarItem),
      createOutputChannel: vi.fn().mockReturnValue(mockOutputChannel),
      withProgress: vi
        .fn()
        .mockImplementation(async (_options: any, task: any) => {
          // Execute the task with a mock progress reporter
          const mockProgress = { report: vi.fn() };
          const mockToken = {
            isCancellationRequested: false,
            onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
          };
          return task(mockProgress, mockToken);
        }),
      activeTextEditor: {
        document: {
          uri: { scheme: "file" },
          fileName: path.join(mockRootDir, "src", "main.ts"),
        },
      },
    },
    commands: {
      executeCommand: vi.fn(),
    },
    env: { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    ViewColumn: { One: 1 },
    WebviewViewProvider: class {}, //NOSONAR
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    ProgressLocation: { Window: 10, Notification: 15 },
    StatusBarAlignment: { Left: 1, Right: 2 },
  };
});

// Mock Spider
vi.mock("../../src/analyzer/Spider", () => {
  const spiderRootDir = path.resolve(process.cwd(), "temp-test-root");
  const SpiderMock = vi.fn();
  SpiderMock.mockImplementation(function () {
    return {
      workspaceRoot: spiderRootDir,
      noteMovedFile: vi.fn(),
      reviewMovedFiles: vi.fn().mockResolvedValue({ reread: [], removed: [] }),
      setIgnoredFiles: vi.fn().mockReturnValue(false),
      isIndexSettled: vi.fn().mockResolvedValue(true),
      analyze: vi
        .fn()
        .mockResolvedValue([path.join(spiderRootDir, "src", "utils.ts")]),
      crawl: vi.fn().mockResolvedValue({ nodes: [], edges: [] }),
      updateConfig: vi.fn(),
      getFileOwners: vi.fn(),
      // New methods for reverse index
      buildFullIndex: vi
        .fn()
        .mockResolvedValue({ indexedFiles: 0, duration: 0, cancelled: false }),
      buildFullIndexInWorker: vi
        .fn()
        .mockResolvedValue({ indexedFiles: 0, duration: 0, cancelled: false }),
      enableReverseIndex: vi.fn().mockReturnValue(false),
      disableReverseIndex: vi.fn(),
      disposeWorker: vi.fn(),
      hasReverseIndex: vi.fn().mockReturnValue(false),
      validateReverseIndex: vi.fn().mockResolvedValue(null),
      getSerializedReverseIndex: vi.fn().mockReturnValue(null),
      reindexStaleFiles: vi.fn().mockResolvedValue(0),
      cancelIndexing: vi.fn(),
      // New methods for file invalidation
      invalidateFile: vi.fn().mockReturnValue(true),
      invalidateFiles: vi.fn().mockReturnValue(0),
      reanalyzeFile: vi.fn().mockResolvedValue([]),
      reanalyzeDependentsOf: vi.fn().mockResolvedValue([]),
      handleFileDeleted: vi.fn(),
      isResolverConfig: vi.fn().mockReturnValue(false),
      // IndexerStatus subscription
      subscribeToIndexStatus: vi.fn().mockReturnValue(() => {}),
      getIndexStatus: vi.fn().mockReturnValue({
        state: "idle",
        processed: 0,
        total: 0,
        currentFile: undefined,
        percentage: 0,
        startTime: undefined,
        errorMessage: undefined,
      }),
      findReferencingFiles: vi.fn().mockResolvedValue([]),
      newSymbolRequest: vi.fn(() => ({})),
      resolveModuleSpecifier: vi
        .fn()
        .mockResolvedValue(path.join(spiderRootDir, "src", "utils.ts")),
    };
  });
  return { Spider: SpiderMock };
});

describe("GraphProvider", () => {
  it("prepares branch watch without opening a webview and rejects an incomplete index", async () => {
    const spider = provider.getSpiderForLmTools()!;
    Object.assign(spider, {
      workspaceRoot: testRootDir,
      getIndexStatus: () => ({ state: 'complete', total: 1 }),
      isReverseIndexEnabled: () => true,
      enableReverseIndex: vi.fn(), disableReverseIndex: vi.fn(), clearCache: vi.fn(),
      getSerializedReverseIndex: () => JSON.stringify({ fileHashes: { [path.join(testRootDir, 'src/main.ts')]: {} } }),
      validateReverseIndex: vi.fn().mockResolvedValue({ isValid: true, staleFiles: [], missingFiles: [] }),
    });
    await provider.prepareBranchWatchIndex({ headSha: 'first', readablePaths: [] });
    expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
    await provider.prepareBranchWatchIndex({ headSha: 'first', readablePaths: [] });
    expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
    Object.assign(spider, { validateReverseIndex: vi.fn().mockResolvedValue({ isValid: false, staleFiles: [], missingFiles: [] }) });
    await expect(provider.prepareBranchWatchIndex({ headSha: 'second', readablePaths: [] })).rejects.toThrow('incomplete');
  });

  // #1037: `tests/fixtures/` is tracked by Git and never indexed: asking for it would read as an incomplete index.
  it("leaves the excluded files out of the branch watch validation", async () => {
    const spider = provider.getSpiderForLmTools()!;
    const validateReverseIndex = vi.fn().mockResolvedValue({ isValid: true, staleFiles: [], missingFiles: [] });
    Object.assign(spider, { getIndexStatus: () => ({ state: 'complete', total: 1 }), isReverseIndexEnabled: () => true, validateReverseIndex });

    await provider.prepareBranchWatchIndex({
      headSha: 'first',
      readablePaths: ['src/main.ts', 'tests/fixtures/x.ts'],
      changes: [{ kind: 'modified', path: 'tests/fixtures/x.ts' }] as never,
    });

    const main = normalizePath(path.join(testRootDir, 'src', 'main.ts'));
    const [, paths, toCheck] = validateReverseIndex.mock.calls[0] as [number, string[], string[]];
    expect([paths, toCheck].map((list) => list.map(normalizePath))).toEqual([[main], [main]]);
  });

  // #1037: what no event tells (an ignored folder, an asset) is followed before the graph is read.
  it.each([
    ["navigation", 0, 1],
    ["fileChange", 0, 1],
    ["fileChange", 2, 0],
    ["manual", 2, 1],
  ] as const)("reviews the moved files before a %s refresh with %i pending events: %i", async (reason, pending, reviews) => {
    const spider = getService<any>(graphProviderServiceTokens.spider);
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test" };
    await (provider as any)["_stateManager"].setLastActiveFilePath(path.join(testRootDir, "src", "main.ts"));
    (provider as any)._view = { webview };
    vi.spyOn(provider.fileChangeScheduler!, "getPendingCount").mockReturnValue(pending);

    await provider.updateGraph(true, reason);

    expect(spider.reviewMovedFiles).toHaveBeenCalledTimes(reviews);
    expect(spider.crawl).toHaveBeenCalled();
    if (reviews > 0) expect(spider.reviewMovedFiles.mock.invocationCallOrder[0]).toBeLessThan(spider.crawl.mock.invocationCallOrder[0]);
  });

  it("prepares branch watch when the branch deletes a source file (#313)", async () => {
    const spider = provider.getSpiderForLmTools()!;
    const deleted = normalizePath(path.join(testRootDir, 'src', 'old', 'gone.ts'));
    const validateReverseIndex = vi.fn()
      .mockResolvedValueOnce({ isValid: false, staleFiles: [], missingFiles: [deleted] })
      .mockResolvedValueOnce({ isValid: true, staleFiles: [], missingFiles: [] });
    Object.assign(spider, {
      workspaceRoot: testRootDir,
      getIndexStatus: () => ({ state: 'complete', total: 1 }),
      isReverseIndexEnabled: () => true,
      validateReverseIndex,
    });
    const scheduler = { enqueue: vi.fn(), whenIdle: vi.fn().mockResolvedValue(undefined) };
    Object.assign(provider, { _fileChangeScheduler: scheduler });

    // Backslash separators in the Git change path must resolve to the same normalized key.
    await expect(provider.prepareBranchWatchIndex({
      headSha: 'deleting-branch',
      readablePaths: [],
      changes: [{ kind: 'deleted', path: String.raw`src\old\gone.ts` }],
    })).resolves.toBeUndefined();

    expect(validateReverseIndex).toHaveBeenNthCalledWith(1, 0, [], [deleted]);
    expect(scheduler.enqueue).toHaveBeenCalledWith(deleted, 'delete');
    expect(validateReverseIndex).toHaveBeenCalledTimes(2);
  });

  let provider: GraphProvider;
  let extensionUri: vscode.Uri;
  let mockContext: vscode.ExtensionContext;

  const getService = <T,>(token: symbol): T =>
    (provider as any)._container.get(token);

  beforeEach(() => {
    vi.clearAllMocks();
    extensionUri = { fsPath: "/extension" } as vscode.Uri;
    mockContext = {
      extensionUri,
      subscriptions: [],
      workspaceState: {
        get: vi.fn(),
        update: vi.fn(),
      },
      globalState: {
        get: vi.fn(),
        update: vi.fn(),
        setKeysForSync: vi.fn(),
      },
      secrets: {
        get: vi.fn(),
        store: vi.fn(),
        delete: vi.fn(),
        onDidChange: vi.fn(),
      },
      extensionMode: vscode.ExtensionMode.Test,
      asAbsolutePath: vi.fn(),
      storageUri: undefined,
      globalStorageUri: {
        fsPath: path.join(process.cwd(), ".test-storage"),
      } as vscode.Uri,
      logUri: undefined,
      environmentVariableCollection: {} as any,
    } as unknown as vscode.ExtensionContext;

    provider = new GraphProvider(extensionUri, mockContext);
  });

  it("should initialize Spider on creation", () => {
    // Spider is now constructed via SpiderBuilder, so we verify Spider was created
    // by checking that the spider service is available in the container
    const spider = getService(graphProviderServiceTokens.spider);
    expect(spider).toBeDefined();
    expect(Spider).toHaveBeenCalled();
    // Source files, the architecture rule files the Architecture view reads, the resolver configs (#419) and the project markers (#758), MSBuild props and targets (#896), created folders (#960), ignore files (#1037).
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(7);
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith("**/*", false, true, true);
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith("**/*.{props,targets}");
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith("**/graphit.architecture{,.baseline}.json");
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith("**/*.json");
  });

  it("passes the call graph E2E observability and click driver through, with neutral values before wiring", async () => {
    expect([provider.getCallGraphRenderCount(), provider.getCallGraphNodeCount(), provider.getCallGraphEdgeCount(), provider.getCallGraphCycleCount()]).toEqual([0, 0, 0, 0]);
    expect(provider.getCallGraphE2EGraph()).toBeNull();
    expect(await provider.clickCallGraphNode("/w/a.tsx:A:0")).toBe(false);

    const graph = { rootSymbolId: "r", nodes: [], edges: [] };
    const service = {
      getCallGraphRenderCount: () => 1, getCallGraphNodeCount: () => 2, getCallGraphEdgeCount: () => 3, getCallGraphCycleCount: () => 4,
      getCallGraphE2EGraph: () => graph, clickCallGraphNodeForE2E: vi.fn().mockResolvedValue(true),
    };
    provider.setCallGraphViewService(service as never);

    expect([provider.getCallGraphRenderCount(), provider.getCallGraphNodeCount(), provider.getCallGraphEdgeCount(), provider.getCallGraphCycleCount()]).toEqual([1, 2, 3, 4]);
    expect(provider.getCallGraphE2EGraph()).toBe(graph);
    expect(await provider.clickCallGraphNode("/w/a.tsx:A:0")).toBe(true);
    expect(service.clickCallGraphNodeForE2E).toHaveBeenCalledWith("/w/a.tsx:A:0");
  });

  // #770: without a folder, commands say why and the view leaves "Waiting for graph data...".
  it("tells the user to open a folder instead of spinning or claiming success", async () => {
    const folders = vscode.workspace.workspaceFolders;
    (vscode.workspace as any).workspaceFolders = [];
    try {
      const empty = new GraphProvider(extensionUri, mockContext);
      const webview = {
        postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", cspSource: "test-csp",
        onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
      };
      empty.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
      await vi.waitFor(() => expect(webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: "emptyState", reason: "no-workspace" }),
      ));
      expect(empty.getWorkspaceRoot()).toBeUndefined();

      const commands = [
        () => empty.forceReindex(), () => empty.refreshGraph(), () => empty.setViewModeFile(),
        () => empty.setViewModeList(), () => empty.setViewModeSymbol(), () => empty.setViewModeArchitecture(),
        () => empty.showReverseDependencies(), () => empty.hideReverseDependencies(), () => empty.expandAllNodes(),
      ];
      for (const run of commands) {
        vi.mocked(vscode.window.showWarningMessage).mockClear();
        await run();
        expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
        expect(vi.mocked(vscode.window.showWarningMessage).mock.calls[0][0]).toMatch(/^Graph-It-Live: open a folder to /);
      }
      expect(vscode.window.showInformationMessage).not.toHaveBeenCalled();
      expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("setContext", "graph-it-live.viewMode", "list");

      // The Flow tab draws a loose file: the Architecture mode opens without a folder (#795).
      vi.mocked(vscode.window.showWarningMessage).mockClear();
      await empty.setViewModeArchitecture({ allowNoWorkspace: true });
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
      expect(empty.getViewMode()).toBe("architecture");
      expect(webview.postMessage).toHaveBeenCalledWith({ command: "switchViewMode", mode: "architecture" });
      // The view loaded after the switch (its first load, or a reload) asks again: the Flow tab, not the no-folder state.
      webview.postMessage.mockClear();
      await empty.updateGraph();
      expect(webview.postMessage.mock.calls).toEqual([[{ command: "switchViewMode", mode: "architecture" }]]);
      const flow = { handleWebviewMessage: vi.fn(async () => {}), onMounted: vi.fn(), setFollow: vi.fn() };
      empty.setFlowDiagramService(flow as any);
      const onMessage = webview.onDidReceiveMessage.mock.calls[0][0];
      await onMessage({ command: "architectureMounted" });
      await onMessage({ command: "diagramRescope", tab: "units", crumb: { kind: "workspace", label: "w" } });
      expect(flow.onMounted).toHaveBeenCalledOnce();
      expect(empty.getArchitectureViewService()).toBeUndefined();
    } finally {
      (vscode.workspace as any).workspaceFolders = folders;
    }
  });

  it("focuses the view for a Flow diagram without a folder, and says so when it does not open", async () => {
    vi.mocked(vscode.window.showWarningMessage).mockClear();
    vi.useFakeTimers();
    try {
      const switching = provider.setViewModeArchitecture({ allowNoWorkspace: true });
      await vi.advanceTimersByTimeAsync(10_000);
      await switching;
    } finally {
      vi.useRealTimers();
    }
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("graph-it-live.graphView.focus");
    expect(vi.mocked(vscode.window.showWarningMessage).mock.calls[0][0]).toBe(
      'Graph-It-Live: open the Dependency Graph view to show the Flow diagram (run "Graph-It-Live: Show Dependency Graph").',
    );
  });

  it("waits for the view the focus command resolves later, then switches it to the Architecture mode", async () => {
    vi.mocked(vscode.window.showWarningMessage).mockClear();
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })), cspSource: "test-csp" };
    vi.mocked(vscode.commands.executeCommand).mockImplementationOnce(async () => {
      // VS Code resolves the view after the focus command returned.
      setTimeout(() => provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any), 0);
    });
    await provider.setViewModeArchitecture({ allowNoWorkspace: true });
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(webview.postMessage).toHaveBeenCalledWith({ command: "switchViewMode", mode: "architecture" });
  });

  it("asks to open the Dependency Graph view when a view command runs before it", async () => {
    await provider.setViewModeList();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
      'Graph-It-Live: open the Dependency Graph view to show the list view (run "Graph-It-Live: Show Dependency Graph").',
    );
  });

  it("reports the sidebar view resolved only between resolveWebviewView and its disposal", () => {
    let dispose: () => void = () => {};
    const view = {
      webview: { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })), cspSource: "test-csp" },
      onDidDispose: vi.fn((listener: () => void) => { dispose = listener; }),
    };

    expect(provider.isGraphViewResolved()).toBe(false);
    provider.resolveWebviewView(view as any, {} as any, {} as any);
    expect(provider.isGraphViewResolved()).toBe(true);
    dispose();
    expect(provider.isGraphViewResolved()).toBe(false);
  });

  it("should update graph when updateGraph is called", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    // Resolve the view first
    provider.resolveWebviewView(view as any, {} as any, {} as any);

    // Setup mock return
    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    const mockGraphData = {
      nodes: [mainTsPath],
      edges: [],
    };
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    (spiderMock.crawl as any).mockResolvedValue(
      mockGraphData,
    );

    await provider.updateGraph();

    expect(webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "updateGraph",
        filePath: mainTsPath,
        data: expect.objectContaining(mockGraphData),
        expandAll: undefined, // globalState.get returns undefined by default mock
      }),
    );
    // E2E observability: the file the file graph is rooted on.
    expect(provider.getFileGraphRoot()).toBe(mainTsPath);
  });

  it("should resolve module specifiers when drilling down", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    // Resolve the view first
    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    // ensure getSymbolGraph returns something useful
    spiderMock.getSymbolGraph = vi.fn().mockResolvedValue({
      symbols: [
        {
          name: "format",
          id: path.join(testRootDir, "src", "utils.ts") + ":format",
          isExported: true,
        },
      ],
      dependencies: [],
    });

    // Call the private handler with a module specifier + symbol
    await (provider as any).handleDrillDown("./utils:format");

    // We expect resolveModuleSpecifier to have been invoked using the active editor as base
    expect(spiderMock.resolveModuleSpecifier).toHaveBeenCalled();

    // And the webview should have seen a symbolGraph message for the resolved absolute path with symbol
    expect(webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "symbolGraph",
        filePath: expect.stringContaining("utils.ts:format"),
      }),
    );
  });

  it("forwards the symbol view's React file metadata to the webview", () => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    const nodeMetadata = { "/ws/Card.tsx": { hubScore: 0, framework: "react" as const } };
    (provider as any)._sendSymbolGraphToWebview({
      nodes: [], edges: [], symbolData: { symbols: [], dependencies: [] }, referencingFiles: [], nodeMetadata,
    }, "/ws/Card.tsx", false);
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: "symbolGraph", data: expect.objectContaining({ nodeMetadata }),
    }));
  });

  it("forwards the incoming scan of a truncated C# symbol view and exposes it for E2E", () => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    expect(provider.getSymbolViewE2EState()).toBeUndefined();
    const incomingScan = { scanned: 200, total: 250, failed: 1 };
    (provider as any)._sendSymbolGraphToWebview({
      nodes: [], edges: [], referencingFiles: ["/ws/R.cs"], incomingScan,
      symbolData: {
        symbols: [{ id: "/ws/T.cs:T", name: "T", kind: "Class", line: 1, endLine: 2, isExported: true, category: "class", partial: true }],
        dependencies: [{ sourceSymbolId: "/ws/T.cs:T", targetSymbolId: "/ws/U.cs:U", targetFilePath: "/ws/U.cs" }],
      },
    }, "/ws/T.cs", false);
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: "symbolGraph", data: expect.objectContaining({ incomingScan }),
    }));
    expect(provider.getSymbolViewE2EState()).toEqual({
      filePath: "/ws/T.cs",
      symbols: [{ id: "/ws/T.cs:T", name: "T", kind: "Class", parentSymbolId: undefined, partial: true }],
      dependencies: [{ sourceSymbolId: "/ws/T.cs:T", targetSymbolId: "/ws/U.cs:U" }],
      referencingFileCount: 1,
      incomingScan,
    });
  });

  it("replays the incoming scan and the E2E state when a symbol view is served from the cache", () => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    const incomingScan = { scanned: 200, total: 250, failed: 0 };
    (provider as any)._symbolGraphCache = {
      filePath: "/ws/T.cs", rootNodeId: "/ws/T.cs", timestamp: Date.now(),
      result: { nodes: [], edges: [], referencingFiles: [], incomingScan, symbolData: { symbols: [], dependencies: [] } },
    };
    const seq = (provider as any)._drillDownSeq;
    expect((provider as any)._trySymbolGraphFromCache("/ws/T.cs", "/ws/T.cs", seq, false, "symbol")).toBe(true);
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ incomingScan }) }));
    expect(provider.getSymbolViewE2EState()).toMatchObject({ filePath: "/ws/T.cs", incomingScan });
  });

  it("should trigger force reindex", async () => {
    // Ensure spider mock has a worker call available
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    spiderMock.buildFullIndexInWorker = vi.fn().mockResolvedValue({
      indexedFiles: 1,
      duration: 10,
      cancelled: false,
      data: [],
    });
    // The index lock lives in <workspaceRoot>/.graph-it/cache/: keep it out of the repo.
    spiderMock.workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-provider-"));

    try {
      await provider.forceReindex();

      expect(spiderMock.buildFullIndexInWorker).toHaveBeenCalled();
    } finally {
      fs.rmSync(spiderMock.workspaceRoot, { recursive: true, force: true });
    }
  });

  it("should return index status", () => {
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    spiderMock.getIndexStatus = vi.fn().mockReturnValue({
      state: "idle",
      processed: 0,
      total: 0,
      currentFile: undefined,
      percentage: 0,
      startTime: undefined,
      cancelled: false,
    });

    const status = provider.getIndexStatus();
    expect(status).toBeTruthy();
    expect(spiderMock.getIndexStatus).toHaveBeenCalled();
  });

  it("should set view mode to file", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    (spiderMock.crawl as any).mockResolvedValue({
      nodes: [np(mainTsPath)],
      edges: [],
    });

    // Set up active editor
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: "file" }, fileName: mainTsPath },
    };

    await provider.setViewModeFile();

    // Verify mode was set to "file"
    expect((provider as any)["_stateManager"].viewMode).toBe("file");

    // Verify context key was updated
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "setContext",
      "graph-it-live.viewMode",
      "file",
    );

    // Verify graph was updated
    expect(webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "updateGraph",
        filePath: mainTsPath,
        isRefresh: false,
      }),
    );
  });

  it("should set view mode to list", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    spiderMock.getSymbolGraph = vi.fn().mockResolvedValue({
      symbols: [],
      dependencies: [],
    });

    // Set up active editor
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: "file" }, fileName: mainTsPath },
    };

    await provider.setViewModeList();

    // Verify mode was set to "list"
    expect((provider as any)["_stateManager"].viewMode).toBe("list");

    // Verify context key was updated
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "setContext",
      "graph-it-live.viewMode",
      "list",
    );
  });

  it("should set view mode to symbol", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    spiderMock.getSymbolGraph = vi.fn().mockResolvedValue({
      symbols: [],
      dependencies: [],
    });

    // Set up active editor
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: "file" }, fileName: mainTsPath },
    };

    await provider.setViewModeSymbol();

    // Verify mode was set to "symbol"
    expect((provider as any)["_stateManager"].viewMode).toBe("symbol");

    // Verify context key was updated
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "setContext",
      "graph-it-live.viewMode",
      "symbol",
    );
  });

  it("should show reverse dependencies", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    // Mock showInformationMessage
    (vscode.window as any).showInformationMessage = vi.fn();

    const mainTsPath = path.join(testRootDir, "src", "main.ts");

    // Set up active editor
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: "file" }, fileName: mainTsPath },
    };

    // Mock the node interaction service
    const mockService = getService<any>(
      graphProviderServiceTokens.nodeInteractionService,
    );
    mockService.getReferencingFiles = vi.fn().mockResolvedValue({
      command: "referencingFiles",
      nodeId: mainTsPath,
      data: { nodes: [], edges: [] },
    });

    await provider.showReverseDependencies();

    // Zero importers is said, not shown as success (#770).
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("Graph-It-Live: no file imports src/main.ts.");

    // Verify service was called
    expect(mockService.getReferencingFiles).toHaveBeenCalledWith(mainTsPath);

    // Verify context key was set to true
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "setContext",
      "graph-it-live.reverseDependenciesVisible",
      true,
    );
  });

  it("should hide reverse dependencies", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    await provider.hideReverseDependencies();

    // Verify message was posted to webview
    expect(webview.postMessage).toHaveBeenCalledWith({
      command: "clearReverseDependencies",
    });

    // Verify context key was set to false
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      "setContext",
      "graph-it-live.reverseDependenciesVisible",
      false,
    );
  });

  it("should refresh using last active file when active editor is not a file (eg. after indexing)", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    (spiderMock.crawl as any).mockResolvedValue({
      nodes: [np(mainTsPath)],
      edges: [],
    });

    await (provider as any)["_stateManager"].setLastActiveFilePath(mainTsPath);
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: "output" }, fileName: "extension-output" },
    };

    await provider.updateGraph(true, "indexing");

    expect(webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "updateGraph",
        filePath: mainTsPath,
        isRefresh: true,
        refreshReason: "indexing",
      }),
    );
  });

  it("should not cancel expansion when expanding a different node", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const pending: Array<() => void> = [];
    const createDeferred = () =>
      new Promise<void>((resolve) => pending.push(resolve));

    const service = getService<any>(
      graphProviderServiceTokens.nodeInteractionService,
    );
    service.expandNode = vi.fn(
      async (_nodeId: string, _known: string[] | undefined, opts?: any) => {
        await createDeferred();
        // ensure we can observe the abort signal state when it resolves
        if (opts?.signal?.aborted) throw new Error("aborted");
        return {
          command: "expandedGraph",
          nodeId: _nodeId,
          data: { nodes: [], edges: [] },
        };
      },
    );

    const p1 = (provider as any).handleExpandNode("/a", []);
    const p2 = (provider as any).handleExpandNode("/b", []);

    // Resolve both expansions
    pending.splice(0).forEach((r) => r());
    await Promise.all([p1, p2]);

    expect(service.expandNode).toHaveBeenCalledTimes(2);
    // Both should have produced progress messages, not immediate cancelled.
    expect(webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "expansionProgress",
        status: "started",
      }),
    );
  });

  it("refreshGraph should behave like reopen (isRefresh=false) and use lastActiveFilePath when needed", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = {
      webview,
      onDidDispose: vi.fn(),
    };

    provider.resolveWebviewView(view as any, {} as any, {} as any);

    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    const spiderMock = getService<any>(graphProviderServiceTokens.spider);
    (spiderMock.crawl as any).mockResolvedValue({
      nodes: [np(mainTsPath)],
      edges: [],
    });

    await (provider as any)["_stateManager"].setLastActiveFilePath(mainTsPath);
    (vscode.window as any).activeTextEditor = {
      document: { uri: { scheme: "output" }, fileName: "extension-output" },
    };

    await provider.refreshGraph();

    expect(webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "updateGraph",
        filePath: mainTsPath,
        isRefresh: false,
        refreshReason: "manual",
      }),
    );
  });

  it("does not register a direct onDidSave listener (scheduler is single save path)", () => {
    const onDidSaveSpy = vi.mocked(vscode.workspace.onDidSaveTextDocument);
    expect(onDidSaveSpy).not.toHaveBeenCalled();
  });

  it("_sendGraphUpdate: enrichedMessage contains showCommunities when checkUsage=true (unusedFilter active + mode=hide)", async () => {
    // Patch _configSnapshot directly — no provider rebuild needed.
    const snap = (provider as any)["_configSnapshot"];
    snap.unusedDependencyMode = "hide";
    snap.showCommunities = true;
    // graph-it-live.ignoreTypeImports is a live view filter (#745): the webview gets it with the graph.
    snap.ignoreTypeImports = true;

    // Force unusedFilterActive=true so getUnusedFilterActive() → true → checkUsage=true.
    (mockContext.globalState.get as ReturnType<typeof vi.fn>).mockImplementation(
      (key: string, def?: unknown) => {
        if (key === "unusedFilterActive") return true;
        return def;
      },
    );

    // Replace graphViewService in the DI container with a stub so buildGraphData
    // resolves synchronously without Spider or SymbolAnalyzer involvement.
    const mockGraphData = { nodes: [], edges: [] };
    const mockGraphViewService = {
      buildGraphData: vi.fn().mockResolvedValue(mockGraphData),
    };
    (provider as any)._container.register(
      graphProviderServiceTokens.graphViewService,
      () => mockGraphViewService,
    );

    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn(),
      cspSource: "test-csp",
    };
    const view = { webview, onDidDispose: vi.fn() };
    provider.resolveWebviewView(view as any, {} as any, {} as any);

    // Call _sendGraphUpdate directly — it's private but accessible via (provider as any).
    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    await (provider as any)._sendGraphUpdate(mainTsPath, false, "unknown");

    // The enrichedMessage (second postMessage call) must carry showCommunities.
    const calls = (webview.postMessage as ReturnType<typeof vi.fn>).mock.calls;
    const enrichedCall = calls.find(
      ([msg]: [any]) =>
        msg.command === "updateGraph" && msg.refreshReason === "usage-analysis",
    );
    expect(enrichedCall).toBeDefined();
    expect(enrichedCall![0]).toMatchObject({
      command: "updateGraph",
      refreshReason: "usage-analysis",
      showCommunities: true,
      hideTypeOnly: true,
    });
    expect(calls.find(([msg]: [any]) => msg.command === "updateGraph")![0]).toMatchObject({ hideTypeOnly: true });
  });

  // #899: graph-it-live.showIntraProjectCycles is a live view setting and its E2E context key reports the split.
  it("sends showIntraProjectCycles with the graph and exposes the cycle edges by scope", async () => {
    (provider as any)["_configSnapshot"].showIntraProjectCycles = true;
    const metadata = (owners: string[]) => ({ hubScore: 0, fileExtension: "cs", communityId: 0, projectOwners: owners });
    const graphData = {
      nodes: ["/w/A.cs", "/w/B.cs", "/w/X.cs"],
      edges: [
        { source: "/w/A.cs", target: "/w/B.cs" }, { source: "/w/B.cs", target: "/w/A.cs" },
        { source: "/w/A.cs", target: "/w/X.cs" }, { source: "/w/X.cs", target: "/w/A.cs" },
      ],
      nodeMetadata: { "/w/A.cs": metadata(["P"]), "/w/B.cs": metadata(["P"]), "/w/X.cs": metadata(["Q"]) },
    };
    (provider as any)._container.register(graphProviderServiceTokens.graphViewService, () => ({ buildGraphData: vi.fn().mockResolvedValue(graphData) }));
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);

    await (provider as any)._sendGraphUpdate(path.join(testRootDir, "src", "main.ts"), false, "unknown");

    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "updateGraph", showIntraProjectCycles: true }));
    // The SCC of A holds a file of another project: every edge is a defect (conservative rule, never hides a cross cycle).
    expect(provider.getFileGraphCycles()).toEqual({ show: true, intraEdges: [], defectEdges: expect.arrayContaining(["/w/A.cs->/w/B.cs", "/w/A.cs->/w/X.cs"]) });
  });

  it("reports an intra-project cycle edge and an empty split without owners", async () => {
    (provider as any)["_configSnapshot"].showIntraProjectCycles = false;
    const data = (nodeMetadata: Record<string, unknown> | undefined) => ({
      nodes: ["/w/A.cs", "/w/B.cs"],
      edges: [{ source: "/w/A.cs", target: "/w/B.cs" }, { source: "/w/B.cs", target: "/w/A.cs" }],
      nodeMetadata,
    });
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    const send = async (graph: unknown) => {
      (provider as any)._container.register(graphProviderServiceTokens.graphViewService, () => ({ buildGraphData: vi.fn().mockResolvedValue(graph) }));
      await (provider as any)._sendGraphUpdate(path.join(testRootDir, "src", "main.ts"), false, "unknown");
    };
    const owned = { hubScore: 0, fileExtension: "cs", communityId: 0, projectOwners: ["P"] };

    await send(data({ "/w/A.cs": owned, "/w/B.cs": owned }));
    expect(provider.getFileGraphCycles()).toEqual({ show: false, intraEdges: expect.arrayContaining(["/w/A.cs->/w/B.cs", "/w/B.cs->/w/A.cs"]), defectEdges: [] });

    await send(data(undefined));
    expect(provider.getFileGraphCycles()).toEqual({ show: false, intraEdges: [], defectEdges: [] });
  });

  it("a new file graph resets the last expansion together with its unexpanded nodes (#958)", async () => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    (provider as any)._lastExpansion = { nodeId: "/w/A.cs", nodes: [], edges: [] };
    (provider as any)._container.register(graphProviderServiceTokens.graphViewService, () => ({
      buildGraphData: vi.fn().mockResolvedValue({ nodes: ["/w/P.csproj", "/w/A.cs"], edges: [], unexpandedNodes: ["/w/A.cs"] }),
    }));
    const main = path.join(testRootDir, "src", "main.ts");
    await (provider as any)._sendGraphUpdate(main, false, "unknown");
    expect(provider.getFileGraphEdges()).toMatchObject({ unexpanded: ["/w/A.cs"], expansion: undefined });
    // A same-file indexing refresh is merged by the webview: the drawn expansion stays, so does its record.
    const expansion = { nodeId: "/w/A.cs", nodes: [], edges: [] };
    (provider as any)._lastExpansion = expansion;
    await (provider as any)._sendGraphUpdate(main, true, "indexing");
    expect(provider.getFileGraphEdges().expansion).toBe(expansion);
    await (provider as any)._sendGraphUpdate(main, true, "fileChange");
    expect(provider.getFileGraphEdges().expansion).toBeUndefined();
    (provider as any)._lastExpansion = expansion;
    await (provider as any)._sendGraphUpdate(path.join(testRootDir, "src", "other.ts"), true, "indexing");
    expect(provider.getFileGraphEdges().expansion).toBeUndefined();
  });

  it("a file graph build superseded by a newer one writes no state and posts nothing (#960)", async () => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    let releaseA!: (data: unknown) => void;
    const slowA = new Promise((resolve) => { releaseA = resolve; });
    (provider as any)._container.register(graphProviderServiceTokens.graphViewService, () => ({
      buildGraphData: vi.fn((file: string) => (file.endsWith("a.ts") ? slowA : Promise.resolve({ nodes: ["b.ts"], edges: [] }))),
    }));
    const a = path.join(testRootDir, "src", "a.ts");
    const b = path.join(testRootDir, "src", "b.ts");
    const first = (provider as any)._sendGraphUpdate(a, false, "unknown");
    await (provider as any)._sendGraphUpdate(b, false, "unknown");
    releaseA({ nodes: ["a.ts"], edges: [{ source: "a.ts", target: "x.ts" }] });
    await first;
    const posted = webview.postMessage.mock.calls.map(([m]: [{ command: string; filePath?: string }]) => m).filter((m: { command: string }) => m.command === "updateGraph");
    expect(posted.map((m: { filePath?: string }) => m.filePath)).toEqual([b]);
    expect(provider.getFileGraphEdges()).toMatchObject({ root: normalizePath(b), edges: [] });
  });

  // #770: a failed analysis replaces the stale graph with an error state and one notification, with relative paths.
  it("shows an analysis error in the view and in one notification", async () => {
    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    (provider as any)._container.register(graphProviderServiceTokens.graphViewService, () => ({
      buildGraphData: vi.fn().mockRejectedValue(new Error(`cannot parse ${mainTsPath}`)),
    }));
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);

    await (provider as any)._sendGraphUpdate(mainTsPath, false, "unknown");

    expect(webview.postMessage).toHaveBeenCalledWith({
      command: "emptyState", reason: "analysis-error", message: "Could not analyze src/main.ts: cannot parse src/main.ts",
    });
    expect(vscode.window.showErrorMessage).toHaveBeenCalledOnce();
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("Graph-It-Live: could not analyze src/main.ts: cannot parse src/main.ts");
    expect(provider.getEmptyState()?.reason).toBe("analysis-error");
  });

  it.each([
    [["/a.ts"], "Graph-It-Live: 1 file imports src/main.ts."],
    [["/a.ts", "/b.ts"], "Graph-It-Live: 2 files import src/main.ts."],
  ])("counts the files that import the active file (%j)", async (nodes, expected) => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    const mainTsPath = path.join(testRootDir, "src", "main.ts");
    (vscode.window as any).activeTextEditor = { document: { uri: { scheme: "file" }, fileName: mainTsPath } };
    getService<any>(graphProviderServiceTokens.nodeInteractionService).getReferencingFiles = vi.fn().mockResolvedValue({
      command: "referencingFiles", nodeId: mainTsPath, data: { nodes, edges: [] },
    });

    await provider.showReverseDependencies();

    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(expected);
  });

  it("refuses reverse dependencies for a non-source file", async () => {
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "test-csp" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    const readme = path.join(testRootDir, "README.md");
    (vscode.window as any).activeTextEditor = { document: { uri: { scheme: "file" }, fileName: readme } };
    const service = getService<any>(graphProviderServiceTokens.nodeInteractionService);
    service.getReferencingFiles = vi.fn();
    webview.postMessage.mockClear();

    await provider.showReverseDependencies();

    expect(vi.mocked(vscode.window.showWarningMessage).mock.lastCall?.[0]).toMatch(
      /^Graph-It-Live: README\.md is not a supported source file; reverse dependencies need one \(\.ts, \.tsx, /,
    );
    expect(service.getReferencingFiles).not.toHaveBeenCalled();
    expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: "referencingFiles" }));
  });

  it("runs the architecture view mode through ArchitectureViewService", async () => {
    const webview = {
      postMessage: vi.fn(),
      asWebviewUri: vi.fn(),
      options: {},
      html: "",
      onDidReceiveMessage: vi.fn().mockReturnValue({ dispose: vi.fn() }),
      cspSource: "test-csp",
    };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    const service = getService<any>(graphProviderServiceTokens.architectureViewService);
    const build = vi.spyOn(service, "build").mockResolvedValue(undefined);
    const handleCommunityModeChange = vi.spyOn(service, "handleCommunityModeChange").mockResolvedValue(undefined);
    const markStale = vi.spyOn(service, "markStale");
    const dispose = vi.spyOn(service, "dispose");

    await provider.setViewModeArchitecture();
    expect(provider.getViewMode()).toBe("architecture");
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith("setContext", "graph-it-live.viewMode", "architecture");
    expect(webview.postMessage).toHaveBeenLastCalledWith({ command: "switchViewMode", mode: "architecture" });

    // Active-file updates keep the workspace-wide view instead of posting a file graph.
    webview.postMessage.mockClear();
    await provider.updateGraph();
    expect(webview.postMessage.mock.calls).toEqual([[{ command: "switchViewMode", mode: "architecture" }]]);

    const onMessage = webview.onDidReceiveMessage.mock.calls[0][0];
    await onMessage({ command: "architectureMounted" });
    expect(build).toHaveBeenCalledOnce();

    await provider.refreshGraph();
    expect(build).toHaveBeenCalledTimes(2);

    const indexingManager = getService<any>(graphProviderServiceTokens.indexingManager);
    // Builds wait for the startup index this provider schedules (#433).
    const whenStartupIndexSettled = vi.spyOn(indexingManager, "whenStartupIndexSettled").mockResolvedValue(undefined);
    await service.options.whenStartupIndexSettled();
    expect(whenStartupIndexSettled).toHaveBeenCalledOnce();
    vi.spyOn(indexingManager, "handleConfigUpdate").mockResolvedValue(undefined);
    provider.updateConfig();
    expect(handleCommunityModeChange).toHaveBeenCalledOnce();
    // A settings change sends the type-only filter live, no restart (#745).
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "updateFilter", hideTypeOnly: expect.any(Boolean), showIntraProjectCycles: expect.any(Boolean) }));

    await provider.handleFileChange(np(path.join(testRootDir, "src", "main.ts")), "change");
    expect(markStale).toHaveBeenCalledOnce();

    expect(provider.getArchitectureE2EState()).toMatchObject({ buildCount: 0, renderCount: 0 });
    // The export's VS Code side: notices, the editor's theme, the save dialog and the clipboard (#448).
    const { options } = service;
    options.notify("saved", "info");
    options.notify("failed", "error");
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith("saved");
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("failed");
    expect(options.diagramTheme()).toBe("dark");
    (vscode.window as any).activeColorTheme = { kind: 3 };
    expect(options.diagramTheme()).toBe("dark");
    (vscode.window as any).activeColorTheme = { kind: 4 };
    expect(options.diagramTheme()).toBe("light");
    (vscode.window as any).activeColorTheme = { kind: 2 };
    vi.mocked(vscode.window.showSaveDialog).mockResolvedValueOnce({ fsPath: "/w/a.png" } as any).mockResolvedValueOnce(undefined);
    await expect(options.pickDiagramFile("/w/architecture.svg")).resolves.toBe("/w/a.png");
    expect(vscode.window.showSaveDialog).toHaveBeenCalledWith(expect.objectContaining({
      defaultUri: { fsPath: "/w/architecture.svg" }, filters: { SVG: ["svg"], HTML: ["html"], PNG: ["png"], "Diagram spec": ["json"] },
    }));
    await expect(options.pickDiagramFile("/w/architecture.svg")).resolves.toBeUndefined();
    await options.writeClipboard("<svg/>");
    expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith("<svg/>");

    const pickUnit = vi.fn().mockResolvedValueOnce({ label: "src" });
    (vscode.window as any).showQuickPick = pickUnit;
    await expect(options.pickUnit([{ key: "src", role: "app" }])).resolves.toBe("src");
    expect(pickUnit.mock.calls.at(-1)?.[0]).toEqual([{ label: "src", description: "app" }]);

    // The diagram tabs (#795): Flow commands go to the flow service, a breadcrumb to its tab, the rest as before.
    const flow = { handleWebviewMessage: vi.fn(async () => {}), onMounted: vi.fn(), setFollow: vi.fn(), setControls: vi.fn(), getE2EState: vi.fn(() => ({ requestId: 3 })) };
    provider.setFlowDiagramService(flow as any);
    expect(provider.getArchitectureViewService()).toBe(service);
    const handle = vi.spyOn(service, "handleWebviewMessage").mockResolvedValue(undefined);
    const showUnits = vi.spyOn(service, "showUnits").mockResolvedValue(true);
    const showMatrix = vi.spyOn(service, "showMatrix").mockResolvedValue(true);
    const showDirectory = vi.spyOn(service, "showDirectory").mockResolvedValue(true);
    for (const command of ["flowOpenLocation", "flowExportDiagram", "flowRefresh", "flowShowCallGraph", "diagramFollow", "diagramShown"]) {
      await onMessage({ command, requestId: 1 });
    }
    expect(flow.handleWebviewMessage).toHaveBeenCalledTimes(6);
    await onMessage({ command: "diagramRescope", tab: "flow", crumb: { kind: "file", label: "a.ts" } });
    expect(flow.handleWebviewMessage).toHaveBeenCalledTimes(7);
    await onMessage({ command: "diagramRescope", tab: "units", crumb: { kind: "workspace", label: "w" } });
    await onMessage({ command: "diagramRescope", tab: "matrix", crumb: { kind: "workspace", label: "w" } });
    await onMessage({ command: "diagramRescope", tab: "folder", crumb: { kind: "folder", label: "ui", key: "src/ui" } });
    expect([showUnits.mock.calls.length, showMatrix.mock.calls.length]).toEqual([1, 1]);
    expect(showDirectory).toHaveBeenCalledWith("src/ui");
    expect(flow.setFollow).toHaveBeenCalledTimes(3);
    expect(handle).not.toHaveBeenCalled();
    await onMessage({ command: "architectureMounted" });
    expect(flow.onMounted).toHaveBeenCalledOnce();
    expect(handle).toHaveBeenCalledWith({ command: "architectureMounted" });
    provider.postToView({ type: "diagramContext", hasWorkspace: true, follow: false });
    expect(webview.postMessage).toHaveBeenLastCalledWith({ type: "diagramContext", hasWorkspace: true, follow: false });
    expect(provider.getFlowE2EState()).toEqual({ requestId: 3 });

    const setControls = vi.spyOn(service, "setControls").mockReturnValue(undefined);
    provider.setArchitectureControls({ find: "ui", cancelFlow: true });
    expect(setControls).toHaveBeenCalledWith({ find: "ui", cancelFlow: true });
    expect(flow.setControls).toHaveBeenCalledWith({ find: "ui", cancelFlow: true });

    Object.assign(getService<any>(graphProviderServiceTokens.spider), { beginShutdown: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(indexingManager, "dispose").mockResolvedValue(undefined);
    await provider.dispose();
    expect(dispose).toHaveBeenCalled();
  });
});

describe("GraphProvider external Vue templates (#646)", () => {
  /** handleFileChange on a stand-in `this`: the owners lookup, the unused cache and the recursive call are observed. */
  function standIn(owners: Record<string, string[]>) {
    const self = {
      _isDisposing: false,
      spider: { getExternalTemplateOwners: vi.fn((file: string) => owners[file] ?? []), noteMovedFile: vi.fn() },
      unusedAnalysisCache: { invalidate: vi.fn() },
      architectureViewService: { markStale: vi.fn() },
      handleFileChange: vi.fn().mockResolvedValue(undefined),
    };
    const run = (file: string, event: "create" | "change" | "delete") => GraphProvider.prototype.handleFileChange.call(self as never, file, event);
    return { self, run };
  }

  it("turns any event on an external template into a change of each .vue reading it", async () => {
    const { self, run } = standIn({ "/w/src/card.html": ["/w/src/Card.vue", "/w/src/Other.vue"] });
    await run("/w/src/card.html", "delete");
    expect(self.unusedAnalysisCache.invalidate).toHaveBeenCalledWith(["/w/src/Card.vue", "/w/src/Other.vue"]);
    expect(self.handleFileChange.mock.calls).toEqual([["/w/src/Card.vue", "change"], ["/w/src/Other.vue", "change"]]);
    expect(self.architectureViewService.markStale).not.toHaveBeenCalled();
  });

  it("ignores an HTML file no .vue reads, without marking the architecture stale", async () => {
    const { self, run } = standIn({});
    await run("/w/index.html", "create");
    await run("/w/index.html", "change");
    expect(self.spider.noteMovedFile.mock.calls).toEqual([["/w/index.html"]]);
    expect(self.handleFileChange).not.toHaveBeenCalled();
    expect(self.architectureViewService.markStale).not.toHaveBeenCalled();
  });
});

describe("GraphProvider props events (#896)", () => {
  const standIn = (disposing = false) => ({
    _isDisposing: disposing,
    architectureViewService: { markStale: vi.fn(), markBuildFileStale: vi.fn() },
    _callGraphViewService: { markFileChanged: vi.fn() },
    eventHub: { handleFileChange: vi.fn() },
    spider: { getExternalTemplateOwners: vi.fn() },
  });

  it("only marks the architecture view stale: no event hub, no call-graph hook, not handleFileChange", () => {
    const self = standIn();
    GraphProvider.prototype.handleBuildFileEvent.call(self as never, "/w/Directory.Packages.props", "change");
    expect(self.architectureViewService.markBuildFileStale).toHaveBeenCalledWith("/w/Directory.Packages.props", "change");
    expect(self.architectureViewService.markStale).not.toHaveBeenCalled();
    expect(self.eventHub.handleFileChange).not.toHaveBeenCalled();
    expect(self._callGraphViewService.markFileChanged).not.toHaveBeenCalled();
  });

  it("does nothing once disposing", () => {
    const self = standIn(true);
    GraphProvider.prototype.handleBuildFileEvent.call(self as never, "/w/x.props", "create");
    expect(self.architectureViewService.markBuildFileStale).not.toHaveBeenCalled();
  });
});

describe("GraphProvider view mode vs pending drill-down (#898)", () => {
  const makeProvider = () => {
    vi.clearAllMocks();
    // workspaceState.update is an IPC round trip in VS Code: resolve it on a later macrotask.
    const later = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
    const context = {
      extensionUri: { fsPath: "/extension" }, subscriptions: [],
      workspaceState: { get: vi.fn(), update: vi.fn(later) },
      globalState: { get: vi.fn(), update: vi.fn(), setKeysForSync: vi.fn() },
      secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn(), onDidChange: vi.fn() },
      extensionMode: vscode.ExtensionMode.Test, asAbsolutePath: vi.fn(), storageUri: undefined,
      globalStorageUri: { fsPath: path.join(process.cwd(), ".test-storage") }, logUri: undefined, environmentVariableCollection: {},
    } as unknown as vscode.ExtensionContext;
    const provider = new GraphProvider({ fsPath: "/extension" } as vscode.Uri, context);
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(), cspSource: "c" };
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn() } as any, {} as any, {} as any);
    return { provider, state: (provider as any)._stateManager };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("an explicit setViewModeFile survives a drill-down started just before it", async () => {
    const { provider, state } = makeProvider();
    await state.setViewMode("symbol");
    state.selectedSymbolId = path.join(testRootDir, "src", "utils.ts") + ":format";

    const opened = provider.handleDrillDown(path.join(testRootDir, "src", "utils.ts"), true);
    await provider.setViewModeFile();
    await opened.catch(() => undefined);
    await settle();
    expect(state.viewMode).toBe("file");
  });

  it.each([
    ["callgraph", "setViewModeCallgraph"],
    ["architecture", "setViewModeArchitecture"],
  ] as const)("an explicit switch to %s survives a drill-down started just before it", async (mode, method) => {
    const { provider, state } = makeProvider();
    await state.setViewMode("symbol");
    state.selectedSymbolId = path.join(testRootDir, "src", "utils.ts") + ":format";

    const opened = provider.handleDrillDown(path.join(testRootDir, "src", "utils.ts"), true);
    await provider[method]();
    await opened.catch(() => undefined);
    await settle();
    expect(state.viewMode).toBe(mode);
  });

  it("a current drill-down in symbol mode still ends in symbol and leaves the analysis flag clear", async () => {
    const { provider, state } = makeProvider();
    await state.setViewMode("file");

    await provider.handleDrillDown(path.join(testRootDir, "src", "utils.ts"), false, "symbol").catch(() => undefined);
    await settle();
    expect(state.viewMode).toBe("symbol");
    expect((provider as any)._drillDownSeq).toBe((provider as any)._drillDownCompleteSeq);
  });

  it("an explicit switch leaves no analysis in progress for later refreshes", async () => {
    const { provider } = makeProvider();
    await provider.setViewModeFile();
    expect((provider as any)._drillDownSeq).toBe((provider as any)._drillDownCompleteSeq);
  });
});

describe("GraphProvider commands and refresh paths (#898)", () => {
  const makeView = () => {
    vi.clearAllMocks();
    const context = {
      extensionUri: { fsPath: "/extension" }, subscriptions: [],
      workspaceState: { get: vi.fn(), update: vi.fn() },
      globalState: { get: vi.fn(), update: vi.fn(), setKeysForSync: vi.fn() },
      secrets: { get: vi.fn(), store: vi.fn(), delete: vi.fn(), onDidChange: vi.fn() },
      extensionMode: vscode.ExtensionMode.Test, asAbsolutePath: vi.fn(), storageUri: undefined,
      globalStorageUri: { fsPath: path.join(process.cwd(), ".test-storage") }, logUri: undefined, environmentVariableCollection: {},
    } as unknown as vscode.ExtensionContext;
    const provider = new GraphProvider({ fsPath: "/extension" } as vscode.Uri, context);
    const webview = { postMessage: vi.fn(), asWebviewUri: vi.fn(), options: {}, html: "", onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })), cspSource: "c" };
    let onDispose = () => {};
    provider.resolveWebviewView({ webview, onDidDispose: vi.fn((cb: () => void) => { onDispose = cb; return { dispose: vi.fn() }; }) } as any, {} as any, {} as any);
    const self = provider as any;
    return { provider, self, webview, state: self._stateManager, dispose: () => onDispose() };
  };
  const mainTs = path.join(testRootDir, "src", "main.ts");

  describe("refreshGraph by view mode", () => {
    it("rebuilds the architecture view", async () => {
      const { provider, self, state } = makeView();
      await state.setViewMode("architecture");
      self._architectureViewService = { build: vi.fn().mockResolvedValue(undefined) };
      Object.defineProperty(provider, "architectureViewService", { get: () => self._architectureViewService });
      await provider.refreshGraph();
      expect(self._architectureViewService.build).toHaveBeenCalledOnce();
    });

    it("force reindexes the call graph", async () => {
      const { provider, self, state } = makeView();
      await state.setViewMode("callgraph");
      const service = { forceReindex: vi.fn().mockResolvedValue(undefined) };
      self._callGraphViewService = service;
      await provider.refreshGraph();
      expect(service.forceReindex).toHaveBeenCalledOnce();
    });

    it.each(["symbol", "list"] as const)("re-runs the %s analysis of the current file", async (mode) => {
      const { provider, self, state } = makeView();
      await state.setViewMode(mode);
      Object.defineProperty(state, "currentFilePath", { get: () => mainTs, configurable: true });
      self.handleDrillDown = vi.fn().mockResolvedValue(undefined);
      await provider.refreshGraph();
      expect(self.handleDrillDown).toHaveBeenCalledWith(mainTs, true, mode);
    });

    it("tells the user to open a source file when symbol view has none", async () => {
      const { provider, self, state } = makeView();
      await state.setViewMode("symbol");
      Object.defineProperty(state, "currentFilePath", { get: () => undefined, configurable: true });
      self.handleDrillDown = vi.fn();
      await provider.refreshGraph();
      expect(self.handleDrillDown).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        "Graph-It-Live: open a source file to refresh the symbol view.",
      );
    });

    it("clears running expansions and reloads the file view as a manual refresh", async () => {
      const { provider, self } = makeView();
      const abort = vi.spyOn(self._graphState, "abortAndClearExpansionControllers");
      self.updateGraph = vi.fn().mockResolvedValue(undefined);
      await provider.refreshGraph();
      expect(abort).toHaveBeenCalledOnce();
      expect(self.updateGraph).toHaveBeenCalledWith(false, "manual");
    });

    it("rethrows a failure instead of reporting success", async () => {
      const { provider, self } = makeView();
      self.updateGraph = vi.fn().mockRejectedValue(new Error("boom"));
      await expect(provider.refreshGraph()).rejects.toThrow("boom");
    });
  });

  describe("toggleViewMode", () => {
    it.each([
      ["file", "list", "Switched to List View", "setViewModeList"],
      ["list", "symbol", "Switched to Symbol View", "setViewModeSymbol"],
      ["symbol", "file", "Switched to File View", "setViewModeFile"],
    ] as const)("from %s goes to %s", async (from, to, message, method) => {
      const { provider, self, state } = makeView();
      await state.setViewMode(from);
      self[method] = vi.fn().mockResolvedValue(undefined);
      await expect(provider.toggleViewMode()).resolves.toEqual({ mode: to, message });
      expect(self[method]).toHaveBeenCalledOnce();
    });
  });

  describe("expandAllNodes", () => {
    it("expands, shows the progress overlay, then collapses on the second call", async () => {
      const { provider, self, webview } = makeView();
      let expanded = false; // workspaceState is a mock: keep the flag ourselves
      vi.spyOn(self._graphState, "getExpandAll").mockImplementation(() => expanded);
      vi.spyOn(self._graphState, "setExpandAll").mockImplementation(async (value: boolean) => { expanded = value; });
      await expect(provider.expandAllNodes()).resolves.toEqual({ expanded: true, message: "All nodes expanded" });
      expect(webview.postMessage).toHaveBeenCalledWith({ command: "setExpandAll", expandAll: true });
      expect(webview.postMessage).toHaveBeenCalledWith({ command: "expansionProgress", nodeId: "expandAll", status: "started" });
      webview.postMessage.mockClear();
      await expect(provider.expandAllNodes()).resolves.toEqual({ expanded: false, message: "All nodes collapsed" });
      expect(webview.postMessage).toHaveBeenCalledOnce();
      expect(webview.postMessage).toHaveBeenCalledWith({ command: "setExpandAll", expandAll: false });
    });

    it("reports the view unavailable and warns when no view is open", async () => {
      const { provider, self } = makeView();
      self._view = undefined;
      await expect(provider.expandAllNodes()).resolves.toEqual({ expanded: false, message: "Dependency Graph view unavailable" });
      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("to expand the graph"));
    });
  });

  describe("toggleUnusedFilter", () => {
    it("activating sets the context key and rebuilds with usage analysis; deactivating only resets the filter", async () => {
      const { provider, self, webview, state } = makeView();
      self.updateGraph = vi.fn().mockResolvedValue(undefined);
      let active = false; // workspaceState is a mock: keep the flag ourselves
      vi.spyOn(state, "getUnusedFilterActive").mockImplementation(() => active);
      vi.spyOn(state, "setUnusedFilterActive").mockImplementation(async (value: boolean) => { active = value; });
      await provider.toggleUnusedFilter();
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith("setContext", "graph-it-live.unusedFilterActive", true);
      expect(self.updateGraph).toHaveBeenCalledWith(true, "usage-analysis");
      self.updateGraph.mockClear();
      await provider.toggleUnusedFilter();
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith("setContext", "graph-it-live.unusedFilterActive", false);
      expect(self.updateGraph).not.toHaveBeenCalled();
      expect(webview.postMessage).toHaveBeenCalledWith({ command: "updateFilter", filterUnused: false, unusedDependencyMode: "none" });
    });
  });

  describe("isDrawnFile: which file changes refresh the file graph (#960)", () => {
    it("counts the root, edge ends, unexpanded nodes and the Find References list; nothing drawn yet counts every file", () => {
      const { self } = makeView();
      expect(self.isDrawnFile("/ws/any.ts")).toBe(true);
      self._lastFileGraphRoot = "/ws/Root.ts";
      self._lastFileGraphEdges = [{ source: "/ws/Root.ts", target: "/ws/Dep.ts" }];
      self._lastFileGraphUnexpanded = ["/ws/Leaf.cs"];
      self._lastReferencing = { target: "/ws/Dep.ts", files: ["/ws/Importer.ts"], notes: [] };
      for (const drawn of ["/ws/Root.ts", "/ws/Dep.ts", "/ws/Leaf.cs", "/ws/Importer.ts"]) expect(self.isDrawnFile(drawn)).toBe(true);
      expect(self.isDrawnFile("/ws/Unrelated.ts")).toBe(false);
    });
  });

  describe("project files in List and Symbol View (#960)", () => {
    const csproj = path.join(testRootDir, "src", "App.csproj");
    const sln = path.join(testRootDir, "src", "App.sln");
    const svc = (self: any, token: symbol) => self._container.get(token);
    const setup = () => {
      const made = makeView();
      const symbolView = svc(made.self, graphProviderServiceTokens.symbolViewService);
      symbolView.buildSymbolGraph = vi.fn().mockRejectedValue(new Error("stop after the guard"));
      const navigation = svc(made.self, graphProviderServiceTokens.navigationService);
      navigation.resolveDrillDownPath = vi.fn(async (p: string) => p);
      return { ...made, symbolView };
    };
    const refusals = (webview: { postMessage: ReturnType<typeof vi.fn> }) =>
      webview.postMessage.mock.calls.map(([m]) => m).filter((m: { command?: string }) => m.command === "viewUnsupported");

    it.each([["list"], ["symbol"]] as const)(".csproj and .sln are refused in %s mode: no symbol build, no cache write, a message and a toast", async (mode) => {
      const { self, webview, symbolView, state } = setup();
      for (const file of [csproj, sln]) await self.handleDrillDown(file, false, mode);
      expect(symbolView.buildSymbolGraph).not.toHaveBeenCalled();
      expect(self._symbolGraphCache).toBeNull();
      expect(state.viewMode).toBe(mode);
      const sent = refusals(webview);
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({ filePath: csproj, requestedMode: mode, message: expect.stringContaining("src/App.csproj is a project file") });
      expect(self.getViewUnsupported()).toMatchObject({ filePath: sln });
      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(2);
    });

    it("escapes a bidi override in the project name of the message and the toast", async () => {
      const { self, webview } = setup();
      await self.handleDrillDown(path.join(testRootDir, "src", "a\u202Eb.csproj"), false, "list");
      const [sent] = refusals(webview);
      const toast = (vscode.window.showInformationMessage as any).mock.calls[0][0] as string;
      for (const text of [sent.message as string, toast]) {
        expect(text).not.toContain("\u202E");
        expect(text).toContain(String.raw`src/a\u{202E}b.csproj`);
      }
    });

    it("the toast shows once per file and mode until the file changes, and its action switches to the File View", async () => {
      const { self } = setup();
      (vscode.window.showInformationMessage as any).mockResolvedValue("Show File View");
      await self.handleDrillDown(csproj, false, "list");
      await self.handleDrillDown(csproj, true, "list");
      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
      await self.handleDrillDown(csproj, true, "symbol");
      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(2);
      await self.handleDrillDown(sln, false, "list");
      await self.handleDrillDown(csproj, false, "list");
      expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(4);
      await vi.waitFor(() => expect(vscode.commands.executeCommand).toHaveBeenCalledWith("graph-it-live.setViewModeFile"));
      (vscode.window.showInformationMessage as any).mockReset();
    });

    it("a source file still builds its symbol graph", async () => {
      const { self, symbolView } = setup();
      await self.handleDrillDown(mainTs, false, "list");
      expect(symbolView.buildSymbolGraph).toHaveBeenCalledOnce();
    });

    it("an active editor on a project file in list mode reaches the guard; in file mode it builds the file graph", async () => {
      const { self, state } = setup();
      const graphView = svc(self, graphProviderServiceTokens.graphViewService);
      graphView.buildGraphData = vi.fn().mockRejectedValue(new Error("file graph built"));
      self.handleDrillDown = vi.fn().mockResolvedValue(undefined);
      await state.setViewMode("list");
      await self._sendGraphUpdate(csproj, true, "navigation");
      expect(self.handleDrillDown).toHaveBeenCalledWith(csproj, true, "list");
      expect(graphView.buildGraphData).not.toHaveBeenCalled();
      await state.setViewMode("file");
      await self._sendGraphUpdate(csproj, true, "navigation");
      expect(self.handleDrillDown).toHaveBeenCalledOnce();
      expect(graphView.buildGraphData).toHaveBeenCalledOnce();
    });
  });

  describe("node expansion messages", () => {
    const service = (self: any) => getServiceOf<any>(self, graphProviderServiceTokens.nodeInteractionService);
    const getServiceOf = <T,>(self: any, token: symbol): T => self._container.get(token);

    it("streams batches then reports completed", async () => {
      const { self, webview } = makeView();
      service(self).expandNode = vi.fn(async (_id: string, _k: unknown, opts: any) => {
        await opts.onBatch({ nodes: [], edges: [] }, { nodes: 3 });
        return { command: "expandedGraph", nodeId: "/a", data: { nodes: [1, 2], edges: [] } };
      });
      await self.handleExpandNode("/a", []);
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "expandedGraph", nodeId: "/a" }));
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "expansionProgress", status: "in-progress", processed: 3 }));
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "expansionProgress", status: "completed", processed: 2 }));
      expect(self._graphState.getExpansionController("/a")).toBeUndefined();
    });

    it("records the last expansion for the E2E context and relays the expand click to the webview (#958)", async () => {
      const { self, webview } = makeView();
      expect(self.getFileGraphEdges()).toMatchObject({ unexpanded: [], expansion: undefined });
      service(self).expandNode = vi.fn().mockResolvedValue({ command: "expandedGraph", nodeId: "/a.cs", data: { nodes: ["/b.cs"], edges: [{ source: "/a.cs", target: "/b.cs", relationType: "dependency" }] } });
      await self.handleExpandNode("/a.cs", []);
      expect(self.getFileGraphEdges().expansion).toEqual({ nodeId: "/a.cs", status: "completed", nodes: ["/b.cs"], edges: [{ source: "/a.cs", target: "/b.cs" }] });
      const clicked = self.clickFileGraphExpand("C:\\w\\Program.cs");
      expect(webview.postMessage).toHaveBeenLastCalledWith({ command: "fileGraphControls", expand: "c:/w/Program.cs" });
      self.ackFileGraphControls({ command: "fileGraphControlsResult", expand: "c:/w/Program.cs", clicked: true });
      await expect(clicked).resolves.toBe(true);
    });

    it("an analysis failure reports an error, never the no-dependency message (#958)", async () => {
      const { self, webview } = makeView();
      service(self).expandNode = vi.fn().mockRejectedValue(new Error("Could not analyse a.cs: boom"));
      await self.handleExpandNode("/a.cs", ["/a.cs"]);
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "expansionProgress", status: "error", message: "Could not analyse a.cs: boom" }));
      expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ message: NO_DEPENDENCIES_FOUND }));
    });

    it("a skipped file posts status skipped with the sentence and is recorded as skipped; a plain failure stays an error (#960)", async () => {
      const { self, webview } = makeView();
      const cause = new SpiderError("too big", SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: 6_000_000, limitBytes: 5_242_880 });
      service(self).expandNode = vi.fn().mockRejectedValue(new Error("Skipped: Big.cs is too large to analyse. Its dependencies are not shown.", { cause }));
      await self.handleExpandNode("/a.cs", ["/a.cs"]);
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "expansionProgress", status: "skipped", message: expect.stringContaining("too large") }));
      expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(self.getFileGraphEdges().expansion).toMatchObject({ nodeId: "/a.cs", status: "skipped", nodes: [] });
      service(self).expandNode = vi.fn().mockRejectedValue(new Error("boom", { cause: new Error("not a skip") }));
      await self.handleExpandNode("/a.cs", ["/a.cs"]);
      expect(self.getFileGraphEdges().expansion).toMatchObject({ status: "error", message: "boom" });
    });

    it("a second expand click while the first runs aborts the first (#960 A14)", async () => {
      const { self } = makeView();
      const signals: AbortSignal[] = [];
      service(self).expandNode = vi.fn((_id: string, _k: unknown, opts: { signal: AbortSignal }) => {
        signals.push(opts.signal);
        return new Promise(() => {});
      });
      void self.handleExpandNode("/a.cs", []);
      void self.handleExpandNode("/a.cs", []);
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);
    });

    it("toggling a group relays its id and resolves with the webview read-out; a missing view resolves undefined (#960)", async () => {
      const { self, webview } = makeView();
      const toggled = self.toggleFileGraphGroup("group:/w/A.csproj/src");
      expect(webview.postMessage).toHaveBeenLastCalledWith({ command: "fileGraphControls", toggleGroup: "group:/w/A.csproj/src" });
      const ack = { command: "fileGraphControlsResult", toggleGroup: "group:/w/A.csproj/src", clicked: true, groups: [{ label: "src", files: 3, expanded: true }], visibleFileNodes: 5 };
      self.ackFileGraphControls({ ...ack, toggleGroup: "group:/w/other" });
      self.ackFileGraphControls(ack);
      await expect(toggled).resolves.toEqual(ack);
      self._view = undefined;
      await expect(self.toggleFileGraphGroup("group:x")).resolves.toBeUndefined();
    });

    it("an expansion error shows workspace paths relative to the root", async () => {
      const { self, webview } = makeView();
      service(self).expandNode = vi.fn().mockRejectedValue(new Error(`EACCES: permission denied, open '${mainTs}'`));
      await self.handleExpandNode(mainTs, [mainTs]);
      const posted = webview.postMessage.mock.calls.map(([m]: [{ status?: string; message?: string }]) => m).find((m: { status?: string }) => m.status === "error");
      expect(posted?.message).toBe("EACCES: permission denied, open 'src/main.ts'");
    });

    it("a cancelled expansion reports cancelled, never the no-dependency message (#958)", async () => {
      const { self, webview } = makeView();
      service(self).expandNode = vi.fn(async (_id: string, _k: unknown, opts: { signal: AbortSignal }) => {
        self.handleCancelExpandNode("/a.cs");
        expect(opts.signal.aborted).toBe(true);
        return { command: "expandedGraph", nodeId: "/a.cs", data: { nodes: [], edges: [] } };
      });
      await self.handleExpandNode("/a.cs", ["/a.cs"]);
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
      expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ message: NO_DEPENDENCIES_FOUND }));
    });

    it("ignores the ack of another node than the pending click (#958)", async () => {
      const { self } = makeView();
      const clicked = self.clickFileGraphExpand("/w/a.cs");
      self.ackFileGraphControls({ command: "fileGraphControlsResult", expand: "/w/other.cs", clicked: false });
      self.ackFileGraphControls({ command: "fileGraphControlsResult", expand: "/w/a.cs", clicked: true });
      await expect(clicked).resolves.toBe(true);
    });

    it("an expansion that draws nothing completes with the no-dependency message (#958)", async () => {
      const { self, webview } = makeView();
      service(self).expandNode = vi.fn().mockResolvedValue({ command: "expandedGraph", nodeId: "/a.cs", data: { nodes: [], edges: [] } });
      await self.handleExpandNode("/a.cs", ["/a.cs"]);
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: "expansionProgress", status: "completed", message: NO_DEPENDENCIES_FOUND }));
      expect(self.getFileGraphEdges().expansion).toEqual({ nodeId: "/a.cs", status: "completed", nodes: [], edges: [], message: NO_DEPENDENCIES_FOUND });
      // An edge to a drawn node is a dependency: no message.
      service(self).expandNode = vi.fn().mockResolvedValue({ command: "expandedGraph", nodeId: "/a.cs", data: { nodes: [], edges: [{ source: "/a.cs", target: "/b.cs" }] } });
      await self.handleExpandNode("/a.cs", ["/a.cs", "/b.cs"]);
      expect(webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ status: "completed", message: undefined }));
    });

    it("the expand click resolves false without a view or a second click, never on a timer (#958)", async () => {
      vi.useFakeTimers();
      try {
        const { self } = makeView();
        const unanswered = self.clickFileGraphExpand("/a.cs");
        const superseded = self.clickFileGraphExpand("/b.cs");
        await expect(unanswered).resolves.toBe(false);
        // No ack within 5 s: the click may still land, so the promise stays pending.
        let settled = false;
        void superseded.then(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(settled).toBe(false);
        self.ackFileGraphControls({ command: "fileGraphControlsResult", expand: "/b.cs", clicked: true });
        await expect(superseded).resolves.toBe(true);
        self._view = undefined;
        await expect(self.clickFileGraphExpand("/d.cs")).resolves.toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("disposing the view resolves a pending click as not clicked (#960)", async () => {
      const { self, dispose } = makeView();
      const pending = self.clickFileGraphExpand("/a.cs");
      dispose();
      await expect(pending).resolves.toBe(false);
    });

    it("concurrent expansions keep their own status in the E2E context (#960)", async () => {
      const { self } = makeView();
      let finishMid!: () => void;
      service(self).expandNode = vi.fn((id: string) => {
        if (id === "/big.ts") return Promise.reject(new Error("Skipped: big.ts is too large", { cause: new SpiderError("too big", SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: 6_000_000, limitBytes: 5_242_880 }) }));
        return new Promise((resolve) => { finishMid = () => resolve({ command: "expandedGraph", nodeId: id, data: { nodes: ["/leaf.ts"], edges: [] } }); });
      });
      const mid = self.handleExpandNode("/mid.ts", []);
      await self.handleExpandNode("/big.ts", []);
      finishMid();
      await mid;
      const { expansions, expansion } = self.getFileGraphEdges();
      expect(expansions["/big.ts"]).toMatchObject({ status: "skipped" });
      expect(expansions["/mid.ts"]).toMatchObject({ status: "completed", nodes: ["/leaf.ts"] });
      expect(expansion).toMatchObject({ nodeId: "/mid.ts" });
    });

    it("an expansion that skipped files warns once and keeps the notes off the webview message (#960)", async () => {
      const { self, webview } = makeView();
      vi.mocked(vscode.window.showWarningMessage).mockClear();
      service(self).expandNode = vi.fn().mockResolvedValue({ command: "expandedGraph", nodeId: "/a.cs", data: { nodes: ["/b.cs"], edges: [] }, notes: ["Skipped: Big.cs is too large", "Skipped: Slow.cs timed out"] });
      await self.handleExpandNode("/a.cs", ["/a.cs"]);
      expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce();
      expect(vi.mocked(vscode.window.showWarningMessage).mock.calls[0][0]).toBe("Graph-It-Live: Skipped: Big.cs is too large (+1 more)");
      expect(webview.postMessage).toHaveBeenCalledWith({ command: "expandedGraph", nodeId: "/a.cs", data: { nodes: ["/b.cs"], edges: [] } });
    });

    it("reports an error with the failure message", async () => {
      const { self, webview } = makeView();
      service(self).expandNode = vi.fn().mockRejectedValue(new Error("parse failed"));
      await self.handleExpandNode("/a", []);
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: "error", message: "parse failed" }));
    });

    it("reports cancelled when the same node is cancelled mid-flight, by id and for all", async () => {
      const { self, webview } = makeView();
      let release = () => {};
      service(self).expandNode = vi.fn(async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { command: "expandedGraph", nodeId: "/a", data: { nodes: [], edges: [] } };
      });
      const pending = self.handleExpandNode("/a", []);
      await self.handleCancelExpandNode("/a");
      release();
      await pending;
      expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled", message: "Cancelled" }));
      expect(webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));

      const clear = vi.spyOn(self._graphState, "abortAndClearExpansionControllers");
      await self.handleCancelExpandNode();
      expect(clear).toHaveBeenCalledOnce();
    });

    it("does nothing without a view", async () => {
      const { self } = makeView();
      self._view = undefined;
      service(self).expandNode = vi.fn();
      await self.handleExpandNode("/a", []);
      await self.handleFindReferencingFiles("/a");
      expect(service(self).expandNode).not.toHaveBeenCalled();
    });

    it("posts referencing files, and swallows a lookup failure", async () => {
      const { self, webview } = makeView();
      const reply = { command: "referencingFiles", nodeId: "/a", data: { nodes: [], edges: [] } };
      service(self).getReferencingFiles = vi.fn().mockResolvedValueOnce(reply).mockRejectedValueOnce(new Error("x"));
      await self.handleFindReferencingFiles("/a", ["/b"]);
      expect(webview.postMessage).toHaveBeenCalledWith(reply);
      webview.postMessage.mockClear();
      await expect(self.handleFindReferencingFiles("/a")).resolves.toBeUndefined();
      expect(webview.postMessage).not.toHaveBeenCalled();
    });
  });

  describe("handleOpenFile", () => {
    it("tells the user which file could not be opened", async () => {
      const { self } = makeView();
      Object.defineProperty(self, "navigationService", { get: () => ({ openFile: vi.fn().mockRejectedValue(new Error("gone")) }), configurable: true });
      await self.handleOpenFile(mainTs, 3);
      expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/could not open src\/main\.ts: gone/));
    });
  });

  describe("refreshCurrentGraphView", () => {
    it("only refreshes in symbol mode with a file, and skips while an analysis runs", async () => {
      const { provider, self, state } = makeView();
      self.handleDrillDown = vi.fn().mockResolvedValue(undefined);
      await state.setViewMode("file");
      await provider.refreshCurrentGraphView();
      expect(self.handleDrillDown).not.toHaveBeenCalled();

      await state.setViewMode("symbol");
      Object.defineProperty(state, "currentFilePath", { get: () => mainTs, configurable: true });
      self._drillDownSeq = 5; self._drillDownCompleteSeq = 4;
      await provider.refreshCurrentGraphView();
      expect(self.handleDrillDown).not.toHaveBeenCalled();

      self._drillDownCompleteSeq = 5;
      await provider.refreshCurrentGraphView();
      expect(self.handleDrillDown).toHaveBeenCalledWith(mainTs, true, "symbol");
    });

    it("does nothing without a view", async () => {
      const { provider, self } = makeView();
      self._view = undefined;
      self.handleDrillDown = vi.fn();
      await provider.refreshCurrentGraphView();
      expect(self.handleDrillDown).not.toHaveBeenCalled();
    });
  });

  describe("prepareBranchWatchIndex failures", () => {
    const snapshot = { headSha: "h", readablePaths: [] as string[] };

    it("fails when there is no spider", async () => {
      const { provider, self } = makeView();
      Object.defineProperty(provider, "spider", { get: () => undefined, configurable: true });
      await expect(self.prepareBranchWatchIndex(snapshot)).rejects.toThrow("no active graph workspace");
    });

    it("waits for a running index, then rebuilds a missing reverse index and fails when cancelled", async () => {
      const { provider } = makeView();
      const spider = provider.getSpiderForLmTools() as any;
      let state = "indexing";
      let listener: (s: { state: string }) => void = () => {};
      Object.assign(spider, {
        workspaceRoot: testRootDir,
        getIndexStatus: () => ({ state }),
        isReverseIndexEnabled: () => false,
        clearCache: vi.fn(), disableReverseIndex: vi.fn(), enableReverseIndex: vi.fn(),
        subscribeToIndexStatus: vi.fn((cb: typeof listener) => { listener = cb; return () => {}; }),
        buildFullIndexInWorker: vi.fn().mockResolvedValue({ cancelled: true }),
      });
      const running = provider.prepareBranchWatchIndex(snapshot);
      await vi.waitFor(() => expect(spider.subscribeToIndexStatus).toHaveBeenCalled());
      state = "complete";
      listener({ state: "complete" });
      await expect(running).rejects.toThrow("was cancelled");
      expect(spider.enableReverseIndex).toHaveBeenCalledOnce();
      expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
    });

    it("rejects when the running index ends in error", async () => {
      const { provider } = makeView();
      const spider = provider.getSpiderForLmTools() as any;
      Object.assign(spider, {
        getIndexStatus: () => ({ state: "indexing" }),
        subscribeToIndexStatus: vi.fn((cb: (s: { state: string }) => void) => { queueMicrotask(() => cb({ state: "error" })); return () => {}; }),
      });
      await expect(provider.prepareBranchWatchIndex(snapshot)).rejects.toThrow("Dependency index is unavailable.");
    });

    it("rejects after 30 s when the index never settles", async () => {
      const { provider } = makeView();
      const spider = provider.getSpiderForLmTools() as any;
      Object.assign(spider, { getIndexStatus: () => ({ state: "counting" }), subscribeToIndexStatus: vi.fn(() => () => {}) });
      vi.useFakeTimers();
      try {
        const running = provider.prepareBranchWatchIndex(snapshot);
        const assertion = expect(running).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(30_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
