import * as path from "node:path";
import * as vscode from "vscode";
import { getDotnetGraph } from "../../analyzer/architecture/dotnetProjects";
import { Spider } from "../../analyzer/Spider";
import { SpiderBuilder } from "../../analyzer/SpiderBuilder";
import type { ArchitectureWebviewCommand } from "../../shared/architecture-types";
import type { CallGraphWebviewCommand } from "../../shared/callgraph-types";
import type { CommunityMode } from "../../shared/graph-types";
import type { FileGraphControlsResultMessage } from "../../shared/messages";
import type { VsCodeLogger } from "../extensionLogger";
import { WebviewManager } from "../WebviewManager";
import { resolvePreferredWorkspaceFolder } from "../workspaceFolder";
import { ArchitectureViewService } from "./ArchitectureViewService";
import { diagramThemeFor } from "./FlowDiagramService";
import { BackgroundIndexingManager } from "./BackgroundIndexingManager";
import { EditorNavigationService } from "./EditorNavigationService";
import type { GraphRefreshReason } from "./ExtensionEventHub";
import { ExtensionEventHub } from "./ExtensionEventHub";
import type { EventType } from "./FileChangeScheduler";
import { FileChangeScheduler } from "./FileChangeScheduler";
import { GraphState } from "./GraphState";
import { GraphViewService } from "./GraphViewService";
import { createProjectProblemsNotifier } from "./projectProblemsNotifier";
import { MessageDispatcher } from "./MessageDispatcher";
import { NodeInteractionService } from "./NodeInteractionService";
import {
  ProviderConfigSnapshot,
  ProviderStateManager,
  ViewMode,
} from "./ProviderStateManager";
import { ServiceContainer, ServiceToken } from "./ServiceContainer";
import { SourceFileWatcher } from "./SourceFileWatcher";
import { SymbolViewService } from "./SymbolViewService";
import { UnusedAnalysisCache } from "./UnusedAnalysisCache";

// Read on every graph build, so changing the setting applies on the refresh it triggers.
function readCommunityMode(): CommunityMode {
  const mode = vscode.workspace.getConfiguration("graph-it-live").get<string>("communityMode", "path");
  return mode === "louvain" ? "louvain" : "path";
}

export type ProjectProblemsNotifier = ReturnType<typeof createProjectProblemsNotifier>;

export const graphProviderServiceTokens = {
  spider: Symbol("Spider") as ServiceToken<Spider>,
  webviewManager: Symbol("WebviewManager") as ServiceToken<WebviewManager>,
  stateManager: Symbol("ProviderStateManager") as ServiceToken<ProviderStateManager>,
  graphState: Symbol("GraphState") as ServiceToken<GraphState>,
  unusedAnalysisCache: Symbol("UnusedAnalysisCache") as ServiceToken<UnusedAnalysisCache>,
  graphViewService: Symbol("GraphViewService") as ServiceToken<GraphViewService>,
  projectProblemsNotifier: Symbol("ProjectProblemsNotifier") as ServiceToken<ProjectProblemsNotifier>,
  symbolViewService: Symbol("SymbolViewService") as ServiceToken<SymbolViewService>,
  nodeInteractionService: Symbol("NodeInteractionService") as ServiceToken<NodeInteractionService>,
  navigationService: Symbol("EditorNavigationService") as ServiceToken<EditorNavigationService>,
  indexingManager: Symbol("BackgroundIndexingManager") as ServiceToken<BackgroundIndexingManager>,
  fileChangeScheduler: Symbol("FileChangeScheduler") as ServiceToken<FileChangeScheduler>,
  sourceFileWatcher: Symbol("SourceFileWatcher") as ServiceToken<SourceFileWatcher>,
  eventHub: Symbol("ExtensionEventHub") as ServiceToken<ExtensionEventHub>,
  messageDispatcher: Symbol("MessageDispatcher") as ServiceToken<MessageDispatcher>,
  architectureViewService: Symbol("ArchitectureViewService") as ServiceToken<ArchitectureViewService>,
} as const;

