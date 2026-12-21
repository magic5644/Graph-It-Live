import type { ArchitectureWebviewCommand } from "../../shared/architecture-types";
import type { CallGraphWebviewCommand } from "../../shared/callgraph-types";
import { VIEWABLE_SOURCE_FILE_REGEX } from "../../shared/constants";
import type {
    FileGraphControlsResultMessage,
    SetExpandAllMessage,
    SwitchModeMessage,
    WebviewLogMessage,
    WebviewToExtensionMessage,
} from "../../shared/types";
import { extensionLoggerManager } from "../extensionLogger";
import type { GraphState } from "./GraphState";
import type { ViewMode } from "./ProviderStateManager";
import { WebviewMessageRouter } from "./WebviewMessageRouter";

interface MessageDispatcherDependencies {
  graphState: GraphState;
  getUnusedFilterActive(): boolean;
  toggleUnusedFilter(): Promise<void>;
  handleOpenFile(filePath: string, line?: number): Promise<void>;
  handleExpandNode(nodeId: string, knownNodes?: string[]): Promise<void>;
  handleCancelExpandNode(nodeId?: string): Promise<void>;
  handleFileGraphControlsResult?: (result: FileGraphControlsResultMessage) => void;
  handleFindReferencingFiles(nodeId: string, knownNodes?: string[]): Promise<void>;
  handleDrillDown(filePath: string): Promise<void>;
  updateGraph(): Promise<void>;
  refreshGraph(): Promise<void>;
  handleSelectSymbol(symbolId: string | undefined): Promise<void>;
  sendGraphUpdate(filePath: string, isRefresh?: boolean): Promise<void>;
  setViewMode(mode: "file" | "list" | "symbol"): Promise<void>;
  getViewMode(): ViewMode;
  getSelectedSymbolId(): string | undefined;
  setSelectedSymbolId(symbolId: string | undefined): void;
  getLastActiveFilePath(): string | undefined;
  parseFilePathAndSymbol(symbolId: string): { actualFilePath: string } | undefined;
  getActiveEditorFilePath(): string | undefined;
  handleCallGraphMessage?: (msg: CallGraphWebviewCommand) => void;
  handleArchitectureMessage?: (msg: ArchitectureWebviewCommand) => Promise<void>;
  logger: { debug: (message: string, ...args: unknown[]) => void };
}

export class MessageDispatcher {
  private readonly router: WebviewMessageRouter;
  private readonly deps: MessageDispatcherDependencies;

