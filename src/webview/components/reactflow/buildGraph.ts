import type { Edge, Node } from "reactflow";
import { MAX_OWNERS_PER_FILE, cycleEdgesByKind, cycleEdgesByScope, type FileOwnerMap } from "../../../shared/cycleUtils";
import { getLogger } from "../../../shared/logger";
import type {
  GraphData,
  GraphEdge,
  SymbolDependency,
  SymbolInfo,
} from "../../../shared/types";
import {
  createEdgeStyle as createEdgeStyleUtil,
  nodeHeight,
} from "../../utils/nodeUtils";
import { normalizePath } from "../../utils/path";
import type { FileNodeData } from "./FileNode";
import { groupContainsEdges, type GroupNodeData, type GroupingSummary } from "./groupContains";
import { calculateNodeWidth, layoutGraph } from "./layout";
import type { SymbolNodeData } from "./SymbolNode";

/** Logger instance for buildGraph */
const log = getLogger("buildGraph");

const NO_GROUPS: ReadonlySet<string> = new Set();
const NO_GROUPING: GroupingSummary = { active: false, available: false, projects: 0, files: 0, groups: 0, project: '' };
const GROUP_NODE_WIDTH = 200;
const GROUP_NODE_HEIGHT = 40;

export type UnusedDependencyMode = "none" | "hide" | "dim";

export const GRAPH_LIMITS = {
  MAX_RENDER_NODES: 400,
  MAX_PROCESS_EDGES: 20000,
  MAX_RENDER_EDGES: 1500,
  MAX_DAGRE_NODES: 350,
} as const;

export interface BuildGraphCallbacks {
  onNodeClick: (path: string, line?: number) => void;
  onDrillDown: (path: string) => void;
  onFindReferences: (path: string) => void;
  onToggleParents?: (path: string) => void;
  onToggle: (path: string) => void;
  /** Show or hide the files of a folder group (#960). */
  onToggleGroup?: (groupId: string) => void;
  onExpandRequest: (path: string) => void;
  selectedNodeId?: string | null;
  onHighlight?: (symbolId: string) => void; // Étape 4: Highlight callback for symbol double-click
}

type GraphNodeData = FileNodeData | SymbolNodeData | GroupNodeData;

export interface BuildGraphResult {
  nodes: Node<GraphNodeData>[];
  edges: Edge[];
  /** Folder grouping of big project files: banner counts (#960). */
  grouping: GroupingSummary;
  cycles: Set<string>;
  /** Files that sit on a legal C# cycle inside one project (#899): drawn apart, never in `cycles`. */
  intraCycleFiles: Set<string>;
  /** A red C# cycle edge exists: the legend note says why it is red (#899). */
  hasCsDefects: boolean;
  edgesTruncated: boolean;
  renderEdgesTruncated: boolean;
  nodesTruncated: boolean;
}

/**
 * Filter edges to keep only those relevant to the current expansion state.
 * This ensures expand/collapse feels reliable even with huge graphs.
 */
function filterRelevantEdges(
  edges: GraphEdge[],
  currentPath: string,
  expandedNodes: Set<string>,
  showParents: boolean,
  maxEdges: number,
): GraphEdge[] {
  const allowedSources = new Set<string>([normalizePath(currentPath)]);
  expandedNodes.forEach((n) => allowedSources.add(normalizePath(n)));

  const selected: typeof edges = [];
  for (const edge of edges) {
    const source = normalizePath(edge.source);
    const target = normalizePath(edge.target);
    if (
      allowedSources.has(source) ||
      (showParents && target === normalizePath(currentPath))
    ) {
      // Keep the edge's flags (typeOnly, relationType): its style depends on them.
      selected.push({ ...edge, source, target });
      if (selected.length >= maxEdges) break;
    }
  }
  return selected;
}

/**
 * Configuration for edge processing
 */
interface EdgeProcessingConfig {
  currentPath: string;
  expandAll: boolean;
  expandedNodes: Set<string>;
  showParents: boolean;
  unusedEdges: string[];
  unusedDependencyMode: UnusedDependencyMode;
  filterUnused: boolean;
  /** Drop the edges whose every import is type-only (graph-it-live.ignoreTypeImports, #745). */
  hideTypeOnly: boolean;
}

