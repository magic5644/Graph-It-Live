/**
 * MCP Worker Helper Functions
 * 
 * Pure utility functions extracted from McpWorker.ts for better modularity and testability.
 * All functions here are stateless and have no side effects.
 */

import * as path from "node:path";
import { SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS } from "../../shared/constants";
import { type CycleScope, type FileOwnerMap, type UnownedReason, countScopes, cycleScopes, cycleScopesTruncated, withoutContainment } from "../../shared/cycleUtils";
import {
  toWorkspaceRelativePath,
  validateFileExists,
  validateWorkspacePath,
} from "../../shared/pathSecurity";
import { normalizePath, normalizePathForComparison } from "../../shared/path";
import { sanitizeText } from "../../shared/sanitizeText";
import { visibleText } from "../../analyzer/utils/skippedFiles";
import { estimateTokens } from "../../shared/toon";
import { detectLanguageFromExtension } from "../../shared/utils/languageDetection";
import type { EdgeInfo, NodeInfo } from "../types";
import type { GraphNodeMetadata } from "../../shared/graph-types";


// ============================================================================
// Path Utilities
// ============================================================================

/**
 * Get relative path from workspace root, with cross-platform compatibility
 */
export function getRelativePath(absolutePath: string, workspaceRoot: string): string {
  return toWorkspaceRelativePath(absolutePath, workspaceRoot);
}

/** Session options that set_workspace can change. */
export interface WorkspaceSessionConfig {
  workspaceRoot: string;
  tsConfigPath?: string;
  excludeNodeModules: boolean;
  maxDepth: number;
}

/**
 * Apply a set_workspace call to the session options. A tsconfig belongs to its
 * workspace: moving to another root drops it, so the new root auto-detects its
 * own, unless one is passed. excludeNodeModules and maxDepth are session
 * preferences and carry over.
 */
export function nextWorkspaceConfig<T extends WorkspaceSessionConfig>(
  current: T,
  update: Partial<WorkspaceSessionConfig> & { workspaceRoot: string },
): T {
  const sameRoot = normalizePathForComparison(current.workspaceRoot)
    === normalizePathForComparison(update.workspaceRoot);
  return {
    ...current,
    workspaceRoot: update.workspaceRoot,
    tsConfigPath: update.tsConfigPath ?? (sameRoot ? current.tsConfigPath : undefined),
    excludeNodeModules: update.excludeNodeModules ?? current.excludeNodeModules,
    maxDepth: update.maxDepth ?? current.maxDepth,
  };
}

// ============================================================================
// Graph Building Utilities
// ============================================================================

/**
 * Build edge counts for dependencies and dependents
 */
export function buildEdgeCounts(edges: { source: string; target: string }[]): {
  dependencyCount: Map<string, number>;
  dependentCount: Map<string, number>;
} {
  const dependencyCount = new Map<string, number>();
  const dependentCount = new Map<string, number>();

  for (const edge of edges) {
    dependencyCount.set(
      edge.source,
      (dependencyCount.get(edge.source) ?? 0) + 1,
    );
    dependentCount.set(edge.target, (dependentCount.get(edge.target) ?? 0) + 1);
  }

  return { dependencyCount, dependentCount };
}

/**
 * Build node info with counts and relative paths
 */
export function buildNodeInfo(
  nodePaths: string[],
  dependencyCount: Map<string, number>,
  dependentCount: Map<string, number>,
  rootDir: string,
  metadata?: Record<string, GraphNodeMetadata>,
): NodeInfo[] {
  return nodePaths.map((nodePath) => {
    const meta = metadata?.[nodePath];
    const node: NodeInfo = {
      path: nodePath,
      relativePath: getRelativePath(nodePath, rootDir),
      extension: nodePath.split(".").pop() ?? "",
      dependencyCount: dependencyCount.get(nodePath) ?? 0,
      dependentCount: dependentCount.get(nodePath) ?? 0,
    };
    if (meta?.hubScore !== undefined) node.hubScore = meta.hubScore;
    if (meta?.communityId !== undefined) node.communityId = meta.communityId;
    if (meta?.communityKey) node.communityKey = meta.communityKey;
    return node;
  });
}

/**
 * Build edge info with relative paths
 */
export function buildEdgeInfo(
  edges: { source: string; target: string }[],
  rootDir: string,
): EdgeInfo[] {
  return edges.map((edge) => ({
    source: edge.source,
    target: edge.target,
    sourceRelative: getRelativePath(edge.source, rootDir),
    targetRelative: getRelativePath(edge.target, rootDir),
  }));
}

/**
 * Update node counts after edge filtering
 */
