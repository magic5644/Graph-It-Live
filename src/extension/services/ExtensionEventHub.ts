import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { createExclusionMatcher, IGNORE_FILES } from "../../analyzer/SourceFileFilters";
import type { Spider } from "../../analyzer/Spider";
import { VIEWABLE_SOURCE_FILE_REGEX } from "../../shared/constants";
import { normalizePath } from "../../shared/path";
import type { VsCodeLogger } from "../extensionLogger";
import type { EditorNavigationService } from "./EditorNavigationService";
import type { EventType } from "./FileChangeScheduler";
import type { ProviderStateManager } from "./ProviderStateManager";
import type { UnusedAnalysisCache } from "./UnusedAnalysisCache";

export type GraphRefreshReason =
  | "manual"
  | "indexing"
  | "fileSaved"
  | "navigation"
  | "fileChange"
  | "usage-analysis"
  | "unknown";

export interface EventHubOptions {
  spider?: Spider;
  unusedAnalysisCache?: UnusedAnalysisCache;
  stateManager: ProviderStateManager;
  navigationService?: EditorNavigationService;
  viewProvider: () => vscode.WebviewView | undefined;
  updateGraph: (isRefresh?: boolean, refreshReason?: GraphRefreshReason) => Promise<void>;
  handleDrillDown: (
    filePathOrSymbolId: string,
    isRefresh?: boolean,
    targetMode?: "list" | "symbol",
  ) => Promise<void>;
  logger: VsCodeLogger;
  /** Called once a resolver configuration change re-indexed the files, for stores the Spider does not own. */
  onResolverConfigChanged?: () => Promise<void>;
  /** False when the file graph on screen cannot change with this file: a create/change then skips the refresh (a refresh drops the user's expansions). */
  affectsFileGraph?: (filePath: string) => boolean;
  /** A review read this file again or removed it from the index, for stores neither the Spider nor this hub owns (#1037). */
  onFileReviewed?: (filePath: string, eventType: EventType) => void;
}

export class ExtensionEventHub {
  private readonly spider?: Spider;
  private readonly unusedAnalysisCache?: UnusedAnalysisCache;
  private readonly stateManager: ProviderStateManager;
  private readonly navigationService?: EditorNavigationService;
  private readonly viewProvider: () => vscode.WebviewView | undefined;
  private readonly updateGraph: (isRefresh?: boolean, refreshReason?: GraphRefreshReason) => Promise<void>;
  private readonly handleDrillDown: (
    filePathOrSymbolId: string,
    isRefresh?: boolean,
    targetMode?: "list" | "symbol",
  ) => Promise<void>;
  private readonly log: VsCodeLogger;
  private readonly onResolverConfigChanged?: () => Promise<void>;
  private readonly affectsFileGraph?: (filePath: string) => boolean;
  private readonly onFileReviewed?: (filePath: string, eventType: EventType) => void;
  private fileSaveDebounceTimer?: NodeJS.Timeout;
  private disposed = false;
  private readonly activeOperations = new Set<Promise<void>>();

  constructor(options: EventHubOptions) {
    this.spider = options.spider;
    this.unusedAnalysisCache = options.unusedAnalysisCache;
    this.stateManager = options.stateManager;
    this.affectsFileGraph = options.affectsFileGraph;
    this.onFileReviewed = options.onFileReviewed;
    this.navigationService = options.navigationService;
    this.viewProvider = options.viewProvider;
    this.updateGraph = options.updateGraph;
    this.handleDrillDown = options.handleDrillDown;
    this.log = options.logger;
    this.onResolverConfigChanged = options.onResolverConfigChanged;
  }

  handleFileSaved(filePath: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.trackOperation(this.processFileSaved(filePath));
  }