/**
 * Get edges for processing, applying truncation if needed
 */
function getEdgesForProcessing(
  data: GraphData,
  config: EdgeProcessingConfig,
): { edges: GraphEdge[]; truncated: boolean } {
  const isHideMode =
    config.unusedDependencyMode === "hide" && config.filterUnused;
  const unusedEdgeSet = new Set(config.unusedEdges);

  // In hide mode: filter out ALL unused edges (both incoming and outgoing)
  // In dim mode: keep all edges, styling is applied in createVisibleEdges
  let baseEdges = config.hideTypeOnly ? data.edges.filter((edge) => !edge.typeOnly) : data.edges;
  if (isHideMode && config.unusedEdges.length > 0) {
    baseEdges = baseEdges.filter((edge) => {
      const normalizedId = `${normalizePath(edge.source)}->${normalizePath(edge.target)}`;
      return !unusedEdgeSet.has(normalizedId);
    });
  }

  const truncated = baseEdges.length > GRAPH_LIMITS.MAX_PROCESS_EDGES;

  if (!truncated) {
    return { edges: baseEdges, truncated: false };
  }

  if (config.expandAll) {
    return {
      edges: baseEdges.slice(0, GRAPH_LIMITS.MAX_PROCESS_EDGES),
      truncated: true,
    };
  }

  return {
    edges: filterRelevantEdges(
      baseEdges,
      config.currentPath,
      config.expandedNodes,
      config.showParents,
      GRAPH_LIMITS.MAX_PROCESS_EDGES,
    ),
    truncated: true,
  };
}

/**
 * Add parent nodes to the visible set
 */
function addParentNodes(
  visibleNodes: Set<string>,
  parents: string[],
  maxNodes: number,
): boolean {
  let truncated = false;
  for (const parent of parents) {
    if (visibleNodes.size >= maxNodes) {
      truncated = true;
      break;
    }
    visibleNodes.add(parent);
  }
  return truncated;
}

/**
 * Perform BFS traversal to find visible nodes
 */
function findVisibleNodesBFS(
  rootPath: string,
  children: Map<string, string[]>,
  expandedNodes: Set<string>,
  initialNodes: Set<string>,
  maxNodes: number,
): { visibleNodes: Set<string>; truncated: boolean } {
  const visibleNodes = new Set(initialNodes);
  const queue = [rootPath];
  const visited = new Set<string>();
  let truncated = false;

  log.debug("🔍 buildGraph: Starting BFS traversal", {
    normalizedCurrentPath: rootPath,
    expandedNodesSize: expandedNodes.size,
    expandedNodesList: Array.from(expandedNodes),
  });

  for (const node of queue) {
    if (visited.has(node)) continue;
    visited.add(node);
    visibleNodes.add(node);

    const nodeChildren = children.get(node) || [];
    const shouldShowChildren = expandedNodes.has(node) || node === rootPath;

    log.debug("🔍 buildGraph: Processing node", {
      node,
      hasInExpandedNodes: expandedNodes.has(node),
      isRoot: node === rootPath,
      shouldShowChildren,
      childrenCount: nodeChildren.length,
    });

    if (shouldShowChildren) {
      for (const child of nodeChildren) {
        if (visibleNodes.size >= maxNodes) {
          truncated = true;
          break;
        }
        // Counted when queued: one node with 1000 children must stop at the cap too (#960).
        visibleNodes.add(child);
        queue.push(child);
      }
    }
    if (truncated) break;
  }

  log.debug("🔍 buildGraph: BFS complete", {
    visibleNodesSize: visibleNodes.size,
    visibleNodesList: Array.from(visibleNodes),
  });

  return { visibleNodes, truncated };
}

/**
 * Build relationship maps from edges
 */
function buildRelationshipMaps(
  edges: Array<{ source: string; target: string }>,
): { children: Map<string, string[]>; parents: Map<string, string[]> } {
  const children = new Map<string, string[]>();
  const parents = new Map<string, string[]>();

  edges.forEach(({ source, target }) => {
    const ns = normalizePath(source);
    const nt = normalizePath(target);
    if (!children.has(ns)) children.set(ns, []);
    children.get(ns)?.push(nt);
    if (!parents.has(nt)) parents.set(nt, []);
    parents.get(nt)?.push(ns);
  });

  return { children, parents };
}