export interface MessageDispatcherCallbacks {
  getUnusedFilterActive(): boolean;
  toggleUnusedFilter(): Promise<void>;
  handleOpenFile(filePath: string, line?: number): Promise<void>;
  handleExpandNode(nodeId: string, knownNodes?: string[]): Promise<void>;
  handleCancelExpandNode(nodeId?: string): Promise<void>;
  handleFileGraphControlsResult?: (result: FileGraphControlsResultMessage) => void;
  handleFindReferencingFiles(nodeId: string, knownNodes?: string[]): Promise<void>;
  handleDrillDown(
    filePath: string,
    isRefresh?: boolean,
    targetMode?: "symbol" | "list",
  ): Promise<void>;
  updateGraph(): Promise<void>;
  refreshGraph(): Promise<void>;
  handleSelectSymbol(symbolId: string | undefined): Promise<void>;
  sendGraphUpdate(filePath: string, isRefresh?: boolean): Promise<void>;
  setViewMode(mode: "file" | "list" | "symbol"): Promise<void>;
  getViewMode(): ViewMode;
  getSelectedSymbolId(): string | undefined;
  setSelectedSymbolId(symbolId: string | undefined): void;
  getLastActiveFilePath(): string | undefined;
  parseFilePathAndSymbol(
    symbolId: string,
  ): { actualFilePath: string } | undefined;
  getActiveEditorFilePath(): string | undefined;
  handleCallGraphMessage?: (msg: CallGraphWebviewCommand) => void;
  handleArchitectureMessage?: (msg: ArchitectureWebviewCommand) => Promise<void>;
}

export interface GraphProviderServiceContainerOptions {
  extensionUri: vscode.Uri;
  context: vscode.ExtensionContext;
  defaultIndexingStartDelay: number;
  logger: VsCodeLogger;
  callbacks: MessageDispatcherCallbacks;
  onIndexingComplete: () => Promise<void>;
  viewProvider: () => vscode.WebviewView | undefined;
  updateGraph: (isRefresh?: boolean, refreshReason?: GraphRefreshReason) => Promise<void>;
  handleDrillDown: (
    filePathOrSymbolId: string,
    isRefresh?: boolean,
    targetMode?: "list" | "symbol",
  ) => Promise<void>;
  handleFileChange: (filePath: string, eventType: EventType) => Promise<void>;
  /** A props or targets file changed (#896): marks the Architecture view stale, nothing else. */
  handleBuildFileEvent?: (filePath: string, eventType: EventType) => void;
  onResolverConfigChanged?: () => Promise<void>;
  affectsFileGraph?: (filePath: string) => boolean;
  onFileReviewed?: (filePath: string, eventType: EventType) => void;
}

export interface GraphProviderServiceContainerResult {
  container: ServiceContainer;
  configSnapshot: ProviderConfigSnapshot;
  /** Root every analysis service shares; undefined when no folder is open. */
  workspaceRoot: string | undefined;
}

