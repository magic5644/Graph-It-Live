/**
 * Extension ↔ webview message protocol types.
 * Contains all message interfaces and union types for communication
 * between the VS Code extension host and the webview React app.
 */

import type {
  ArchitectureExtensionMessage,
  ArchitectureWebviewCommand,
} from "./architecture-types";
import type {
  CallGraphDepthChangedCommand,
  CallGraphFilterChangedCommand,
  CallGraphIndexingMessage,
  CallGraphMountedCommand,
  CallGraphOpenFileCommand,
  CallGraphReadyCommand,
  CallGraphSymbolFocusCommand,
  ShowCallGraphMessage,
} from "./callgraph-types";
import type { CommunityMode, GraphData } from "./graph-types";
import type {
    BreadcrumbPath,
    IntraFileGraph,
    SymbolDependency,
    SymbolInfo,
} from "./symbol-types";

export interface ShowGraphMessage {
  command: "updateGraph";
  filePath: string;
  /** `graph-it-live.showIntraProjectCycles`: draw C# cycles inside one project (#899); absent = false. */
  showIntraProjectCycles?: boolean;
  data: GraphData;
  expandAll?: boolean;
  isRefresh?: boolean;
  refreshReason?:
    | "manual"
    | "indexing"
    | "fileSaved"
    | "navigation"
    | "fileChange"
    | "usage-analysis"
    | "unknown";
  unusedDependencyMode?: "none" | "hide" | "dim";
  filterUnused?: boolean;
  showCommunities?: boolean;
  /** How nodeMetadata communities were computed, so the legend can say so. */
  communityMode?: CommunityMode;
  /** `graph-it-live.ignoreTypeImports`: hide the edges whose every import is type-only, live (#745). */
  hideTypeOnly?: boolean;
}

export interface OpenFileMessage {
  command: "openFile";
  path: string;
  line?: number;
}

export interface ExpandNodeMessage {
  command: "expandNode";
  nodeId: string;
  knownNodes: string[];
}

export interface SetExpandAllMessage {
  command: "setExpandAll";
  expandAll: boolean;
}

export interface CancelExpandNodeMessage {
  command: "cancelExpandNode";
  nodeId?: string;
}

export interface UpdateFilterMessage {
  command: "updateFilter";
  filterUnused: boolean;
  unusedDependencyMode: "none" | "hide" | "dim";
  /** `graph-it-live.ignoreTypeImports`: hide the edges whose every import is type-only, live (#745). */
  hideTypeOnly?: boolean;
  /** `graph-it-live.showIntraProjectCycles` live (#899); absent = false. */
  showIntraProjectCycles?: boolean;
}

export interface RefreshingMessage {
  command: "refreshing";
}

export interface RefreshGraphMessage {
  command: "refreshGraph";
}

export interface EnableUnusedFilterMessage {
  command: "enableUnusedFilter";
}

export interface DisableUnusedFilterMessage {
  command: "disableUnusedFilter";
}

export interface SelectSymbolMessage {
  command: "selectSymbol";
  symbolId: string | undefined;
}

export interface ExpandedGraphMessage {
  command: "expandedGraph";
  nodeId: string;
  data: GraphData;
}

export interface FindReferencingFilesMessage {
  command: "findReferencingFiles";
  nodeId: string;
  knownNodes?: string[];
}

export interface ReferencingFilesMessage {
  command: "referencingFiles";
  nodeId: string;
  data: GraphData;
}

export interface ClearReverseDependenciesMessage {
  command: "clearReverseDependencies";
}

export interface ExpansionProgressMessage {
  command: "expansionProgress";
  nodeId: string;
  status: "started" | "in-progress" | "completed" | "cancelled" | "error" | "skipped";
  processed?: number;
  total?: number;
  message?: string;
}

export interface IndexingProgressMessage {
  command: "indexingProgress";
  processed: number;
  total: number;
  status: "starting" | "indexing" | "complete" | "error" | "validating";
  message?: string;
}

export interface DrillDownMessage {
  command: "drillDown";
  filePath: string;
}

export interface ReadyMessage {
  command: "ready";
}

export interface SwitchModeMessage {
  command: "switchMode";
  mode: "file" | "symbol";
}

export interface SwitchViewModeMessage {
  command: "switchViewMode";
  mode: "file" | "list" | "symbol" | "architecture";
}