export function updateNodeCounts(nodes: NodeInfo[], edges: EdgeInfo[]): void {
  const { dependencyCount, dependentCount } = buildEdgeCounts(edges);

  for (const node of nodes) {
    node.dependencyCount = dependencyCount.get(node.path) || 0;
    node.dependentCount = dependentCount.get(node.path) || 0;
  }
}

/**
 * Index of the node that owns each group of paths (an edge's two ends, a
 * cycle's members) in a paged node list: the latest listed member, or the
 * first page when none is listed. Every group lands on exactly one page, once
 * all its listed members have been sent, so reading every page returns every
 * edge and cycle, and a hub's edges spread over the pages of its neighbours.
 * Node paths are normalized but edge and cycle paths are raw (backslashes and
 * drive case on Windows), so both are compared normalized.
 */
export function pageOwners(nodePaths: string[], groups: string[][]): number[] {
  const indexByPath = new Map(nodePaths.map((nodePath, index) => [normalizePath(nodePath), index]));
  // reduce, not Math.max(...): a spread of a very large cycle overflows the call stack.
  return groups.map((group) => group.reduce((latest, member) => Math.max(latest, indexByPath.get(normalizePath(member)) ?? 0), 0));
}

/**
 * Keeps the largest item count whose built result fits the token budget.
 * `build(count)` must grow monotonically with `count`; the JSON size of the
 * result is measured with the same tokenizer as graph_context.
 */
export function fitToTokenBudget<T>(
  itemCount: number,
  tokenBudget: number,
  build: (keptCount: number) => T,
): { result: T; keptCount: number } {
  const fits = (keptCount: number): boolean =>
    estimateTokens(JSON.stringify(build(keptCount))) <= tokenBudget;
  if (itemCount === 0 || fits(itemCount)) return { result: build(itemCount), keptCount: itemCount };
  // An empty page would hand back the same offset and never progress.
  if (!fits(1)) {
    throw new RangeError(
      `Token budget ${tokenBudget} cannot contain a single item; raise tokenBudget or pass 0 for no limit.`,
    );
  }

  // Binary search bounds tokenizer calls to log2(itemCount).
  let low = 1;
  let high = itemCount - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return { result: build(low), keptCount: low };
}

// ============================================================================
// Circular Dependency Detection
// ============================================================================

interface DfsFrame {
  node: string;
  neighbors: string[];
  index: number;
}

/** Cycles listed at most (the count stays exact): a bounded cycle listing. */
export const MAX_REPORTED_CYCLES = 2000;
/** Files listed at most across all listed cycles. */
export const MAX_REPORTED_CYCLE_FILES = 100_000;

interface CycleCollection {
  cycles: string[][];
  count: number;
  files: number;
  /** Back edges whose cycle holds `focus` (exact, whole graph); 0 without a focus. */
  focusCount: number;
}

/** A back edge to `neighbor` closes the cycle path[start..]: count it, and list it while the bounds allow. */
function recordBackEdge(neighbor: string, path: readonly string[], position: ReadonlyMap<string, number>, found: CycleCollection, focus?: string): void {
  found.count++;
  const cycleStart = position.get(neighbor) as number;
  // The cycle is path[cycleStart..]: it holds `focus` exactly when focus sits on the path at or after its start.
  if (focus !== undefined && (position.get(focus) ?? -1) >= cycleStart) found.focusCount++;
  const length = path.length - cycleStart + 1;
  if (found.cycles.length < MAX_REPORTED_CYCLES && found.files + length <= MAX_REPORTED_CYCLE_FILES) {
    found.cycles.push([...path.slice(cycleStart), neighbor]);
    found.files += length;
  }
}

function collectCyclesFrom(
  startNode: string,
  graph: Map<string, Set<string>>,
  visited: Set<string>,
  found: CycleCollection,
  focus?: string,
): void {
  // node -> index in path: a back edge finds its cycle start in O(1).
  const position = new Map<string, number>([[startNode, 0]]);
  const path = [startNode];
  const stack: DfsFrame[] = [{
    node: startNode,
    neighbors: [...(graph.get(startNode) ?? [])],
    index: 0,
  }];
  visited.add(startNode);

  while (stack.length > 0) {
    const frame = stack.at(-1);
    if (!frame) return;
    if (frame.index >= frame.neighbors.length) {
      position.delete(frame.node);
      path.pop();
      stack.pop();
      continue;
    }

    const neighbor = frame.neighbors[frame.index++];
    if (!visited.has(neighbor)) {
      visited.add(neighbor);
      position.set(neighbor, path.length);
      path.push(neighbor);
      stack.push({
        node: neighbor,
        neighbors: [...(graph.get(neighbor) ?? [])],
        index: 0,
      });
    } else if (position.has(neighbor)) {
      recordBackEdge(neighbor, path, position, found, focus);
    }
  }
}

