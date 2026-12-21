import React from "react";
import type {
    CallGraphExtensionMessage,
} from "../shared/callgraph-types";
import {
    getLogger,
    type ILogger,
    type LogLevel,
    setLoggerBackend,
} from "../shared/logger";
import {
    CommunityMode,
    EmptyStateMessage,
    ExpandedGraphMessage,
    ExpansionProgressMessage,
    ExtensionToWebviewMessage,
    GraphData,
    IntraFileGraph,
    ReferencingFilesMessage,
    ShowGraphMessage,
    SymbolDependency,
    SymbolGraphMessage,
    SymbolInfo,
    UpdateFilterMessage,
    ViewUnsupportedMessage,
    WebviewToExtensionMessage,
} from "../shared/types";
import { AtomicSymbolGraph } from "./components/AtomicSymbolGraph";
import { ArchitectureGraph } from "./components/architecture/ArchitectureGraph";
import { CytoscapeGraph } from "./components/cytoscape/CytoscapeGraph";
import { LoadingState } from "./components/LoadingState";
import { EXPANSION_TEXT } from "./components/reactflow/ExpansionOverlay";
import { SUPPORTED_SOURCE_EXTENSIONS } from "../shared/constants";
import ReactFlowGraph from "./components/ReactFlowGraph";
import { ProjectFileCard } from "./components/ProjectFileCard";
import SymbolCardView from "./components/SymbolCardView";
import { mergeGraphDataUnion } from "./utils/graphMerge";
import { normalizePath } from "./utils/path";
import { isExtensionMessageOrigin } from "./utils/messageOrigin";
import {
    applyUpdateGraph,
    isUpdateGraphNavigation,
} from "./utils/updateGraphReducer";

/** Logger instance for App */
const log = getLogger("App");

// VS Code API
interface VSCodeApi {
  postMessage(message: WebviewToExtensionMessage): void;
}

function createWebviewPostMessageLogger(
  prefix: string,
  level: LogLevel,
  post: (m: WebviewToExtensionMessage) => void,
): ILogger {
  let currentLevel: LogLevel = level;
  const priority: Record<LogLevel, number> = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
    none: 4,
  };

  const shouldLog = (l: LogLevel): boolean =>
    priority[l] >= priority[currentLevel];

  const formatArgs = (args: unknown[]): unknown[] =>
    args.map((a) => {
      if (a instanceof Error) {
        return { name: a.name, message: a.message, stack: a.stack };
      }
      return a;
    });

  const send = (l: LogLevel, message: string, args: unknown[]): void => {
    if (!shouldLog(l)) return;
    if (l === "none") return; // 'none' is not a valid WebviewLogMessage level
    try {
      post({
        command: "webviewLog",
        level: l,
        message: prefix ? `[${prefix}] ${message}` : message,
        args: formatArgs(args),
      });
    } catch {
      // no-op: avoid throwing from logging
    }
  };

  return {
    get level(): LogLevel {
      return currentLevel;
    },
    setLevel(l: LogLevel): void {
      currentLevel = l;
    },
    debug(message: string, ...args: unknown[]): void {
      send("debug", message, args);
    },
    info(message: string, ...args: unknown[]): void {
      send("info", message, args);
    },
    warn(message: string, ...args: unknown[]): void {
      send("warn", message, args);
    },
    error(message: string, ...args: unknown[]): void {
      send("error", message, args);
    },
  };
}

declare global {
  function acquireVsCodeApi(): VSCodeApi;
}

const vscode = (function () {
  try {
    return typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
  } catch {
    return null;
  }
})();

/** E2E driver (#958): a real click, acked with whether the button exists, so a node without one fails the test at once. */
function clickExpandButton(nodeId: string): void {
  const button = document.querySelector<HTMLButtonElement>(`.react-flow__node[data-id="${CSS.escape(normalizePath(nodeId))}"] button[aria-label="Expand node"]`);
  button?.click();
  vscode?.postMessage({ command: "fileGraphControlsResult", expand: nodeId, clicked: Boolean(button) });
}

const GROUP_READOUT_DELAY_MS = 300;

/** Folder groups drawn and file nodes visible, read from the DOM (#960). */
function readGroups(): { groups: { label: string; files: number; expanded: boolean }[]; visibleFileNodes: number } {
  const groups = [...document.querySelectorAll<HTMLButtonElement>("button[data-group-id]")].map((button) => ({
    label: button.dataset.groupLabel ?? "",
    files: Number(button.dataset.fileCount),
    expanded: button.getAttribute("aria-expanded") === "true",
  }));
  return { groups, visibleFileNodes: document.querySelectorAll(".react-flow__node-file").length };
}