export function createGraphProviderServiceContainer(
  options: GraphProviderServiceContainerOptions,
): GraphProviderServiceContainerResult {
  const container = new ServiceContainer();

  container.register(
    graphProviderServiceTokens.stateManager,
    () => new ProviderStateManager(options.context, options.defaultIndexingStartDelay),
  );
  container.register(
    graphProviderServiceTokens.graphState,
    () => new GraphState(container.get(graphProviderServiceTokens.stateManager)),
  );
  container.register(
    graphProviderServiceTokens.webviewManager,
    () => new WebviewManager(options.extensionUri),
  );

  const stateManager = container.get(graphProviderServiceTokens.stateManager);
  const configSnapshot = stateManager.loadConfiguration();

  const workspaceFolder = resolvePreferredWorkspaceFolder();
  const workspaceRoot = workspaceFolder?.uri.fsPath;
  const hasWorkspace = Boolean(workspaceRoot);

  if (hasWorkspace && workspaceRoot) {
    container.register(graphProviderServiceTokens.spider, () => {
      return new SpiderBuilder()
        .withRootDir(workspaceRoot)
        .withTsConfigPath(path.join(workspaceRoot, "tsconfig.json"))
        .withExtensionPath(options.context.extensionPath)
        .withExcludeNodeModules(configSnapshot.excludeNodeModules)
        .withMaxDepth(configSnapshot.maxDepth)
        .withReverseIndex(configSnapshot.enableBackgroundIndexing)
        .withIndexingConcurrency(configSnapshot.indexingConcurrency)
        .withCacheConfig({
          maxCacheSize: configSnapshot.maxCacheSize,
          maxSymbolCacheSize: configSnapshot.maxSymbolCacheSize,
        })
        .build();
    });

    container.register(
      graphProviderServiceTokens.unusedAnalysisCache,
      () =>
        new UnusedAnalysisCache(
          options.context,
          configSnapshot.persistUnusedAnalysisCache,
          configSnapshot.maxUnusedAnalysisCacheSize,
        ),
    );

    container.register(graphProviderServiceTokens.projectProblemsNotifier, () =>
      createProjectProblemsNotifier({ channel: options.logger, showWarning: vscode.window.showWarningMessage }),
    );

    container.register(graphProviderServiceTokens.graphViewService, () => {
      const notifier = container.get(graphProviderServiceTokens.projectProblemsNotifier);
      return new GraphViewService(
        container.get(graphProviderServiceTokens.spider),
        options.logger,
        {
          unusedAnalysisConcurrency: configSnapshot.unusedAnalysisConcurrency,
          unusedAnalysisMaxEdges: configSnapshot.unusedAnalysisMaxEdges,
        },
        container.get(graphProviderServiceTokens.unusedAnalysisCache),
        readCommunityMode,
        (message, report) => notifier.notify(message, report),
      );
    });

    container.register(
      graphProviderServiceTokens.symbolViewService,
      () => new SymbolViewService(container.get(graphProviderServiceTokens.spider), options.logger),
    );

    container.register(
      graphProviderServiceTokens.nodeInteractionService,
      () => new NodeInteractionService(container.get(graphProviderServiceTokens.spider), options.logger, readCommunityMode),
    );

    container.register(
      graphProviderServiceTokens.navigationService,
      () => new EditorNavigationService(container.get(graphProviderServiceTokens.spider), options.logger),
    );

    container.register(
      graphProviderServiceTokens.indexingManager,
      () =>
        new BackgroundIndexingManager({
          context: options.context,
          extensionUri: options.extensionUri,
          spider: container.get(graphProviderServiceTokens.spider),
          logger: options.logger,
          onIndexingComplete: options.onIndexingComplete,
          onIndexReady: () => container.get(graphProviderServiceTokens.eventHub).handleBurstEnd(),
          initialConfig: configSnapshot,
        }),
    );

    container.register(
      graphProviderServiceTokens.fileChangeScheduler,
      () =>
        new FileChangeScheduler({
          processHandler: options.handleFileChange,
          onBurstEnd: () => container.get(graphProviderServiceTokens.eventHub).handleBurstEnd(),
          debounceDelay: 300,
        }),
    );

    container.register(
      graphProviderServiceTokens.sourceFileWatcher,
      () =>
        new SourceFileWatcher({
          context: options.context,
          logger: options.logger,
          fileChangeScheduler: container.get(graphProviderServiceTokens.fileChangeScheduler),
          onBuildFileEvent: options.handleBuildFileEvent,
        }),
    );

    container.register(graphProviderServiceTokens.architectureViewService, () => {
      const spider = container.get(graphProviderServiceTokens.spider);
      return new ArchitectureViewService({
        workspaceRoot,
        // Once indexed, the workspace is not parsed a second time (#383).
        analyzeFile: (filePath) => spider.analyzeFromIndex(filePath),
        isResolverConfig: (filePath) => spider.isResolverConfig(filePath),
        unresolvedImportersOf: (filePath) => spider.getUnresolvedImportersOf(filePath),
        readBuildFiles: () => getDotnetGraph(workspaceRoot).readProps,
        readCommunityMode,
        subscribeToIndexStatus: (callback) => spider.subscribeToIndexStatus(callback),
        whenStartupIndexSettled: () => container.get(graphProviderServiceTokens.indexingManager).whenStartupIndexSettled(),
        post: (message) => {
          void options.viewProvider()?.webview.postMessage(message);
        },
        openFile: async (absolutePath) => {
          await vscode.window.showTextDocument(vscode.Uri.file(absolutePath), { preview: true });
        },
        // The file first: setViewModeFile roots the file graph on the active editor, so the
        // graph ends up on this file whether or not it was already the active editor.
        revealInFileGraph: async (absolutePath) => {
          await vscode.window.showTextDocument(vscode.Uri.file(absolutePath), { preview: true });
          await vscode.commands.executeCommand("graph-it-live.setViewModeFile");
        },
        openSettings: () => {
        void vscode.commands.executeCommand("workbench.action.openSettings", "graph-it-live");
      },
      warn: (message) => options.logger.warn(message),
        notify: (message, level) => {
          const show = level === "error" ? vscode.window.showErrorMessage : vscode.window.showInformationMessage;
          void show(message);
        },
        diagramTheme: () => diagramThemeFor(vscode.window.activeColorTheme.kind),
        pickDiagramFile: async (defaultPath) => {
          const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(defaultPath),
            filters: { SVG: ["svg"], HTML: ["html"], PNG: ["png"], "Diagram spec": ["json"] },
            title: "Export Architecture Diagram",
          });
          return uri?.fsPath;
        },
        writeClipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
        pickUnit: async (units) => {
          const picked = await vscode.window.showQuickPick(units.map(({ key, role }) => ({ label: key, description: role })), {
            placeHolder: "Pick the unit whose Folder diagram to show",
          });
          return picked?.label;
        },
      });
    });

    container.register(
      graphProviderServiceTokens.eventHub,
      () =>
        new ExtensionEventHub({
          spider: container.get(graphProviderServiceTokens.spider),
          unusedAnalysisCache: container.get(graphProviderServiceTokens.unusedAnalysisCache),
          stateManager: container.get(graphProviderServiceTokens.stateManager),
          navigationService: container.get(graphProviderServiceTokens.navigationService),
          viewProvider: options.viewProvider,
          updateGraph: options.updateGraph,
          handleDrillDown: options.handleDrillDown,
          logger: options.logger,
          onResolverConfigChanged: options.onResolverConfigChanged,
          affectsFileGraph: options.affectsFileGraph,
          onFileReviewed: options.onFileReviewed,
        }),
    );
  }

  container.register(
    graphProviderServiceTokens.messageDispatcher,
    () =>
      new MessageDispatcher({
        graphState: container.get(graphProviderServiceTokens.graphState),
        getUnusedFilterActive: options.callbacks.getUnusedFilterActive,
        toggleUnusedFilter: options.callbacks.toggleUnusedFilter,
        handleOpenFile: options.callbacks.handleOpenFile,
        handleExpandNode: options.callbacks.handleExpandNode,
        handleCancelExpandNode: options.callbacks.handleCancelExpandNode,
        handleFileGraphControlsResult: options.callbacks.handleFileGraphControlsResult,
        handleFindReferencingFiles: options.callbacks.handleFindReferencingFiles,
        handleDrillDown: options.callbacks.handleDrillDown,
        updateGraph: options.callbacks.updateGraph,
        refreshGraph: options.callbacks.refreshGraph,
        handleSelectSymbol: options.callbacks.handleSelectSymbol,
        sendGraphUpdate: options.callbacks.sendGraphUpdate,
        setViewMode: options.callbacks.setViewMode,
        getViewMode: options.callbacks.getViewMode,
        getSelectedSymbolId: options.callbacks.getSelectedSymbolId,
        setSelectedSymbolId: options.callbacks.setSelectedSymbolId,
        getLastActiveFilePath: options.callbacks.getLastActiveFilePath,
        parseFilePathAndSymbol: options.callbacks.parseFilePathAndSymbol,
        getActiveEditorFilePath: options.callbacks.getActiveEditorFilePath,
        handleCallGraphMessage: options.callbacks.handleCallGraphMessage,
        handleArchitectureMessage: options.callbacks.handleArchitectureMessage,
        logger: options.logger,
      }),
  );

  return { container, configSnapshot, workspaceRoot };
}
