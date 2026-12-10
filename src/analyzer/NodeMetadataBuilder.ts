import * as path from 'node:path';
import type { CommunityMode, GraphData, GraphNodeMetadata } from '../shared/graph-types.js';
import { detectCycles, hasTooManyOwners, type FileOwnerMap } from '../shared/cycleUtils.js';
import { normalizePath } from '../shared/path.js';
import { detectLouvainCommunityAssignments } from './community/LouvainCommunityDetector.js';
import { detectPathCommunityAssignments } from './community/PathCommunityDetector.js';

/** `projectOwners` of one cycle node (`[]` kept = unowned); over the owner cap: `[]` plus `projectOwnersCapped`. */
function writeProjectOwners(meta: GraphNodeMetadata, owners: FileOwnerMap, key: string): void {
  if (!Object.hasOwn(owners, key)) return;
  const capped = hasTooManyOwners(owners[key]);
  meta.projectOwners = capped ? [] : [...owners[key]];
  if (capped) meta.projectOwnersCapped = true;
}

/**
 * Computes and attaches `nodeMetadata` to a `GraphData` object.
 *
 * Must be called AFTER `parentCounts` has been populated on `graphData`.
 * Does NOT perform any filesystem reads.
 *
 * hubScore = parentCount / maxParentCount, rounded to 3 decimal places.
 * Guard: when maxParentCount === 0, all hubScores are 0.
 *
 * fileExtension: path.extname(filePath).slice(1).toLowerCase(), omitted if empty.
 * loc: not computed here (would require FS read) — absent on all nodes.
 * communityId/communityKey: folder-based for `path` (default), import-structure-based for `louvain`.
 *
 * projectOwners (#899): written from `owners` when given, only for keys it holds (`[]` kept = unowned) and only for nodes in a
 * cycle (a strongly connected group of `graphData.edges`: scopes are judged there, so the payload stays small on a big graph).
 * A file over MAX_OWNERS_PER_FILE owners gets `[]` plus `projectOwnersCapped: true` ("more than 32 owning projects"), never a
 * truncated list. Ceiling: the cycle test runs on all edges, a superset of the runtime cycles the webview scopes.
 *
 * CRITICAL ARCHITECTURE RULE: NO import from 'vscode' — pure Node.js only.
 */
export function computeNodeMetadata(
  graphData: GraphData,
  workspaceRoot?: string,
  communityMode: CommunityMode = 'path',
  owners?: FileOwnerMap,
): void {
  const nodes = graphData.nodes;
  if (nodes.length === 0) return;

  const parentCounts = graphData.parentCounts ?? {};

  const maxCount = Math.max(
    ...nodes.map((p) => parentCounts[normalizePath(p)] ?? 0),
    1,
  );

  const nodeMetadata: Record<string, GraphNodeMetadata> = {};
  const cycleNodes = owners ? detectCycles(graphData.edges.map(({ source, target }) => ({ source: normalizePath(source), target: normalizePath(target) }))) : undefined;

  for (const filePath of nodes) {
    const key = normalizePath(filePath);
    const rawCount = parentCounts[key] ?? 0;
    const hubScore = Math.round((rawCount / maxCount) * 1000) / 1000;
    const ext = path.extname(filePath).slice(1).toLowerCase();

    const meta: GraphNodeMetadata = { hubScore };
    if (ext) meta.fileExtension = ext;
    if (owners && cycleNodes?.has(key)) writeProjectOwners(meta, owners, key);
    nodeMetadata[key] = meta;
  }

  graphData.nodeMetadata = nodeMetadata;

  try {
    const communityMap = communityMode === 'louvain'
      ? detectLouvainCommunityAssignments(graphData, workspaceRoot)
      : detectPathCommunityAssignments(graphData.nodes, workspaceRoot);
    for (const [filePath, assignment] of communityMap) {
      const meta = graphData.nodeMetadata?.[normalizePath(filePath)];
      if (meta) Object.assign(meta, assignment);
    }
  } catch (err) {
    console.warn('[NodeMetadataBuilder] Community detection failed, skipping:', err);
  }
}
