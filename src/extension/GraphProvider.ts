import * as vscode from "vscode";
import * as path from "node:path";
import type { BranchWatchSnapshot } from "../analyzer/BranchWatchAnalyzer";
import type { BranchWatchRegistration } from "./services/BranchWatchTypes";
import { LanguageService } from "../analyzer/LanguageService";
import { normalizePath, relativizeWorkspacePaths } from "../shared/path";
import { isSkipError } from "../analyzer/utils/skippedFiles";
import type { ProjectProblemsToast } from "./services/projectProblemsNotifier";
import { shown } from "../analyzer/architecture/dotnetXml";
import { cycleEdgesByScope } from "../shared/cycleUtils";
import { resolveReviewCallGraphPath } from "../shared/reviewTarget";
import type { IndexerStatusSnapshot } from "../analyzer/IndexerStatus";
import { createExclusionMatcher } from "../analyzer/SourceFileFilters";
import { Spider } from "../analyzer/Spider";
import { NO_DEPENDENCIES_FOUND, PROJECT_FILE_VIEW_TEXT, VIEWABLE_SOURCE_EXTENSIONS, isProjectFamilyFile, VIEWABLE_SOURCE_FILE_REGEX } from "../shared/constants";
import type {
  EmptyStateMessage,
  ExtensionToWebviewMessage,
  FileGraphControlsMessage,
  FileGraphControlsResultMessage,
  GraphData,
  ViewUnsupportedMessage,
  WebviewToExtensionMessage,
} from "../shared/types";
import { getExtensionLogger } from "./extensionLogger";
import type { ArchitectureViewService } from "./services/ArchitectureViewService";
import type { BackgroundIndexingManager } from "./services/BackgroundIndexingManager";
import type { CallGraphViewService } from "./services/CallGraphViewService";
import type { FlowDiagramService } from "./services/FlowDiagramService";
import type { ArchitectureExtensionMessage, ArchitectureWebviewCommand, DiagramRescopeCommand } from "../shared/architecture-types";
import type { EditorNavigationService } from "./services/EditorNavigationService";
import { ExtensionEventHub } from "./services/ExtensionEventHub";
import type { EventType, FileChangeScheduler } from "./services/FileChangeScheduler";
import {
  createGraphProviderServiceContainer,
  graphProviderServiceTokens,
} from "./services/graphProviderServiceContainer";
import { GraphState } from "./services/GraphState";
import type { GraphViewService } from "./services/GraphViewService";
import { MessageDispatcher } from "./services/MessageDispatcher";
import type { NodeInteractionService, ReferencingFilesResult } from "./services/NodeInteractionService";
import type {
  ProviderConfigSnapshot,
  ProviderStateManager,
  ViewMode,
} from "./services/ProviderStateManager";
import { ServiceContainer } from "./services/ServiceContainer";
import type { SymbolViewService } from "./services/SymbolViewService";
import type { UnusedAnalysisCache } from "./services/UnusedAnalysisCache";
import type { WebviewManager } from "./WebviewManager";

/** Logger instance for GraphProvider */
const log = getExtensionLogger("GraphProvider");

/** Default delay before starting background indexing (ms) */
const DEFAULT_INDEXING_START_DELAY = 1000;
/** E2E view of the last symbol graph the extension sent to the webview. */
export interface SymbolViewE2EState {
  filePath: string;
  symbols: Array<{ id: string; name: string; kind: string; parentSymbolId?: string; partial?: true }>;
  dependencies: Array<{ sourceSymbolId: string; targetSymbolId: string }>;
  referencingFileCount: number;
  incomingScan?: { scanned: number; total: number; failed: number };
}

type GraphRefreshReason =
  | "manual"
  | "indexing"
  | "fileSaved"
  | "navigation"
  | "fileChange"
  | "usage-analysis"
  | "unknown";

/** Outcome of one node expansion, kept for the E2E context. */
type ExpansionState = { nodeId: string; status: "completed" | "skipped" | "error"; nodes: string[]; edges: { source: string; target: string }[]; message?: string };

/** How long revealView() waits for VS Code to resolve the view it focused. */
const VIEW_RESOLVE_TIMEOUT_MS = 10_000;