/** The cycle edges of a C# graph by scope (#899); every set is empty when no node carries project owners. */
interface CycleScopes {
  /** Runtime cycle edges inside one project. */
  intra: Set<string>;
  /** Defect edges of a component that holds a `.cs` file (tooltip reason). */
  cs: Set<string>;
  /** Defect edge -> first file of its component no project owns. */
  unowned: Map<string, string>;
  /** Files with `projectOwnersCapped`: unowned because over the owner cap, not because no `.csproj` takes them. */
  capped: Set<string>;
  showIntra: boolean;
}

/** Why a C# cycle edge is red; a file nobody owns is named. */
function cycleReason(unownedFile: string | undefined, capped: ReadonlySet<string>): string {
  const base = "Cycle across projects: shares a strongly connected group with a cross-project or unowned file";
  if (!unownedFile) return base;
  const why = capped.has(unownedFile) ? `more than ${MAX_OWNERS_PER_FILE} owning projects` : "no .csproj";
  return `${base}. Owner unknown: ${unownedFile} (${why}), so the cycle is treated as cross-project.`;
}

/** `FileOwnerMap` of the nodes that carry owners (`[]` kept = unowned `.cs`); undefined when none does (non-.NET graph). */
function fileOwnersOf(data: GraphData): FileOwnerMap | undefined {
  const owners: Record<string, readonly string[]> = {};
  let any = false;
  for (const [file, meta] of Object.entries(data.nodeMetadata ?? {})) {
    if (meta.projectOwners === undefined) continue;
    owners[normalizePath(file)] = meta.projectOwners;
    any = true;
  }
  return any ? owners : undefined;
}

/** Splits the runtime cycle edges into intra-project and defect ones; a graph without owners keeps them all as defects. */
function scopeCycleEdges(runtime: Set<string>, edges: ReadonlyArray<{ source: string; target: string }>, data: GraphData, showIntra: boolean): { defect: Set<string>; scopes: CycleScopes } {
  const owners = fileOwnersOf(data);
  const capped = new Set(Object.entries(data.nodeMetadata ?? {}).filter(([, meta]) => meta.projectOwnersCapped).map(([file]) => normalizePath(file)));
  const scopes: CycleScopes = { intra: new Set(), cs: new Set(), unowned: new Map(), capped, showIntra };
  if (!owners) return { defect: runtime, scopes };
  const { intra, defect, unowned } = cycleEdgesByScope(edges.filter(({ source, target }) => runtime.has(`${source}->${target}`)), owners);
  scopes.intra = intra;
  scopes.cs = defect;
  scopes.unowned = unowned;
  return { defect: new Set([...runtime].filter((key) => !intra.has(key))), scopes };
}

/** Dots of a type-only edge, as the shared legend draws it (diagramStyle LEGEND). */
const TYPE_ONLY_DASH = "2 3";

/**
 * Filter and create edges for the visible nodes
 */