export interface WebviewLogMessage {
  command: "webviewLog";
  level: "debug" | "info" | "warn" | "error";
  message: string;
  args?: unknown[];
}

export interface EmptyStateMessage {
  command: "emptyState";
  reason: "no-file-open" | "no-workspace" | "analysis-error";
  message?: string;
}

export interface SymbolGraphMessage {
  command: "symbolGraph";
  filePath: string;
  isRefresh?: boolean;
  targetViewMode?: "symbol" | "list";
  graph: IntraFileGraph;
  breadcrumb: BreadcrumbPath;
  data?: {
    nodes: string[];
    edges: Array<{ source: string; target: string }>;
    symbolData?: { symbols: SymbolInfo[]; dependencies: SymbolDependency[] };
    incomingDependencies?: SymbolDependency[];
    referencingFiles?: string[];
    /** Set when the incoming-links scan did not cover every referencing file (a cap or a failed file): never a silent partial list. */
    incomingScan?: { scanned: number; total: number; failed: number };
    parentCounts?: Record<string, number>;
    nodeMetadata?: NonNullable<GraphData['nodeMetadata']>;
  };
}

export interface SymbolEmptyStateMessage {
  command: "symbolEmptyState";
  filePath: string;
  reason:
    | "lsp-unavailable"
    | "unsupported-file-type"
    | "empty-file"
    | "analysis-error";
  message: string;
}

export interface NavigateToSymbolMessage {
  command: "navigateToSymbol";
  filePath: string;
  line: number;
  symbolId?: string;
}

export interface ShowSymbolListMessage {
  type: "showSymbolList";
}

/** E2E driver (#958): the webview clicks the expand button of this file graph node, which tests cannot reach. */
export interface FileGraphControlsMessage {
  command: "fileGraphControls";
  /** One of the two is set: the node whose expand button to click, or the folder group to toggle (#960). */
  expand?: string;
  toggleGroup?: string;
}

/** E2E driver ack (#958): whether the webview found and clicked the expand button it was asked for. */
export interface FileGraphControlsResultMessage {
  command: "fileGraphControlsResult";
  /** The node the click was asked for, so a late ack of an earlier click is ignored. */
  expand?: string;
  toggleGroup?: string;
  clicked: boolean;
  /** Read-out on every ack (#960): the folder groups drawn and the file nodes visible. */
  groups?: { label: string; files: number; expanded: boolean }[];
  visibleFileNodes?: number;
}

/** The List or Symbol view was asked for a file it cannot list (a .NET project file, #960): the view says so. */
export interface ViewUnsupportedMessage {
  command: "viewUnsupported";
  /** Absolute, as `symbolGraph.filePath`. */
  filePath: string;
  requestedMode: "list" | "symbol";
  /** The toast sentence, with the workspace-relative file name escaped. */
  message: string;
}

export type ExtensionToWebviewMessage =
  | ShowGraphMessage
  | ViewUnsupportedMessage
  | ExpandedGraphMessage
  | FileGraphControlsMessage
  | ReferencingFilesMessage
  | ClearReverseDependenciesMessage
  | IndexingProgressMessage
  | SymbolGraphMessage
  | SymbolEmptyStateMessage
  | EmptyStateMessage
  | SetExpandAllMessage
  | ExpansionProgressMessage
  | UpdateFilterMessage
  | RefreshingMessage
  | ShowSymbolListMessage
  | SwitchViewModeMessage
  | ShowCallGraphMessage
  | CallGraphIndexingMessage
  | ArchitectureExtensionMessage;

export type WebviewToExtensionMessage =
  | OpenFileMessage
  | ExpandNodeMessage
  | SetExpandAllMessage
  | RefreshGraphMessage
  | FindReferencingFilesMessage
  | DrillDownMessage
  | NavigateToSymbolMessage
  | ReadyMessage
  | SwitchModeMessage
  | WebviewLogMessage
  | CancelExpandNodeMessage
  | FileGraphControlsResultMessage
  | EnableUnusedFilterMessage
  | DisableUnusedFilterMessage
  | SelectSymbolMessage
  | CallGraphOpenFileCommand
  | CallGraphReadyCommand
  | CallGraphDepthChangedCommand
  | CallGraphFilterChangedCommand
  | CallGraphSymbolFocusCommand
  | CallGraphMountedCommand
  | ArchitectureWebviewCommand;