  private async processFileSaved(filePath: string): Promise<void> {
    if (!this.spider) {
      return;
    }

    if (!VIEWABLE_SOURCE_FILE_REGEX.test(filePath)) {
      // An external Vue template: its owning `.vue` files re-read it.
      await Promise.all(this.spider.getExternalTemplateOwners(filePath).map((owner) => this.processFileSaved(owner)));
      return;
    }

    this.log.debug("Re-analyzing saved file:", filePath);

    this.unusedAnalysisCache?.invalidate([filePath]);
    this.stateManager.invalidateSymbolCache(filePath);

    await this.readAgain(this.spider, filePath);

    if (this.stateManager.currentSymbol) {
      await this.handleDrillDown(this.stateManager.currentSymbol, true);
    } else {
      await this.updateGraph(true, "fileSaved");
    }
  }

  handleFileSaveDocument(
    document: vscode.TextDocument,
    onFileSaved?: (filePath: string) => Promise<void>,
  ): void {
    if (this.disposed) return;
    if (document.uri.scheme !== "file") {
      return;
    }

    const filePath = document.uri.fsPath;

    const currentFilePath = this.stateManager.currentSymbol
      ? this.navigationService?.parseFilePathAndSymbol(
          this.stateManager.currentSymbol,
        ).actualFilePath
      : this.stateManager.getLastActiveFilePath();

    const shouldRefresh =
      currentFilePath &&
      path.normalize(currentFilePath) === path.normalize(filePath);

    if (!shouldRefresh) {
      this.log.debug(
        `File saved but not currently viewing: ${filePath}, skipping refresh`,
      );
      return;
    }

    if (this.fileSaveDebounceTimer) {
      clearTimeout(this.fileSaveDebounceTimer);
    }

    this.fileSaveDebounceTimer = setTimeout(() => {
      this.log.debug(`Debounce complete, refreshing view for: ${filePath}`);

      const view = this.viewProvider();
      if (view) {
        view.webview.postMessage({ command: "refreshing" });
      }

      const handler = onFileSaved ?? this.handleFileSaved.bind(this);
      handler(filePath).catch((error: unknown) => {
        this.log.error(
          "Error refreshing view after file save",
          error instanceof Error ? error : new Error(String(error)),
        );
      });
      this.fileSaveDebounceTimer = undefined;
    }, 500);
  }

  handleActiveFileChanged(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.trackOperation(this.processActiveFileChanged());
  }

  private async processActiveFileChanged(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme !== "file") {
      return;
    }

    const newFilePath = editor.document.fileName;

    if (!VIEWABLE_SOURCE_FILE_REGEX.test(newFilePath)) {
      return;
    }

    this.log.debug("Active file changed to:", newFilePath);