/** E2E driver (#960): clicks the folder group `groupId`; an id that is no drawn group is acked `clicked: false`, never acted on. */
function toggleGroupButton(groupId: string): void {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button[data-group-id]")].find((candidate) => candidate.dataset.groupId === groupId);
  button?.click();
  // The click re-renders in a later task: read the groups once it settled.
  setTimeout(() => vscode?.postMessage({ command: "fileGraphControlsResult", toggleGroup: groupId, clicked: Boolean(button), ...readGroups() }), GROUP_READOUT_DELAY_MS);
}

/** How long the expansion overlay keeps its outcome (completed, cancelled, error, "No dependencies found"). */
export const EXPANSION_MESSAGE_MS = 3000;

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message?: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : "Unknown error",
    };
  }

  componentDidCatch(error: unknown) {
    log.error("Webview render crashed:", error);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          height: "100vh",
          color: "var(--vscode-editor-foreground)",
          fontFamily: "var(--vscode-font-family)",
          padding: "20px",
          textAlign: "center",
          gap: "12px",
        }}
      >
        <div style={{ fontSize: 16, fontWeight: 700 }}>
          Graph-It-Live: the webview hit an error
        </div>
        <div
          style={{
            fontSize: 12,
            color: "var(--vscode-descriptionForeground)",
            maxWidth: 520,
          }}
        >
          {this.state.message || "Unknown error"}
        </div>
        <button
          type="button"
          onClick={() => {
            try {
              vscode?.postMessage({
                command: "setExpandAll",
                expandAll: false,
              });
              vscode?.postMessage({ command: "refreshGraph" });
            } catch (e) {
              log.error("Failed to reset state before reload:", e);
            }
            globalThis.location.reload();
          }}
          style={{
            background: "var(--vscode-button-background)",
            color: "var(--vscode-button-foreground)",
            border: "1px solid var(--vscode-button-border, transparent)",
            borderRadius: 4,
            padding: "8px 12px",
            cursor: "pointer",
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          Reload the view
        </button>
      </div>
    );
  }
}