  constructor(deps: MessageDispatcherDependencies) {
    this.deps = deps;
    this.router = new WebviewMessageRouter({
      logger: deps.logger,
      handlers: {
        openFile: async (m) => {
          if (m.path) await deps.handleOpenFile(m.path, m.line);
        },
        expandNode: async (m) => {
          if (m.nodeId) await deps.handleExpandNode(m.nodeId, m.knownNodes);
        },
        cancelExpandNode: async (m) => {
          await deps.handleCancelExpandNode(m.nodeId);
        },
        fileGraphControlsResult: (m) => {
          deps.handleFileGraphControlsResult?.(m);
          return Promise.resolve();
        },
        setExpandAll: async (m) => {
          await this.handleSetExpandAll(m);
        },
        refreshGraph: async () => {
          await deps.refreshGraph();
        },
        findReferencingFiles: async (m) => {
          if (m.nodeId) await deps.handleFindReferencingFiles(m.nodeId, m.knownNodes);
        },
        drillDown: async (m) => {
          if (m.filePath) await deps.handleDrillDown(m.filePath);
        },
        ready: async () => {
          deps.logger.debug("Webview ready, sending initial graph");
          await deps.updateGraph();
        },
        webviewLog: async (m) => {
          await this.forwardWebviewLog(m);
        },
        switchMode: async (m) => {
          await this.handleSwitchMode(m);
        },
        enableUnusedFilter: async () => {
          if (!deps.getUnusedFilterActive()) {
            await deps.toggleUnusedFilter();
          }
        },
        disableUnusedFilter: async () => {
          if (deps.getUnusedFilterActive()) {
            await deps.toggleUnusedFilter();
          }
        },
        selectSymbol: async (m) => {
          await deps.handleSelectSymbol(m.symbolId);
        },
        navigateToSymbol: async (m) => {
          if (m.filePath && m.line) {
            await deps.handleOpenFile(m.filePath, m.line);
          }
        },
        callGraphOpenFile: async (m) => {
          deps.handleCallGraphMessage?.(m);
        },
        callGraphSymbolFocus: async (m) => {
          deps.handleCallGraphMessage?.(m);
        },
        callGraphReady: async (m) => {
          deps.handleCallGraphMessage?.(m);
        },
        callGraphMounted: async (m) => {
          deps.handleCallGraphMessage?.(m);
        },
        callGraphDepthChanged: async (m) => {
          deps.handleCallGraphMessage?.(m);
        },
        callGraphFilterChanged: async (m) => {
          deps.handleCallGraphMessage?.(m);
        },
        architectureMounted: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureRefresh: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureOpenSettings: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureRendered: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureResized: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureInteracted: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureEnterFolder: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureShowMoreGroups: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureFind: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureExpandGroup: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureEvidence: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureUnitEvidence: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureRuleEvidence: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureMatrix: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureMatrixRendered: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureOpenFile: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureDetailRendered: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureRevealInFileGraph: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureDependents: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureDependentFiles: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureDependentsRendered: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureExportDiagram: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        architectureRasterized: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        flowOpenLocation: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        flowExportDiagram: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        flowRefresh: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        flowShowCallGraph: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        flowDrawCandidate: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        flowDrawAtCursor: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        diagramRescope: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        diagramFollow: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
        diagramShown: async (m) => {
          await deps.handleArchitectureMessage?.(m);
        },
      },
    });
  }

  async handle(message: WebviewToExtensionMessage): Promise<void> {
    await this.router.handle(message);
  }

  private async handleSetExpandAll(message: SetExpandAllMessage): Promise<void> {
    this.deps.logger.debug("Setting expandAll to", message.expandAll);
    await this.deps.graphState.setExpandAll(message.expandAll);
  }

  private async handleSwitchMode(message: SwitchModeMessage): Promise<void> {
    this.deps.logger.debug("Switching to", message.mode, "mode");

    if (message.mode === "file") {
      const previousSymbolId = this.deps.getSelectedSymbolId();
      await this.deps.setViewMode("file");
      this.deps.setSelectedSymbolId(undefined);

      const fallbackLastFile = this.deps.getLastActiveFilePath();
      const candidate = previousSymbolId
        ? this.deps.parseFilePathAndSymbol(previousSymbolId)?.actualFilePath
        : undefined;
      const targetFilePath = candidate || fallbackLastFile;

      if (targetFilePath && VIEWABLE_SOURCE_FILE_REGEX.test(targetFilePath)) {
        await this.deps.sendGraphUpdate(targetFilePath, false);
        return;
      }

      await this.deps.updateGraph();
      return;
    }

    if (message.mode === "symbol") {
      const filePath = this.deps.getActiveEditorFilePath();
      if (filePath) {
        await this.deps.handleDrillDown(filePath);
      }
    }
  }

  private async forwardWebviewLog(message: WebviewLogMessage): Promise<void> {
    const level = message.level ?? "info";
    const msg = message.message ?? "";
    const args = message.args ?? [];
    const webviewLogger = extensionLoggerManager.getLogger("Webview");
    switch (level) {
      case "debug":
        webviewLogger.debug(msg, ...args);
        break;
      case "info":
        webviewLogger.info(msg, ...args);
        break;
      case "warn":
        webviewLogger.warn(msg, ...args);
        break;
      case "error":
        webviewLogger.error(msg, ...args);
        break;
    }
  }
}
