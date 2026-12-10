import { parseArgs } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getRelativePath, normalizePath } from '../../shared/path';
import { renderHtmlPage } from '../../analyzer/export/HtmlExporter';
import { validateWorkspacePath } from '../../shared/pathSecurity';
import { computeNodeMetadata } from '../../analyzer/NodeMetadataBuilder';
import { collectReactReferencingPaths, enrichReactFramework } from '../../analyzer/ReactIdentity';
import { workerState } from '../../mcp/shared/state';
import { CliError, ExitCode } from '../errors';
import { readCommunityMode } from '../options';
import type { CliRuntime } from '../runtime';
import { closestPathsHint } from '../../analyzer/utils/SymbolLookup';
import { resolveInWorkspace, writeWorkspaceFile } from '../workspaceFiles';
import type { GraphData } from '../../shared/graph-types';

type RawRecord = Record<string, unknown>;

function getStringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function getNormalizedNodeId(node: RawRecord): string {
  const id = getStringValue(node['id']);
  if (id) {
    return normalizePath(id);
  }

  const filePath = getStringValue(node['path']);
  return filePath ? normalizePath(filePath) : '';
}

function getNormalizedEdgeEndpoint(edge: RawRecord, key: 'source' | 'target'): string {
  const value = getStringValue(edge[key]);
  return value ? normalizePath(value) : '';
}

function parseArchitectureOutput(raw: RawRecord): {
  rawNodes: RawRecord[];
  rawEdges: RawRecord[];
} {
  const rawNodes = Array.isArray(raw['nodes']) ? (raw['nodes'] as RawRecord[]) : [];
  const rawEdges = Array.isArray(raw['edges']) ? (raw['edges'] as RawRecord[]) : [];
  return { rawNodes, rawEdges };
}

function buildGraphData(rawNodes: RawRecord[], rawEdges: RawRecord[]): GraphData {
  const graphData: GraphData = {
    nodes: rawNodes.map(getNormalizedNodeId),
    edges: rawEdges.map(edge => ({
      source: getNormalizedEdgeEndpoint(edge, 'source'),
      target: getNormalizedEdgeEndpoint(edge, 'target'),
    })),
    unusedEdges: [],
  };

  const parentCounts: Record<string, number> = {};
  for (const node of rawNodes) {
    const depCount = Number(node['dependentCount'] ?? 0);
    if (depCount <= 0) {
      continue;
    }

    const id = getNormalizedNodeId(node);
    if (id) {
      parentCounts[id] = depCount;
    }
  }

  if (Object.keys(parentCounts).length > 0) {
    graphData.parentCounts = parentCounts;
  }

  return graphData;
}

function filterGraphByScope(graphData: GraphData, resolvedScope?: string): void {
  if (!resolvedScope) {
    return;
  }

  const isFile = graphData.nodes.includes(resolvedScope);
  let kept: Set<string>;
  if (isFile) {
    kept = new Set([resolvedScope]);
    for (const edge of graphData.edges) {
      if (edge.source === resolvedScope) {
        kept.add(edge.target);
      }
      if (edge.target === resolvedScope) {
        kept.add(edge.source);
      }
    }
  } else {
    const prefix = resolvedScope.endsWith('/') ? resolvedScope : resolvedScope + '/';
    kept = new Set(graphData.nodes.filter(node => node === resolvedScope || node.startsWith(prefix)));
  }

  graphData.nodes = graphData.nodes.filter(node => kept.has(node));
  graphData.edges = graphData.edges.filter(edge => kept.has(edge.source) && kept.has(edge.target));
  if (graphData.unusedEdges) {
    graphData.unusedEdges = graphData.unusedEdges.filter(edge => kept.has(edge));
  }
}