/**
 * Circular dependencies by DFS: one cycle per back edge. `cycles` lists at most MAX_REPORTED_CYCLES (and
 * MAX_REPORTED_CYCLE_FILES files); `cycleCount` counts every back edge; `truncated` when some cycle is not listed.
 * `focus` (a node written as in `edges`): `focusCycleCount` is the exact number of those back-edge cycles that hold it,
 * listed or not.
 */
export function findCircularDependencies(
  edges: { source: string; target: string }[],
  focus?: string,
): { cycles: string[][]; cycleCount: number; truncated: boolean; focusCycleCount: number } {
  const graph = new Map<string, Set<string>>();

  // Build adjacency list
  for (const edge of withoutContainment(edges)) {
    if (!graph.has(edge.source)) {
      graph.set(edge.source, new Set());
    }
    graph.get(edge.source)?.add(edge.target);
  }

  const found: CycleCollection = { cycles: [], count: 0, files: 0, focusCount: 0 };
  const visited = new Set<string>();

  // Run DFS from each unvisited node
  for (const startNode of graph.keys()) {
    if (!visited.has(startNode)) collectCyclesFrom(startNode, graph, visited, found, focus);
  }

  return { cycles: found.cycles, cycleCount: found.count, truncated: found.count > found.cycles.length, focusCycleCount: found.focusCount };
}

/** Names listed per cycle in the result (markdown shows fewer). */
export const MAX_CYCLE_NAMES = 50;
const MAX_NAME_LENGTH = 256;

/** Names are source-derived: control and bidi characters are replaced (same sanitizer as the CLI text and diagrams). */
const capName = (name: string): string => {
  const clean = sanitizeText(name);
  return clean.length > MAX_NAME_LENGTH ? `${clean.slice(0, MAX_NAME_LENGTH)}…` : clean;
};

/** `.csproj` warnings listed at most in `cycleScopeWarnings`. */
export const MAX_SCOPE_WARNINGS = 20;

/** The first MAX_SCOPE_WARNINGS unreadable `.csproj` lines, then one line saying how many more: never a silent cut. */
export function scopeWarnings(unreadable: readonly { file: string; reason: string }[]): string[] {
  const lines = unreadable.slice(0, MAX_SCOPE_WARNINGS).map(({ file, reason }) => capName(`${file}: ${reason}`));
  const more = unreadable.length - MAX_SCOPE_WARNINGS;
  if (more > 0) lines.push(`+${more} more project files skipped`);
  return lines;
}

export interface CycleScopeFields {
  cycleScopes: (CycleScope | null)[];
  cycleProjects: (string[] | null)[];
  cycleUnownedFiles: (string[] | null)[];
  /** Per unowned file, same order as `cycleUnownedFiles` (consumers word each reason). */
  cycleUnownedReasons: (UnownedReason[] | null)[];
  cycleProjectsTruncated: boolean[];
  intraProjectCycleCount: number;
  crossProjectCycleCount: number;
  cycleScopesTruncated?: true;
  /** `.csproj` files that could not be read (`<relative file>: <reason>`, sanitized, at most MAX_SCOPE_WARNINGS, then one `+N more ...` line). */
  cycleScopeWarnings?: string[];
}

/**
 * Scope fields of `cycles`, index-aligned with them; undefined only without a .NET model (`owners` undefined), whatever the
 * cycles hold. `unreadable`: workspace-relative `.csproj` files the reader could not use (Spider.getUnreadableProjects).
 */
export function buildCycleScopeFields(
  cycles: readonly (readonly string[])[],
  owners: FileOwnerMap | undefined,
  rootDir: string,
  unreadable: readonly { file: string; reason: string }[] = [],
): CycleScopeFields | undefined {
  const unreadableFolders = unreadable.map(({ file }) => normalizePath(path.join(rootDir, path.dirname(file))));
  const scopes = cycleScopes(cycles, owners, unreadableFolders);
  if (!scopes) return undefined;
  const names = (list: readonly string[], relative: boolean) =>
    list.slice(0, MAX_CYCLE_NAMES).map((name) => capName(relative ? getRelativePath(name, rootDir) : name));
  const counts = countScopes(scopes.map((info) => info?.scope ?? null));
  const fields: CycleScopeFields = {
    cycleScopes: scopes.map((info) => info?.scope ?? null),
    cycleProjects: scopes.map((info) => (info ? names(info.projects, false) : null)),
    cycleUnownedFiles: scopes.map((info) => (info?.unownedFiles ? names(info.unownedFiles, true) : null)),
    cycleUnownedReasons: scopes.map((info) => info?.unownedReasons?.slice(0, MAX_CYCLE_NAMES) ?? null),
    cycleProjectsTruncated: scopes.map((info) => (info?.projects.length ?? 0) > MAX_CYCLE_NAMES || (info?.unownedFiles?.length ?? 0) > MAX_CYCLE_NAMES),
    intraProjectCycleCount: counts.intra,
    crossProjectCycleCount: counts.cross,
  };
  if (cycleScopesTruncated(cycles)) fields.cycleScopesTruncated = true;
  if (unreadable.length > 0) fields.cycleScopeWarnings = scopeWarnings(unreadable);
  return fields;
}

