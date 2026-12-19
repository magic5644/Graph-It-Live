import * as path from "node:path";
import { mapWithConcurrency } from "../../shared/concurrency";
import { getLogger } from "../../shared/logger";
import { cycleKinds as classifyCycles } from "../../shared/cycleUtils";
import { assertOffsetInRange } from "../../shared/paging";
import { normalizePath } from "../../shared/path";
import { visibleText } from "../../analyzer/utils/skippedFiles";
import { computeNodeMetadata } from "../../analyzer/NodeMetadataBuilder";
import type { GraphData } from "../../shared/graph-types";
import {
    buildEdgeCounts,
    buildEdgeInfo,
    buildNodeInfo,
    buildCycleScopeFields,
    type CycleScopeFields,
    findCircularDependencies,
    pageOwners,
    fitToTokenBudget,
    getRelativePath,
    projectNotesField,
    updateNodeCounts,
} from "../shared/helpers";
import { validateFileExists } from "../../shared/pathSecurity";
import { isProjectFamilyFile, MAX_PROJECT_LINKS_SHOWN } from "../../shared/constants";
import type { Spider } from "../../analyzer/Spider";
import type { Dependency } from "../../analyzer/types";
import { workerState } from "../shared/state";
import type {
    CrawlDependencyGraphParams,
    CrawlDependencyGraphResult,
    EdgeInfo,
    FindReferencingFilesParams,
    FindReferencingFilesResult,
    ReferencingFileInfo,
} from "../types";

const MAX_USAGE_VERIFICATIONS = 5_000;

/**
 * Filter edges by actual usage verification
 * Parallelized for better performance on large graphs
 */
async function filterEdgesByUsage(
  spider: Spider,
  edges: EdgeInfo[],
  signal?: AbortSignal,
): Promise<EdgeInfo[]> {
  const log = getLogger("McpWorker");
  const verificationResults = await mapWithConcurrency(edges, 8, async (edge) => {
    if (signal?.aborted) throw createAbortError();
    // A project link has no usage to verify: kept, like an edge that cannot be verified (#958).
    if (isProjectFamilyFile(edge.source)) return { edge, isUsed: true };
    try {
      return { edge, isUsed: await spider.verifyDependencyUsage(edge.source, edge.target) };
    } catch (err) {
      log.warn(
        `Failed to verify usage for edge ${edge.source} -> ${edge.target}`,
        err,
      );
      // Conservative: keep edge if verification fails
      return { edge, isUsed: true };
    }
  });

  return verificationResults
    .filter((result) => result.isUsed)
    .map((result) => result.edge);
}

/**
 * Crawl the full dependency graph from an entry file
 */
export async function executeCrawlDependencyGraph(
  params: CrawlDependencyGraphParams,
  signal?: AbortSignal,
): Promise<CrawlDependencyGraphResult> {
  const config = workerState.getConfig();
  return crawlDependencyGraph({ spider: workerState.getSpider(), rootDir: config.rootDir, maxDepth: config.maxDepth }, params, signal);
}

/** The index a crawl reads: the MCP worker's, or the extension's for its language model tool. */
export interface CrawlContext {
  spider: Spider;
  rootDir: string;
  /** Depth used when the call sets none. */
  maxDepth?: number;
}

