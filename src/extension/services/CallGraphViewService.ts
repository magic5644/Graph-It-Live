/**
 * CallGraphViewService — orchestrates the live call-graph feature.
 *
 * Responsibilities:
 *  - Render call graphs inside the **sidebar webview** managed by GraphProvider
 *    (no separate WebviewPanel — same webview as the dependency graph)
 *  - Detect the symbol under the cursor in the active editor
 *  - Drive the extraction → indexing → neighbourhood-query pipeline
 *  - Push `ShowCallGraphMessage` and `CallGraphIndexingMessage` to the webview
 *  - Handle `callGraphOpenFile` / `callGraphSymbolFocus` messages coming back
 *
 * SPEC: specs/001-live-call-graph/spec.md — US1, US2, US3
 * NO vscode imports allowed in analyzer/ — this service is the only VS Code entry point.
 */

import { IndexCache } from "@/analyzer/cache/IndexCache";
import { isAutoImportDeclaration } from "@/analyzer/callgraph/autoImports";
import { type CallGraphEdge, CallGraphIndexer, type CallGraphNode, extractionFailure, getSqlJsWasmPath, type IndexErrorReason, recordsIndexFailures } from "@/analyzer/callgraph/CallGraphIndexer";
import { queryNeighbourhood } from "@/analyzer/callgraph/CallGraphQuery";
import { collectChangedFiles, fileExtToLang, getQueryFreshnessCutoffs, GraphExtractor, type ExtractionResult } from "@/analyzer/callgraph/GraphExtractor";
import { SourceFileCollector } from "@/analyzer/SourceFileCollector";
import { createExclusionMatcher } from "@/analyzer/SourceFileFilters";
import type { DeclarationReads } from "@/analyzer/utils/declarations";
import type {
  CallGraphExtensionMessage,
  CallGraphOpenFileCommand,
  CallGraphSymbolFocusCommand,
  CallGraphWebviewCommand,
  SupportedLang,
} from "@/shared/callgraph-types";
import { normalizePath, relativizeWorkspacePaths } from "@/shared/path";
import { isPathWithinRootCanonical } from "@/shared/pathSecurity";
import { resolveReviewCallGraphPath, REVIEW_CALL_GRAPH_MAX_DEPTH, validateReviewCallGraphTarget } from "@/shared/reviewTarget";
import crypto from "node:crypto";
import type { Database } from "sql.js";
import * as fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { resolvePreferredWorkspaceFolder } from "../workspaceFolder";
import type { EventType } from "./FileChangeScheduler";
import type { ExternalCallerResult, ICallGraphQueryService } from "./ICallGraphQueryService";
import { untilCancelled } from "./untilCancelled";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CALL_GRAPH_CLOSED = "call graph is not available: the extension is shutting down";

/** One file to extract and write. */
interface IndexJob { filePath: string; lang: SupportedLang; mtime: number }

const DEFAULT_DEPTH = 1;
/** Debounce delay (ms) for the live-refresh save listener — matches FileChangeScheduler pattern */
const SAVE_DEBOUNCE_MS = 500;
/** The `src` of a Vue SFC's `<template src="...">` element. */
const TEMPLATE_SRC = /<template\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/i;

/** Safely extract a human-readable message from an unknown catch value. */
function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try { return JSON.stringify(err); } catch { return "[unknown error]"; }
}
/** Maximum depth the user can request via the depth slider */
const MAX_DEPTH = REVIEW_CALL_GRAPH_MAX_DEPTH;
/** Parallel file extraction batch size — higher = faster indexing on multi-core machines */
// WASM Tree-sitter is single-threaded; a small batch size keeps the
// extension-host event loop responsive between batches.
const EXTRACT_BATCH = 12;

// ---------------------------------------------------------------------------
// Language helpers
// ---------------------------------------------------------------------------

/** Maps VS Code languageId → SupportedLang for Graph-Extractor queries */
function toSupportedLang(languageId: string): SupportedLang | null {
  switch (languageId) {
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return "typescript";
    case "vue":
    case "svelte":
      return "typescript";
    case "python":
      return "python";
    case "rust":
      return "rust";
    case "csharp":
      return "csharp";
    case "go":
      return "go";
    case "java":
      return "java";
    default:
      return null;
  }
}

/** Maps a file extension to the SupportedLang key used by GraphExtractor queries. */
function langFromPath(filePath: string): SupportedLang | null {
  // .csproj is XML — not suitable for call graph extraction
  return path.extname(filePath).toLowerCase() === ".csproj" ? null : fileExtToLang(filePath);
}

/** The most specific symbol whose lines hold `line` (0-based), or null between symbols: no guess. */
export function symbolAtLine<T extends { startLine: number; endLine: number }>(nodes: readonly T[], line: number): T | null {
  let best: T | null = null;
  for (const node of nodes) {
    if (node.startLine <= line && line <= node.endLine && (!best || node.startLine > best.startLine)) best = node;
  }
  return best;
}

/** The symbols and calls of one file just extracted and indexed, and the folder the flow is drawn against. */
export interface FileSymbols {
  nodes: CallGraphNode[];
  edges: CallGraphEdge[];
  rootDir: string;
}

/** Whether the index (or one file of it) holds edges to a target `resolveExternalEdges()` has not linked yet: `@@import:`, `@@external:`… */
function hasProvisionalEdges(indexer: CallGraphIndexer, filePath?: string): boolean {
  const ofFile = filePath === undefined ? "" : " AND source_id IN (SELECT id FROM nodes WHERE path = ?)";
  // A range, not LIKE: it reads the target index. "A" follows "@".
  return indexer.getDb().exec(`SELECT 1 FROM edges WHERE target_id >= '@@' AND target_id < '@A'${ofFile} LIMIT 1`, filePath === undefined ? [] : [filePath]).length > 0;
}

// ---------------------------------------------------------------------------
// CallGraphViewService
// ---------------------------------------------------------------------------

export class CallGraphViewService implements vscode.Disposable, ICallGraphQueryService {
  /** Sidebar webview managed by GraphProvider — set via setSidebarWebview(). */
  private sidebarWebview: vscode.WebviewView | null = null;
  private indexer: CallGraphIndexer | null = null;
  private indexerLoad: Promise<CallGraphIndexer> | null = null;
  /** The persisted DB being deleted: a load must not restore it (#432). */
  private cacheDeletion: Promise<void> = Promise.resolve();
  /** The last invalidation: a query started after it must not read the index it drops. */
  private invalidation: Promise<void> = Promise.resolve();
  /** Long-lived GraphExtractor — caches compiled tree-sitter Query objects across files */
  /** One per workspace folder: an extractor resolves imports from the root it was made with. */
  private readonly extractors = new Map<string, GraphExtractor>();
  private readonly outputChannel: vscode.OutputChannel;
  /** Buffered graph result — replayed if callGraphMounted arrives after initial postMessage */
  private pendingGraph: ReturnType<typeof queryNeighbourhood> | null = null;
  /** URI string of the file currently shown in the panel, for live-refresh */
  private currentFilePath: string | null = null;
  /** Set of node IDs in the currently displayed neighbourhood — used to scope saves */
  private currentNeighbourhoodPaths = new Set<string>();
  private saveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private saveListener: vscode.Disposable | null = null;
  /** Workspace root for which the DB has been fully indexed (null = not indexed yet). */
  private workspaceIndexedRoot: string | null = null;
  /** Files created, changed or deleted on disk since the workspace pass; applied by the next show(). */
  private readonly changedFiles = new Map<string, EventType>();
  /**
   * Files show() or a flow extracted before the workspace pass, with the callers the index linked to them until then:
   * the pass links those callers again.
   */
  private readonly linkAgain = new Map<string, Set<string>>();
  private cacheTask: { root: string; cache: Promise<IndexCache> } | null = null;
  /** De-duplication guard: promise for an in-flight workspace index pass. */
  private indexWorkspacePromise: Promise<void> | null = null;
  /** True when the in-flight indexWorkspacePromise was started in silent (background) mode. */
  private indexWorkspacePromiseSilent = false;
  /** Current depth for neighbourhood queries (user-adjustable via slider). */
  private currentDepth = DEFAULT_DEPTH;
  /** ID of the current root symbol (for depth-change re-queries). */
  private currentRootSymbolId: string | null = null;
  /** Monotonic counter incremented on each callGraphReady — used by E2E tests for observability. */
  private callGraphRenderCount = 0;
  /** Last reported node/edge/cycle counts from callGraphReady — used by E2E getContext queries. */
  private callGraphNodeCount = 0;
  private callGraphEdgeCount = 0;
  private callGraphCycleCount = 0;
  /** Graph last posted to the webview — E2E observability and click driver only. */
  private lastGraph: ReturnType<typeof queryNeighbourhood> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly activeOperations = new Set<Promise<unknown>>();
  private reindexing = false;
  private reindexPromise: Promise<void> | null = null;