export class GraphProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "graph-it-live.graphView";

  private _view?: vscode.WebviewView;
  /** revealView() calls waiting for resolveWebviewView. */
  private readonly _viewWaiters: (() => void)[] = [];
  private readonly _container: ServiceContainer;
  private _configSnapshot: ProviderConfigSnapshot;
  private readonly _workspaceRoot: string | undefined;
  private readonly _fileChangeScheduler?: FileChangeScheduler;
  private readonly _messageDispatcher: MessageDispatcher;
  private readonly _stateManager: ProviderStateManager;
  private readonly _graphState: GraphState;
  /** Node metadata of the last file graph sent to the webview — E2E observability only. */
  private _lastFileGraphMetadata: GraphData["nodeMetadata"];
  /** File the last file graph was rooted on (E2E observability). */
  private _lastFileGraphRoot: string | undefined;
  /** What the last symbolGraph message carried, for E2E (getContext `graph-it-live.symbolView`). */
  private _lastSymbolView: SymbolViewE2EState | undefined;
  /** Empty state the view shows, cleared by the next file graph; read by E2E through getContext (#770). */
  private _lastEmptyState: EmptyStateMessage | undefined;
  private _lastViewUnsupported: ViewUnsupportedMessage | undefined;
  private _viewRefusalToasts: { file: string; modes: Set<string> } | undefined;
  /** `source->target` of the type-only edges of the last file graph sent (E2E observability, #745). */
  private _lastFileGraphTypeOnlyEdges: string[] = [];
  /** Edges and project-link problems of the last file graph, for the E2E context (#958). */
  private _lastFileGraphEdges: { source: string; target: string; relationType?: string }[] = [];
  private _lastFileGraphProblems: string[] = [];
  /** Nodes of the last file graph left unanalysed, and the last expansion sent (E2E context, #958). */
  private _lastFileGraphUnexpanded: string[] = [];
  private _lastExpansion: ExpansionState | undefined;
  /** Every expansion of the current file graph by node id: concurrent expansions must not overwrite each other (E2E context). */
  private readonly _expansions = new Map<string, ExpansionState>();
  /** Request counter of the file graph builds: a superseded build writes no state and posts nothing. */
  private _graphUpdateSeq = 0;
  /** Resolves the pending E2E expand click with the webview ack (#958). */
  private _controlsAck: { expand?: string; toggleGroup?: string; resolve: (result: FileGraphControlsResultMessage | undefined) => void } | undefined;
  private _lastReferencing: { target: string; files: string[]; notes: string[] } | undefined;
  private _lastFileGraphCycles: { intraEdges: string[]; defectEdges: string[] } = { intraEdges: [], defectEdges: [] };
  /**
   * Optional callback used by EditorEventsService to notify MCP server.
   * Populated by extension activation if MCP server is registered.
   */
  public notifyMcpServerOfConfigChange?: () => void;

  /**
   * Sequence counter for handleDrillDown calls.
   * Incremented on each new call; checked after async buildSymbolGraph
   * to discard stale results when multiple analyses run concurrently.
   */
  private _drillDownSeq = 0;

  /**
   * Sequence number of the last completed (or errored) handleDrillDown invocation.
   * Compared against _drillDownSeq to detect in-flight analyses.
   * When _drillDownSeq > _drillDownCompleteSeq an analysis is in progress and
   * cursor-triggered refreshes should be suppressed to avoid livelocking.
   */
  private _drillDownCompleteSeq = 0;

  /**
   * Cache for the last successful buildSymbolGraph result.
   * Avoids re-running the expensive (~60 s) LSP analysis when the user
   * switches between list and symbol view for the same file.
   * Invalidated on file save / file-system change for that file.
   */
  private _symbolGraphCache: {
    filePath: string;
    rootNodeId: string;
    result: Awaited<ReturnType<SymbolViewService['buildSymbolGraph']>>;
    timestamp: number;
  } | null = null;

  /**
   * Reference to the Call Graph view service, set after construction.
   * Used to route call-graph webview messages and provide sidebar webview.
   */
  private _callGraphViewService: CallGraphViewService | null = null;
  /** The Flow tab of the Architecture mode, owned by extension.ts: it works without a folder. */
  private _flowDiagramService: FlowDiagramService | null = null;
  private _branchWatchRegistration: BranchWatchRegistration | null = null;
  private _disposePromise: Promise<void> | null = null;
  private _isDisposing = false;
  private readonly _activeDrillDowns = new Set<Promise<void>>();
  private readonly _activeGraphUpdates = new Set<Promise<void>>();
  private readonly _activeMessages = new Set<Promise<unknown>>();

  /**
   * Wire the CallGraphViewService into this provider.
   * Must be called before the webview is resolved.
   */
  public setCallGraphViewService(service: CallGraphViewService): void {
    this._callGraphViewService = service;
    // Also inject into SymbolViewService for cross-file caller enrichment
    this.symbolViewService?.setCallGraphQueryService(service);
  }

  public setFlowDiagramService(service: FlowDiagramService): void {
    this._flowDiagramService = service;
  }

  /** Posts an Architecture mode message to the sidebar webview, when it is resolved. */
  public postToView(message: ArchitectureExtensionMessage): void {
    void this._view?.webview.postMessage(message);
  }

  /** The workspace architecture (Units, Folder, Matrix tabs); undefined without a folder. */
  public getArchitectureViewService(): ArchitectureViewService | undefined {
    return this.architectureViewService;
  }

  public setBranchWatchRegistration(registration: BranchWatchRegistration): void {
    this._branchWatchRegistration = registration;
  }

  private get spider(): Spider | undefined {
    return this._container.has(graphProviderServiceTokens.spider)
      ? this._container.get(graphProviderServiceTokens.spider)
      : undefined;
  }

  /**
   * Expose the Spider instance for use by LmToolsService.
   * Returns undefined when no workspace folder is open.
   */
  public getSpiderForLmTools(): Spider | undefined {
    return this.spider;
  }

  /** Folder the dependency graph analyzes; the call graph and LM tools use the same one (multi-root). */
  public getWorkspaceRoot(): string | undefined {
    return this._workspaceRoot;
  }

  /** Workspace-relative text for user messages: no absolute path leaves the extension (#770). */
  private relativize(text: string): string {
    return this._workspaceRoot ? relativizeWorkspacePaths(text, this._workspaceRoot) : text;
  }

  /**
   * A command needs an analyzed folder: without one, say so once and show the
   * view's empty state instead of spinning on "Waiting for graph data..." (#770).
   */
  private requireWorkspace(action: string): boolean {
    if (this.spider) return true;
    void this.postNoWorkspaceState();
    void vscode.window.showWarningMessage(`Graph-It-Live: open a folder to ${action}.`);
    return false;
  }

  private async postNoWorkspaceState(): Promise<void> {
    await this.postEmptyState({
      command: "emptyState",
      reason: "no-workspace",
      message: "Open a folder to see its dependency graph",
    });
  }

  /** The view-backed commands also need the Dependency Graph view to have been opened once. */
  private requireView(action: string): vscode.WebviewView | undefined {
    if (!this.requireWorkspace(action)) return undefined;
    if (!this._view) {
      void vscode.window.showWarningMessage(
        `Graph-It-Live: open the Dependency Graph view to ${action} (run "Graph-It-Live: Show Dependency Graph").`,
      );
    }
    return this._view;
  }

  /** The view without the folder requirement (the Flow tab draws a loose file): focused first when never opened. */
  private async revealView(action: string): Promise<vscode.WebviewView | undefined> {
    if (!this._view) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const resolved = new Promise<void>((resolve) => {
        this._viewWaiters.push(resolve);
        timer = setTimeout(resolve, VIEW_RESOLVE_TIMEOUT_MS);
      });
      await vscode.commands.executeCommand(`${GraphProvider.viewType}.focus`);
      // VS Code resolves the view after its focus command returns.
      await resolved;
      clearTimeout(timer);
    }
    if (!this._view) {
      void vscode.window.showWarningMessage(`Graph-It-Live: open the Dependency Graph view to ${action} (run "Graph-It-Live: Show Dependency Graph").`);
    }
    return this._view;
  }

  /** Barrier for the native branch view; never opens a webview or duplicates completed file updates. */
  public async prepareBranchWatchIndex(snapshot: Pick<BranchWatchSnapshot, 'headSha' | 'readablePaths'> & Partial<Pick<BranchWatchSnapshot, 'changes'>>): Promise<void> {
    const spider = this.spider;
    if (!spider) throw new Error('Dependency index unavailable: no active graph workspace.');
    this.indexingManager?.cancelScheduledIndexing();
    await this.fileChangeScheduler?.whenIdle();
    if (['counting', 'indexing', 'validating'].includes(spider.getIndexStatus().state)) {
      await new Promise<void>((resolve, reject) => {
        let unsubscribe = () => {};
        const timer = setTimeout(() => { unsubscribe(); reject(new Error('Dependency index preparation timed out.')); }, 30_000);
        unsubscribe = spider.subscribeToIndexStatus(status => {
          if (['complete', 'error', 'idle'].includes(status.state)) {
            clearTimeout(timer); queueMicrotask(() => unsubscribe());
            if (status.state === 'complete') resolve();
            else reject(new Error('Dependency index is unavailable.'));
          }
        });
      });
    }
    // The reverse index describes the current workspace, not the selected Git
    // head. Rebuilding it on every branch comparison needlessly duplicates the
    // background index pass and makes Branch Watch appear to stop/restart.
    if (!spider.isReverseIndexEnabled() || spider.getIndexStatus().state !== 'complete') {
      spider.clearCache();
      spider.disableReverseIndex();
      spider.enableReverseIndex();
      const indexed = await spider.buildFullIndexInWorker(path.join(this.extensionUri.fsPath, 'dist', 'indexerWorker.js'));
      if (indexed.cancelled) throw new Error('Dependency index preparation was cancelled.');
    }
    // A tracked file can be excluded (`tests/fixtures/`): the index never holds it.
    const isExcluded = createExclusionMatcher(spider.workspaceRoot);
    const paths = snapshot.readablePaths.filter(file => LanguageService.isSupported(file))
      .map(file => resolveReviewCallGraphPath(spider.workspaceRoot, file))
      .filter(file => !isExcluded(file));
    const changedPaths = (snapshot.changes ?? [])
      .filter(change => change.kind === 'deleted' || LanguageService.isSupported(change.path))
      .map(change => resolveReviewCallGraphPath(spider.workspaceRoot, change.path))
      .filter(file => !isExcluded(file));
    const pathsToCheck = [...new Set([...paths, ...changedPaths])];
    const validation = await spider.validateReverseIndex(0, paths, pathsToCheck);
    for (const file of validation?.staleFiles ?? []) this.fileChangeScheduler?.enqueue(file, 'change');
    for (const file of validation?.missingFiles ?? []) this.fileChangeScheduler?.enqueue(file, 'delete');
    await this.fileChangeScheduler?.whenIdle();
    const verified = await spider.validateReverseIndex(0, paths, pathsToCheck);
    if (!verified?.isValid) {
      throw new Error('Dependency index is incomplete. Refresh the index before retrying branch watch.');
    }
  }

  public getCallGraphViewServiceForLmTools(): import('./services/CallGraphViewService').CallGraphViewService | null {
    return this._callGraphViewService;
  }

  private get webviewManager(): WebviewManager {
    return this._container.get(graphProviderServiceTokens.webviewManager);
  }

  private get indexingManager(): BackgroundIndexingManager | undefined {
    return this._container.has(graphProviderServiceTokens.indexingManager)
      ? this._container.get(graphProviderServiceTokens.indexingManager)
      : undefined;
  }

  private get graphViewService(): GraphViewService | undefined {
    return this._container.has(graphProviderServiceTokens.graphViewService)
      ? this._container.get(graphProviderServiceTokens.graphViewService)
      : undefined;
  }

  private get symbolViewService(): SymbolViewService | undefined {
    return this._container.has(graphProviderServiceTokens.symbolViewService)
      ? this._container.get(graphProviderServiceTokens.symbolViewService)
      : undefined;
  }

  private get nodeInteractionService(): NodeInteractionService | undefined {
    return this._container.has(graphProviderServiceTokens.nodeInteractionService)
      ? this._container.get(graphProviderServiceTokens.nodeInteractionService)
      : undefined;
  }

  private get navigationService(): EditorNavigationService | undefined {
    return this._container.has(graphProviderServiceTokens.navigationService)
      ? this._container.get(graphProviderServiceTokens.navigationService)
      : undefined;
  }

  private get unusedAnalysisCache(): UnusedAnalysisCache | undefined {
    return this._container.has(graphProviderServiceTokens.unusedAnalysisCache)
      ? this._container.get(graphProviderServiceTokens.unusedAnalysisCache)
      : undefined;
  }

  private get architectureViewService(): ArchitectureViewService | undefined {
    return this._container.has(graphProviderServiceTokens.architectureViewService)
      ? this._container.get(graphProviderServiceTokens.architectureViewService)
      : undefined;
  }

  /** True when `filePath` is the root or a node of the file graph on screen (or nothing is drawn yet). */
  private isDrawnFile(filePath: string): boolean {
    if (!this._lastFileGraphRoot) return true;
    const key = normalizePath(filePath);
    // The Find References list is drawn too: a change to one of its files refreshes it.
    return [this._lastFileGraphRoot, ...this._lastFileGraphUnexpanded, ...(this._lastReferencing?.files ?? []), ...this._lastFileGraphEdges.flatMap((e) => [e.source, e.target])]
      .some((node) => normalizePath(node) === key);
  }

  private get eventHub(): ExtensionEventHub | undefined {
    return this._container.has(graphProviderServiceTokens.eventHub)
      ? this._container.get(graphProviderServiceTokens.eventHub)
      : undefined;
  }

  /**
   * Get the file change scheduler for use by EditorEventsService
   */
  public get fileChangeScheduler(): FileChangeScheduler | undefined {
    return this._fileChangeScheduler;
  }

  /**
   * Get the state manager for configuration management
   */
  public get stateManager(): ProviderStateManager {
    return this._stateManager;
  }

  /**
   * Flush unused analysis cache to disk (called on deactivation)
   */
  public async flushCaches(): Promise<void> {
    await this.unusedAnalysisCache?.flush();
  }

  public dispose(): Promise<void> {
    this._disposePromise ??= this.disposeServices();
    return this._disposePromise;
  }

  private async disposeServices(): Promise<void> {
    this._isDisposing = true;
    this._drillDownSeq++;
    this._graphState.abortAndClearExpansionControllers();
    // A running build holds its webview message open until aborted.
    this.architectureViewService?.dispose();
    const unusedCache = this.unusedAnalysisCache;
    const shutdownTasks = [
      // First: it asks whether the index is settled before the spider stops.
      this.indexingManager?.dispose(),
      this.spider?.beginShutdown(),
      this._branchWatchRegistration?.disposeAsync(),
      this._callGraphViewService?.disposeAsync(),
    ].filter((task): task is Promise<void> => task !== undefined);
    while (this._activeDrillDowns.size > 0 || this._activeGraphUpdates.size > 0 || this._activeMessages.size > 0) {
      // eslint-disable-next-line no-await-in-loop -- drain: operations can start while we wait, so re-check the sets after each settle
      await Promise.allSettled([
        ...this._activeDrillDowns,
        ...this._activeGraphUpdates,
        ...this._activeMessages,
      ]);
    }
    const shutdownResults = await Promise.allSettled(shutdownTasks);
    const containerResult = await Promise.allSettled([this._container.dispose()]);
    const cacheResult = await Promise.allSettled([unusedCache?.flush()]);
    const failed = [...shutdownResults, ...cacheResult, ...containerResult]
      .find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  private _initializeFilterContext(): void {
    void vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.unusedFilterActive",
      this._stateManager.getUnusedFilterActive(),
    );
    // Initialize viewMode context key
    void vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.viewMode",
      this._stateManager.viewMode,
    );
    // Initialize reverseDependenciesVisible context key
    void vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.reverseDependenciesVisible",
      false,
    );
  }

  /**
   * Update the viewMode context key based on current state
   */
  private async _updateViewModeContext(): Promise<void> {
    const mode = this._stateManager.viewMode;
    await vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.viewMode",
      mode,
    );
    log.debug(`Updated viewMode context to: ${mode}`);
  }

  constructor(private readonly extensionUri: vscode.Uri, context: vscode.ExtensionContext) {
    const { container, configSnapshot, workspaceRoot } = createGraphProviderServiceContainer({
      extensionUri,
      context,
      defaultIndexingStartDelay: DEFAULT_INDEXING_START_DELAY,
      logger: log,
      callbacks: {
        getUnusedFilterActive: this.getUnusedFilterActive.bind(this),
        toggleUnusedFilter: this.toggleUnusedFilter.bind(this),
        handleOpenFile: this.handleOpenFile.bind(this),
        handleExpandNode: this.handleExpandNode.bind(this),
        handleCancelExpandNode: this.handleCancelExpandNode.bind(this),
        handleFileGraphControlsResult: (result) => this.ackFileGraphControls(result),
        handleFindReferencingFiles: this.handleFindReferencingFiles.bind(this),
        handleDrillDown: this.handleDrillDown.bind(this),
        updateGraph: this.updateGraph.bind(this),
        refreshGraph: this.refreshGraph.bind(this),
        handleSelectSymbol: this.handleSelectSymbol.bind(this),
        sendGraphUpdate: this._sendGraphUpdate.bind(this),
        setViewMode: (mode) => this._stateManager.setViewMode(mode),
        getViewMode: () => this._stateManager.viewMode,
        getSelectedSymbolId: () => this._stateManager.selectedSymbolId,
        setSelectedSymbolId: (symbolId) => {
          this._stateManager.selectedSymbolId = symbolId;
        },
        getLastActiveFilePath: () => this._stateManager.getLastActiveFilePath(),
        parseFilePathAndSymbol: (symbolId) =>
          this.navigationService?.parseFilePathAndSymbol(symbolId),
        getActiveEditorFilePath: () => {
          const editor = vscode.window.activeTextEditor;
          if (editor?.document.uri.scheme !== "file") return undefined;
          return editor.document.fileName;
        },
        handleCallGraphMessage: (msg) => {
          this._callGraphViewService?.handleWebviewMessage(msg);
        },
        handleArchitectureMessage: (msg) => this.routeArchitectureMessage(msg),
      },
      onIndexingComplete: () => this._refreshAfterIndexing(),
      viewProvider: () => this._view,
      updateGraph: this.updateGraph.bind(this),
      handleDrillDown: this.handleDrillDown.bind(this),
      handleFileChange: this.handleFileChange.bind(this),
      affectsFileGraph: (filePath) => this.isDrawnFile(filePath),
      onFileReviewed: (filePath, eventType) => this.markViewsStale(filePath, eventType),
      handleBuildFileEvent: (filePath, eventType) => this.handleBuildFileEvent(filePath, eventType),
      onResolverConfigChanged: async () => { await this._callGraphViewService?.invalidateIndex(); },
    });

    this._container = container;
    this._stateManager = container.get(graphProviderServiceTokens.stateManager);
    this._graphState = container.get(graphProviderServiceTokens.graphState);
    this._configSnapshot = configSnapshot;
    this._workspaceRoot = workspaceRoot;
    this._fileChangeScheduler = container.has(
      graphProviderServiceTokens.fileChangeScheduler,
    )
      ? container.get(graphProviderServiceTokens.fileChangeScheduler)
      : undefined;
    if (container.has(graphProviderServiceTokens.sourceFileWatcher)) {
      container.get(graphProviderServiceTokens.sourceFileWatcher);
    }
    this._messageDispatcher = container.get(
      graphProviderServiceTokens.messageDispatcher,
    );

    // Initialize context for toggle button (async operation moved after init)
    this._initializeFilterContext();

  }

  private async _refreshAfterIndexing(): Promise<void> {
    if (this._stateManager.currentSymbol) {
      await this.handleDrillDown(this._stateManager.currentSymbol, true);
    } else {
      await this.updateGraph(true, "indexing");
    }
  }

  public updateConfig() {
    const spider = this.spider;
    if (spider) {
      this._configSnapshot = this._stateManager.loadConfiguration();

      spider.updateConfig({
        excludeNodeModules: this._configSnapshot.excludeNodeModules,
        maxDepth: this._configSnapshot.maxDepth,
        enableReverseIndex: this._configSnapshot.enableBackgroundIndexing,
        indexingConcurrency: this._configSnapshot.indexingConcurrency,
      });

      if (this.indexingManager) {
        this.indexingManager.updateConfiguration(this._configSnapshot);
        void this.indexingManager.handleConfigUpdate(
          spider.hasReverseIndex(),
        );
      }

      // Notify webview of the updated filter configuration
      // This ensures the webview has the correct unusedDependencyMode
      // when the user toggles the filter after changing settings
      if (this._view) {
        const filterActive = this._stateManager.getUnusedFilterActive();
        const effectiveMode = filterActive
          ? this._configSnapshot.unusedDependencyMode
          : "none";
        this._view.webview.postMessage({
          command: "updateFilter",
          filterUnused: filterActive,
          unusedDependencyMode: effectiveMode,
          hideTypeOnly: this._configSnapshot.ignoreTypeImports,
          showIntraProjectCycles: this._configSnapshot.showIntraProjectCycles,
        });
      }

      if (this._stateManager.viewMode === "architecture") {
        void this.architectureViewService?.handleCommunityModeChange();
      }
      this.updateGraph();
    }
  }

  /**
   * Handle active file change - update view for new file while preserving view type
   * If in symbol view, show symbols for new file
   * If in file view, show dependencies for new file
   */
  public async onActiveFileChanged(): Promise<void> {
    await this.eventHub?.handleActiveFileChanged();
  }

  /**
   * Unified handler for file changes from both editor saves and file system watcher.
   * Called by FileChangeScheduler after debouncing and event coalescence.
   * @param filePath Normalized file path
   * @param eventType Type of event (create, change, delete)
   */
  public async handleFileChange(
    filePath: string,
    eventType: EventType,
  ): Promise<void> {
    if (this._isDisposing) return;
    // HTML is watched for external Vue templates only: their owning `.vue` files re-read them, whatever happened.
    if (/\.html?$/i.test(filePath)) {
      if (eventType !== "change") this.spider?.noteMovedFile(filePath);
      const owners = this.spider?.getExternalTemplateOwners(filePath) ?? [];
      // Their mtime did not move: the unused verdict cache would keep the old template's uses.
      this.unusedAnalysisCache?.invalidate(owners);
      await Promise.all(owners.map((owner) => this.handleFileChange(owner, "change")));
      return;
    }
    this.markViewsStale(filePath, eventType);
    await this.eventHub?.handleFileChange(filePath, eventType);
  }

  /** Drops what the views hold beside the index for a file that changed on disk or that a review read again. */
  private markViewsStale(filePath: string, eventType: EventType): void {
    // Invalidate symbol graph cache when the analysed file changes on disk.
    if (this._symbolGraphCache?.filePath === filePath) {
      this._symbolGraphCache = null;
      log.debug(`[GraphProvider] Symbol graph cache invalidated (${eventType}): ${filePath}`);
    }
    this.architectureViewService?.markStale(filePath, eventType);
    this._callGraphViewService?.markFileChanged(filePath, eventType);
  }

  /** A props or targets file changed: only the Architecture view hears it (no re-index, no call-graph hook). */
  public handleBuildFileEvent(filePath: string, eventType: EventType): void {
    if (this._isDisposing) return;
    this.architectureViewService?.markBuildFileStale(filePath, eventType);
  }

  /**
   * Handle openFile message
   * Supports both regular file paths and symbol IDs (filePath:symbolName)
   * @param filePath The file path or symbol ID
   * @param line Optional line number to navigate to (1-indexed)
   */
  private async handleOpenFile(filePath: string, line?: number): Promise<void> {
    if (!this.navigationService) {
      return;
    }
    try {
      await this.navigationService.openFile(filePath, line);
    } catch (e) {
      log.error("Error opening file:", e);
      vscode.window.showErrorMessage(
        `Graph-It-Live: could not open ${vscode.workspace.asRelativePath(filePath)}: ${this.relativize(e instanceof Error ? e.message : String(e))}`,
      );
    }
  }

  /**
   * Handle expandNode message
   */
  private async handleExpandNode(
    nodeId: string,
    knownNodes: string[] | undefined,
  ): Promise<void> {
    if (!this.nodeInteractionService || !this._view) {
      return;
    }

    // Cancel only the previous expansion for the same node.
    // Cancelling across different nodes makes fast user interactions unreliable.
    this._graphState.getExpansionController(nodeId)?.abort();
    const abortController = new AbortController();
    this._graphState.setExpansionController(nodeId, abortController);

    const sendProgress = (
      status: "started" | "in-progress" | "completed" | "cancelled" | "error" | "skipped",
      processed?: number,
      total?: number,
      message?: string,
    ): void => {
      this._view?.webview.postMessage({
        command: "expansionProgress",
        nodeId,
        status,
        processed,
        total,
        message,
      });
    };

    sendProgress("started");

    try {
      const result = await this.nodeInteractionService.expandNode(
        nodeId,
        knownNodes,
        {
          signal: abortController.signal,
          onBatch: async (batch, totals) => {
            if (!this._view) return;
            this._view.webview.postMessage({
              command: "expandedGraph",
              nodeId,
              data: batch,
            });
            sendProgress("in-progress", totals.nodes);
          },
        },
      );

      if (abortController.signal.aborted) {
        sendProgress("cancelled", undefined, undefined, "Cancelled");
        return;
      }

      const { notes, ...message } = result;
      this._view.webview.postMessage(message);
      this.warnNotes(notes);
      // An expansion that draws nothing says so: the button vanishes, the overlay tells why (#958).
      const empty = result.data.nodes.length === 0 && result.data.edges.length === 0 ? NO_DEPENDENCIES_FOUND : undefined;
      this.recordExpansion({ nodeId, status: "completed", nodes: [...result.data.nodes], edges: result.data.edges.map(({ source, target }) => ({ source, target })), ...(empty ? { message: empty } : {}) });
      sendProgress("completed", result.data.nodes.length, undefined, empty);
    } catch (e) {
      if (abortController.signal.aborted) {
        sendProgress("cancelled", undefined, undefined, "Cancelled");
        return;
      }
      // A file the analysis skips on purpose (too large, read timed out) is not a failure: the node stays expandable (#960).
      if (e instanceof Error && isSkipError(e.cause)) {
        const text = this.relativize(e.message);
        this.recordExpansion({ nodeId, status: "skipped", nodes: [], edges: [], message: text });
        sendProgress("skipped", undefined, undefined, text);
        return;
      }
      log.error("Error expanding node:", e);
      const failure = this.relativize(e instanceof Error ? e.message : "Unknown error");
      this.recordExpansion({ nodeId, status: "error", nodes: [], edges: [], message: failure });
      sendProgress("error", undefined, undefined, failure);
    } finally {
      const current = this._graphState.getExpansionController(nodeId);
      if (current === abortController)
        this._graphState.deleteExpansionController(nodeId);
    }
  }

  /**
   * Handle cancel expansion message
   */
  private async handleCancelExpandNode(nodeId?: string): Promise<void> {
    if (!nodeId) {
      this._graphState.abortAndClearExpansionControllers();
      return;
    }

    const controller = this._graphState.getExpansionController(nodeId);
    controller?.abort();
  }

  private recordExpansion(expansion: ExpansionState): void {
    this._lastExpansion = expansion;
    this._expansions.set(normalizePath(expansion.nodeId), expansion);
  }

  /** One warning for a list of notes (the index-off text, problems, files a crawl skipped). */
  private warnNotes(notes: readonly string[] | undefined): void {
    if (!notes || notes.length === 0) return;
    const more = notes.length > 1 ? ` (+${notes.length - 1} more)` : "";
    void vscode.window.showWarningMessage(`Graph-It-Live: ${notes[0]}${more}`);
  }

  /** One warning for the notes of a project-link lookup; kept for the E2E context (#958). */
  private warnReferenceNotes(result: ReferencingFilesResult): void {
    const notes = result.notes ?? [];
    this._lastReferencing = { target: result.nodeId, files: [...result.data.nodes], notes: [...notes] };
    this.warnNotes(notes);
  }

  /**
   * Handle findReferencingFiles message
   */
  private async handleFindReferencingFiles(nodeId: string, knownNodes?: string[]): Promise<void> {
    if (!this.nodeInteractionService || !this._view) {
      return;
    }
    try {
      const result =
        await this.nodeInteractionService.getReferencingFiles(nodeId, knownNodes);
      this.warnReferenceNotes(result);
      const { notes: _notes, projectLinkCount: _projectLinkCount, ...message } = result;
      this._view.webview.postMessage(message);
    } catch (e) {
      log.error("Error finding referencing files:", e);
    }
  }

  /**
   * TASK-014: Handle selectSymbol message
   * Sets the selected symbol and filters the graph to show only files that reference it
   * @param symbolId The symbol ID to filter by, or undefined to clear the filter
   */
  public async handleSelectSymbol(symbolId: string | undefined): Promise<void> {
    log.debug("Selecting symbol:", symbolId);

    // Update the selected symbol in state manager
    this._stateManager.selectedSymbolId = symbolId;

    if (symbolId && this.spider) {
      // Get referencing files from SymbolReverseIndex
      const referencingFiles = this.spider.getSymbolReferencingFiles(symbolId);
      this._stateManager.setSymbolReferencingFiles(symbolId, referencingFiles);

      log.debug(`Symbol ${symbolId} selected - ${referencingFiles.size} referencing files found`);
    } else {
      // Clear the filter
      log.debug("Symbol filter cleared");
    }

    // Refresh the graph with the updated filter
    await this.updateGraph(true, "usage-analysis");
  }

  /**
   * Handle drillDown message (Symbol Analysis)
   * @param filePath The file to analyze
   * @param isRefresh If true, this is a refresh not navigation - don't push to history
   * @param targetViewMode Optional target view mode to pass to webview
   */
  private async handleDrillDown(
    filePath: string,
    isRefresh: boolean = false,
    targetViewMode?: "symbol" | "list",
  ): Promise<void> {
    if (this._isDisposing) return;
    const operation = this.performDrillDown(filePath, isRefresh, targetViewMode);
    this._activeDrillDowns.add(operation);
    void operation.finally(() => this._activeDrillDowns.delete(operation)).catch(() => {});
    return operation;
  }

  private async performDrillDown(
    filePath: string,
    isRefresh: boolean = false,
    targetViewMode?: "symbol" | "list",
  ): Promise<void> {
    log.info(
      `[GraphProvider] handleDrillDown ENTRY: filePath=${filePath}, isRefresh=${isRefresh}`,
    );
    if (!this.symbolViewService || !this._view || !this.navigationService) {
      log.warn(
        `[GraphProvider] handleDrillDown ABORT: Missing services (symbolView=${!!this.symbolViewService}, view=${!!this._view}, navigation=${!!this.navigationService})`,
      );
      return;
    }

    // Stamp this invocation so we can discard stale concurrent analyses.
    const drillDownSeq = ++this._drillDownSeq;

    // Don't eagerly set current symbol yet - we need to resolve relative/module
    // specifiers first so the tracked file is always an absolute path.

    try {
      log.info(
        isRefresh ? "Refreshing" : "Drilling down into",
        filePath,
        "for symbol analysis",
      );

      const resolved = await this._resolveDrillDownTarget(filePath, targetViewMode, drillDownSeq);
      if (!resolved || this._isDisposing) return;
      const { resolvedFilePath, rootNodeId } = resolved;

      // A .NET project file has no symbols: say so before any LSP call, cache write or symbol history (#960).
      if (isProjectFamilyFile(resolvedFilePath)) {
        await this.refuseProjectFile(resolvedFilePath, targetViewMode ?? "symbol");
        return;
      }

      // Skip the expensive LSP analysis when a fresh cached result exists
      // (e.g. user switching list ↔ symbol view for the same file).
      if (this._trySymbolGraphFromCache(resolvedFilePath, rootNodeId, drillDownSeq, isRefresh, targetViewMode)) {
        return;
      }

      log.info(
        `[GraphProvider] Building symbol graph for ${resolvedFilePath}`,
      );

      const symbolGraph = await this.symbolViewService.buildSymbolGraph(
        resolvedFilePath,
        rootNodeId,
      );
      if (this._isDisposing) return;

      // Always cache valid analysis results — even stale ones. The data is
      // correct for this file; it just arrived after a newer request was fired.
      // Caching here means the very next handleDrillDown for the same file will
      // get an instant cache hit instead of re-running the 60 s LSP analysis.
      this._symbolGraphCache = {
        filePath: resolvedFilePath,
        rootNodeId,
        result: symbolGraph,
        timestamp: Date.now(),
      };

      // Discard this result if a newer analysis was triggered while we awaited.
      if (drillDownSeq !== this._drillDownSeq) {
        log.info(
          `[GraphProvider] handleDrillDown: discarding stale result for ${resolvedFilePath} (seq=${drillDownSeq}, current=${this._drillDownSeq}) — cached for next request`,
        );
        return;
      }

      // Confirmed latest analysis — commit the selected symbol state.
      this._stateManager.selectedSymbolId = rootNodeId;

      this._sendSymbolGraphToWebview(symbolGraph, rootNodeId, isRefresh, targetViewMode);
    } catch (error) {
      if (this._isDisposing) return;
      log.error("Error drilling down into symbols:", error);
      vscode.window.showErrorMessage(
        `Graph-It-Live: could not analyze the symbols of ${vscode.workspace.asRelativePath(filePath)}: ${this.relativize(error instanceof Error ? error.message : String(error))}`,
      );
    } finally {
      // Mark as complete so cursor-triggered refreshes can resume.
      // Only update when this is still the latest dispatched analysis —
      // stale invocations (drillDownSeq < _drillDownSeq) must NOT clear the
      // in-flight flag because the newer analysis is still running.
      if (drillDownSeq === this._drillDownSeq) {
        this._drillDownCompleteSeq = drillDownSeq;
      }
    }
  }

  /**
   * Resolve the drill-down target: parse symbol ID, resolve absolute path,
   * update state manager, and set view mode. Returns null when resolution fails.
   */
  private async _resolveDrillDownTarget(
    filePath: string,
    targetViewMode: "symbol" | "list" | undefined,
    drillDownSeq: number,
  ): Promise<{ resolvedFilePath: string; rootNodeId: string } | null> {
    // Parse symbol ID (e.g. './utils:format') to separate file path from symbol name
    const { actualFilePath: requestedPath, symbolName } =
      this.navigationService!.parseFilePathAndSymbol(filePath);

    // Resolve the file path to an absolute path if needed
    const resolvedFilePath =
      await this.navigationService!.resolveDrillDownPath(
        requestedPath,
        this._stateManager.currentSymbol,
      );
    if (!resolvedFilePath) return null; // Messages already shown by resolver

    await this._stateManager.setLastActiveFilePath(resolvedFilePath);
    await this._stateManager.setCurrentFilePath(resolvedFilePath);

    // Track the resolved (absolute) file we are viewing for refreshes
    const rootNodeId = symbolName
      ? `${resolvedFilePath}:${symbolName}`
      : resolvedFilePath;

    // An explicit view-mode switch (or newer drill-down) during the awaits above wins.
    if (drillDownSeq !== this._drillDownSeq) return null;

    // Update state — set mode explicitly if targetViewMode provided
    await this._stateManager.setViewMode(targetViewMode ?? "symbol");
    // NOTE: selectedSymbolId is intentionally NOT set here.
    // Setting it before buildSymbolGraph would allow background tasks (e.g.
    // indexing completion) to see an active currentSymbol and call
    // handleDrillDown again, creating a concurrency race. It is assigned
    // after the stale-result check confirms this invocation is still the latest one.

    // Update context key for toolbar visibility
    this._updateViewModeContext();

    return { resolvedFilePath, rootNodeId };
  }

  /** Tells the webview (card) and the user (toast, once per file and mode) that List and Symbol View do not apply to a project file. */
  private async refuseProjectFile(filePath: string, requestedMode: "list" | "symbol"): Promise<void> {
    const relative = this._workspaceRoot ? path.relative(this._workspaceRoot, filePath).replaceAll("\\", "/") : path.basename(filePath);
    const message = PROJECT_FILE_VIEW_TEXT(shown(relative));
    const reply: ViewUnsupportedMessage = { command: "viewUnsupported", filePath, requestedMode, message };
    this._lastViewUnsupported = reply;
    await this._view?.webview.postMessage(reply);
    const file = normalizePath(filePath);
    if (this._viewRefusalToasts?.file !== file) this._viewRefusalToasts = { file, modes: new Set() };
    if (this._viewRefusalToasts.modes.has(requestedMode)) return;
    this._viewRefusalToasts.modes.add(requestedMode);
    const showFile = "Show File View";
    void Promise.resolve(vscode.window.showInformationMessage(message, showFile)).then((picked) => {
      if (picked === showFile) void vscode.commands.executeCommand("graph-it-live.setViewModeFile");
    });
  }

  /** E2E driver (#960): the project-problems toast of the last warned root; `'pick'` does what a click on its button does. */
  public async projectProblems(action?: "pick"): Promise<ProjectProblemsToast | undefined> {
    const notifier = this._container.has(graphProviderServiceTokens.projectProblemsNotifier)
      ? this._container.get(graphProviderServiceTokens.projectProblemsNotifier)
      : undefined;
    if (action === "pick") await notifier?.pick();
    return notifier?.last;
  }

  /** The last List or Symbol View refusal of a project file, for E2E (#960). */
  public getViewUnsupported(): ViewUnsupportedMessage | undefined {
    return this._lastViewUnsupported;
  }

  /** Remember what the webview was last sent (fresh or cached), for E2E (#912). */
  private _recordSymbolView(
    rootNodeId: string,
    symbolGraph: Awaited<ReturnType<SymbolViewService["buildSymbolGraph"]>>,
  ): void {
    this._lastViewUnsupported = undefined;
    this._lastSymbolView = {
      filePath: rootNodeId,
      symbols: symbolGraph.symbolData.symbols.map(({ id, name, kind, parentSymbolId, partial }) => ({ id, name, kind, parentSymbolId, partial })),
      dependencies: symbolGraph.symbolData.dependencies.map(({ sourceSymbolId, targetSymbolId }) => ({ sourceSymbolId, targetSymbolId })),
      referencingFileCount: symbolGraph.referencingFiles.length,
      incomingScan: symbolGraph.incomingScan,
    };
  }

  /** Build the symbolGraph webview message and post it (extracted to keep handleDrillDown complexity low). */
  private _sendSymbolGraphToWebview(
    symbolGraph: Awaited<ReturnType<SymbolViewService["buildSymbolGraph"]>>,
    rootNodeId: string,
    isRefresh: boolean,
    targetViewMode?: "symbol" | "list",
  ): void {
    if (!this._view) return;

    log.info(
      `[GraphProvider] Symbol graph built: ${symbolGraph.symbolData.symbols.length} symbols, ${symbolGraph.symbolData.dependencies.length} dependencies`,
    );

    const response: ExtensionToWebviewMessage = {
      command: "symbolGraph",
      filePath: rootNodeId,
      isRefresh,
      targetViewMode,
      graph: symbolGraph.intraFileGraph ?? {
        filePath: rootNodeId,
        nodes: [],
        edges: [],
        hasCycle: false,
      },
      breadcrumb: {
        segments: [rootNodeId.split("/").pop() || rootNodeId],
        filePath: rootNodeId,
      },
      data: {
        nodes: symbolGraph.nodes,
        edges: symbolGraph.edges,
        symbolData: symbolGraph.symbolData,
        incomingDependencies: symbolGraph.incomingDependencies,
        referencingFiles: symbolGraph.referencingFiles,
        incomingScan: symbolGraph.incomingScan,
        parentCounts: symbolGraph.parentCounts,
        nodeMetadata: symbolGraph.nodeMetadata,
      },
    };

    log.debug(
      `[GraphProvider] Sending symbolGraph message: ${symbolGraph.symbolData.symbols.length} symbols, ${symbolGraph.symbolData.dependencies.length} dependencies, ${symbolGraph.edges.length} edges`,
    );

    this._recordSymbolView(rootNodeId, symbolGraph);
    this._view.webview.postMessage(response);
    log.debug(
      "Sent symbol graph with",
      symbolGraph.nodes.length, "nodes and",
      symbolGraph.edges.length, "edges",
    );
  }

  /**
   * Returns true (and posts the cached symbolGraph message) when a fresh cache
   * entry exists for the given file. Falls back to false so the caller runs a
   * full LSP analysis.
   */
  private _trySymbolGraphFromCache(
    resolvedFilePath: string,
    rootNodeId: string,
    drillDownSeq: number,
    isRefresh: boolean,
    targetViewMode: 'symbol' | 'list' | undefined,
  ): boolean {
    const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
    const entry = this._symbolGraphCache;
    if (
      entry?.filePath !== resolvedFilePath ||
      entry.rootNodeId !== rootNodeId ||
      Date.now() - entry.timestamp >= CACHE_TTL_MS
    ) {
      return false;
    }

    log.info(
      `[GraphProvider] Cache HIT for ${resolvedFilePath} (age=${Math.round((Date.now() - entry.timestamp) / 1000)}s) — reusing cached analysis`,
    );

    // Guard against a concurrent explicit navigation that arrived while we
    // were resolving the file path above.
    if (drillDownSeq !== this._drillDownSeq || !this._view) {
      return true; // cache hit; caller should still return early
    }

    this._stateManager.selectedSymbolId = entry.rootNodeId;
    const sg = entry.result;
    this._recordSymbolView(entry.rootNodeId, sg);
    this._view.webview.postMessage({
      command: 'symbolGraph',
      filePath: entry.rootNodeId,
      isRefresh,
      targetViewMode,
      graph: { filePath: entry.rootNodeId, nodes: [], edges: [], hasCycle: false },
      breadcrumb: {
        segments: [entry.rootNodeId.split('/').pop() ?? entry.rootNodeId],
        filePath: entry.rootNodeId,
      },
      data: {
        nodes: sg.nodes,
        edges: sg.edges,
        symbolData: sg.symbolData,
        incomingDependencies: sg.incomingDependencies,
        referencingFiles: sg.referencingFiles,
        incomingScan: sg.incomingScan,
        parentCounts: sg.parentCounts,
      },
    } satisfies ExtensionToWebviewMessage);
    return true;
  }

  /**
   * Refresh the current graph view (used when the file is saved in symbol view)
   */
  public async refreshCurrentGraphView(): Promise<void> {
    const stateManager = this._stateManager;
    const currentFilePath = stateManager.currentFilePath;
    const currentMode = stateManager.viewMode;

    // Check if view is available - if not, skip refresh
    if (!this._view) {
      log.debug('View not available, skipping refresh');
      return;
    }

    if (!currentFilePath || currentMode !== 'symbol') {
      return; // Only refresh in symbol mode
    }

    // Guard against livelock: if an analysis is already running, skip this
    // cursor-triggered refresh. The analysis will update the view when done.
    if (this._drillDownSeq !== this._drillDownCompleteSeq) {
      log.debug(
        `refreshCurrentGraphView: skipping, analysis in progress (seq=${this._drillDownSeq}, complete=${this._drillDownCompleteSeq})`,
      );
      return;
    }

    log.info(`Refreshing current graph view: mode=${currentMode}, file=${currentFilePath}`);

    // Get current symbol if any
    const currentSymbol = stateManager.currentSymbol;
    const filePath = currentSymbol || currentFilePath;

    // Call handleDrillDown with isRefresh=true to re-run LSP analysis
    log.info(`Calling handleDrillDown for refresh in ${currentMode} mode`);
    await this.handleDrillDown(filePath, true, currentMode);
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ) {
    this._view = webviewView;
    for (const resolve of this._viewWaiters.splice(0)) resolve();

    // Share the sidebar webview with CallGraphViewService so it can postMessage
    this._callGraphViewService?.setSidebarWebview(webviewView);

    webviewView.webview.options = this.webviewManager.getWebviewOptions();
    webviewView.webview.html = this.webviewManager.getHtmlForWebview(webviewView.webview);

    const messageListener = webviewView.webview.onDidReceiveMessage(
      async (message: WebviewToExtensionMessage) => {
        if (this._isDisposing) return;
        const operation = this._messageDispatcher.handle(message);
        this._activeMessages.add(operation);
        try { await operation; }
        finally { this._activeMessages.delete(operation); }
      },
    );

    // Dispose only resources owned by this webview instance. Provider services
    // remain alive so VS Code can recreate the view without reactivating extension.
    webviewView.onDidDispose(() => {
      messageListener.dispose();
      if (this._view === webviewView) {
        this._view = undefined;
        this.ackFileGraphControls(undefined);
      }
      this._callGraphViewService?.setSidebarWebview(null);
    });

    // Schedule deferred indexing now that view is ready
    this.indexingManager?.scheduleDeferredIndexing();

    // Pre-index call graph in background, alongside the reverse-index lifecycle.
    // Both indexers are independent (different parsers, no shared resources).
    const config = vscode.workspace.getConfiguration("graph-it-live");
    if (config.get<boolean>("preIndexCallGraph", true)) {
      const workspaceRoot = this._workspaceRoot;
      if (workspaceRoot && this._callGraphViewService) {
        this._callGraphViewService
          .indexWorkspaceIfNeeded(workspaceRoot)
          .catch(() => { /* best-effort */ });
      }
    }

    // Initial update if we have an active editor
    this.updateGraph();
  }


  /**
   * Force a full re-index immediately (useful for debugging / command palette)
   * Public wrapper so other components (or commands) can trigger indexing.
   */
  public async forceReindex(): Promise<void> {
    if (!this.requireWorkspace("re-index")) return;
    await this.indexingManager?.forceReindex();
  }

  /**
   * Refresh the current graph view (preserves view mode)
   */
  public async refreshGraph(): Promise<void> {
    if (!this.requireView("refresh the graph")) return;

    try {
      const currentMode = this._stateManager.viewMode;
      const currentFilePath = this._stateManager.currentFilePath;

      log.info(`Refreshing current graph view: mode=${currentMode}, file=${currentFilePath}`);
      log.info(`currentSymbol=${this._stateManager.currentSymbol}`);

      if (currentMode === "architecture") {
        await this.architectureViewService?.build();
      } else if (currentMode === "callgraph") {
        // In call graph view — force a full reindex + re-render
        if (this._callGraphViewService) {
          log.info("Triggering call graph force reindex via refresh");
          await this._callGraphViewService.forceReindex();
        }
      } else if (currentMode === "symbol" || currentMode === "list") {
        // In symbol/list view - refresh symbol analysis
        if (currentFilePath) {
          log.info(`Calling handleDrillDown for refresh in ${currentMode} mode`);
          await this.handleDrillDown(currentFilePath, true, currentMode);
          log.info("handleDrillDown completed successfully");
        } else {
          void vscode.window.showInformationMessage(
            `Graph-It-Live: open a source file to refresh the ${currentMode} view.`,
          );
        }
      } else {
      // In file view - behave like "re-open current file":
      // reset state in the webview and cancel any ongoing expansions.
        log.info("Refreshing file view");
        this._graphState.abortAndClearExpansionControllers();
        await this.updateGraph(false, "manual");
      }
    } catch (error) {
      log.error("Error during refresh:", error);
      throw error;
    }
  }





  /**
   * Cycle through view modes: file → list → symbol → file
   * Kept for backward compatibility
   * @returns The new view mode
   */
  public async toggleViewMode(): Promise<{
    mode: "file" | "list" | "symbol";
    message: string;
  }> {
    const currentMode = this._stateManager.viewMode;

    // Cycle: file → list → symbol → file
    if (currentMode === "file") {
      await this.setViewModeList();
      return { mode: "list", message: "Switched to List View" };
    } else if (currentMode === "list") {
      await this.setViewModeSymbol();
      return { mode: "symbol", message: "Switched to Symbol View" };
    } else {
      // currentMode === "symbol"
      await this.setViewModeFile();
      return { mode: "file", message: "Switched to File View" };
    }
  }

  /** Invalidate in-flight drill-downs so none can overwrite an explicit mode switch. */
  private _cancelPendingDrillDowns(): void {
    this._drillDownCompleteSeq = ++this._drillDownSeq;
  }

  /**
   * Switch directly to file view mode
   */
  public async setViewModeFile(): Promise<void> {
    const view = this.requireView("show the file view");
    if (!view) return;

    log.info("Switching to file view mode");
    this._cancelPendingDrillDowns();
    await this._stateManager.setViewMode("file");
    await this._updateViewModeContext();

    // Explicitly tell the webview to switch view mode. This is required when
    // transitioning from callgraph mode, because _sendGraphUpdate's updateGraph
    // message deliberately does NOT override viewMode when it is "callgraph".
    await view.webview.postMessage({ command: "switchViewMode", mode: "file" });

    // Switch to current file in file mode
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme === "file") {
      await this._sendGraphUpdate(editor.document.fileName, false);
    } else {
      const filePath = this._stateManager.getLastActiveFilePath();
      if (filePath) {
        await this._sendGraphUpdate(filePath, false);
      } else {
        await this.updateGraph();
      }
    }
  }

  /**
   * Switch directly to list view mode
   */
  public async setViewModeList(): Promise<void> {
    const view = this.requireView("show the list view");
    if (!view) return;

    log.info("Switching to list view mode");
    this._cancelPendingDrillDowns();
    await this._stateManager.setViewMode("list");
    await this._updateViewModeContext();

    // Switch to current file in list mode
    const editor = vscode.window.activeTextEditor;
    const filePath =
      editor?.document.uri.scheme === "file"
        ? editor.document.fileName
        : this._stateManager.getLastActiveFilePath();

    if (filePath) {
      await this.handleDrillDown(filePath, false, "list");
    } else {
      vscode.window.showWarningMessage("Graph-It-Live: open a source file to show its list view.");
    }
  }

  /**
   * Switch directly to symbol view mode
   */
  public async setViewModeSymbol(): Promise<void> {
    const view = this.requireView("show the symbol view");
    if (!view) return;

    log.info("Switching to symbol view mode");
    this._cancelPendingDrillDowns();
    await this._stateManager.setViewMode("symbol");
    await this._updateViewModeContext();

    // Switch to current file in symbol mode
    const editor = vscode.window.activeTextEditor;
    const filePath =
      editor?.document.uri.scheme === "file"
        ? editor.document.fileName
        : this._stateManager.getLastActiveFilePath();

    if (filePath) {
      await this.handleDrillDown(filePath, false, "symbol");
    } else {
      vscode.window.showWarningMessage("Graph-It-Live: open a source file to show its symbol view.");
    }
  }

  /**
   * Switch to call graph view mode (updates context key so toolbar buttons hide)
   */
  public async setViewModeCallgraph(): Promise<void> {
    log.info("Switching to call graph view mode");
    this._cancelPendingDrillDowns();
    await this._stateManager.setViewMode("callgraph");
    await this._updateViewModeContext();
  }

  /**
   * Switch to the workspace architecture view: the webview mounts it and asks
   * for the cached summary or a build.
   */
  public async setViewModeArchitecture(options: { allowNoWorkspace?: boolean } = {}): Promise<void> {
    const view = options.allowNoWorkspace ? await this.revealView("show the Flow diagram") : this.requireView("show the architecture view");
    if (!view) return;

    log.info("Switching to architecture view mode");
    this._cancelPendingDrillDowns();
    await this._stateManager.setViewMode("architecture");
    await this._updateViewModeContext();
    await view.webview.postMessage({ command: "switchViewMode", mode: "architecture" });
  }

  public async showReviewCallGraph(relativePath: string, symbolName: string | undefined, depth: number): Promise<void> {
    if (!this._callGraphViewService) throw new Error("Call graph service is unavailable");
    await this.setViewModeCallgraph();
    await this._callGraphViewService.showReviewTarget(relativePath, symbolName, depth);
  }

  /**
   * Show reverse dependencies (which files import/reference the current file)
   */
  public async showReverseDependencies(): Promise<void> {
    const view = this.requireView("show reverse dependencies");
    if (!view || !this.nodeInteractionService) return;

    const editor = vscode.window.activeTextEditor;
    const filePath =
      editor?.document.uri.scheme === "file"
        ? editor.document.fileName
        : this._stateManager.getLastActiveFilePath();

    if (!filePath) {
      vscode.window.showWarningMessage(
        "Graph-It-Live: open a source file to show the files that import it.",
      );
      return;
    }
    const label = vscode.workspace.asRelativePath(filePath);
    if (!VIEWABLE_SOURCE_FILE_REGEX.test(filePath)) {
      const supported = VIEWABLE_SOURCE_EXTENSIONS.map((ext) => "." + ext).join(", ");
      vscode.window.showWarningMessage(
        `Graph-It-Live: ${label} is not a supported source file; reverse dependencies need one (${supported}).`,
      );
      return;
    }

    log.info(`Showing reverse dependencies for: ${filePath}`);
    const result = await this.nodeInteractionService.getReferencingFiles(filePath);
    this.warnReferenceNotes(result);
    const { notes: _notes, projectLinkCount, ...message } = result;
    await view.webview.postMessage(message);

    // Set context to indicate reverse dependencies are visible
    this._graphState.setReverseDependenciesVisible(true);
    await vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.reverseDependenciesVisible",
      true,
    );

    // Project links are not imports: the owning project of a `.cs` or the solution of a project is counted apart.
    const count = result.data.nodes.length - (projectLinkCount ?? 0);
    const importers = count === 1 ? "1 file imports" : `${count} files import`;
    const linkWord = projectLinkCount === 1 ? "link" : "links";
    const owners = projectLinkCount ? ` (${projectLinkCount} solution, project or import ${linkWord} drawn)` : "";
    vscode.window.showInformationMessage(`Graph-It-Live: ${count === 0 ? "no file imports" : importers} ${label}${owners}.`);
  }

  /**
   * Hide reverse dependencies overlay
   */
  public async hideReverseDependencies(): Promise<void> {
    const view = this.requireView("hide reverse dependencies");
    if (!view) return;

    log.info("Hiding reverse dependencies");

    // Post message to webview to clear reverse dependencies
    await view.webview.postMessage({
      command: "clearReverseDependencies",
    });

    // Clear context to indicate reverse dependencies are hidden
    this._graphState.setReverseDependenciesVisible(false);
    await vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.reverseDependenciesVisible",
      false,
    );
  }

  /**
   * Toggle expand/collapse all nodes in the current graph view
   * @returns The new state (true if expanded, false if collapsed)
   */
  public async expandAllNodes(): Promise<{
    expanded: boolean;
    message: string;
  }> {
    const view = this.requireView("expand the graph");
    if (!view) {
      return { expanded: false, message: "Dependency Graph view unavailable" };
    }

    // Get current state and toggle it
    const currentExpandAll = this._graphState.getExpandAll();
    const newExpandAll = !currentExpandAll;

    // Update state
    await this._graphState.setExpandAll(newExpandAll);

    // Send message to webview to toggle expand/collapse
    const message: ExtensionToWebviewMessage = {
      command: "setExpandAll",
      expandAll: newExpandAll,
    };

    log.info("Sending setExpandAll message to webview:", newExpandAll);
    view.webview.postMessage(message);
    log.debug("Toggled expandAll from", currentExpandAll, "to", newExpandAll);
    // Notify webview to show progress overlay when expanding a large graph
    if (newExpandAll) {
      view.webview.postMessage({
        command: "expansionProgress",
        nodeId: "expandAll",
        status: "started",
      });
    }

    return {
      expanded: newExpandAll,
      message: newExpandAll ? "All nodes expanded" : "All nodes collapsed",
    };
  }

  /**
   * Get current unused dependency filter state
   */
  public getUnusedFilterActive(): boolean {
    return this._graphState.getUnusedFilterActive();
  }

  /**
   * Get current view mode
   * @returns Current view mode ('file', 'list', or 'symbol')
   */
  public getViewMode(): ViewMode {
    return this._stateManager.viewMode;
  }

  /**
   * Get reverse dependencies visibility state
   * @returns True if reverse dependencies are visible
   */
  /** Whether VS Code has resolved the sidebar webview: view-mode commands do nothing before. */
  public isGraphViewResolved(): boolean {
    return this._view !== undefined;
  }

  public getReverseDependenciesVisible(): boolean {
    return this._graphState.getReverseDependenciesVisible();
  }

  public getFileGraphNodeMetadata(): GraphData["nodeMetadata"] {
    return this._lastFileGraphMetadata;
  }

  public getSymbolViewE2EState(): SymbolViewE2EState | undefined {
    return this._lastSymbolView;
  }

  public getFileGraphRoot(): string | undefined {
    return this._lastFileGraphRoot;
  }

  public getEmptyState(): EmptyStateMessage | undefined {
    return this._lastEmptyState;
  }

  private async postEmptyState(message: EmptyStateMessage): Promise<void> {
    this._lastEmptyState = message;
    await this._view?.webview.postMessage(message);
  }

  /** The type-only edges of the last file graph, and whether the webview is told to hide them (#745). */
  public getFileGraphTypeOnly(): { hide: boolean; edges: string[] } {
    return { hide: this._configSnapshot.ignoreTypeImports, edges: this._lastFileGraphTypeOnlyEdges };
  }

  /** Edges (with their relation type) and project-link problems of the last file graph (E2E context, #958). */
  public getFileGraphEdges(): {
    edges: { source: string; target: string; relationType?: string }[];
    problems: string[];
    referencing?: { target: string; files: string[]; notes: string[] };
    unexpanded: string[];
    expansion?: ExpansionState;
    expansions: Record<string, ExpansionState>;
    root?: string;
  } {
    return { edges: this._lastFileGraphEdges, problems: this._lastFileGraphProblems, referencing: this._lastReferencing, unexpanded: this._lastFileGraphUnexpanded, expansion: this._lastExpansion, expansions: Object.fromEntries(this._expansions), root: this._lastFileGraphRoot && normalizePath(this._lastFileGraphRoot) };
  }

  /** E2E driver (#958): asks the webview to click the expand button of a file graph node; resolves with whether it had one. */
  public async clickFileGraphExpand(nodeId: string): Promise<boolean> {
    return (await this.driveFileGraphControls({ expand: normalizePath(nodeId) }))?.clicked === true;
  }

  /** E2E driver (#960): toggles a folder group; resolves with the webview's read-out taken after the layout settled (undefined without a view). */
  public toggleFileGraphGroup(groupId: string): Promise<FileGraphControlsResultMessage | undefined> {
    return this.driveFileGraphControls({ toggleGroup: groupId });
  }

  private driveFileGraphControls(request: { expand?: string; toggleGroup?: string }): Promise<FileGraphControlsResultMessage | undefined> {
    if (!this._view) return Promise.resolve(undefined);
    this.ackFileGraphControls(undefined);
    const message: FileGraphControlsMessage = { command: "fileGraphControls", ...request };
    return new Promise((resolve) => {
      // No timer: the click can still land later, so "not clicked" is only said when the view is gone (onDidDispose) or a newer request supersedes this one.
      this._controlsAck = {
        expand: request.expand,
        toggleGroup: request.toggleGroup,
        resolve: (result) => {
          this._controlsAck = undefined;
          resolve(result);
        },
      };
      this._view?.webview.postMessage(message);
    });
  }

  /** `undefined` = internal (view disposed, superseded click); an ack for another target than the pending one is dropped. */
  private ackFileGraphControls(result: FileGraphControlsResultMessage | undefined): void {
    const pending = this._controlsAck;
    if (result && (result.expand !== pending?.expand || result.toggleGroup !== pending?.toggleGroup)) return;
    pending?.resolve(result);
  }

  /** Whether intra-project cycles are drawn, and the cycle edges of the last file graph by scope (#899, E2E context). */
  public getFileGraphCycles(): { show: boolean; intraEdges: string[]; defectEdges: string[] } {
    return { show: this._configSnapshot.showIntraProjectCycles, ...this._lastFileGraphCycles };
  }

  /** Cycle edges split by scope; empty when no node carries owners (no .NET project). */
  private scopeCycleEdges(data: GraphData): { intraEdges: string[]; defectEdges: string[] } {
    const owners: Record<string, readonly string[]> = {};
    for (const [file, meta] of Object.entries(data.nodeMetadata ?? {})) {
      if (meta.projectOwners !== undefined) owners[file] = meta.projectOwners;
    }
    if (Object.keys(owners).length === 0) return { intraEdges: [], defectEdges: [] };
    const { intra, defect } = cycleEdgesByScope(data.edges, owners);
    return { intraEdges: [...intra], defectEdges: [...defect] };
  }

  /**
   * The Architecture mode's commands: the Flow tab's go to the flow service, the breadcrumb to the tab it
   * names, everything else to the architecture service (absent without a folder: only Flow answers).
   */
  private async routeArchitectureMessage(msg: ArchitectureWebviewCommand): Promise<void> {
    switch (msg.command) {
      case "flowOpenLocation":
      case "flowExportDiagram":
      case "flowRefresh":
      case "flowShowCallGraph":
      case "flowDrawCandidate":
      case "flowDrawAtCursor":
      case "diagramFollow":
      case "diagramShown":
        return this._flowDiagramService?.handleWebviewMessage(msg);
      case "diagramRescope":
        return this.rescopeDiagram(msg);
      case "architectureMounted":
        this._flowDiagramService?.onMounted();
        break;
    }
    await this.architectureViewService?.handleWebviewMessage(msg);
  }

  /** A breadcrumb click re-scopes its tab and turns Follow cursor off. */
  private async rescopeDiagram(msg: DiagramRescopeCommand): Promise<void> {
    if (msg.tab === "flow") return this._flowDiagramService?.handleWebviewMessage(msg);
    this._flowDiagramService?.setFollow(false);
    const architecture = this.architectureViewService;
    if (msg.tab === "units") await architecture?.showUnits();
    else if (msg.tab === "matrix") await architecture?.showMatrix();
    else await architecture?.showDirectory(String(msg.crumb?.key ?? "").slice(0, 1024));
  }

  /** E2E observability pass-through to FlowDiagramService (getContext `graph-it-live.flowDiagram`). */
  public getFlowE2EState(): ReturnType<FlowDiagramService["getE2EState"]> | undefined {
    return this._flowDiagramService?.getE2EState();
  }

  /** E2E observability pass-through to ArchitectureViewService */
  public getArchitectureE2EState(): ReturnType<ArchitectureViewService["getE2EState"]> | undefined {
    return this.architectureViewService?.getE2EState();
  }

  /** E2E driver pass-through to ArchitectureViewService */
  public setArchitectureControls(
    controls: (Parameters<ArchitectureViewService["setControls"]>[0] & Parameters<FlowDiagramService["setControls"]>[0]) | undefined,
  ): void {
    this.architectureViewService?.setControls(controls);
    this._flowDiagramService?.setControls(controls);
  }

  /** E2E observability pass-throughs to CallGraphViewService */
  public getCallGraphRenderCount(): number {
    return this._callGraphViewService?.getCallGraphRenderCount() ?? 0;
  }
  public getCallGraphNodeCount(): number {
    return this._callGraphViewService?.getCallGraphNodeCount() ?? 0;
  }
  public getCallGraphEdgeCount(): number {
    return this._callGraphViewService?.getCallGraphEdgeCount() ?? 0;
  }
  public getCallGraphCycleCount(): number {
    return this._callGraphViewService?.getCallGraphCycleCount() ?? 0;
  }
  public getCallGraphE2EGraph(): ReturnType<CallGraphViewService["getCallGraphE2EGraph"]> {
    return this._callGraphViewService?.getCallGraphE2EGraph() ?? null;
  }

  /** E2E driver pass-through to CallGraphViewService */
  public async clickCallGraphNode(nodeId: string): Promise<boolean> {
    return (await this._callGraphViewService?.clickCallGraphNodeForE2E(nodeId)) ?? false;
  }

  /**
   * Toggle unused dependency filter
   */
  public async toggleUnusedFilter(): Promise<void> {
    const currentState = this._stateManager.getUnusedFilterActive();
    const newState = !currentState;

    log.info(`Toggling unused filter: ${currentState} -> ${newState}`);

    await this._stateManager.setUnusedFilterActive(newState);
    await vscode.commands.executeCommand(
      "setContext",
      "graph-it-live.unusedFilterActive",
      newState,
    );

    log.info("Context key graph-it-live.unusedFilterActive set to", newState);

    // When activating the filter, rebuild the graph to ensure unusedEdges data is available
    // When deactivating, just update the filter state (no rebuild needed)
    if (newState) {
      // Activating filter - rebuild graph with usage analysis
      log.debug("Filter activated - rebuilding graph with usage analysis");
      await this.updateGraph(true, "usage-analysis");
    } else {
      // Deactivating filter - just update filter state in webview
      log.debug("Filter deactivated - updating filter state only");
      if (this._view) {
        this._view.webview.postMessage({
          command: "updateFilter",
          filterUnused: false,
          unusedDependencyMode: "none",
        });
      }
    }
  }

  /**
   * Return current indexer status snapshot (or null if spider not initialized)
   */
  public getIndexStatus(): IndexerStatusSnapshot | null {
    if (!this.spider) return null;
    try {
      return this.spider.getIndexStatus();
    } catch {
      return null;
    }
  }

  /**
   * Update the file graph for the current active document
   * @param isRefresh If true, this is a refresh not navigation - preserve view mode
   */
  public updateGraph(
    isRefresh: boolean = false,
    refreshReason: GraphRefreshReason = "unknown",
  ): Promise<void> {
    if (this._isDisposing) return Promise.resolve();
    const operation = this.performUpdateGraph(isRefresh, refreshReason);
    this._activeGraphUpdates.add(operation);
    void operation.finally(() => this._activeGraphUpdates.delete(operation)).catch(() => {});
    return operation;
  }

  private async performUpdateGraph(
    isRefresh: boolean,
    refreshReason: GraphRefreshReason,
  ): Promise<void> {
    if (!this._view) return;
    // The architecture view is workspace-wide (its Flow tab draws a loose file without a folder): active-file
    // updates only make sure the webview (e.g. after a reload, or its first load) shows that mode.
    if (this._stateManager.viewMode === "architecture") {
      await this._view.webview.postMessage({ command: "switchViewMode", mode: "architecture" });
      return;
    }
    if (!this.spider || !this.graphViewService) {
      await this.postNoWorkspaceState();
      return;
    }

    // Do NOT clear currentSymbol here. View-mode transitions (setViewModeFile/setViewModeList/setViewModeSymbol)
    // are responsible for resetting symbol state. Clearing it on a plain update would
    // silently push the context key back to "file", breaking symbol-mode workflows.

    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme !== "file") {
      const lastFilePath = this._stateManager.getLastActiveFilePath();
      if (lastFilePath && VIEWABLE_SOURCE_FILE_REGEX.test(lastFilePath)) {
        log.debug(
          "No active file editor, using last active file",
          lastFilePath,
        );
        await this._sendGraphUpdate(lastFilePath, isRefresh, refreshReason);
        return;
      }
      log.debug("No active file editor");
      // Send empty state message to webview
      await this.postEmptyState({
        command: "emptyState",
        reason: "no-file-open",
        message: "Open a source file to visualize its dependencies",
      });
      return;
    }

    const filePath = editor.document.fileName;
    log.debug(isRefresh ? "Refreshing" : "Updating", "graph for", filePath);

    // Only analyze supported files
    if (!VIEWABLE_SOURCE_FILE_REGEX.test(filePath)) {
      // Banner only: the last graph stays visible while a non-source file is active.
      await this.postEmptyState({
        command: "emptyState",
        reason: "no-file-open",
        message: `${path.basename(filePath)} is not a supported source file`,
      });
      return;
    }

    await this._stateManager.setLastActiveFilePath(filePath);
    await this._sendGraphUpdate(filePath, isRefresh, refreshReason);
  }

  /** Active editor, refresh and indexing paths reach here with no symbol: a project file in List or Symbol View is refused, not drawn as a file graph (#960). */
  private async refusedProjectFileView(filePath: string, isRefresh: boolean): Promise<boolean> {
    const mode = this._stateManager.viewMode;
    if ((mode !== "list" && mode !== "symbol") || !isProjectFamilyFile(filePath)) return false;
    await this.handleDrillDown(filePath, isRefresh, mode);
    return true;
  }

  /** A refresh inside a burst of events leaves the review to the end of the burst: one for all of them (#1037). */
  private async reviewBeforeRefresh(refreshReason: string): Promise<void> {
    if (refreshReason === "fileChange" && this.fileChangeScheduler?.getPendingCount()) return;
    await this.eventHub?.reviewMovedFiles();
  }

  private async _sendGraphUpdate(
    filePath: string,
    isRefresh: boolean,
    refreshReason:
      | "manual"
      | "indexing"
      | "fileSaved"
      | "fileChange"
      | "navigation"
      | "usage-analysis"
      | "unknown" = "unknown",
  ): Promise<void> {
    if (!this.graphViewService || !this._view) {
      return;
    }
    const seq = ++this._graphUpdateSeq;

    if (await this.refusedProjectFileView(filePath, isRefresh)) return;

    // A newer build may start meanwhile: this one then stops at the check after its crawl.
    await this.reviewBeforeRefresh(refreshReason);

    try {
      // Step 1: Send immediate graph (fast, no usage check)
      const filterActive = this._stateManager.getUnusedFilterActive();
      // Effective mode is 'none' if filter is inactive, otherwise the configured mode ('hide' or 'dim')
      // Note: If configured mode is 'none' (which we removed from UI but config might lag), treat as 'none'.
      // Actually package.json update removed 'none' from enum but users might have stale config.
      const configuredMode = this._configSnapshot.unusedDependencyMode;
      const effectiveMode = filterActive ? configuredMode : "none";

      const checkUsage = effectiveMode !== "none";

      // Get the referencing files for filtering (if a symbol is selected)
      const selectedSymbol = this._stateManager.selectedSymbolId;
      const referencingFiles = selectedSymbol
        ? this._stateManager.getSymbolReferencingFiles(selectedSymbol)
        : undefined;

      // Always build without check first to show something quickly
      const initialGraphData = await this.graphViewService.buildGraphData(
        filePath,
        false,
        undefined,
        referencingFiles,
      );
      // A newer build started while this one crawled: it owns the view and the state.
      if (seq !== this._graphUpdateSeq) return;

      const expandAll = this._stateManager.getExpandAll();

      // If checking usage is enabled, we'll send a second update.
      // If NOT checking usage, this is the only update.
      // If checking usage, we still send this one first so the user sees the graph immediately.

      const initialMessage: ExtensionToWebviewMessage = {
        command: "updateGraph",
        filePath,
        data: initialGraphData,
        expandAll,
        isRefresh,
        refreshReason,
        unusedDependencyMode: effectiveMode,
        filterUnused: filterActive,
        showCommunities: this._configSnapshot.showCommunities,
        hideTypeOnly: this._configSnapshot.ignoreTypeImports,
          showIntraProjectCycles: this._configSnapshot.showIntraProjectCycles,
        communityMode: this._configSnapshot.communityMode,
      };
      this._view.webview.postMessage(initialMessage);
      this._lastFileGraphMetadata = initialGraphData.nodeMetadata;
      // The webview merges a same-file indexing refresh into the drawn graph (applyUpdateGraph): its expansion stays.
      const mergedRefresh = isRefresh && refreshReason === "indexing" && normalizePath(this._lastFileGraphRoot ?? "") === normalizePath(filePath);
      this._lastFileGraphRoot = filePath;
      this._lastEmptyState = undefined;
      this._lastFileGraphTypeOnlyEdges = initialGraphData.edges.filter((edge) => edge.typeOnly).map((edge) => `${edge.source}->${edge.target}`);
      this._lastFileGraphCycles = this.scopeCycleEdges(initialGraphData);
      this._lastFileGraphEdges = initialGraphData.edges.map(({ source, target, relationType }) => ({ source, target, ...(relationType ? { relationType } : {}) }));
      this._lastFileGraphProblems = [...(this.graphViewService?.lastProjectProblems ?? [])];
      this._lastFileGraphUnexpanded = [...(initialGraphData.unexpandedNodes ?? [])];
      if (!mergedRefresh) {
        this._lastExpansion = undefined;
        this._expansions.clear();
      }

      // Step 2: If usage check is required, perform it and send update
      if (checkUsage) {
        log.debug("Performing background usage analysis for", filePath);
        // Reuse the nodes/edges from initial data to avoid re-crawling (optimized)
        const enrichedGraphData = await this.graphViewService.buildGraphData(
          filePath,
          true,
          initialGraphData,
          referencingFiles,
        );
        if (seq !== this._graphUpdateSeq) return;

        // Only send update if unused edges were found (or if we need to confirm they are empty?)
        // Actually, we should confirm if they are computed.
        // Using the specific 'done' state or just replacing the data.

        // Verify if we actually found different data or if we just added unusedEdges (which might be empty).
        // Ensure we don't trigger unnecessary re-renders if nothing changed.
        // But unusedEdges property presence is the change.

        const enrichedMessage: ExtensionToWebviewMessage = {
          command: "updateGraph",
          filePath,
          data: enrichedGraphData,
          expandAll, // Keep same expansion state
          isRefresh: true, // Treat as refresh to avoid internal navigation reset?
          // Actually, if we send isRefresh=true, it merges.
          refreshReason: "usage-analysis",
          unusedDependencyMode: effectiveMode,
          filterUnused: filterActive,
          showCommunities: this._configSnapshot.showCommunities,
          hideTypeOnly: this._configSnapshot.ignoreTypeImports,
          showIntraProjectCycles: this._configSnapshot.showIntraProjectCycles,
          communityMode: this._configSnapshot.communityMode,
        };

        this._view.webview.postMessage(enrichedMessage);
      }
    } catch (error) {
      if (seq !== this._graphUpdateSeq) return;
      log.error("Failed to analyze file:", error);
      const reason = this.relativize(error instanceof Error ? error.message : String(error));
      const label = vscode.workspace.asRelativePath(filePath);
      await this.postEmptyState({
        command: "emptyState",
        reason: "analysis-error",
        message: `Could not analyze ${label}: ${reason}`,
      });
      void vscode.window.showErrorMessage(`Graph-It-Live: could not analyze ${label}: ${reason}`);
    }
  }
}