    if (this.stateManager.currentSymbol) {
      await this.handleDrillDown(newFilePath, true);
    } else {
      await this.updateGraph(true, "navigation");
    }
  }

  handleFileChange(filePath: string, eventType: EventType): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.trackOperation(this.processFileChange(filePath, eventType));
  }

  private async processFileChange(filePath: string, eventType: EventType): Promise<void> {
    if (!this.spider) {
      return;
    }

    // No importer's mtime moves when imports resolve elsewhere: re-index them all (#419), unless resolution is unchanged (#430).
    if (this.spider.isResolverConfig(filePath)) {
      this.log.debug(`Resolver configuration ${eventType}:`, filePath);
      const reindexed = await this.spider.handleResolverConfigChange(filePath);
      if (reindexed !== null) {
        await this.onResolverConfigChanged?.();
        await this.refreshByCurrentView();
      }
      return;
    }

    if (this.isIgnoreFile(this.spider, filePath)) {
      this.spider.noteMovedFile(filePath);
      return;
    }
    if (eventType !== "change") this.spider.noteMovedFile(filePath);

    if (!VIEWABLE_SOURCE_FILE_REGEX.test(filePath)) {
      return;
    }

    this.log.debug(`Processing ${eventType} event for:`, filePath);

    switch (eventType) {
      case "create":
      case "change":
        if (!await this.readAgain(this.spider, filePath)) {
          // Deleted before its queued event ran: the delete event that follows updates the index.
          if (!fs.existsSync(filePath)) return;
          throw new Error(`Dependency index could not analyze changed file: ${filePath}`);
        }
        {
          const reanalyzed = await this.spider.reanalyzeDependentsOf(filePath, eventType);
          await this.refreshIfAffected([filePath, ...reanalyzed]);
        }
        break;

      case "delete":
        this.spider.handleFileDeleted(filePath);
        await this.spider.reanalyzeDependentsOf(filePath, "delete");
        await this.handleDeletedFileRefresh(filePath);
        break;
    }
  }

  /** False when the analysis failed. An excluded file never enters the index: only its cached analysis goes. */
  private async readAgain(spider: Spider, filePath: string): Promise<boolean> {
    if (!createExclusionMatcher(spider.workspaceRoot)(filePath)) return await spider.reanalyzeFile(filePath) !== null;
    spider.invalidateFile(filePath);
    return true;
  }

  /** Only the ignore files of the workspace root are read. */
  private isIgnoreFile(spider: Spider, filePath: string): boolean {
    return IGNORE_FILES.includes(path.basename(filePath))
      && normalizePath(path.dirname(filePath)) === normalizePath(spider.workspaceRoot);
  }

  /** Once per burst of events, and once the index is ready: follows the files that moved, then redraws what changed. */
  handleBurstEnd(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.trackOperation(this.reviewAndRefresh());
  }

  private async reviewAndRefresh(): Promise<void> {
    const reviewed = await this.reviewMovedFiles();
    if (reviewed.length > 0) await this.refreshIfAffected(reviewed);
  }

  /**
   * Brings the index to the answers of a new one after the files that came, left or became ignored (#1037); returns
   * the files read again or removed. Never rejects: a failed review is logged, and the next refresh reviews again.
   */
  async reviewMovedFiles(): Promise<string[]> {
    if (this.disposed || !this.spider) return [];
    try {
      const { reread, removed } = await this.spider.reviewMovedFiles();
      const reviewed = [...reread, ...removed];
      if (reviewed.length === 0) return reviewed;
      this.unusedAnalysisCache?.invalidate(reviewed);
      for (const file of reviewed) this.stateManager.invalidateSymbolCache(file);
      for (const file of reread) this.onFileReviewed?.(file, "change");
      for (const file of removed) this.onFileReviewed?.(file, "delete");
      return reviewed;
    } catch (error) {
      this.log.warn("Could not follow the files that moved; the next refresh tries again:", error instanceof Error ? error.message : String(error));
      return [];
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.fileSaveDebounceTimer) {
      clearTimeout(this.fileSaveDebounceTimer);
      this.fileSaveDebounceTimer = undefined;
    }
    while (this.activeOperations.size > 0) {
      // eslint-disable-next-line no-await-in-loop -- drain: operations can start while we wait, so re-check the set after each settle
      await Promise.allSettled(this.activeOperations);
    }
  }

  private trackOperation(operation: Promise<void>): Promise<void> {
    this.activeOperations.add(operation);
    void operation.finally(() => this.activeOperations.delete(operation)).catch(() => {});
    return operation;
  }

  /** Skips the refresh when nothing on screen can change with these files. */
  private async refreshIfAffected(files: readonly string[]): Promise<void> {
    const affects = this.affectsFileGraph;
    if (this.stateManager.currentSymbol || !affects || files.some((file) => affects(file))) {
      await this.refreshByCurrentView();
    }
  }

  private async refreshByCurrentView(): Promise<void> {
    if (this.stateManager.currentSymbol) {
      await this.handleDrillDown(this.stateManager.currentSymbol, true);
    } else {
      await this.updateGraph(true, "fileChange");
    }
  }

  private async handleDeletedFileRefresh(deletedPath: string): Promise<void> {
    if (this.stateManager.selectedSymbolId === deletedPath) {
      await this.stateManager.setViewMode("file");
      this.stateManager.selectedSymbolId = undefined;
      await this.updateGraph();
    } else {
      await this.refreshByCurrentView();
    }
  }
}
