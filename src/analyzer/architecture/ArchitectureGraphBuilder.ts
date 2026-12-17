/**
 * Workspace architecture graph shared by `graph-it architecture`, the
 * explore_architecture MCP tool and the extension, so all report the same groups and counts.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import { isUnsettled } from '../utils/unsettledResults';
import { skipReason } from '../utils/skippedFiles';
import { createHash } from "node:crypto";
import * as path from "node:path";
import { computeNodeMetadata } from "../NodeMetadataBuilder";
import { SourceFileCollector } from "../SourceFileCollector";
import { DEFAULT_IGNORE_PATTERNS } from "../SourceFileFilters";
import { isInIgnoredDirectory } from "../utils/PathPredicates";
import type { Dependency } from "../types";
import type { ArchitectureGraphContext } from "../../shared/architecture-model";
import { IGNORED_DIRECTORIES } from "../../shared/constants";
import type { CommunityMode, GraphData } from "../../shared/graph-types";
import { normalizePath } from "../../shared/path";
import { validateFileExists, validateWorkspacePath } from "../../shared/pathSecurity";
import { mapWithConcurrency } from "../../shared/concurrency";

/** Files analyzed at once: bounds memory while hiding per-file I/O latency. */
const ANALYZE_CONCURRENCY = 8;

/** Direct dependencies of one file, e.g. `(f) => spider.analyze(f)`. */
export type AnalyzeFile = (filePath: string) => Promise<Dependency[]>;

interface ArchitectureNode {
  id: string;
  path: string;
  relativePath: string;
  extension: string;
  dependencyCount: number;
  dependentCount: number;
}

export interface ArchitectureEdge {
  source: string;
  target: string;
  sourceRelative: string;
  targetRelative: string;
  /** Line of the first import of `target` in `source`, when the analysis knows it. */
  line?: number;
  /** Every import of `target` in `source` is type-only: erased at runtime, no init-order risk (#740). */
  typeOnly?: boolean;
  /** Every runtime import of `target` in `source` is a dynamic `import()`: loaded on demand, no init-order risk (#741). */
  dynamic?: boolean;
}

interface ArchitectureAccumulator {
  nodesByPath: Map<string, ArchitectureNode>;
  edgesByKey: Map<string, ArchitectureEdge>;
  dependencyCount: Map<string, number>;
  dependentCount: Map<string, number>;
  /** Workspace-relative form of each normalized path met in this build (a hub is the end of many edges). */
  relativeByPath: Map<string, string>;
}

function relativeOf(acc: ArchitectureAccumulator, workspaceRoot: string, normalizedPath: string): string {
  let relative = acc.relativeByPath.get(normalizedPath);
  if (relative === undefined) {
    relative = normalizePath(path.relative(workspaceRoot, normalizedPath));
    acc.relativeByPath.set(normalizedPath, relative);
  }
  return relative;
}

export interface FailedArchitectureFile {
  filePath: string;
  relativePath: string;
  reason: string;
  /** Short reason from the shared vocabulary (`limit exceeded`, `nested too deep`, `too large`, ...), safe to print. */
  skipReason: string;
}

export interface ArchitectureGraphOptions {
  maxFiles?: number;
  communityMode?: CommunityMode;
  /** Last scan timestamp, when the caller knows it. */
  indexedAt?: string;
  signal?: AbortSignal;
  /** Called after each analysed file, so a caller can report progress. */
  onProgress?: (analyzed: number, total: number) => void;
}

/**
 * A dependency the graph keeps: inside the workspace and outside the directories the source
 * collector skips. An installed package (node_modules) or a build output is not workspace code:
 * as a node it would become a unit of its own and land in generated rules.
 */
function isWorkspaceSource(filePath: string, workspaceRoot: string): boolean {
  const rel = path.relative(workspaceRoot, normalizePath(filePath));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !isInIgnoredDirectory(rel);
}

function initializeAccumulator(): ArchitectureAccumulator {
  return {
    nodesByPath: new Map<string, ArchitectureNode>(),
    edgesByKey: new Map<string, ArchitectureEdge>(),
    dependencyCount: new Map<string, number>(),
    dependentCount: new Map<string, number>(),
    relativeByPath: new Map<string, string>(),
  };
}