const App: React.FC = () => {
  const [graphData, setGraphData] = React.useState<GraphData | null>(null);
  const [currentFilePath, setCurrentFilePath] = React.useState<string>("");
  const currentFilePathRef = React.useRef<string>("");
  React.useEffect(() => {
    currentFilePathRef.current = currentFilePath;
  }, [currentFilePath]);
  const [emptyStateMessage, setEmptyStateMessage] = React.useState<
    string | null
  >(null);
  const [emptyStateReason, setEmptyStateReason] = React.useState<EmptyStateMessage["reason"] | null>(null);
  const [resetToken, setResetToken] = React.useState<number>(0);
  const [unusedDependencyMode, setUnusedDependencyMode] = React.useState<
    "none" | "hide" | "dim"
  >("none");
  const [filterUnused, setFilterUnused] = React.useState<boolean>(false);
  const [showCommunities, setShowCommunities] = React.useState<boolean>(true);
  const [hideTypeOnly, setHideTypeOnly] = React.useState<boolean>(false);
  const [showIntraProjectCycles, setShowIntraProjectCycles] = React.useState<boolean>(false);
  const [communityMode, setCommunityMode] = React.useState<CommunityMode>("path");
  const [layout, setLayout] = React.useState<
    "hierarchical" | "force" | "radial"
  >("hierarchical");
  const [symbolViewMode, setSymbolViewMode] = React.useState<"graph" | "list" | "atomic">(
    "atomic", // Default to Atomic Viz style!
  );
  const [showTypes, setShowTypes] = React.useState<boolean>(true);

  const handleExpandAllChange = React.useCallback((expand: boolean) => {
    setExpandAll(expand);
    if (vscode) {
      vscode.postMessage({ command: "setExpandAll", expandAll: expand });
    }
  }, []);

  // Notify extension that webview is ready on mount
  React.useEffect(() => {
    if (vscode) {
      setLoggerBackend({
        createLogger(prefix: string, level: LogLevel = "info"): ILogger {
          return createWebviewPostMessageLogger(prefix, level, (m) =>
            vscode.postMessage(m),
          );
        },
      });

      log.debug("App: Sending ready message to extension");
      vscode.postMessage({ command: "ready" });
    }
  }, []);
  const [viewMode, setViewMode] = React.useState<
    "file" | "list" | "symbol" | "references" | "callgraph" | "architecture"
  >("file");
  const [projectView, setProjectView] = React.useState<{ filePath: string; requestedMode: "list" | "symbol"; message: string } | null>(null);
  const [expandAll, setExpandAll] = React.useState<boolean>(false);
  // Toggle to show/hide parent/reference files for the current root file
  const [showParents, setShowParents] = React.useState<boolean>(false);

  const [symbolData, setSymbolData] = React.useState<
    { symbols: SymbolInfo[]; dependencies: SymbolDependency[] } | undefined
  >(undefined);
  const [incomingDependencies, setIncomingDependencies] = React.useState<
    SymbolDependency[]
  >([]);
  const [intraFileGraph, setIntraFileGraph] = React.useState<
    IntraFileGraph | undefined
  >(undefined);
  const [referencingFiles, setReferencingFiles] = React.useState<string[]>([]);
  const [incomingScan, setIncomingScan] = React.useState<
    NonNullable<SymbolGraphMessage["data"]>["incomingScan"]
  >(undefined);
  const [lastExpandedNode, setLastExpandedNode] = React.useState<string | null>(
    null,
  );
  type ExpansionSlot = {
    nodeId: string;
    status: "started" | "in-progress" | "completed" | "cancelled" | "error" | "skipped";
    processed?: number;
    total?: number;
    message?: string;
  };
  const [expansionState, setExpansionState] = React.useState<ExpansionSlot | null>(null);
  // error/skipped notice: kept apart from the transient progress so another node's progress cannot erase it
  const [expansionNotice, setExpansionNotice] = React.useState<ExpansionSlot | null>(null);

  const clearExpansionTimeoutRef = React.useRef<ReturnType<
    typeof setTimeout
  > | null>(null);

  React.useEffect(() => {
    return () => {
      if (clearExpansionTimeoutRef.current) {
        clearTimeout(clearExpansionTimeoutRef.current);
        clearExpansionTimeoutRef.current = null;
      }
    };
  }, []);

  // Handler for updateFilter message
  const handleUpdateFilterMessage = React.useCallback(
    (message: UpdateFilterMessage) => {
      log.debug("App: Received updateFilter message", {
        filterUnused: message.filterUnused,
        unusedDependencyMode: message.unusedDependencyMode,
      });
      if (message.filterUnused !== undefined) {
        setFilterUnused(message.filterUnused);
      }
      if (message.unusedDependencyMode) {
        setUnusedDependencyMode(message.unusedDependencyMode);
      }
      if (message.hideTypeOnly !== undefined) {
        setHideTypeOnly(message.hideTypeOnly);
      }
      if (message.showIntraProjectCycles !== undefined) {
        setShowIntraProjectCycles(message.showIntraProjectCycles);
      }
    },
    [],
  );

  // Handler for updateGraph message
  const handleUpdateGraphMessage = React.useCallback(
    (message: ShowGraphMessage) => {
      const previousFilePath = currentFilePathRef.current;
      const isNavigation = isUpdateGraphNavigation(
        previousFilePath,
        message.filePath,
      );

      if (!message.isRefresh || isNavigation) {
        setProjectView(null);
        // Don't override callgraph or architecture viewMode — they stay visible
        // until the user explicitly navigates back.
        if (viewModeRef.current !== "callgraph" && viewModeRef.current !== "architecture") {
          setViewMode("file");
        }
        setSymbolData(undefined);
        setIntraFileGraph(undefined);
        setShowParents(false);
        setReferencingFiles([]);
        setLastExpandedNode(null);
        setResetToken((v) => v + 1);
      }

      if (message.isRefresh && message.refreshReason === "manual") {
        setLastExpandedNode(null);
        setExpansionState(null);
        setExpansionNotice(null);
        setResetToken((v) => v + 1);
      }

      log.debug("App: Received updateGraph message:", {
        filePath: message.filePath,
        nodes: message.data.nodes?.length || 0,
        edges: message.data.edges?.length || 0,
        expandAll: message.expandAll,
      });
      setGraphData((current) =>
        applyUpdateGraph(current, previousFilePath, message),
      );
      setCurrentFilePath(message.filePath);
      setEmptyStateMessage(null);

      // CRITICAL: Synchronize expandAll state with extension's persisted state
      // This ensures the webview button reflects the actual state on first render
      if (message.expandAll !== undefined) {
        setExpandAll(message.expandAll);
      }
      if (message.unusedDependencyMode !== undefined) {
        setUnusedDependencyMode(message.unusedDependencyMode);
      }
      if (message.filterUnused !== undefined) {
        log.debug(
          "App: updateGraph setting filterUnused to",
          message.filterUnused,
        );
        setFilterUnused(message.filterUnused);
      }
      if (message.showCommunities !== undefined) {
        setShowCommunities(message.showCommunities);
      }
      if (message.hideTypeOnly !== undefined) {
        setHideTypeOnly(message.hideTypeOnly);
      }
      if (message.showIntraProjectCycles !== undefined) {
        setShowIntraProjectCycles(message.showIntraProjectCycles);
      }
      if (message.communityMode !== undefined) {
        setCommunityMode(message.communityMode);
      }
    },
    [],
  );

  // A project file asked for in the List or Symbol view (#960): the view stays, the card explains.
  const handleViewUnsupported = React.useCallback((message: ViewUnsupportedMessage) => {
    setViewMode(message.requestedMode);
    setSymbolViewMode(message.requestedMode === "list" ? "list" : "atomic");
    setProjectView({ filePath: message.filePath, requestedMode: message.requestedMode, message: message.message });
  }, []);

  // Handler for symbolGraph message
  const handleSymbolGraphMessage = React.useCallback(
    (message: SymbolGraphMessage) => {
      setProjectView(null);
      // Switch to target mode if specified, otherwise auto-detect
      if (message.targetViewMode) {
        setViewMode(message.targetViewMode);
        if (message.targetViewMode === "list") {
          setSymbolViewMode("list");
        } else {
          setSymbolViewMode("atomic"); // Use Atomic Viz style by default
        }
      } else if (!message.isRefresh && viewMode === "file") {
        // Default behavior: switch to symbol mode for new drill-downs
        setViewMode("symbol");
      }
      // Cleared on every symbolGraph message without it: no stale notice after a file switch.
      setIncomingScan(message.data?.incomingScan);
      if (message.data) {
        setGraphData(message.data);
        if (message.data.symbolData) {
          setSymbolData(
            message.data.symbolData as {
              symbols: SymbolInfo[];
              dependencies: SymbolDependency[];
            },
          );
        }
        setReferencingFiles(message.data.referencingFiles || []);
        // Store incoming dependencies for later use
        if (message.data.incomingDependencies) {
          setIncomingDependencies(message.data.incomingDependencies);
        } else {
          setIncomingDependencies([]);
        }
      }
      // Store intra-file call graph (call edges + cycles)
      if (message.graph && message.graph.nodes.length > 0) {
        setIntraFileGraph(message.graph);
      } else {
        setIntraFileGraph(undefined);
      }
      setCurrentFilePath(message.filePath);
    },
    [viewMode],
  );

  // Handler for expandedGraph message
  const handleExpandedGraphMessage = React.useCallback(
    (message: ExpandedGraphMessage) => {
      setGraphData((current) => {
        const merged = current ? mergeGraphDataUnion(current, message.data) : message.data;
        // The expanded node is analysed now: it keeps a button only if it has dependencies (#958).
        const expanded = normalizePath(message.nodeId);
        return { ...merged, unexpandedNodes: merged.unexpandedNodes?.filter((node) => normalizePath(node) !== expanded) };
      });
      setLastExpandedNode(message.nodeId);
    },
    [],
  );

  // Store viewMode and graphData in refs to avoid re-render cascade (per copilot-instructions.md)
  const viewModeRef = React.useRef(viewMode);
  const graphDataRef = React.useRef(graphData);
  React.useEffect(() => {
    viewModeRef.current = viewMode;
    graphDataRef.current = graphData;
  }, [viewMode, graphData]);

  // Handler for clearReverseDependencies message
  const handleClearReverseDependencies = React.useCallback(() => {
    log.debug("App: Received clearReverseDependencies message");
    // Clear referencing files and hide parents
    setReferencingFiles([]);
    setShowParents(false);
    // Refresh the graph to remove added nodes/edges
    if (vscode) {
      vscode.postMessage({
        command: "refreshGraph",
      });
    }
  }, []);

  // Handler for referencingFiles message
  const handleReferencingFilesMessage = React.useCallback(
    (message: ReferencingFilesMessage) => {
      log.debug(
        "App: Received referencingFiles message for",
        message.nodeId,
        "nodes:",
        message.data.nodes.length,
        "edges:",
        (message.data.edges || []).length,
      );
      const files = message.data.nodes.filter(
        (n: string) => n !== message.nodeId,
      );
      setReferencingFiles(files);

      const currentViewMode = viewModeRef.current;
      const currentGraphData = graphDataRef.current;

      if (currentViewMode === "file" && currentGraphData) {
        const newNodes = files.filter(
          (f: string) => !currentGraphData.nodes.includes(f),
        );
        const newEdges = files.map((f: string) => ({
          source: f,
          target: message.nodeId,
        }));
        const newLabels: Record<string, string> = {};
        newNodes.forEach((f: string) => {
          newLabels[f] = f.split("/").pop() || f;
        });

        if (newNodes.length > 0 || newEdges.length > 0) {
          const mergedParentCounts = {
            ...currentGraphData.parentCounts,
            ...message.data.parentCounts,
          };
          const updatedData: GraphData = {
            nodes: [...new Set([...currentGraphData.nodes, ...newNodes])],
            edges: [
              ...currentGraphData.edges,
              ...newEdges.filter(
                (e) =>
                  !currentGraphData.edges.some(
                    (ge) => ge.source === e.source && ge.target === e.target,
                  ),
              ),
            ],
            nodeLabels: { ...currentGraphData.nodeLabels, ...newLabels },
            // Referencing files add parents only: the nodes left unanalysed keep their expand button (#958).
            unexpandedNodes: currentGraphData.unexpandedNodes,
            unusedEdges: [
              ...new Set([
                ...(currentGraphData.unusedEdges || []),
                ...(message.data.unusedEdges || []),
              ]),
            ],
          };

          // Only include parentCounts if we have any counts to merge
          if (Object.keys(mergedParentCounts).length > 0) {
            updatedData.parentCounts = mergedParentCounts;
          }

          // Merge nodeMetadata (communityId) so cluster grouping survives
          // this on-demand referencing-file merge (GH #122) — dropping this
          // loses all cluster colors, not just for the newly-added nodes.
          const mergedNodeMetadata = {
            ...currentGraphData.nodeMetadata,
            ...message.data.nodeMetadata,
          };
          if (Object.keys(mergedNodeMetadata).length > 0) {
            updatedData.nodeMetadata = mergedNodeMetadata;
          }

          setGraphData(updatedData);
        }
        // Show parents when we receive referencing files (explicitly requested)
        setShowParents(true);
      }
    },
    [],
  ); // No state/callback deps - prevents re-render cascade

  // Handle empty state message
  const handleEmptyStateMessage = React.useCallback((message: EmptyStateMessage) => {
    setEmptyStateMessage(message.message || "No file is currently open");
    setEmptyStateReason(message.reason);
    setGraphData((current) =>
      message.reason === "no-file-open" ? current : null,
    );
    if (message.reason !== "no-file-open") {
      setCurrentFilePath("");
    }
  }, []);

  // Handle view mode switching
  const handleSwitchViewMode = React.useCallback((mode: string) => {
    log.debug("App: Received switchViewMode message:", mode);
    setProjectView(null);
    if (mode === "list") {
      setViewMode("list");
      setSymbolViewMode("list");
    } else if (mode === "symbol") {
      setViewMode("symbol");
      setSymbolViewMode("graph");
    } else if (mode === "file" || mode === "architecture") {
      setViewMode(mode);
    }
  }, []);

  // Handle expand all toggle
  const handleSetExpandAll = React.useCallback((expandAll: boolean) => {
    log.debug("App: Received setExpandAll message:", expandAll);
    setExpandAll(expandAll);
    if (expandAll) {
      setExpansionState({
        nodeId: "expandAll",
        status: "in-progress",
        processed: undefined,
        total: undefined,
        message: EXPANSION_TEXT.expandingAll,
      });
    } else {
      setExpansionState(null);
      setExpansionNotice(null);
    }
  }, []);

  // Handle expansion progress updates
  const handleExpansionProgress = React.useCallback((message: ExpansionProgressMessage) => {
    if (clearExpansionTimeoutRef.current) {
      clearTimeout(clearExpansionTimeoutRef.current);
      clearExpansionTimeoutRef.current = null;
    }

    const slot: ExpansionSlot = {
      nodeId: message.nodeId,
      status: message.status,
      processed: message.processed,
      total: message.total,
      message: message.message,
    };

    // error and skipped stay until Dismiss: the user must read why (#960)
    if (message.status === "error" || message.status === "skipped") {
      setExpansionNotice(slot);
      setExpansionState((prev) => (prev?.nodeId === message.nodeId ? null : prev));
      return;
    }

    // a new progress for the same node supersedes its notice
    setExpansionNotice((prev) => (prev?.nodeId === message.nodeId ? null : prev));
    setExpansionState(slot);
    if (message.status === "completed" || message.status === "cancelled") {
      clearExpansionTimeoutRef.current = setTimeout(() => {
        setExpansionState(null);
        clearExpansionTimeoutRef.current = null;
      }, EXPANSION_MESSAGE_MS);
    }
  }, []);



  React.useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isExtensionMessageOrigin(event.origin)) return;
      const message = event.data as ExtensionToWebviewMessage;

      // Handle messages with 'type' property (legacy)
      if ('type' in message && message.type === 'showSymbolList') {
        log.debug('Received showSymbolList message (not implemented)');
        return;
      }

      // Call graph messages use 'type' property — CytoscapeGraph is always
      // mounted and handles its own rendering via its own window.message listener.
      // Only switch viewMode to 'callgraph' when the user explicitly triggers
      // Show Call Graph (status === 'started'). Subsequent progress/complete
      // messages and showCallGraph data replays must NOT override the current
      // viewMode so the toolbar can switch away without being hijacked.
      if ('type' in message) {
        const cgMsg = message as CallGraphExtensionMessage;
        if (cgMsg.type === 'callGraphIndexing' && cgMsg.status === 'started') {
          setViewMode('callgraph');
        }
        // CytoscapeGraph's own listener processes all callGraph* messages.
        return;
      }

      // All other messages use 'command' property
      if (!('command' in message)) {
        log.warn('Unknown message format:', message);
        return;
      }

      switch (message.command) {
        case "updateGraph":
          handleUpdateGraphMessage(message);
          break;
        case "updateFilter":
          handleUpdateFilterMessage(message);
          break;
        case "emptyState":
          handleEmptyStateMessage(message);
          break;
        case "symbolGraph":
          handleSymbolGraphMessage(message);
          break;
        case "expandedGraph":
          handleExpandedGraphMessage(message);
          break;
        case "fileGraphControls":
          if (message.toggleGroup === undefined) {
            if (message.expand !== undefined) clickExpandButton(message.expand);
          } else {
            toggleGroupButton(message.toggleGroup);
          }
          break;
        case "viewUnsupported":
          handleViewUnsupported(message);
          break;
        case "referencingFiles":
          handleReferencingFilesMessage(message);
          break;
        case "clearReverseDependencies":
          handleClearReverseDependencies();
          break;
        case "switchViewMode":
          handleSwitchViewMode(message.mode);
          break;
        case "setExpandAll":
          handleSetExpandAll(message.expandAll);
          break;
        case "expansionProgress":
          handleExpansionProgress(message);
          break;

      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [
    handleViewUnsupported,
    handleUpdateGraphMessage,
    handleSymbolGraphMessage,
    handleExpandedGraphMessage,
    handleReferencingFilesMessage,
    handleClearReverseDependencies,
    handleEmptyStateMessage,
    handleSwitchViewMode,
    handleSetExpandAll,
    handleExpansionProgress,
  ]);

  const handleNodeClick = (path: string, line?: number) => {
    if (vscode) {
      vscode.postMessage({
        command: "openFile",
        path,
        line, // Navigate to specific line for symbol nodes
      });
    }
  };

  const handleDrillDown = (path: string) => {
    if (vscode) {
      vscode.postMessage({
        command: "drillDown",
        filePath: path,
      });
    }
  };

  const handleHighlight = (symbolId: string) => {
    // Highlight is handled locally in ReactFlowGraph.tsx via computeRelatedNodes
    // No need to send message to extension - the highlighting is purely visual
    log.debug("App: Symbol highlighted locally:", symbolId);
  };

  const handleSwitchMode = (mode: "file" | "symbol") => {
    log.debug("App: Switching to mode:", mode);
    if (vscode) {
      vscode.postMessage({
        command: "switchMode",
        mode,
      });
    }
  };

  const handleRefresh = () => {
    log.debug("App: Refresh button clicked");
    if (vscode) {
      setResetToken((v) => v + 1);
      vscode.postMessage({
        command: "refreshGraph",
      });
    }
  };

  const handleFindReferences = (path: string) => {
    log.debug(
      "App: Find references clicked for:",
      path,
      "showParents:",
      showParents,
      "referencingFilesCount:",
      referencingFiles.length,
    );

    if (showParents) {
      // If parents are currently visible, just hide them (no need to re-fetch)
      setShowParents(false);
    } else if (referencingFiles.length === 0) {
      // We haven't fetched referencing files yet, request them from the extension
      // IMPORTANT: Don't toggle showParents yet - wait for the response
      if (vscode) {
        const normalizedId = normalizePath(path);
        const knownNodes = new Set<string>(
          (graphData?.nodes ?? []).map((node) => normalizePath(node)),
        );
        (graphData?.edges ?? []).forEach((edge) => {
          knownNodes.add(normalizePath(edge.source));
          knownNodes.add(normalizePath(edge.target));
        });
        knownNodes.add(normalizedId);

        vscode.postMessage({
          command: "findReferencingFiles",
          nodeId: normalizedId,
          knownNodes: Array.from(knownNodes),
        });
      }
      // handleReferencingFilesMessage will set showParents=true when data arrives
    } else {
      // We already have the data, just toggle visibility
      setShowParents(true);
    }
  };

  const handleDismissExpansion = React.useCallback(() => setExpansionNotice(null), []);

  const handleCancelExpansion = (nodeId?: string) => {
    if (!vscode) return;
    vscode.postMessage({
      command: "cancelExpandNode",
      nodeId,
    });
    setExpansionState((prev) =>
      prev ? { ...prev, status: "cancelled" } : prev,
    );
  };

  const handleExpandNode = (nodeId: string) => {
    if (!vscode || !graphData) return;

    const normalizedId = normalizePath(nodeId);
    const knownNodes = new Set<string>(
      (graphData.nodes || []).map((n) => normalizePath(n)),
    );
    (graphData.edges || []).forEach((edge) => {
      knownNodes.add(normalizePath(edge.source));
      knownNodes.add(normalizePath(edge.target));
    });

    vscode.postMessage({
      command: "expandNode",
      nodeId: normalizedId,
      knownNodes: Array.from(knownNodes),
    });
  };

  // Lightweight overlay when expandAll is toggled locally (no backend progress events)
  // Must NOT depend on `expansionState`, otherwise it can loop (setState → effect rerun → setState...).
  React.useEffect(() => {
    if (clearExpansionTimeoutRef.current) {
      clearTimeout(clearExpansionTimeoutRef.current);
      clearExpansionTimeoutRef.current = null;
    }

    if (!expandAll) {
      setExpansionState((prev) => (prev?.nodeId === "expandAll" ? null : prev));
      return;
    }

    setExpansionState((prev) => {
      if (prev?.nodeId === "expandAll") return prev;
      return {
        nodeId: "expandAll",
        status: "in-progress",
        message: EXPANSION_TEXT.expandingAll,
      };
    });

    clearExpansionTimeoutRef.current = setTimeout(() => {
      setExpansionState((prev) => (prev?.nodeId === "expandAll" ? null : prev));
      clearExpansionTimeoutRef.current = null;
    }, 2000);

    return () => {
      if (clearExpansionTimeoutRef.current) {
        clearTimeout(clearExpansionTimeoutRef.current);
        clearExpansionTimeoutRef.current = null;
      }
    };
  }, [expandAll]);

  const projectViewShown = projectView !== null && (viewMode === "list" || viewMode === "symbol");

  // The architecture view is workspace-wide: it needs no file graph.
  if (!graphData && viewMode !== "architecture" && !projectView) {
    return (
      <div style={{ height: "100vh" }}>
        <LoadingState message={emptyStateMessage || "Waiting for graph data..."}>
          {emptyStateMessage && emptyStateReason === "no-file-open" && (
            <div style={{ fontSize: "12px", marginTop: "8px", opacity: 0.8 }}>
              💡 Tip: open a {SUPPORTED_SOURCE_EXTENSIONS.map((ext) => `.${ext}`).join(", ")} file to see
              its dependency graph
            </div>
          )}
        </LoadingState>
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <div style={{ width: "100vw", height: "100vh", position: "relative" }}>
        {emptyStateMessage && viewMode !== "architecture" && (
          <div
            style={{
              position: "absolute",
              top: 12,
              left: 12,
              right: 12,
              zIndex: 2000,
              pointerEvents: "none",
              display: "flex",
              justifyContent: "center",
            }}
          >
            <div
              style={{
                background: "var(--vscode-editor-background)",
                border: "1px solid var(--vscode-widget-border)",
                color: "var(--vscode-descriptionForeground)",
                borderRadius: 6,
                padding: "6px 10px",
                fontSize: 12,
                maxWidth: 640,
                textAlign: "center",
                boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
              }}
            >
              {emptyStateMessage}
            </div>
          </div>
        )}


        {viewMode === "symbol" && incomingScan && (
          <output
            data-testid="incoming-scan-notice"
            style={{
              position: "absolute",
              bottom: 40,
              left: 12,
              zIndex: 2000,
              background: "var(--vscode-editor-background)",
              border: "1px solid var(--vscode-widget-border)",
              color: "var(--vscode-descriptionForeground)",
              borderRadius: 6,
              padding: "6px 10px",
              fontSize: 12,
            }}
          >
            {`Incoming links: scanned ${incomingScan.scanned} of ${incomingScan.total} referencing files (${incomingScan.failed} failed)`}
          </output>
        )}

        {projectViewShown && projectView && (
          <ProjectFileCard
            message={projectView.message}
            onShowFileView={() => {
              setProjectView(null);
              setViewMode("file");
              handleSwitchMode("file");
            }}
          />
        )}

        {/* Symbol List View for List Mode (dedicated mode) */}
        {!projectViewShown && viewMode === "list" && symbolData && (
          <SymbolCardView
            filePath={currentFilePath}
            symbols={symbolData.symbols}
            dependencies={symbolData.dependencies}
            referencingFiles={referencingFiles}
            showTypes={showTypes}
            filterUnused={filterUnused}
            onShowTypesChange={setShowTypes}
            onSymbolClick={(id, line) => handleNodeClick(id, line)}
            onNavigateToFile={(path) => handleDrillDown(path)}
            onBack={() => setViewMode("file")}
            onSwitchToGraphView={() => {
              setSymbolViewMode("graph");
              setViewMode("symbol");
            }}
            onRefresh={handleRefresh}
            onToggleFilterUnused={() => {
              if (vscode) {
                vscode.postMessage({
                  command: filterUnused
                    ? "disableUnusedFilter"
                    : "enableUnusedFilter",
                });
              }
            }}
          />
        )}

        {/* ReactFlow Graph (Handles both File and Symbol modes) */}
        {!projectViewShown && (viewMode === "file" ||
          (viewMode === "symbol" && symbolViewMode === "graph")) && (
          <ReactFlowGraph
            key={`${normalizePath(currentFilePath)}:${resetToken}:${viewMode}`}
            data={graphData}
            currentFilePath={currentFilePath}
            onNodeClick={(path) => handleNodeClick(path)}
            onDrillDown={handleDrillDown}
            onHighlight={handleHighlight}
            onFindReferences={handleFindReferences}
            onExpandNode={handleExpandNode}
            autoExpandNodeId={lastExpandedNode}
            showParents={showParents}
            onToggleParents={(path) => handleFindReferences(path)}
            expandAll={expandAll}
            onExpandAllChange={handleExpandAllChange}
            onRefresh={handleRefresh}
            onSwitchToSymbol={() => handleSwitchMode("symbol")}
            onSwitchToListView={() => setSymbolViewMode("list")}
            expansionState={expansionState}
            expansionNotice={expansionNotice}
            onCancelExpand={handleCancelExpansion}
            onDismissExpansion={handleDismissExpansion}
            resetToken={resetToken}
            unusedDependencyMode={unusedDependencyMode}
            filterUnused={filterUnused}
            showCommunities={showCommunities}
            hideTypeOnly={hideTypeOnly}
            showIntraProjectCycles={showIntraProjectCycles}
            communityMode={communityMode}
            mode={viewMode as "file" | "symbol"}
            symbolData={symbolData}
            layout={layout}
            onLayoutChange={(l) => setLayout(l)}
          />
        )}

        {/* Atomic Viz Style Symbol Graph */}
        {!projectViewShown && viewMode === "symbol" && symbolViewMode === "atomic" && symbolData && (
          <AtomicSymbolGraph
            filePath={currentFilePath}
            symbols={symbolData.symbols}
            dependencies={symbolData.dependencies}
            incomingDependencies={incomingDependencies}
            intraFileGraph={intraFileGraph}
            onNodeClick={(id, line) => handleNodeClick(id, line)}
          />
        )}

        {/* Symbol List View */}
        {!projectViewShown && viewMode === "symbol" && symbolViewMode === "list" && symbolData && (
          <SymbolCardView
            filePath={currentFilePath}
            symbols={symbolData.symbols}
            dependencies={symbolData.dependencies}
            referencingFiles={referencingFiles}
            showTypes={showTypes}
            filterUnused={filterUnused}
            onShowTypesChange={setShowTypes}
            onSymbolClick={(id, line) => handleNodeClick(id, line)}
            onNavigateToFile={(path) => handleDrillDown(path)}
            onBack={() => setViewMode("file")}
            onSwitchToGraphView={() => setSymbolViewMode("graph")}
            onRefresh={handleRefresh}
            onToggleFilterUnused={() => {
              if (vscode) {
                vscode.postMessage({
                  command: filterUnused
                    ? "disableUnusedFilter"
                    : "enableUnusedFilter",
                });
              }
            }}
          />
        )}

        {/* Call Graph — always rendered so CytoscapeGraph's message listener is
            active from app startup, eliminating the mount-timing race condition
            where showCallGraph / callGraphIndexing messages arrive before the
            listener is registered. Visibility is controlled via display:none. */}
        <div style={{
          width: "100%", height: "100%", position: "relative",
          display: viewMode === "callgraph" ? "block" : "none",
        }}>

          <CytoscapeGraph
            postMessage={(msg: unknown) => vscode?.postMessage(msg as WebviewToExtensionMessage)}
          />
        </div>

        {viewMode === "architecture" && (
          <ArchitectureGraph postMessage={(msg) => vscode?.postMessage(msg)} />
        )}
      </div>
    </ErrorBoundary>
  );
};

export default App;