/** crawl_dependency_graph on a given index, shared by the MCP tool and its VS Code language model tool. */
export async function crawlDependencyGraph(
  context: CrawlContext,
  params: CrawlDependencyGraphParams,
  signal?: AbortSignal,
): Promise<CrawlDependencyGraphResult> {
  const { entryFile, maxDepth, limit, offset, onlyUsed, tokenBudget, communityMode } = params;
  const { spider } = context;
  const config = { rootDir: context.rootDir };

  await validateFileExists(entryFile);
  // An entry the analysis skipped (binary, unreadable) has no graph: say so instead of returning an empty one (#886 AC18.5).
  const entryKey = visibleText(normalizePath(path.relative(context.rootDir, entryFile)));
  const skipped = spider.getSkippedFiles().find((item) => item.file === entryKey);
  if (skipped) throw new Error(`${skipped.file} was skipped by the analysis: ${skipped.reason}`);
  const configuredMaxDepth = context.maxDepth;

  const graph = await spider.crawl(entryFile, { maxDepth, signal, projectLinks: true });

    // Build initial counts and detect cycles
    const { dependencyCount, dependentCount } = buildEdgeCounts(graph.edges);
    // Focus = the entry as written in the raw edges, which keep containment (the result edges do not).
    const entryNode = graph.nodes.find((node) => normalizePath(node) === normalizePath(entryFile)) ?? entryFile;
    const { cycles: circularDependencies, cycleCount, truncated: cyclesTruncated, focusCycleCount } = findCircularDependencies(graph.edges, entryNode);
    const cycleKinds = classifyCycles(circularDependencies, graph.edges);
    // Present whenever the workspace has a .NET model, even with no cycle at all; absent otherwise.
    const fileOwners = spider.getFileOwners(graph.nodes.map(normalizePath));
    const scopeFields = fileOwners
      ? buildCycleScopeFields(circularDependencies, fileOwners, config.rootDir, spider.getUnreadableProjects())
      : undefined;

    // Compute hubScore + communityId — same logic as CLI and extension
    const parentCounts: Record<string, number> = {};
    for (const [fp, cnt] of dependentCount) parentCounts[normalizePath(fp)] = cnt;
    const graphData: GraphData = { nodes: graph.nodes.map(normalizePath), edges: graph.edges, parentCounts };
    computeNodeMetadata(graphData, config.rootDir, communityMode);

    // Build node and edge info — use graphData.nodes (already normalized) so
    // metadata lookup keys match nodeMetadata index (Règle 03).
    const nodes = buildNodeInfo(
      graphData.nodes,
      dependencyCount,
      dependentCount,
      config.rootDir,
      graphData.nodeMetadata,
    );
    let edges = buildEdgeInfo(graph.edges, config.rootDir);

    // Filter by usage if requested
    if (onlyUsed === true) {
      if (edges.length > MAX_USAGE_VERIFICATIONS) {
        throw new Error(
          `onlyUsed supports at most ${MAX_USAGE_VERIFICATIONS} edges per request`,
        );
      }
      edges = await filterEdgesByUsage(spider, edges, signal);
      updateNodeCounts(nodes, edges);
    }

  // Nodes keep crawl order (nearest first). The page is [offset, offset+limit),
  // cut further by the tokenBudget; nextOffset resumes after the last node sent.
  const start = offset ?? 0;
  assertOffsetInRange(start, nodes.length, "nodes");
  const pageSize = Math.max(0, Math.min(nodes.length, limit === undefined ? nodes.length : start + limit) - start);
  const nodePaths = nodes.map((node) => node.path);
  const owners = pageOwners(nodePaths, edges.map((edge) => [edge.source, edge.target]));
  // Cycles page like edges: on a large repository they outweigh a whole page of nodes.
  const cycleOwners = pageOwners(nodePaths, circularDependencies);
  const onPage = (end: number) => (_: unknown, index: number) => cycleOwners[index] >= start && cycleOwners[index] < end;
  const page = (count: number): CrawlDependencyGraphResult => {
    const end = start + count;
    return {
      entryFile,
      maxDepth: maxDepth ?? configuredMaxDepth ?? 3,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      nodes: nodes.slice(start, end),
      edges: edges.filter((_, index) => owners[index] >= start && owners[index] < end),
      cycleCount,
      ...(cyclesTruncated ? { cyclesTruncated: true as const, entryCycleCount: focusCycleCount } : {}),
      circularDependencies: circularDependencies.filter(onPage(end)),
      cycleKinds: cycleKinds.filter(onPage(end)),
      ...(scopeFields ? pagedScopeFields(scopeFields, onPage(end)) : {}),
      // Partial whenever nodes remain after this page, cut by limit or by tokenBudget.
      truncated: end < nodes.length,
      ...(end < nodes.length ? { nextOffset: end } : {}),
      ...projectNotesField(graph.notes),
    };
  };
  if (!tokenBudget) return page(pageSize);

  const fullPage = page(pageSize);
  return fitToTokenBudget(pageSize, tokenBudget, (count) => {
    const budgeted = page(count);
    return {
      ...budgeted,
      omitted: {
        nodes: pageSize - count,
        edges: fullPage.edges.length - budgeted.edges.length,
        cycles: fullPage.circularDependencies.length - budgeted.circularDependencies.length,
      },
    };
  }).result;
}