function registerNode(
  acc: ArchitectureAccumulator,
  workspaceRoot: string,
  filePath: string,
): void {
  const normalizedPath = normalizePath(filePath);
  const relativePath = relativeOf(acc, workspaceRoot, normalizedPath);
  acc.nodesByPath.set(normalizedPath, {
    id: normalizedPath,
    path: normalizedPath,
    relativePath,
    extension: path.extname(normalizedPath).slice(1),
    dependencyCount: 0,
    dependentCount: 0,
  });
}

function registerEdge(
  acc: ArchitectureAccumulator,
  sourcePath: string,
  targetPath: string,
  workspaceRoot: string,
  dependency: Pick<Dependency, "line" | "type" | "typeOnly">,
): void {
  const normalizedSource = normalizePath(sourcePath);
  const normalizedTarget = normalizePath(targetPath);
  const edgeKey = `${normalizedSource}=>${normalizedTarget}`;
  const { line, typeOnly } = dependency;
  const dynamic = dependency.type === "dynamic";
  const existing = acc.edgesByKey.get(edgeKey);
  if (existing) {
    // The strongest import wins: static, then import(), then type-only (#740, #741).
    if (!typeOnly) {
      if (existing.typeOnly && dynamic) existing.dynamic = true;
      else if (!dynamic) delete existing.dynamic;
      delete existing.typeOnly;
    }
    return;
  }

  acc.edgesByKey.set(edgeKey, {
    source: normalizedSource,
    target: normalizedTarget,
    sourceRelative: relativeOf(acc, workspaceRoot, normalizedSource),
    targetRelative: relativeOf(acc, workspaceRoot, normalizedTarget),
    ...(line ? { line } : {}),
    ...(typeOnly ? { typeOnly } : {}),
    ...(dynamic ? { dynamic } : {}),
  });
  acc.dependencyCount.set(normalizedSource, (acc.dependencyCount.get(normalizedSource) ?? 0) + 1);
  acc.dependentCount.set(normalizedTarget, (acc.dependentCount.get(normalizedTarget) ?? 0) + 1);
}

/** Analyzes one file; errors become a failure record so one bad file never aborts the graph. */
async function analyzeArchitectureFile(
  workspaceRoot: string,
  normalizedPath: string,
  analyzeFile: AnalyzeFile,
): Promise<Dependency[] | FailedArchitectureFile> {
  try {
    validateWorkspacePath(normalizedPath, workspaceRoot);
    await validateFileExists(normalizedPath);
    return await analyzeFile(normalizedPath);
  } catch (err) {
    return {
      filePath: normalizedPath,
      relativePath: normalizePath(path.relative(workspaceRoot, normalizedPath)),
      reason: err instanceof Error ? err.message : String(err),
      skipReason: skipReason(err, normalizedPath),
    };
  }
}

/** Registers a file and its in-workspace dependencies, in dependency order. */
function registerArchitectureFile(
  acc: ArchitectureAccumulator,
  workspaceRoot: string,
  normalizedPath: string,
  dependencies: Dependency[],
): void {
  registerNode(acc, workspaceRoot, normalizedPath);
  for (const dep of dependencies) {
    // A Rust `mod x;` places x in the module tree, which the folder groups already show: not a dependency (#595).
    if (dep.type === "mod" || !isWorkspaceSource(dep.path, workspaceRoot)) {
      continue;
    }
    const normalizedDependencyPath = normalizePath(dep.path);
    registerNode(acc, workspaceRoot, normalizedDependencyPath);
    registerEdge(acc, normalizedPath, normalizedDependencyPath, workspaceRoot, dep);
  }
}

/**
 * Hash of what group ids and pages depend on: same graph, same revision on every OS,
 * since paths are workspace-relative and normalized.
 */