function createVisibleEdges(
  edgesForProcessing: GraphEdge[],
  visibleNodes: Set<string>,
  { cycleEdges, typeOnlyCycles, scopes }: { cycleEdges: Set<string>; typeOnlyCycles: Set<string>; scopes: CycleScopes },
  unusedEdges: string[],
  unusedDependencyMode: "none" | "hide" | "dim",
  filterUnused: boolean,
): Edge[] {
  const seenEdgeIds = new Set<string>();
  const unusedEdgeSet = new Set(unusedEdges);
  const isDimMode = unusedDependencyMode === "dim" && filterUnused;

  return edgesForProcessing
    .map(({ source, target, relationType, typeOnly }) => ({
      source: normalizePath(source),
      target: normalizePath(target),
      relationType,
      typeOnly,
    }))
    .filter(
      ({ source, target }) =>
        visibleNodes.has(source) && visibleNodes.has(target),
    )
    .flatMap(({ source, target, relationType, typeOnly }) => {
      const id = `${source}->${target}`;
      if (seenEdgeIds.has(id)) return [];
      seenEdgeIds.add(id);

      const isUnused = unusedEdgeSet.has(id);
      const isCircular = cycleEdges.has(id);
      const edgeStyle = createEdgeStyleUtil(isCircular);
      const unownedFile = scopes.unowned.get(id);

      // In dim mode, apply reduced opacity and dashed style to unused edges
      let styleOverrides: Partial<Edge> = {};

      if (isDimMode && isUnused) {
        styleOverrides = {
          style: { ...edgeStyle.style, opacity: 0.3, strokeDasharray: "5 5" },
          animated: false,
          label: "unused",
          labelStyle: {
            fill: "var(--vscode-descriptionForeground)",
            opacity: 0.5,
          },
          labelBgStyle: { fill: "transparent" },
        };
      } else if (isCircular) {
        // Cycle badge for circular dependencies (T048)
        styleOverrides = {
          style: { ...edgeStyle.style, strokeWidth: 2.5 },
          animated: true,
          label: "cycle",
          labelStyle: {
            fill: "var(--vscode-errorForeground)",
            fontSize: 10,
            fontWeight: "bold",
          },
          labelBgStyle: {
            fill: "var(--vscode-editor-background)",
            fillOpacity: 0.9,
          },
          ...(scopes.cs.has(id) ? { ariaLabel: cycleReason(unownedFile, scopes.capped) } : {}),
        };
      } else if (scopes.showIntra && scopes.intra.has(id)) {
        // A cycle inside one C# project is legal: dotted grey and worded, never the defect colour (#899).
        styleOverrides = {
          style: { ...edgeStyle.style, strokeDasharray: TYPE_ONLY_DASH },
          animated: false,
          label: "in project",
          labelStyle: { fill: "var(--vscode-descriptionForeground)", fontSize: 9 },
          labelBgStyle: { fill: "var(--vscode-editor-background)", fillOpacity: 0.9 },
          ariaLabel: "Cycle inside one C# project, legal in C#",
        };
      } else if (typeOnlyCycles.has(id)) {
        // A cycle erased at runtime: dotted and labelled, never the runtime cycle's error colour.
        // "type-only" at 9 px: "type-only cycle" does not fit between two adjacent nodes.
        styleOverrides = {
          style: { ...edgeStyle.style, strokeDasharray: TYPE_ONLY_DASH },
          animated: false,
          label: "type-only",
          labelStyle: { fill: "var(--vscode-descriptionForeground)", fontSize: 9 },
          labelBgStyle: { fill: "var(--vscode-editor-background)", fillOpacity: 0.9 },
        };
      } else if (typeOnly) {
        styleOverrides = { style: { ...edgeStyle.style, strokeDasharray: TYPE_ONLY_DASH }, animated: false };
      } else if (relationType === "reference") {
        // Dashed style for references
        styleOverrides = {
          style: { ...edgeStyle.style, strokeDasharray: "4 4" },
          animated: true,
          label: "references",
          labelStyle: {
            fill: "var(--vscode-descriptionForeground)",
            fontSize: 10,
          },
          labelBgStyle: {
            fill: "var(--vscode-editor-background)",
            fillOpacity: 0.7,
          },
        };
      } else if (relationType === "call") {
        // Solid style for calls (default, but explicit)
        styleOverrides = {
          style: { ...edgeStyle.style, strokeWidth: 2 },
          animated: true,
        };
      }

      return [
        {
          id,
          source,
          target,
          animated: true,
          ...edgeStyle,
          ...styleOverrides,
        },
      ];
    });
}

/**
 * Compute hub scores (0-100) for visible nodes based on parent import counts.
 * The node with the most imports gets score 100; others are proportional.
 * Private: used only as fallback when nodeMetadata is absent (retro-compat).
 */
function computeHubScores(
  visibleNodes: string[],
  parentCounts: Record<string, number>,
): Record<string, number> {
  const counts = visibleNodes.map((p) => Math.max(0, parentCounts[p] ?? 0));
  const max = Math.max(...counts, 1);
  return Object.fromEntries(
    visibleNodes.map((p, i) => [p, Math.round((counts[i] / max) * 100)]),
  );
}

