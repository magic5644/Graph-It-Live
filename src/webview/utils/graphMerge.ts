import type { GraphData, GraphNodeMetadata } from '../../shared/types';
import { normalizePath } from './path';

export function mergeEdgesUnique(
  base: Array<{ source: string; target: string }>,
  incoming: Array<{ source: string; target: string }>
): Array<{ source: string; target: string }> {
  const merged: Array<{ source: string; target: string }> = [...base];
  const seen = new Set<string>(base.map((e) => `${e.source}->${e.target}`));
  for (const edge of incoming) {
    const key = `${edge.source}->${edge.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(edge);
  }
  return merged;
}

export function mergeGraphDataUnion(base: GraphData, incoming: GraphData): GraphData {
  const nodes = Array.from(new Set([...(base.nodes ?? []), ...(incoming.nodes ?? [])]));
  const edges = mergeEdgesUnique(base.edges ?? [], incoming.edges ?? []);

  const labels = { ...base.nodeLabels, ...incoming.nodeLabels };
  const parentCounts = { ...base.parentCounts, ...incoming.parentCounts };
  // Merge nodeMetadata (communityId) so cluster grouping survives expand/
  // referencing-file merges (GH #122) — dropping this loses all cluster colors.
  const nodeMetadata: Record<string, GraphNodeMetadata> = {
    ...base.nodeMetadata,
    ...incoming.nodeMetadata,
  };

  return {
    nodes,
    edges,
    nodeLabels: Object.keys(labels).length > 0 ? labels : undefined,
    parentCounts: Object.keys(parentCounts).length > 0 ? parentCounts : undefined,
    nodeMetadata: Object.keys(nodeMetadata).length > 0 ? nodeMetadata : undefined,
    unusedEdges: [...new Set([...(base.unusedEdges || []), ...(incoming.unusedEdges || [])])],
    unexpandedNodes: unexpandedAfterMerge(base, incoming, edges),
  };
}


/** Union of the unexpanded nodes, minus any node a merged edge leaves from: that node has been analysed (#958). */
function unexpandedAfterMerge(base: GraphData, incoming: GraphData, edges: Array<{ source: string }>): string[] {
  const analysed = new Set(edges.map((edge) => normalizePath(edge.source)));
  return [...new Set([...(base.unexpandedNodes ?? []), ...(incoming.unexpandedNodes ?? [])])].filter((node) => !analysed.has(normalizePath(node)));
}