function architectureRevision(
  communityMode: CommunityMode,
  nodes: { relativePath: string; communityId: number }[],
  edges: ArchitectureEdge[],
): string {
  // Code-unit order, not localeCompare: collation varies with the machine's locale. Entries are unique.
  const byCodeUnit = (a: string, b: string) => (a < b ? -1 : 1);
  const content = JSON.stringify([
    communityMode,
    nodes.map(node => `${node.relativePath}\t${node.communityId}`).sort(byCodeUnit),
    edges.map(edge => `${edge.sourceRelative}\t${edge.targetRelative}`).sort(byCodeUnit),
  ]);
  return createHash("sha256").update(content).digest("hex");
}

/** Builds the workspace imports graph with community metadata, plus what was analysed. */
export async function buildArchitectureGraph(
  workspaceRoot: string,
  analyzeFile: AnalyzeFile,
  options: ArchitectureGraphOptions = {},
) {
  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  const collector = new SourceFileCollector({ excludeNodeModules: true });
  const allFiles = await collector.collectAllSourceFiles(workspaceRoot);
  const files = Number.isFinite(maxFiles) ? allFiles.slice(0, maxFiles) : allFiles;

  const acc = initializeAccumulator();
  const failedFiles: FailedArchitectureFile[] = [];
  const normalizedFiles = files.map(normalizePath);
  let analyzed = 0;
  // Analyze in parallel, then register in file order so node/edge order stays deterministic.
  const analyzeOne = async (filePath: string) => {
    options.signal?.throwIfAborted();
    return analyzeArchitectureFile(workspaceRoot, filePath, analyzeFile);
  };
  const results = await mapWithConcurrency(normalizedFiles, ANALYZE_CONCURRENCY, async (filePath) => {
    const result = await analyzeOne(filePath);
    analyzed++;
    options.onProgress?.(analyzed, files.length);
    return result;
  });
  // A file analysed outside the index may declare names that earlier files used before they were known: the analyzer
  // re-resolves those files on the next call, so ask again for the results it flags (none when the index is warm).
  const unsettled = normalizedFiles.flatMap((_filePath, index) => {
    const result = results[index];
    return Array.isArray(result) && isUnsettled(result) ? [index] : [];
  });
  const settled = await mapWithConcurrency(unsettled, ANALYZE_CONCURRENCY, (index) => analyzeOne(normalizedFiles[index]));
  for (const [position, index] of unsettled.entries()) results[index] = settled[position];
  for (const [index, filePath] of normalizedFiles.entries()) {
    const result = results[index];
    if (Array.isArray(result)) {
      registerArchitectureFile(acc, workspaceRoot, filePath, result);
    } else {
      registerNode(acc, workspaceRoot, filePath);
      failedFiles.push(result);
    }
  }

  const edges = [...acc.edgesByKey.values()];
  const graphData: GraphData = { nodes: [...acc.nodesByPath.keys()], edges };
  computeNodeMetadata(graphData, workspaceRoot, options.communityMode);

  const nodes = [...acc.nodesByPath.values()].map((node) => ({
    ...node,
    dependencyCount: acc.dependencyCount.get(node.path) ?? 0,
    dependentCount: acc.dependentCount.get(node.path) ?? 0,
    communityId: graphData.nodeMetadata?.[node.path]?.communityId ?? 0,
    communityKey: graphData.nodeMetadata?.[node.path]?.communityKey ?? "",
  }));

  const communityMode = options.communityMode ?? "path";
  const context: ArchitectureGraphContext = {
    communityMode,
    revision: architectureRevision(communityMode, nodes, edges),
    graphKind: "imports",
    scope: "workspace",
    exclusions: [...IGNORED_DIRECTORIES, ".*/", ".gitignore", ".graphitignore", ...DEFAULT_IGNORE_PATTERNS].join(", "),
    indexedAt: options.indexedAt,
    maxFiles: Number.isFinite(maxFiles) ? maxFiles : undefined,
    truncated: files.length < allFiles.length,
    failedFiles: failedFiles.length,
  };

  return {
    graphData,
    nodes,
    edges,
    scannedFiles: allFiles.length,
    analyzedFiles: files.length,
    failedFiles,
    context,
  };
}

export type ArchitectureGraph = Awaited<ReturnType<typeof buildArchitectureGraph>>;