export function buildReactFlowGraph(params: {
  data: GraphData | undefined;
  currentFilePath: string;
  expandAll: boolean;
  expandedNodes: Set<string>;
  showParents: boolean;
  callbacks: BuildGraphCallbacks;
  unusedEdges?: string[];
  unusedDependencyMode?: "none" | "hide" | "dim";
  filterUnused?: boolean;
  mode?: "file" | "symbol";
  symbolData?: { symbols: SymbolInfo[]; dependencies: SymbolDependency[] };
  layout?: "hierarchical" | "force" | "radial";
  selectedNodeId?: string | null;
  highlightState?: { highlightedNodes: Set<string>; highlightedEdges: Set<string> } | null; // Étape 4
  showCommunities?: boolean;
  /** graph-it-live.ignoreTypeImports: leave out the edges whose every import is type-only (#745). */
  hideTypeOnly?: boolean;
  /** Fold the compiled files of a big project into folder groups (default true, #960). */
  groupContains?: boolean;
  /** Ids of the groups whose files are shown. */
  expandedGroups?: ReadonlySet<string>;
}): BuildGraphResult {
  const {
    data,
    currentFilePath,
    expandAll,
    expandedNodes,
    showParents,
    callbacks,
    unusedEdges = [],
    unusedDependencyMode = "none",
    filterUnused = true,
    showCommunities = true,
    hideTypeOnly = false,
    showIntraProjectCycles = false,
    mode = "file",
    symbolData,
    layout = "hierarchical",
    selectedNodeId,
    highlightState = null, // Étape 4
    groupContains = true,
    expandedGroups = NO_GROUPS,
  } = params;
  const normalizedCurrentPath = normalizePath(currentFilePath);

  if (!data?.nodes?.length) {
    return {
      nodes: [],
      edges: [],
      grouping: NO_GROUPING,
      cycles: new Set<string>(),
      intraCycleFiles: new Set<string>(),
      hasCsDefects: false,
      edgesTruncated: false,
      renderEdgesTruncated: false,
      nodesTruncated: false,
    };
  }

  const { edges: edgesForProcessing, truncated: edgesTruncated } =
    getEdgesForProcessing(data, {
      currentPath: normalizedCurrentPath,
      expandAll,
      expandedNodes,
      showParents,
      unusedEdges,
      unusedDependencyMode,
      filterUnused,
      hideTypeOnly,
    });

  const normalizedEdges = edgesForProcessing.map(({ source, target, ...rest }) => ({
    ...rest, source: normalizePath(source), target: normalizePath(target),
  }));
  // Runtime cycles keep the error style and the node badge; a cycle whose every import is type-only is drawn apart (#745).
  const { runtime, typeOnly: typeOnlyCycles } = cycleEdgesByKind(normalizedEdges);
  // C# only (#899): an intra-project cycle is legal, so it leaves the defect set (red edge, node ring, legend count).
  const { defect: cycleEdges, scopes } = scopeCycleEdges(runtime, normalizedEdges, data, showIntraProjectCycles);
  const cycles = new Set<string>();
  const intraCycleFiles = new Set<string>();
  for (const { source, target } of normalizedEdges) {
    const key = `${source}->${target}`;
    const into = scopes.intra.has(key) ? intraCycleFiles : cycles;
    if (!scopes.intra.has(key) && !cycleEdges.has(key)) continue;
    into.add(source);
    into.add(target);
  }

  const unexpanded = new Set((data.unexpandedNodes ?? []).map(normalizePath));

  const getLabel = (path: string) =>
    groupNodes.get(path)?.label ?? (data.nodeLabels?.[path] || path.split(/[/\\]/).pop() || path);

  // Grouping runs before the BFS: it must count groups, not the files they hide (#960). Cycles above used the ungrouped edges.
  const grouped = mode === "file"
    ? groupContainsEdges({ edges: normalizedEdges, expandedGroups, enabled: groupContains })
    : undefined;
  const viewEdges = grouped?.summary.active ? grouped.edges : edgesForProcessing;
  const groupNodes = grouped?.groupNodes ?? new Map();
  const { children, parents } = buildRelationshipMaps(viewEdges);

  const initialVisibleNodes = new Set<string>([normalizedCurrentPath]);
  let nodesTruncated = false;

  const fileParents = parents.get(normalizedCurrentPath) || [];
  const fileParentsSet = new Set(fileParents);

  if (showParents) {
    nodesTruncated = addParentNodes(
      initialVisibleNodes,
      fileParents,
      GRAPH_LIMITS.MAX_RENDER_NODES,
    );
  }

  const { visibleNodes, truncated: bfsTruncated } = findVisibleNodesBFS(
    normalizedCurrentPath,
    children,
    groupNodes.size > 0 ? new Set([...expandedNodes, ...expandedGroups]) : expandedNodes,
    initialVisibleNodes,
    GRAPH_LIMITS.MAX_RENDER_NODES,
  );

  nodesTruncated = nodesTruncated || bfsTruncated;

  // F2: if nodeMetadata is present (server-side scores), skip local computation.
  // Otherwise compute locally for retro-compat (e.g. old extension versions).
  const computedFallback = data.nodeMetadata
    ? {}
    : computeHubScores(Array.from(visibleNodes), data.parentCounts ?? {});

  const createNodeData = (
    path: string,
    label: string,
  ): FileNodeData | SymbolNodeData => {
    if (mode === "symbol" && symbolData) {
      // Find symbol info
      const symbol = symbolData.symbols.find((s) => s.id === path);
      if (symbol) {
        // Symbol ID format: filePath:symbolName (not extracted here as not needed)
        return {
          label: symbol.name,
          fullPath: symbol.id,
          framework: symbol.framework,
          kind: symbol.kind,
          category: symbol.category,
          line: symbol.line,
          isExported: symbol.isExported,
          isRoot: path === normalizedCurrentPath,
          onNodeClick: () => callbacks.onNodeClick(symbol.id, symbol.line), // Pass full symbol ID for proper navigation
          onDrillDown: () => callbacks.onDrillDown(path),
          // Expansion props
          hasChildren: (children.get(path) || []).length > 0,
          isExpanded: expandedNodes.has(path) || path === normalizedCurrentPath,
          onToggle: () => callbacks.onToggle(path),
          onExpandRequest: () => callbacks.onExpandRequest(path),
          selectedNodeId,
          nodeId: path,
          // Étape 4: Highlight props
          isHighlighted: highlightState?.highlightedNodes.has(path) ?? false,
          isHighlightActive: highlightState !== null,
          onHighlight: callbacks.onHighlight,
        } as SymbolNodeData;
      }
      
      // External symbol (imported from another file) - infer category from context
      // These are typically method/function calls from services or dependencies
      const inferredCategory = (() => {
        // If label contains '.', it's likely a method call
        if (label.includes('.')) return 'method';
        // If label starts with uppercase, likely a class/constructor
        if (label[0]?.toUpperCase() === label[0]) return 'class';
        // Default to function for external symbols
        return 'function';
      })();
      
      // Parse the symbol ID to extract file path (format: filePath:symbolName)
      const [filePath] = path.split(':');

      return {
        label,
        fullPath: path,
        kind: 'Unknown',
        category: inferredCategory,
        line: 0,
        isExported: false,
        isRoot: false,
        onNodeClick: () => callbacks.onNodeClick(filePath, 0),
        onDrillDown: () => callbacks.onDrillDown(path),
        // Expansion props
        hasChildren: (children.get(path) || []).length > 0,
        isExpanded: expandedNodes.has(path),
        onToggle: () => callbacks.onToggle(path),
        onExpandRequest: () => callbacks.onExpandRequest(path),
        selectedNodeId,
        nodeId: path,
        // Étape 4: Highlight props
        isHighlighted: highlightState?.highlightedNodes.has(path) ?? false,
        isHighlightActive: highlightState !== null,
        onHighlight: callbacks.onHighlight,
      } as SymbolNodeData;
    }

    const parentCountRaw = data.parentCounts?.[path];
    const parentCount =
      typeof parentCountRaw === "number" && parentCountRaw > 0
        ? parentCountRaw
        : undefined;
    const hasParentsFromGraph =
      (parents.get(path) || []).length > 0 ||
      (parentCount ? parentCount > 0 : false);
    // Always allow reverse lookup toggle on the root node.
    // Parent counts may be unavailable before/without reverse-index precomputation,
    // but on-demand referencing lookup still works via extension request.
    const hasParents = path === normalizedCurrentPath || hasParentsFromGraph;
    return {
      label,
      fullPath: path,
      isRoot: path === normalizedCurrentPath,
      isParent: fileParentsSet.has(path),
      isInCycle: cycles.has(path),
      // A node the crawl never analysed (#958) offers to expand, and its click asks the extension for its dependencies.
      hasChildren: (children.get(path) || []).length > 0 || unexpanded.has(path),
      isExpanded: (expandedNodes.has(path) || path === normalizedCurrentPath) && !unexpanded.has(path),
      isUnexpanded: unexpanded.has(path),
      hasReferencingFiles: hasParents,
      parentCount,
      isParentsVisible: showParents,
      onNodeClick: () => callbacks.onNodeClick(path),
      onDrillDown: () => callbacks.onDrillDown(path),
      onFindReferences: () => callbacks.onFindReferences(path),
      onToggleParents: callbacks.onToggleParents
        ? () => callbacks.onToggleParents?.(path)
        : undefined,
      onToggle: () => callbacks.onToggle(path),
      onExpandRequest: () => callbacks.onExpandRequest(path),
      selectedNodeId,
      nodeId: path,
      hubScore: (() => {
        const meta = data.nodeMetadata?.[normalizePath(path)];
        if (meta?.hubScore !== undefined) {
          // nodeMetadata.hubScore is [0-1] → convert to [0-100] for FileNodeData
          return Math.round(meta.hubScore * 100);
        }
        // Fallback: nodeMetadata absent → use locally-computed scores (retro-compat)
        return computedFallback[path] ?? 0;
      })(),
      communityId: data.nodeMetadata?.[normalizePath(path)]?.communityId,
      framework: data.nodeMetadata?.[normalizePath(path)]?.framework,
      showCommunities,
    } as FileNodeData;
  };

  const nodes: Node<GraphNodeData>[] = Array.from(
    visibleNodes,
  ).map((path) => {
    const group = groupNodes.get(path);
    if (group) {
      return {
        id: path,
        // Not "group": React Flow styles that built-in type itself (grey box, padding).
        type: "folderGroup",
        position: { x: 0, y: 0 },
        style: { width: GROUP_NODE_WIDTH, height: GROUP_NODE_HEIGHT },
        data: {
          label: group.label,
          groupId: path,
          fileCount: group.fileCount,
          expanded: expandedGroups.has(path),
          onToggle: () => callbacks.onToggleGroup?.(path),
        },
      };
    }
    const label = getLabel(path);
    const width = calculateNodeWidth(label);
    return {
      id: path,
      type: mode === "symbol" ? "symbol" : "file",
      position: { x: 0, y: 0 },
      style: { width, height: nodeHeight },
      data: createNodeData(path, label),
    };
  });

  let edges: Edge[] = createVisibleEdges(
    viewEdges,
    visibleNodes,
    { cycleEdges, typeOnlyCycles, scopes },
    unusedEdges,
    unusedDependencyMode,
    filterUnused,
  );

  const renderEdgesTruncated = edges.length > GRAPH_LIMITS.MAX_RENDER_EDGES;
  if (renderEdgesTruncated) {
    edges = edges.slice(0, GRAPH_LIMITS.MAX_RENDER_EDGES);
  }

  // Determine layout settings
  const maxNodesForDagre =
    layout === "force" || layout === "radial"
      ? Infinity
      : GRAPH_LIMITS.MAX_DAGRE_NODES;

  const layouted = layoutGraph(
    nodes,
    edges,
    normalizedCurrentPath,
    maxNodesForDagre,
    layout,
  );

  return {
    nodes: layouted.nodes as Node<GraphNodeData>[],
    edges: layouted.edges,
    grouping: grouped?.summary ?? NO_GROUPING,
    cycles,
    intraCycleFiles,
    hasCsDefects: scopes.cs.size > 0,
    edgesTruncated,
    renderEdgesTruncated,
    nodesTruncated,
  };
}