/** Scope arrays follow the cycles of the page (same filter as cycleKinds); the counts stay whole-crawl. */
function pagedScopeFields(fields: CycleScopeFields, keep: (_: unknown, index: number) => boolean) {
  const { cycleScopes, cycleProjects, cycleUnownedFiles, cycleUnownedReasons, cycleProjectsTruncated, ...rest } = fields;
  const projects = cycleProjects.filter((item, index) => keep(item, index));
  const unownedFiles = cycleUnownedFiles.filter((item, index) => keep(item, index));
  const unownedReasons = cycleUnownedReasons.filter((item, index) => keep(item, index));
  const truncated = cycleProjectsTruncated.filter((item, index) => keep(item, index));
  // Names of the whole page are bounded (cycles x 50 names x 256 characters is tens of MB): later cycles lose their names first.
  let budget = MAX_SCOPE_NAMES_PER_PAGE;
  projects.forEach((list, index) => {
    const used = (list?.length ?? 0) + (unownedFiles[index]?.length ?? 0);
    if (used <= budget) {
      budget -= used;
      return;
    }
    projects[index] = list && [];
    unownedFiles[index] = unownedFiles[index] && [];
    unownedReasons[index] = unownedReasons[index] && [];
    truncated[index] = true;
  });
  return {
    cycleScopes: cycleScopes.filter((item, index) => keep(item, index)),
    cycleProjects: projects,
    cycleUnownedFiles: unownedFiles,
    cycleUnownedReasons: unownedReasons,
    cycleProjectsTruncated: truncated,
    ...rest,
  };
}

/** Scope names (projects plus unowned files) sent per page; the cycles past it keep their scope but name nothing. */
export const MAX_SCOPE_NAMES_PER_PAGE = 2000;

function createAbortError(): Error {
  const error = new Error("Tool invocation cancelled");
  error.name = "AbortError";
  return error;
}

/**
 * Find all files that reference/import a target file
 */
export async function executeFindReferencingFiles(
  params: FindReferencingFilesParams,
): Promise<FindReferencingFilesResult> {
  const { targetPath } = params;
  const spider = workerState.getSpider();
  const config = workerState.getConfig();

  await validateFileExists(targetPath);

  const toInfo = (ref: Dependency & { via?: string }): ReferencingFileInfo => ({
    path: ref.path,
    relativePath: getRelativePath(ref.path, config.rootDir),
    type: ref.type,
    line: ref.line,
    module: ref.module,
    ...(ref.typeOnly ? { typeOnly: true as const } : {}),
    ...(ref.via ? { via: getRelativePath(ref.via, config.rootDir) } : {}),
  });

  // A project-family target is named by solutions, projects and importers only: those links are its references (#958).
  if (isProjectFamilyFile(targetPath)) {
    const { links, notes } = spider.findProjectLinksTo(targetPath);
    const none = links.length === 0 && notes.problems.length === 0 ? [`no solution, project or import names ${getRelativePath(targetPath, config.rootDir)}`] : [];
    return {
      targetPath,
      referencingFileCount: links.length,
      referencingFiles: links.map(toInfo),
      ...projectNotesField(notes.problems, none),
    };
  }

  const references = await spider.findReferencingFilesThroughBarrels(targetPath);
  const result: FindReferencingFilesResult = {
    targetPath,
    referencingFileCount: references.length,
    referencingFiles: references.map(toInfo),
  };
  // A `.cs` keeps code-only counts (0 importers still reads as unused); its compiling projects go to their own field.
  if (/\.cs$/i.test(targetPath)) {
    const { links, notes } = spider.findProjectLinksTo(targetPath);
    const owners = links.map((link) => getRelativePath(link.path, config.rootDir));
    const cut = owners.length > MAX_PROJECT_LINKS_SHOWN ? [`${owners.length - MAX_PROJECT_LINKS_SHOWN} owning projects not listed (limit ${MAX_PROJECT_LINKS_SHOWN})`] : [];
    if (owners.length > 0) result.owningProjects = owners.slice(0, MAX_PROJECT_LINKS_SHOWN);
    Object.assign(result, projectNotesField(notes.problems, cut));
  }
  return result;
}