/** A scope outside the workspace exits 5; a missing one exits 1 with the closest names of its folder, never an empty graph. */
function assertScopeExists(rawScope: string, resolvedScope: string, workspaceRoot: string): void {
  try {
    validateWorkspacePath(resolvedScope, workspaceRoot);
  } catch {
    throw new CliError(`Scope outside the workspace: ${rawScope}`, ExitCode.SECURITY_VIOLATION);
  }
  if (fs.existsSync(resolvedScope)) return;
  throw new CliError(`Scope not found: ${rawScope}.${closestPathsHint(resolvedScope, workspaceRoot)} Pass a file or folder of the workspace.`, ExitCode.GENERAL_ERROR);
}

export async function runExportHtml(
  runtime: CliRuntime,
  workspaceName: string,
  args: string[],
  scopePath?: string,
): Promise<void> {
  const communityMode = readCommunityMode(args);
  // communities is declared so its value is not read as the scope positional.
  const { values: cmdValues, positionals } = parseArgs({
    args,
    options: { output: { type: 'string', short: 'o' }, communities: { type: 'string' } },
    strict: false,
    allowPositionals: true,
  });
  // Refused before any work, as diagram --output is: the file stays in the workspace; - writes to stdout.
  const output = typeof cmdValues.output === 'string' ? cmdValues.output : 'graph.html';
  if (output !== '-' && !/\.html?$/i.test(output)) {
    throw new CliError(`--output ${output} does not match --format html: name it *.html.`, ExitCode.GENERAL_ERROR);
  }
  const outputPath = output === '-' ? undefined : resolveInWorkspace(runtime.workspaceRoot, output);

  // Resolve scope: positional arg > scopePath from session state
  const rawScope = positionals[0] ?? scopePath;
  const resolvedScope = rawScope ? normalizePath(path.resolve(runtime.workspaceRoot, rawScope)) : undefined;
  if (rawScope && resolvedScope) assertScopeExists(rawScope, resolvedScope, runtime.workspaceRoot);

  // Build graph data by delegating to the architecture command (json format)
  const { run: architectureRun } = await import('./architecture.js');
  const jsonOutput = await architectureRun([], runtime, 'json');
  const raw = JSON.parse(jsonOutput) as RawRecord;
  const { rawNodes, rawEdges } = parseArchitectureOutput(raw);
  const graphData = buildGraphData(rawNodes, rawEdges);
  // Communities are computed on the whole graph, before the scope filter, so groups keep
  // the same memberships as the architecture output.
  computeNodeMetadata(graphData, runtime.workspaceRoot, communityMode, workerState.spider?.getFileOwners(graphData.nodes.map(normalizePath))); // populates hubScore + communityId

  // Scope filter: positional arg or state.lastFile narrows the graph
  filterGraphByScope(graphData, resolvedScope);
  const frameworkSources = collectReactReferencingPaths(graphData.nodes, file => workerState.spider?.getIndexedReferencingFiles(file) ?? []);
  await runtime.progress.phase("Detecting React components", () => enrichReactFramework(graphData, runtime.workspaceRoot, frameworkSources));

  const page = {
    graphData,
    context: {
      scope: resolvedScope ? getRelativePath(resolvedScope, normalizePath(runtime.workspaceRoot)) || '.' : 'workspace',
      revision: runtime.loadState()?.lastScanTimestamp,
      communityMode: communityMode ?? 'path',
      failedFiles: Array.isArray(raw['failedFiles']) ? raw['failedFiles'].length : 0,
    },
    workspaceName,
    workspaceRoot: runtime.workspaceRoot,
  };
  if (outputPath === undefined) {
    process.stdout.write(renderHtmlPage(page));
    return;
  }
  // Same guard as diagram --output: never through a symbolic or hard link, never over a non-regular file.
  await writeWorkspaceFile(runtime.workspaceRoot, output, renderHtmlPage(page));
  process.stdout.write(`Graph exported to ${getRelativePath(normalizePath(outputPath), normalizePath(runtime.workspaceRoot))}\n`);
}