  /**
   * @param findImporters files that import one of the given files, directly or through re-export barrels; their edges
   * link to those files' node ids, so they are re-extracted when those ids change (#575). Files that change together
   * are asked for in one call: one search per file reads a shared barrel's consumers again for each (#985).
   */
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly findImporters: (files: readonly string[]) => Promise<string[]> = () => Promise.resolve([]),
    /** Folder the dependency graph analyzes, so multi-root call graphs use the same index (#770). */
    private readonly getWorkspaceRoot: () => string | undefined = () => resolvePreferredWorkspaceFolder()?.uri.fsPath,
  ) {
    this.outputChannel = vscode.window.createOutputChannel("Call Graph");
    context.subscriptions.push(this.outputChannel);
  }

  // ---------------------------------------------------------------------------
  // ICallGraphQueryService — cross-file caller queries for SymbolViewService
  // ---------------------------------------------------------------------------

  isIndexed(): boolean {
    return !this.disposed && this.workspaceIndexedRoot !== null;
  }

  findExternalCallers(
    filePath: string,
    symbolNames: string[],
    maxResults = 50,
  ): ExternalCallerResult[] {
    if (!this.indexer || !this.workspaceIndexedRoot || symbolNames.length === 0) {
      return [];
    }

    try {
      const db = this.indexer.getDb();
      const normalizedPath = normalizePath(filePath);
      const namePlaceholders = symbolNames.map(() => "?").join(", ");

      const result = db.exec(
        `SELECT
           source_n.name  AS caller_name,
           source_n.path  AS caller_path,
           source_n.start_line AS caller_start_line,
           target_n.name  AS target_name
         FROM edges e
         JOIN nodes target_n ON e.target_id = target_n.id
         JOIN nodes source_n ON e.source_id = source_n.id
         WHERE target_n.path = ?
           AND source_n.path != ?
           AND target_n.name IN (${namePlaceholders})
           AND target_n.type != 'method'
           AND source_n.id NOT LIKE '@@external:%'
         ORDER BY target_n.name, source_n.path
         LIMIT ?`,
        [normalizedPath, normalizedPath, ...symbolNames, maxResults],
      );

      if (!result[0]?.values) return [];

      return result[0].values.map((row) => ({
        callerName: row[0] as string,
        callerFilePath: row[1] as string,
        callerStartLine: row[2] as number,
        targetSymbolName: row[3] as string,
      }));
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // Sidebar integration — called by GraphProvider after resolveWebviewView()
  // ---------------------------------------------------------------------------

  /**
   * Inject the sidebar webview so call-graph messages flow through the same
   * channel as dependency-graph and symbol-graph messages.
   */
  setSidebarWebview(view: vscode.WebviewView | null): void {
    this.sidebarWebview = view;
  }
  /** E2E observability getters — read by the custom `getContext` command. */
  public getCallGraphRenderCount(): number { return this.callGraphRenderCount; }
  public getCallGraphNodeCount(): number { return this.callGraphNodeCount; }
  public getCallGraphEdgeCount(): number { return this.callGraphEdgeCount; }
  public getCallGraphCycleCount(): number { return this.callGraphCycleCount; }
  /** Nodes and edges of the graph last posted to the webview (E2E observability). */
  public getCallGraphE2EGraph(): Pick<ReturnType<typeof queryNeighbourhood>, "rootSymbolId" | "nodes" | "edges"> | null {
    const graph = this.lastGraph;
    return graph && { rootSymbolId: graph.rootSymbolId, nodes: graph.nodes, edges: graph.edges };
  }
  /**
   * E2E driver: clicks a node of the displayed graph as the webview does. Any extension can call it, so only
   * a displayed node id is accepted, and its position comes from the graph, not from the caller.
   */
  public async clickCallGraphNodeForE2E(nodeId: string): Promise<boolean> {
    const node = this.lastGraph?.nodes.find((n) => n.id === nodeId);
    if (!node) return false;
    await this.handleSymbolFocus({ command: "callGraphSymbolFocus", nodeId, path: node.path, startLine: node.startLine, startCol: node.startCol });
    return true;
  }
  /** Expose the indexer for LM Tools (query_call_graph). Returns null if not yet initialized. */
  public getCallGraphIndexerForLmTools(): CallGraphIndexer | null { return this.indexer; }
  /** True while the index loads: a query joins the load instead of answering "not built". */
  public isIndexLoading(): boolean { return this.indexerLoad !== null; }
  /**
   * The index for a language model tool query (#414): built on first use, joined while a walk runs, with the
   * file events since the last pass applied (dependents included). Throws while a full re-index runs.
   */
  public ensureFreshForQuery(workspaceRoot: string): Promise<CallGraphIndexer> {
    return this.withFreshIndex(workspaceRoot, (indexer) => indexer);
  }

  /** {@link ensureFreshForQuery}, with the index kept open until `read` settles: an invalidation or a re-index waits for it. */
  public withFreshIndex<T>(workspaceRoot: string, read: (indexer: CallGraphIndexer) => T | Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error(CALL_GRAPH_CLOSED));
    if (this.reindexing) return Promise.reject(new Error("call graph is re-indexing, retry"));
    const normRoot = normalizePath(workspaceRoot);
    // Read now: an invalidation asked later waits for this query, so waiting for it would never end.
    const { invalidation } = this;
    return this.trackOperation((async () => {
      await invalidation;
      const indexer = await this.ensureIndexer();
      const changed = this.changedFiles.size > 0;
      await this.indexWorkspace(normRoot, indexer, this.ensureExtractor(normRoot), undefined, true);
      // A re-extracted file keeps provisional targets until they are resolved; so does one a show() or a flow left halfway.
      if (!this.disposed && (changed || hasProvisionalEdges(indexer))) indexer.resolveExternalEdges();
      return read(indexer);
    })());
  }
  /** The panel's parser, for the LM flow diagram's lanes (export_architecture_diagram view flow). */
  public getGraphExtractorForLmTools(workspaceRoot: string): GraphExtractor { return this.ensureExtractor(workspaceRoot); }
  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Pre-index the call graph database for the given workspace root.
   *
   * Called by BackgroundIndexingManager after the reverse-index build completes,
   * so the call-graph DB is warm before the user ever runs `showCallGraph`.
   *
   * If the DB has already been fully indexed (same workspace root), this is a no-op.
   * The method is safe to call from any context — it initialises the indexer and
   * extractor internally.
   */
  indexWorkspaceIfNeeded(workspaceRoot: string): Promise<void> {
    if (this.disposed || this.reindexing) return Promise.resolve();
    return this.trackOperation(this.doIndexWorkspaceIfNeeded(workspaceRoot));
  }

  private async doIndexWorkspaceIfNeeded(workspaceRoot: string): Promise<void> {
    const normRoot = normalizePath(workspaceRoot);
    if (this.workspaceIndexedRoot === normRoot) {
      return; // already indexed this session
    }

    const indexer = await this.ensureIndexer();
    if (this.disposed) return;
    const extractor = this.ensureExtractor(normRoot);

    // silent=true: no postMessage calls — this runs in background before the user opens the call graph
    await this.indexWorkspace(normRoot, indexer, extractor, undefined, true);
    this.log("[CallGraph] Pre-indexation complete");
  }

  /**
   * Resolve the symbol under the cursor and render its call-graph neighbourhood.
   */
  show(): Promise<void> {
    if (this.disposed || this.refuseWhileReindexing()) return Promise.resolve();
    return this.trackOperation(this.showInternal());
  }

  /** Whether Show Call Graph can render now; otherwise tells the user why, so the caller keeps the view mode (#770). */
  canShow(): boolean {
    return !this.disposed && !this.refuseWhileReindexing() && this.activeSourceEditor() !== undefined;
  }

  /** The language of a document the call graph (and the flow diagram) can read, or null. */
  isFlowSupported(document: { languageId?: string; uri: { fsPath: string } }): SupportedLang | null {
    // GraphQL has no built-in VS Code language id: fall back to the file extension.
    return toSupportedLang(document.languageId ?? "") ?? langFromPath(document.uri.fsPath);
  }

  /** The editor when `feature` can render it; otherwise tells the user why (#770). */
  activeSourceEditor(
    feature = "Call Graph",
    editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor,
  ): { editor: vscode.TextEditor; lang: SupportedLang } | undefined {
    if (!editor) {
      void vscode.window.showInformationMessage(
        "Graph-It-Live: Open a source file and position the cursor on a symbol first.",
      );
      return undefined;
    }

    const lang = this.isFlowSupported(editor.document);
    if (!lang) {
      void vscode.window.showInformationMessage(
        `Graph-It-Live: ${feature} is not supported for "${editor.document.languageId}". Supported: TypeScript, JavaScript, Vue, Svelte, Python, Rust, C#, Go, Java, GraphQL.`,
      );
      return undefined;
    }
    return { editor, lang };
  }

  private refuseWhileReindexing(): boolean {
    if (!this.reindexing) return false;
    void vscode.window.showInformationMessage(
      "Graph-It-Live: the call graph is re-indexing; run the command again when it finishes.",
    );
    return true;
  }

  private async showInternal(): Promise<void> {
    if (this.disposed) return;
    const target = this.activeSourceEditor();
    if (!target) return;
    const { editor, lang } = target;

    const filePath = normalizePath(editor.document.uri.fsPath);
    const cursorLine = editor.selection.active.line; // 0-based

    this.postMessage({ type: "callGraphIndexing", status: "started", message: "Extracting current file…" });

    try {
      // Step 1: Extract + index the active file immediately (fast; needed for root resolution).
      this.postMessage({ type: "callGraphIndexing", status: "progress", percent: 5, message: "Parsing current file…" });
      const extracted = await this.extractAndIndexFile(filePath, lang);
      if (!extracted) return;
      const { nodes, edges, rootDir } = extracted;
      const workspaceRoot = this.indexRoot(rootDir);
      const indexer = await this.ensureIndexer();
      const extractor = this.ensureExtractor(workspaceRoot);

      // Resolve root node from the just-extracted symbols (avoids DB round-trip).
      const rootNode = this.resolveRootNode(nodes, cursorLine);
      if (!rootNode) {
        void vscode.window.showInformationMessage(
          `Graph-It-Live: ${vscode.workspace.asRelativePath(filePath)} has no symbol to show in the call graph.`,
        );
        this.postMessage({ type: "callGraphIndexing", status: "complete" });
        this.sendGraphToWebview(queryNeighbourhood(indexer.getDb(), "", DEFAULT_DEPTH));
        return;
      }

      // Step 2: Index the rest of the workspace.
      // The first call performs a full file walk (skipping files unchanged since last indexing).
      // Subsequent show() calls in the same session are near-instant because all fresh files
      // are already cached in the DB.
      await this.indexWorkspace(workspaceRoot, indexer, extractor, filePath);
      if (this.disposed) return;

      // Guard: the workspace walk can take seconds on first run. If the user
      // switched to a different file during indexing, abandon this result to
      // avoid rendering a stale graph for the wrong file.
      {
        const afterEditor = vscode.window.activeTextEditor;
        const afterFilePath = afterEditor ? normalizePath(afterEditor.document.uri.fsPath) : null;
        if (afterFilePath !== filePath) {
          this.log(
            `[CallGraph] Active file changed during indexing (${filePath} → ${afterFilePath ?? "none"}); aborting stale result`,
          );
          this.postMessage({ type: "callGraphIndexing", status: "complete" });
          return;
        }
      }

      // A lost watcher event (#600) must not hide the active file's imports: index those missing or older than the disk.
      // The file's own folder: a file of another workspace folder gets its imports too (#823).
      await this.linkImportTargets(filePath, edges, rootDir, indexer, extractor);
      if (this.disposed) return;

      // Step 3: Resolve cross-file edges so that symbols from the active file
      // that INHERITS/IMPLEMENTS/CALLS symbols in the workspace DB (and vice versa)
      // are properly linked. resolveExternalEdges() is idempotent — already-resolved
      // edges are unchanged; only new @@external stubs (from step 1) are processed.
      this.postMessage({ type: "callGraphIndexing", status: "progress", percent: 92, message: "Resolving cross-file edges…" });
      const resolveStats = indexer.resolveExternalEdges();
      if (resolveStats.resolved > 0) {
        this.log(
          `[CallGraph] Post-file resolve: ${resolveStats.resolved} cross-file edges resolved`,
        );
      }

      // Step 4: Query the neighbourhood and render.
      this.postMessage({ type: "callGraphIndexing", status: "progress", percent: 96, message: "Querying neighbourhood…" });

      const result = queryNeighbourhood(indexer.getDb(), rootNode.id, this.currentDepth);
      this.currentRootSymbolId = rootNode.id;
      this.log(`[CallGraph] Rendered ${result.nodes.length} nodes, ${result.edges.length} edges`);
      this.postMessage({ type: "callGraphIndexing", status: "complete" });
      this.sendGraphToWebview(result);

      this.currentFilePath = filePath;
      this.currentNeighbourhoodPaths = new Set(result.nodes.map((n) => n.path));
      this.registerSaveListener(workspaceRoot);
    } catch (err: unknown) {
      if (this.disposed) return;
      const root = this.getWorkspaceRoot();
      const message = root ? relativizeWorkspacePaths(errorMessage(err), root) : errorMessage(err);
      this.log(`[CallGraph] Error: ${message}`);
      this.postMessage({ type: "callGraphIndexing", status: "error", message });
      void vscode.window.showErrorMessage(`Graph-It-Live: could not build the call graph: ${message}`);
    }
  }

  /**
   * Flow step 1, cheap: extracts and indexes one file, posting nothing to the call graph view.
   * Undefined while the call graph re-indexes (said once, unless `quiet`) or once disposed.
   */
  extractFileSymbols(filePath: string, lang: SupportedLang, options: { quiet?: boolean } = {}): Promise<FileSymbols | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (options.quiet ? this.reindexing : this.refuseWhileReindexing()) return Promise.resolve(undefined);
    return this.trackOperation(this.extractAndIndexFile(normalizePath(filePath), lang));
  }

  /**
   * `rootDir` is the folder the file is drawn against: its own workspace folder (#823), else the analyzed one,
   * else (a loose file) its directory. The index stays on the analyzed folder (`indexRoot`).
   */
  private async extractAndIndexFile(filePath: string, lang: SupportedLang): Promise<FileSymbols | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath))?.uri.fsPath;
    const rootDir = normalizePath(folder ?? this.getWorkspaceRoot() ?? path.dirname(filePath));
    const indexer = await this.ensureIndexer();
    if (this.disposed) return undefined;
    const extractor = this.ensureExtractor(this.indexRoot(rootDir));
    const fileMtime = Date.now();
    const { nodes, edges, decorators } = await extractor.extractFile(filePath, lang, fileMtime);
    if (this.disposed) return undefined;
    // Before any pass this session, a restored index may hold the file as it was when VS Code closed.
    if (this.workspaceIndexedRoot === null || this.declarationsMoved(indexer, filePath, nodes)) {
      this.linkAgain.set(filePath, new Set([...this.linkAgain.get(filePath) ?? [], ...indexer.getCallerFiles(filePath)]));
    }
    indexer.indexFile(nodes, edges, filePath, lang, fileMtime, decorators);
    return { nodes, edges, rootDir };
  }

  /** The folder the call graph index walks: the analyzed one; `rootDir` only when none is (a loose file). */
  private indexRoot(rootDir: string): string {
    const root = this.getWorkspaceRoot();
    return root === undefined ? rootDir : normalizePath(root);
  }

  /**
   * Flow step 2, the wait: indexes the workspace (silently, joining a walk in flight), then the file's
   * import targets and cross-file calls. Undefined on cancel (the shared walk goes on), once disposed, or
   * when `expectActiveFile` is set and another file became active meanwhile (abandoned, as Show Call Graph does).
   */
  indexForFlow(
    step1: Pick<FileSymbols, "edges" | "rootDir"> & { filePath: string },
    options: { token: vscode.CancellationToken; expectActiveFile?: string },
  ): Promise<{ db: Database; extractor: GraphExtractor } | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    return this.trackOperation(this.doIndexForFlow(step1, options));
  }

  private async doIndexForFlow(
    { filePath, edges, rootDir }: Pick<FileSymbols, "edges" | "rootDir"> & { filePath: string },
    { token, expectActiveFile }: { token: vscode.CancellationToken; expectActiveFile?: string },
  ): Promise<{ db: Database; extractor: GraphExtractor } | undefined> {
    const indexer = await this.ensureIndexer();
    if (this.disposed) return undefined;
    const workspaceRoot = this.indexRoot(rootDir);
    const extractor = this.ensureExtractor(workspaceRoot);
    const indexed = await untilCancelled(this.indexWorkspace(workspaceRoot, indexer, extractor, normalizePath(filePath), true), token);
    if (!indexed || this.disposed) return undefined;
    if (expectActiveFile !== undefined) {
      const active = vscode.window.activeTextEditor;
      const activeFile = active ? normalizePath(active.document.uri.fsPath) : null;
      if (activeFile !== normalizePath(expectActiveFile)) {
        this.log(`[CallGraph] Active file changed during the flow wait (${expectActiveFile} → ${activeFile ?? "none"}); flow abandoned`);
        return undefined;
      }
    }
    await this.linkImportTargets(normalizePath(filePath), edges, rootDir, indexer, extractor);
    if (this.disposed || token.isCancellationRequested) return undefined;
    indexer.resolveExternalEdges();
    return { db: indexer.getDb(), extractor };
  }

  /** Open a validated workspace-relative review target in the existing call graph. */
  showReviewTarget(relativePath: string, symbolName: string | undefined, depth: number): Promise<void> {
    if (this.disposed || this.refuseWhileReindexing()) return Promise.resolve();
    return this.trackOperation(this.doShowReviewTarget(relativePath, symbolName, depth));
  }

  private async doShowReviewTarget(relativePath: string, symbolName: string | undefined, depth: number): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) throw new Error("Review target requires an open workspace");
    const target = validateReviewCallGraphTarget({ file: relativePath, symbol: symbolName, depth });
    const filePath = resolveReviewCallGraphPath(workspaceRoot, target.file);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    if (this.disposed) return;
    const content = document.getText();
    const symbolOffset = target.symbol ? content.indexOf(target.symbol) : -1;
    const line = symbolOffset >= 0 ? content.slice(0, symbolOffset).split("\n").length - 1 : 0;
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(line, 0, line, 0), preview: true });
    this.currentDepth = target.depth;
    await this.show();
  }

  /**
   * Force a full call graph reindex: drop the in-memory DB, delete the
   * persisted file, and re-run `show()` so the user sees fresh results.
   */
  forceReindex(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.reindexPromise !== null) return this.reindexPromise;
    this.reindexing = true;
    const operation = Promise.allSettled(this.activeOperations).then(async () => {
      if (!this.disposed) await this.doForceReindex();
    });
    const tracked = this.trackOperation(operation).finally(() => {
      this.reindexing = false;
      this.reindexPromise = null;
    });
    this.reindexPromise = tracked;
    return tracked;
  }

  /**
   * Drop the call graph without re-showing it: its cross-file edges were resolved with a resolver
   * configuration that changed (#432). The next `show()` re-indexes the workspace.
   */
  invalidateIndex(): Promise<void> {
    if (this.disposed || this.reindexPromise !== null) return this.reindexPromise ?? Promise.resolve();
    const operation = this.trackOperation(Promise.allSettled(this.activeOperations).then(() => this.dropIndex()));
    // A failed invalidation is reported to this caller only.
    this.invalidation = operation.catch(() => {});
    return operation;
  }

  private async doForceReindex(): Promise<void> {
    if (this.disposed) return;
    await this.dropIndex();
    // Re-show the call graph (triggers full workspace re-index)
    await this.showInternal();
  }

  private async dropIndex(): Promise<void> {
    if (this.disposed) return;
    // Drop the current DB and persisted file
    this.workspaceIndexedRoot = null;
    this.indexWorkspacePromise = null;
    this.changedFiles.clear();
    this.linkAgain.clear();
    this.indexerLoad = null;
    if (this.indexer) {
      this.indexer.dispose();
      this.indexer = null;
    }
    const deletion = this.deletePersistedDb();
    // A failed deletion is reported to this caller only: later loads must not inherit it.
    this.cacheDeletion = deletion.catch(() => {});
    await deletion;
  }

  /** So loadFromFile won't restore stale data. */
  private async deletePersistedDb(): Promise<void> {
    const cache = await this.getCache();
    if (cache) {
      try { await vscode.workspace.fs.delete(vscode.Uri.file(cache.callGraphPath)); }
      catch { /* file may not exist — that's fine */ }
    }
  }

  dispose(): void {
    void this.disposeAsync().catch((err: unknown) => this.log(`[CallGraph] Shutdown failed: ${errorMessage(err)}`));
  }

  disposeAsync(): Promise<void> {
    this.disposePromise ??= this.disposeResources();
    return this.disposePromise;
  }

  private async disposeResources(): Promise<void> {
    this.disposed = true;
    this.clearSaveDebounce();
    this.saveListener?.dispose();
    this.saveListener = null;
    this.sidebarWebview = null;
    this.lastGraph = null;
    await this.waitForActiveOperations();
    // Persist the final DB state before closing the connection. Skipped while
    // another process holds the lock: it is indexing and writes a fresher DB.
    if (this.indexer && this.workspaceIndexedRoot) {
      const cache = await this.getCache();
      const release = cache?.tryLock();
      if (cache && release) {
        try { cache.save({ callGraph: this.indexer.exportDb() }); }
        catch (err: unknown) { this.log(`[CallGraph] Failed to persist DB: ${errorMessage(err)}`); }
        finally { release(); }
      }
    }
    for (const extractor of this.extractors.values()) {
      try { extractor.dispose(); }
      catch (err: unknown) { this.log(`[CallGraph] Failed to dispose extractor: ${errorMessage(err)}`); }
    }
    this.extractors.clear();
    try { this.indexer?.dispose(); }
    catch (err: unknown) { this.log(`[CallGraph] Failed to dispose indexer: ${errorMessage(err)}`); }
    this.indexer = null;
    // Reset workspace index state so the next activation starts fresh with an empty DB.
    this.workspaceIndexedRoot = null;
    this.indexWorkspacePromise = null;
  }

  private trackOperation<T>(operation: Promise<T>): Promise<T> {
    this.activeOperations.add(operation);
    void operation.finally(() => this.activeOperations.delete(operation)).catch(() => {});
    return operation;
  }

  private async waitForActiveOperations(): Promise<void> {
    while (this.activeOperations.size > 0) {
      // eslint-disable-next-line no-await-in-loop -- drain: operations can start while we wait, so re-check the set after each settle
      await Promise.allSettled(this.activeOperations);
    }
  }

  private log(message: string): void {
    try { this.outputChannel.appendLine(message); }
    catch { /* The VS Code output channel may close before async work finishes. */ }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** The published index, else the one load every caller joins (#985). */
  private ensureIndexer(): Promise<CallGraphIndexer> {
    if (this.indexer) return Promise.resolve(this.indexer);
    if (this.indexerLoad !== null) return this.indexerLoad;
    const load: Promise<CallGraphIndexer> = this.loadIndexer().then(
      (indexer) => {
        // Dropped while loading: free it, and give the waiters the newer index.
        if (this.indexerLoad !== load) {
          indexer.dispose();
          return this.ensureIndexer();
        }
        this.indexerLoad = null;
        this.indexer = indexer;
        return indexer;
      },
      (error: unknown) => {
        if (this.indexerLoad === load) this.indexerLoad = null;
        throw error;
      },
    );
    this.indexerLoad = load;
    return load;
  }

  private async loadIndexer(): Promise<CallGraphIndexer> {
    await this.cacheDeletion;
    const indexer = new CallGraphIndexer(getSqlJsWasmPath(this.context.extensionPath));
    try {
      // Try to restore the DB shared with the CLI and MCP server (fast path — avoids full re-index)
      const cache = await this.getCache();
      if (cache && (await this.restoreDb(indexer, cache))) {
        this.log("[CallGraph] Restored DB from disk");
        return indexer;
      }
      await indexer.init();
      return indexer;
    } catch (error) {
      indexer.dispose();
      throw error;
    }
  }

  private ensureExtractor(workspaceRoot: string): GraphExtractor {
    const key = normalizePath(workspaceRoot);
    const extractor = this.extractors.get(key) ?? new GraphExtractor({
      extensionPath: this.context.extensionPath,
      workspaceRoot,
    });
    this.extractors.set(key, extractor);
    return extractor;
  }

  /** Waits for a process indexing right now, so its DB is the one restored. */
  private async restoreDb(indexer: CallGraphIndexer, cache: IndexCache): Promise<boolean> {
    const release = await cache.lock();
    try {
      return cache.isValid() && (await indexer.loadFromFile(cache.callGraphPath));
    } finally {
      release();
    }
  }

  /**
   * The `.graph-it/cache/` shared with the CLI and MCP server.
   * Returns null when no workspace is open.
   */
  private getCache(): Promise<IndexCache> | null {
    const workspaceRoot = this.workspaceIndexedRoot
      ?? normalizePath(this.getWorkspaceRoot() ?? "");
    if (!workspaceRoot) return null;
    if (this.cacheTask?.root !== workspaceRoot) {
      const cache = IndexCache.open(workspaceRoot);
      this.cacheTask = { root: workspaceRoot, cache };
      // Forget a failed open, so the next load retries.
      cache.catch(() => { if (this.cacheTask?.cache === cache) this.cacheTask = null; });
      this.deleteLegacyDb(workspaceRoot);
    }
    return this.cacheTask.cache;
  }

  /** Versions before the shared cache kept one DB per workspace in globalStorage. */
  private deleteLegacyDb(workspaceRoot: string): void {
    const storageUri = this.context.globalStorageUri;
    if (!storageUri) return;
    const hash = crypto.createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 12);
    const legacyDb = vscode.Uri.file(path.join(storageUri.fsPath, `callgraph-${hash}.db`));
    Promise.resolve(vscode.workspace.fs.delete(legacyDb)).catch(() => { /* already gone */ });
  }

  private postMessage(message: CallGraphExtensionMessage): void {
    if (this.disposed) return;
    try {
      this.sidebarWebview?.webview.postMessage(message).then(undefined, (err: unknown) => {
        this.log(`[CallGraph] postMessage failed: ${errorMessage(err)}`);
      });
    } catch (err: unknown) {
      this.log(`[CallGraph] postMessage failed: ${errorMessage(err)}`);
    }
  }

  private sendGraphToWebview(result: ReturnType<typeof queryNeighbourhood>): void {
    // Buffer so we can replay if callGraphMounted fires after the initial postMessage
    // (race on first open: React may not have mounted its listener yet).
    this.pendingGraph = result;
    this.postGraphData(result);
  }

  /**
   * Post graph data directly to the webview WITHOUT touching `pendingGraph`.
   * Used for the callGraphMounted replay to avoid an infinite loop:
   *   sendGraphToWebview → pendingGraph set → callGraphReady → sendGraphToWebview → …
   */
  private postGraphData(result: ReturnType<typeof queryNeighbourhood>): void {
    if (this.disposed) return;
    this.lastGraph = result;
    // E2E observability: store cycle count as a field (readable via getContext command)
    // and also set VS Code context key for `when` clause use.
    const cycleCount = result.edges.filter((e) => e.isCyclic).length;
    this.callGraphCycleCount = cycleCount;
    void vscode.commands.executeCommand("setContext", "graph-it-live.callGraphCycleCount", cycleCount);
    this.postMessage({
      type: "showCallGraph",
      rootSymbolId: result.rootSymbolId,
      nodes: result.nodes,
      edges: result.edges,
      compounds: result.compounds,
      depth: result.depth,
      hiddenNodeCount: result.hiddenNodeCount,
      timestamp: result.timestamp,
    });
  }

  // ---------------------------------------------------------------------------
  // Workspace indexing
  // ---------------------------------------------------------------------------

  /**
   * Index all call-graph-supported source files in the workspace.
   *
   * The first call performs a full directory walk and extracts every TS/JS/Python/Rust
   * file, skipping those whose mtime matches the DB record (unchanged since last run).
   * Concurrent calls join the in-flight promise instead of starting a second walk.
   *
   * @param workspaceRoot  Normalized absolute workspace root to scan.
   * @param indexer        Active CallGraphIndexer (sql.js DB).
   * @param extractor      GraphExtractor to use for Tree-sitter parsing.
   * @param skipPath       File already freshly indexed this session (avoids duplicate work).
   */
  private async indexWorkspace(
    workspaceRoot: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
    skipPath?: string,
    silent = false,
  ): Promise<void> {
    // If we already completed a full workspace pass this session, skip the walk and apply only the
    // file events since then. The sql.js DB persists across show() calls until the panel is disposed.
    if (this.workspaceIndexedRoot === workspaceRoot) {
      if (this.changedFiles.size === 0 && this.linkAgain.size === 0) {
        // Nothing new: wait for an apply in flight, if any.
        await this.indexWorkspacePromise;
        return;
      }
      // One apply at a time: extraction batches share the indexer's transaction, and a joining show() waits for it.
      this.indexWorkspacePromise ??= this.applyChangedFiles(workspaceRoot, indexer, extractor, skipPath).finally(() => {
        this.indexWorkspacePromise = null;
      });
      return this.indexWorkspacePromise;
    }

    if (this.indexWorkspacePromise !== null) {
      // Another call is already walking the workspace — join it.
      // If this caller is interactive (not silent) but the running walk is silent,
      // upgrade the in-flight walk to stream progress from the next batch onward.
      if (!silent && this.indexWorkspacePromiseSilent) {
        this.indexWorkspacePromiseSilent = false;
        this.postMessage({
          type: "callGraphIndexing",
          status: "progress",
          percent: 10,
          message: "Indexing workspace…",
        });
      }
      return this.indexWorkspacePromise;
    }

    this.indexWorkspacePromiseSilent = silent;
    this.indexWorkspacePromise = this.doIndexWorkspaceLocked(workspaceRoot, indexer, extractor, skipPath)
      .finally(() => {
        this.indexWorkspacePromise = null;
        this.indexWorkspacePromiseSilent = false;
      });

    return this.indexWorkspacePromise;
  }

  /**
   * Records a file event for the next show(). It runs on every file event, so it only notes the path.
   * Before any workspace pass there is nothing to note: the first pass reads every file.
   */
  public markFileChanged(filePath: string, eventType: EventType): void {
    if (this.workspaceIndexedRoot === null && this.indexWorkspacePromise === null) return;
    const normalized = normalizePath(filePath);
    // Only files a workspace pass would index: a call graph language, inside the indexed root.
    const root = this.workspaceIndexedRoot;
    if (!langFromPath(normalized) || (root !== null && !normalized.startsWith(`${root}/`))) return;
    this.changedFiles.set(normalized, eventType);
  }

  /** Re-extract the files changed since the workspace pass and their importers, and drop the deleted files. */
  private async applyChangedFiles(
    workspaceRoot: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
    skipPath?: string,
  ): Promise<void> {
    // An excluded file that was written stays out, as in the workspace pass; the auto-import declarations are read all the same.
    const isExcluded = createExclusionMatcher(workspaceRoot);
    const changed = [...this.changedFiles].filter(([file, eventType]) =>
      eventType === "delete" || !isExcluded(file) || isAutoImportDeclaration(path.relative(workspaceRoot, file)));
    this.changedFiles.clear();
    // Files whose callers are linked again. Go and Java call within a package without an import: only the index knows
    // those callers, read before their edges go.
    const relink = new Map(this.linkAgain);
    this.linkAgain.clear();
    for (const [filePath, eventType] of changed) {
      // A deleted file needs no caller pass: invalidateFile drops the edges to it.
      if (eventType === "delete") relink.delete(filePath);
      else relink.set(filePath, new Set([...relink.get(filePath) ?? [], ...indexer.getCallerFiles(filePath)]));
    }
    const mtime = Date.now();
    // Decorator rows that read these files, collected before the events drop or replace them (#414).
    const dependents = indexer.getDecoratorDependentFiles(
      changed.filter(([, eventType]) => eventType !== "create").map(([filePath]) => filePath),
      changed.filter(([, eventType]) => eventType === "create").map(([filePath]) => filePath),
    );
    const jobs: Array<{ filePath: string; lang: SupportedLang; mtime: number }> = [];
    let deletedSupported = false;
    for (const [filePath, eventType] of changed) {
      const lang = langFromPath(filePath);
      // show() has just extracted the active file.
      if (!lang || filePath === skipPath) continue;
      if (eventType === "delete") {
        indexer.invalidateFile(filePath);
        deletedSupported = true;
      } else jobs.push({ filePath, lang, mtime });
    }
    await this.extractAndIndexBatches(jobs, indexer, extractor, { done: 0, total: jobs.length });
    // A dependent deleted in this batch would get a marker for a missing file: it is left out.
    const skip = new Set(changed.map(([filePath]) => filePath));
    await this.reindexFiles(dependents.filter((file) => !skip.has(file)), workspaceRoot, indexer, extractor);
    // Importers resolved before the file existed or changed lost their edges to it: link them again, each once.
    const importers = relink.size > 0 ? await this.findImporters([...relink.keys()]).catch((): string[] => []) : [];
    const linked = new Set([...[...relink.values()].flatMap((callers) => [...callers]), ...importers.map((file) => normalizePath(file))]);
    const deleted = new Set(changed.filter(([, eventType]) => eventType === "delete").map(([filePath]) => filePath));
    await this.reindexFiles([...linked].filter((file) => !deleted.has(file)), workspaceRoot, indexer, extractor);
    // C# attribute identities depend on other files' declarations (R2-9); a skipped event runs no resolve.
    // Not resolveExternalEdges(): it deletes the stubs show() has not yet given import targets (indexImportTargets).
    // show() and withFreshIndex() resolve after this pass.
    if (jobs.length > 0 || deletedSupported) indexer.resolveCsharpAttributeIdentities();
  }

  /**
   * {@link indexImportTargets}, then the file again when a query resolved its stubs before their targets were indexed:
   * resolving deletes what it cannot link.
   */
  private async linkImportTargets(
    filePath: string,
    edges: readonly CallGraphEdge[],
    rootDir: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
  ): Promise<void> {
    const indexed = await this.indexImportTargets(edges, rootDir, indexer, extractor);
    if (this.disposed || indexed === 0 || hasProvisionalEdges(indexer, filePath)) return;
    const lang = indexer.getFileRecord(filePath)?.lang as SupportedLang | undefined;
    if (lang) await this.extractAndIndexFile(filePath, lang);
  }

  /**
   * Extract the workspace files the edges' `@@import:` stubs target when they are missing from the index or stale;
   * returns how many.
   */
  private async indexImportTargets(
    edges: readonly CallGraphEdge[],
    workspaceRoot: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
  ): Promise<number> {
    const targets = new Set<string>();
    for (const { targetId } of edges) {
      if (!targetId.startsWith("@@import:")) continue;
      const target = normalizePath((JSON.parse(targetId.slice(9)) as [string, string])[0]);
      // Same scope as the workspace pass: a file outside the root is never indexed.
      if (target.startsWith(`${workspaceRoot}/`)) targets.add(target);
    }
    if (targets.size === 0) return 0;
    const cutoffs = await getQueryFreshnessCutoffs(this.context.extensionPath);
    // Unsupported languages and missing files are skipped there.
    const { jobs } = await collectChangedFiles([...targets], (f) => indexer.getFileRecord(f), cutoffs, langFromPath, () => this.disposed);
    await this.extractAndIndexBatches(jobs, indexer, extractor, { done: 0, total: jobs.length });
    return jobs.length;
  }

  /** Extract files in parallel batches and insert them into the DB serially. */
  private async extractAndIndexBatches(
    jobs: Array<{ filePath: string; lang: SupportedLang; mtime: number }>,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
    progressState: { done: number; total: number },
  ): Promise<void> {
    // One pass reads each module and resolves each barrel re-export once, whatever the number of importers.
    const reads: DeclarationReads = new Map();
    for (let i = 0; i < jobs.length; i += EXTRACT_BATCH) {
      if (this.disposed) break;
      const batch = jobs.slice(i, i + EXTRACT_BATCH);
      // eslint-disable-next-line no-await-in-loop -- batches run one at a time: each is extracted in parallel, then committed in one DB transaction, with a dispose check and progress post between batches
      const results = await Promise.all(
        batch.map(async (job) => {
          try {
            return { job, extracted: await extractor.extractFile(job.filePath, job.lang, job.mtime, reads), ok: true as const };
          } catch (err: unknown) {
            this.recordNotIndexed(indexer, job, extractionFailure(err));
            return { job, extracted: null, ok: false as const };
          }
        }),
      );
      if (this.disposed) break;

      // Batch transaction: wrap all DB insertions for this EXTRACT_BATCH in a single transaction
      indexer.beginBatch();
      try {
        for (const r of results) {
          if (r.ok && r.extracted) {
            indexer.indexFile(r.extracted.nodes, r.extracted.edges, r.job.filePath, r.job.lang, r.job.mtime, r.extracted.decorators);
          }
          progressState.done++;
        }
        indexer.commitBatch();
      } catch (batchErr: unknown) {
        indexer.rollbackBatch();
        this.log(`[CallGraph] Batch commit failed, falling back to per-file: ${errorMessage(batchErr)}`);
        // Undo the progress counted in the try block — indexResultsOneByOne will re-count.
        progressState.done -= results.length;
        // Fallback: re-index failed batch file-by-file with individual transactions
        this.indexResultsOneByOne(results, indexer, progressState);
      }

      // Check the runtime flag so a silent background walk can be "upgraded"
      // to interactive mid-flight (indexWorkspacePromiseSilent set to false by show()).
      if (!this.indexWorkspacePromiseSilent) {
        const percent = Math.round(10 + (progressState.done / progressState.total) * 80);
        this.postMessage({
          type: "callGraphIndexing",
          status: "progress",
          percent,
          message: `Indexing workspace… ${progressState.done}/${progressState.total}`,
        });
      }

      // Yield the extension-host event loop between batches so VS Code navigation
      // (editor switching, typing, IntelliSense) stays responsive during indexing.
      // eslint-disable-next-line no-await-in-loop -- intentional yield to the extension-host event loop between batches
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** Fallback: index extraction results one file at a time (used when a batch transaction fails). */
  private indexResultsOneByOne(
    results: Array<{ job: { filePath: string; lang: SupportedLang; mtime: number }; extracted: ExtractionResult | null; ok: boolean }>,
    indexer: CallGraphIndexer,
    progressState: { done: number; total: number },
  ): void {
    for (const r of results) {
      if (r.ok && r.extracted) {
        try {
          indexer.indexFile(r.extracted.nodes, r.extracted.edges, r.job.filePath, r.job.lang, r.job.mtime, r.extracted.decorators);
        } catch {
          this.recordNotIndexed(indexer, r.job, "write failed");
        }
      }
      progressState.done++;
    }
  }

  /** Holds the cache lock so the CLI or MCP server waits instead of indexing too. */
  private async doIndexWorkspaceLocked(
    workspaceRoot: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
    skipPath?: string,
  ): Promise<void> {
    const cache = await this.getCache();
    const release = cache ? await cache.lock() : null;
    try {
      await this.doIndexWorkspace(workspaceRoot, indexer, extractor, skipPath);
    } finally {
      release?.();
    }
  }

  private async doIndexWorkspace(
    workspaceRoot: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
    skipPath?: string,
  ): Promise<void> {
    const collector = new SourceFileCollector({
      excludeNodeModules: true,
      yieldIntervalMs: 30,
      isCancelled: () => this.disposed,
    });

    const allFiles = await collector.collectAllSourceFiles(workspaceRoot);
    if (this.disposed) return;
    const callgraphFiles = allFiles
      .map(normalizePath)
      .filter((f) => langFromPath(f) !== null && f !== skipPath);

    const total = callgraphFiles.length;
    this.log(`[CallGraph] Workspace indexing: ${total} files to process`);

    // Phase 1 — batch stat to find changed files
    const queryFreshnessCutoffs = await getQueryFreshnessCutoffs(this.context.extensionPath);
    const { jobs, skipped } = await collectChangedFiles(
      callgraphFiles,
      (f) => indexer.getFileRecord(f),
      queryFreshnessCutoffs,
      langFromPath,
      () => this.disposed,
    );
    if (this.disposed) return;
    this.log(`[CallGraph] ${jobs.length} files need (re-)extraction`);

    // Phase 2 — parallel extraction + serial DB insertion
    const progressState = { done: skipped, total };
    const present = new Set([...callgraphFiles, ...(skipPath ? [skipPath] : [])]);
    const missing = indexer.getIndexedPaths().filter((f) => f.startsWith(`${normalizePath(workspaceRoot)}/`) && !present.has(f));
    if (skipped === 0) {
      // Nothing to keep: every file is extracted, so no caller is left to link again.
      this.linkAgain.clear();
      for (const filePath of missing) indexer.invalidateFile(filePath);
      await this.extractAndIndexBatches(jobs, indexer, extractor, progressState);
    } else {
      this.queueDiskChanges(missing, jobs.map((job) => job.filePath), indexer);
      await this.applyChangedFiles(workspaceRoot, indexer, extractor, skipPath);
      progressState.done = total;
    }
    if (this.disposed) return;
    this.workspaceIndexedRoot = workspaceRoot;
    this.log(`[CallGraph] Workspace indexing complete: ${progressState.done}/${total} files processed`);

    this.log("[CallGraph] Resolving cross-file edges…");
    const resolveStats = indexer.resolveExternalEdges();
    this.log(
      `[CallGraph] Cross-file edge resolution: resolved=${resolveStats.resolved} unresolved=${resolveStats.deleted}`,
    );

    // Persist before the active indexing operation releases the database.
    const cache = await this.getCache();
    if (cache) {
      try { cache.save({ callGraph: indexer.exportDb() }); }
      catch (err: unknown) { this.log(`[CallGraph] Failed to persist DB after indexing: ${errorMessage(err)}`); }
    }
  }

  /** What changed while VS Code was closed is applied as the file events it would have been. A newer event wins. */
  private queueDiskChanges(deleted: string[], extracted: string[], indexer: CallGraphIndexer): void {
    const events = new Map<string, EventType>(deleted.map((filePath) => [filePath, "delete"]));
    for (const filePath of extracted) events.set(filePath, indexer.getFileRecord(filePath) ? "change" : "create");
    for (const [filePath, eventType] of events) {
      if (!this.changedFiles.has(filePath)) this.changedFiles.set(filePath, eventType);
    }
  }

  /**
   * Resolve the most specific symbol node that contains the cursor line.
   * If the cursor is outside all node ranges, returns the first node.
   */
  private resolveRootNode<T extends { id: string; name: string; startLine: number; endLine: number }>(
    nodes: T[],
    cursorLine: number,
  ): T | null {
    if (nodes.length === 0) { return null; }
    const best = symbolAtLine(nodes, cursorLine);
    if (best) return best;
    void vscode.window.showInformationMessage(
      `Graph-It-Live: the cursor is outside every symbol; showing "${nodes[0].name}", the first one in the file.`,
    );
    return nodes[0];
  }

  // ---------------------------------------------------------------------------
  // T020 — callGraphOpenFile / T038 — callGraphSymbolFocus handlers
  // ---------------------------------------------------------------------------

  public handleWebviewMessage(msg: CallGraphWebviewCommand): void {
    if (this.disposed) return;
    if (msg.command === "callGraphOpenFile") {
      this.trackOperation(this.handleOpenFile(msg)).catch((err: unknown) => {
        this.log(`[CallGraph] openFile error: ${errorMessage(err)}`);
      });
    } else if (msg.command === "callGraphSymbolFocus") {
      this.trackOperation(this.handleSymbolFocus(msg)).catch((err: unknown) => {
        this.log(`[CallGraph] symbolFocus error: ${errorMessage(err)}`);
      });
    } else if (msg.command === "callGraphMounted") {
      // Webview message listener is now active — replay any buffered graph data
      // that was posted before the listener was registered (race on first open).
      if (this.pendingGraph) {
        const g = this.pendingGraph;
        this.pendingGraph = null;
        // Use postGraphData (not sendGraphToWebview) to avoid re-buffering and
        // triggering another callGraphMounted → sendGraphToWebview → callGraphMounted loop.
        this.postGraphData(g);
      }
    } else if (msg.command === "callGraphReady") {
      // Graph rendered successfully — telemetry / E2E test instrumentation only.
      // Do NOT replay here; that caused an infinite postMessage loop.
      this.log(
        `[CallGraph] Rendered ${msg.nodeCount} nodes, ${msg.edgeCount} edges`,
      );
      // Clear stale pending buffer now that we know the webview rendered.
      this.pendingGraph = null;
      // E2E observability: store render metrics as fields (readable via getContext command)
      // and also set VS Code context keys for `when` clause use.
      this.callGraphRenderCount += 1;
      this.callGraphNodeCount = msg.nodeCount;
      this.callGraphEdgeCount = msg.edgeCount;
      void vscode.commands.executeCommand("setContext", "graph-it-live.callGraphNodeCount", msg.nodeCount);
      void vscode.commands.executeCommand("setContext", "graph-it-live.callGraphEdgeCount", msg.edgeCount);
      void vscode.commands.executeCommand("setContext", "graph-it-live.callGraphRenderCount", this.callGraphRenderCount);
    } else if (msg.command === "callGraphDepthChanged") {
      this.handleDepthChanged(msg.depth);
    } else if (msg.command === "callGraphFilterChanged") {
      // T028: log for now; persistence is a future enhancement
      this.log(
        `[CallGraph] Filter changed: ${msg.filterType}=${msg.value} visible=${String(msg.visible)}`,
      );
    }
  }

  private async handleOpenFile(msg: CallGraphOpenFileCommand): Promise<void> {
    // Validate the URI is an absolute path (defence-in-depth against webview injection)
    if (!msg.uri || !path.isAbsolute(msg.uri)) {
      this.log(`[CallGraph] openFile: invalid URI "${msg.uri ?? ""}"`);
      return;
    }

    let doc: vscode.TextDocument;
    try {
      doc = await vscode.workspace.openTextDocument(vscode.Uri.file(msg.uri));
    } catch {
      await vscode.window.showErrorMessage(
        `Graph-It-Live: Could not open file: ${msg.uri}`,
      );
      return;
    }
    if (this.disposed) return;

    const position = new vscode.Position(msg.line, msg.character);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(position, position),
      preserveFocus: false,
      preview: true,
    });
  }

  /**
   * Handle depth-slider change from the webview.
   * Clamp to [1, MAX_DEPTH], re-query the neighbourhood at the new depth, and push
   * the updated graph to the webview.
   */
  private handleDepthChanged(depth: number): void {
    const clamped = Math.max(1, Math.min(MAX_DEPTH, Math.round(depth)));
    this.currentDepth = clamped;
    this.log(`[CallGraph] Depth changed to ${clamped}`);

    const indexer = this.indexer;
    const rootId = this.currentRootSymbolId;
    if (!indexer || !rootId) return;

    const result = queryNeighbourhood(indexer.getDb(), rootId, clamped);
    this.currentNeighbourhoodPaths = new Set(result.nodes.map((n) => n.path));
    this.sendGraphToWebview(result);
  }

  /**
   * T038: Handle symbol-focus click.
   * (a) Navigate VS Code to the symbol definition.
   * (b) Re-query the call graph centred on the clicked node and push it to the webview.
   */
  private async handleSymbolFocus(msg: CallGraphSymbolFocusCommand): Promise<void> {
    // Navigate to source
    await this.handleOpenFile({
      command: "callGraphOpenFile",
      uri: msg.path,
      line: msg.startLine,
      character: msg.startCol,
    });
    if (this.disposed) return;

    // Re-query the neighbourhood with the clicked node as new root
    const indexer = this.indexer;
    if (!indexer) return;

    const result = queryNeighbourhood(indexer.getDb(), msg.nodeId, this.currentDepth);
    this.currentRootSymbolId = msg.nodeId;
    const label = msg.nodeId.split(":").at(-2) ?? msg.nodeId;
    this.log(`[CallGraph] Recentered on "${label}" — ${result.nodes.length} nodes, ${result.edges.length} edges`);
    this.currentNeighbourhoodPaths = new Set(result.nodes.map((n) => n.path));
    this.sendGraphToWebview(result);
  }

  // ---------------------------------------------------------------------------
  // T024 — onDidSaveTextDocument live-refresh
  // ---------------------------------------------------------------------------

  private registerSaveListener(workspaceRoot: string): void {
    // Only one listener at a time — dispose() already handles cleanup of this.saveListener;
    // do NOT push to context.subscriptions here or it accumulates a dead entry per show() call.
    this.saveListener?.dispose();
    this.saveListener = vscode.workspace.onDidSaveTextDocument((doc) => {
      if (this.disposed) return;
      const savedPath = normalizePath(doc.uri.fsPath);
      if (this.currentNeighbourhoodPaths.has(savedPath)) {
        this.scheduleRefresh(savedPath, doc.languageId, workspaceRoot);
      } else if (/\.html?$/i.test(savedPath)) {
        this.refreshTemplateOwner(savedPath, workspaceRoot);
      }
    });
  }

  /** An external Vue `<template src>` was saved: refresh the shown `.vue` that reads it. */
  private refreshTemplateOwner(templatePath: string, workspaceRoot: string): void {
    this.trackOperation(this.templateOwner(templatePath, workspaceRoot)).then((owner) => {
      if (owner) this.scheduleRefresh(owner, "vue", workspaceRoot);
    }).catch((err: unknown) => {
      this.log(`[CallGraph] refresh error: ${errorMessage(err)}`);
    });
  }

  /**
   * The shown `.vue` reading an external template: the dependency index's importer, else the shown `.vue` whose
   * `<template src>` resolves to it. The index misses a `.vue` whose create event was lost or is late (#600).
   */
  private async templateOwner(templatePath: string, workspaceRoot: string): Promise<string | undefined> {
    const shown = [...this.currentNeighbourhoodPaths].flatMap((file) => {
      const readPath = /\.vue$/i.test(file) && this.openFolderPath(file, workspaceRoot);
      return readPath ? [{ file, readPath }] : [];
    });
    const importers = await this.findImporters([templatePath]).catch((): string[] => []);
    const indexed = importers.map((file) => normalizePath(file)).find((file) => shown.some((vue) => vue.file === file));
    if (indexed) return indexed;
    const target = normalizePath(templatePath);
    const sources = await Promise.all(shown.map(({ readPath }) => fs.promises.readFile(readPath, "utf8").catch(() => "")));
    return shown.find(({ readPath }, index) => {
      const src = TEMPLATE_SRC.exec(sources[index])?.[1];
      return src !== undefined && normalizePath(path.resolve(path.dirname(readPath), src)) === target;
    })?.file;
  }

  private scheduleRefresh(filePath: string, languageId: string, workspaceRoot: string): void {
    if (this.disposed) return;
    this.clearSaveDebounce();
    this.saveDebounceTimer = setTimeout(() => {
      this.trackOperation(this.refreshFile(filePath, languageId, workspaceRoot)).catch((err: unknown) => {
        this.log(`[CallGraph] refresh error: ${errorMessage(err)}`);
      });
    }, SAVE_DEBOUNCE_MS);
  }

  private clearSaveDebounce(): void {
    if (this.saveDebounceTimer !== null) {
      clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
    }
  }

  /**
   * Whether a new extraction adds, removes or moves a declaration of the file, or changes a return annotation:
   * indexFile then drops the callers' edges to the old ids, and a method called on a returned value may differ (#623).
   */
  private declarationsMoved(indexer: CallGraphIndexer, filePath: string, nodes: ExtractionResult["nodes"]): boolean {
    const before = this.nodeKeysOf(indexer, filePath);
    return nodes.length !== before.size || nodes.some((node) => !before.has(`${node.id}\0${node.returns ?? ""}`));
  }

  /** Each declaration of a file with its return annotation: what its importers' edges depend on. */
  private nodeKeysOf(indexer: CallGraphIndexer, filePath: string): Set<string> {
    const rows = indexer.getDb().exec("SELECT id, returns FROM nodes WHERE path = ?", [filePath])[0]?.values ?? [];
    return new Set(rows.map((row) => `${String(row[0])}\0${String(row[1])}`));
  }

  /** Extracts again the importers of a file and `callers`, the files the index linked to it before it changed. */
  private async reindexImporters(
    filePath: string,
    callers: readonly string[],
    workspaceRoot: string,
    indexer: CallGraphIndexer,
    extractor: GraphExtractor,
  ): Promise<void> {
    const importers = await this.findImporters([filePath]).catch(() => []);
    const listed = [...importers.map((file) => normalizePath(file)), ...callers];
    for (const importer of new Set(listed.flatMap((file) => this.openFolderPath(file, workspaceRoot) ?? []))) {
      const lang = langFromPath(importer);
      if (!lang || importer === filePath) continue;
      const mtime = Date.now();
      // eslint-disable-next-line no-await-in-loop -- importers are indexed one by one into the same database
      const extracted = await extractor.extractFile(importer, lang, mtime).catch((err: unknown) => extractionFailure(err)); // NOSONAR S9382 sequential DB writes
      if (this.disposed) return;
      this.indexOrRecord(indexer, { filePath: importer, lang, mtime }, extracted);
    }
  }

  /** The full path of a file the index lists, when it is in `workspaceRoot` or another open folder, links resolved. Read this path. */
  private openFolderPath(filePath: string, workspaceRoot: string): string | undefined {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    const resolved = normalizePath(path.resolve(normalizePath(filePath)));
    try {
      return [workspaceRoot, ...folders].some((folder) => isPathWithinRootCanonical(resolved, folder)) ? resolved : undefined;
    } catch {
      return undefined; // removed or unreadable meanwhile: left out, the others go on
    }
  }

  /** Extracts again files that did not change, so that what they read from a changed file follows it. */
  private async reindexFiles(files: readonly string[], workspaceRoot: string, indexer: CallGraphIndexer, extractor: GraphExtractor): Promise<void> {
    const mtime = Date.now();
    const jobs = files.flatMap((file) => {
      const lang = langFromPath(file);
      const filePath = lang && this.openFolderPath(file, workspaceRoot);
      return filePath ? [{ filePath, lang, mtime }] : [];
    });
    if (jobs.length > 0) await this.extractAndIndexBatches(jobs, indexer, extractor, { done: 0, total: jobs.length });
  }

  /** Writes one extraction, or records why the file is not indexed. */
  private indexOrRecord(indexer: CallGraphIndexer, job: IndexJob, extracted: ExtractionResult | IndexErrorReason): void {
    if (typeof extracted === "string") {
      this.recordNotIndexed(indexer, job, extracted);
      return;
    }
    try {
      indexer.indexFile(extracted.nodes, extracted.edges, job.filePath, job.lang, job.mtime, extracted.decorators);
    } catch {
      this.recordNotIndexed(indexer, job, "write failed");
    }
  }

  /**
   * A TS/JS file that could not be indexed keeps a marker row with a fixed reason (listed by notIndexedFiles);
   * the always-on output channel gets that reason only, never a path or the error message. Other languages
   * keep the plain skip.
   */
  private recordNotIndexed(indexer: CallGraphIndexer, job: IndexJob, reason: IndexErrorReason): void {
    this.log(`[CallGraph] A file was not indexed (${reason})`);
    if (!recordsIndexFailures(job.lang)) return;
    try {
      indexer.markNotIndexed(job.filePath, job.lang, reason);
    } catch {
      // The marker could not be written either: the file stays absent and the next pass retries it.
    }
  }

  private async refreshFile(filePath: string, languageId: string, workspaceRoot: string): Promise<void> {
    const lang = toSupportedLang(languageId) ?? langFromPath(filePath);
    if (!lang || !this.currentFilePath) { return; }

    const indexer = await this.ensureIndexer();
    if (this.disposed) return;
    // No invalidateFile() here — indexFile() handles atomic replacement of
    // outgoing edges while preserving incoming edges from other files.

    const extractor = this.ensureExtractor(workspaceRoot);
    const mtime = Date.now();
    const { nodes, edges, decorators } = await extractor.extractFile(filePath, lang, mtime);
    if (this.disposed) return;
    const moved = this.declarationsMoved(indexer, filePath, nodes);
    const callers = indexer.getCallerFiles(filePath);
    indexer.indexFile(nodes, edges, filePath, lang, mtime, decorators);
    await this.reindexFiles(indexer.getDecoratorDependentFiles([filePath], []), workspaceRoot, indexer, extractor);
    if (this.disposed) return;
    // The importers are extracted again to link to the new declarations.
    // shortcut: a callee that keeps its annotation but imports the type from elsewhere leaves its importers'
    // edges stale until they are saved; compare the resolved type if that shows up.
    if (moved) {
      await this.reindexImporters(filePath, callers, workspaceRoot, indexer, extractor);
      if (this.disposed) return;
    }

    // Re-resolve cross-file edges since this file may introduce or change call
    // stubs; this also recomputes the cycle flags of the whole graph.
    indexer.resolveExternalEdges();

    // Re-query using the saved root symbol and re-send the graph
    const rootId = this.currentRootSymbolId;
    if (rootId) {
      const result = queryNeighbourhood(indexer.getDb(), rootId, this.currentDepth);
      this.currentNeighbourhoodPaths = new Set(result.nodes.map((n) => n.path));
      this.sendGraphToWebview(result);
    }
  }
}
