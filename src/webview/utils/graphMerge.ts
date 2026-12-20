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
    unexpandedNodes: unexpandedAfterMerge(base, incoming),
  };
}


/**
 * Unexpanded nodes after a merge (#958). Only an incoming edge proves a node was analysed (a base edge may come from
 * Find References, which draws a file without analysing it). An incoming entry for a node the base already holds
 * only survives when the base still lists it: the user expanded it since.
 */
function unexpandedAfterMerge(base: GraphData, incoming: GraphData): string[] {
  const analysed = new Set((incoming.edges ?? []).map((edge) => normalizePath(edge.source)));
  const baseNodes = new Set((base.nodes ?? []).map((node) => normalizePath(node)));
  const baseLeft = new Set((base.unexpandedNodes ?? []).map((node) => normalizePath(node)));
  const fromBase = (base.unexpandedNodes ?? []).filter((node) => !analysed.has(normalizePath(node)));
  const fromIncoming = (incoming.unexpandedNodes ?? []).filter((node) => {
    const key = normalizePath(node);
    return !analysed.has(key) && (!baseNodes.has(key) || baseLeft.has(key));
  });
  return [...new Set([...fromBase, ...fromIncoming])];
}