// ============================================================================
// File Validation
// ============================================================================


/**
 * Validate analysis input parameters
 */
export async function validateAnalysisInput(filePath: string): Promise<{ 
  ext: typeof SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS[number]; 
  language: string 
}> {
  // T064: Enhanced input validation - Absolute path check
  if (!path.isAbsolute(filePath)) {
    throw new Error(
      `filePath must be resolved against the workspace first: ${filePath}`,
    );
  }

  // T064: Validate file exists
  try {
    await validateFileExists(filePath);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(
      `File not found: ${filePath}. ${errorMessage}`,
      { cause: error }
    );
  }

  // T064: Validate supported extension
  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS.includes(ext as typeof SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS[number])) {
    throw new Error(
      `Unsupported file type '${ext}' for symbol analysis: ${filePath}. ` +
        `Supported extensions: ${SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS.join(", ")}.`,
    );
  }

  // Detect language using shared utility
  const language = detectLanguageFromExtension(ext);

  // After validation, we know ext is one of the supported extensions
  return { ext: ext as typeof SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS[number], language };
}

/**
 * Validate that a scope path is a directory inside the workspace root.
 * Prevents path traversal attacks.
 *
 * @param scopePath - The scope path to validate (must be absolute)
 * @param rootDir   - The workspace root directory
 * @throws if scopePath is not absolute, contains null bytes, or is outside rootDir
 */
export function validateScopePath(scopePath: string, rootDir: string): void {
  // Reject null bytes (common injection vector)
  if (scopePath.includes("\0")) {
    throw new Error("scopePath contains a null byte.");
  }

  if (!path.isAbsolute(scopePath)) {
    throw new Error(`scopePath must be resolved against the workspace first: ${scopePath}`);
  }

  try {
    validateWorkspacePath(scopePath, rootDir);
  } catch (error) {
    throw new Error("scopePath must stay inside the workspace.", { cause: error });
  }
}

// ============================================================================
// LSP Conversion Utilities (re-exported from shared/converters)
// ============================================================================

export { convertSpiderToLspFormat, mapKindToLspNumber } from "../../shared/converters";

const MAX_CODEMAP_FILE_BYTES = 5 * 1024 * 1024;

/** The file text, after a `stat` check: a file over the limit is an error naming it workspace-relative, never read into memory. */
export async function readBounded(filePath: string, relativePath: string): Promise<string> {
  const fs = await import("node:fs/promises");
  const stats = await fs.stat(filePath);
  if (!stats.isFile()) throw new Error(`Codemap of ${visibleText(relativePath)} could not be read: not a regular file`);
  const { size } = stats;
  if (size > MAX_CODEMAP_FILE_BYTES) {
    throw new Error(`Codemap of ${visibleText(relativePath)} could not be read: too large (${size} > ${MAX_CODEMAP_FILE_BYTES} bytes)`);
  }
  const content = await fs.readFile(filePath, "utf-8");
  // The file can grow between stat and read: the read text is checked too (UTF-16 units, at most the byte count).
  if (content.length > MAX_CODEMAP_FILE_BYTES) {
    throw new Error(`Codemap of ${visibleText(relativePath)} could not be read: too large (over ${MAX_CODEMAP_FILE_BYTES} bytes)`);
  }
  return content;
}

const MAX_PROJECT_NOTES = 20;

/** `notes` field of a project-link result: problems then info, at most 20 lines then `+N more`; absent when there is none (#958). */
export function projectNotesField(...lists: readonly (readonly string[] | undefined)[]): { notes?: string[] } {
  const lines = lists.flatMap((list) => list ?? []);
  if (lines.length === 0) return {};
  return { notes: lines.length > MAX_PROJECT_NOTES ? [...lines.slice(0, MAX_PROJECT_NOTES), `+${lines.length - MAX_PROJECT_NOTES} more`] : lines };
}
