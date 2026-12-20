/**
 * File-level dependency graph types.
 * Contains types representing nodes, edges, and data structures
 * for the file-level dependency graph visualization.
 */

export interface GraphEdge {
  source: string;
  target: string;
  /** `containment`: a Rust `mod x;` declaration; drawn like a dependency, never part of a cycle. */
  relationType?: "dependency" | "call" | "reference" | "containment";
  /** Every import of `target` in `source` is type-only (`import type`, Python `if TYPE_CHECKING:`): erased at runtime (#745). */
  typeOnly?: boolean;
}

/** File-graph community detection: `path` groups by folder (default), `louvain` by import structure. */
export const COMMUNITY_MODES = ["path", "louvain"] as const;
export type CommunityMode = (typeof COMMUNITY_MODES)[number];

/** A UI framework whose components the graphs tell apart from plain functions and files. */
export type Framework = 'react' | 'vue';

/**
 * Per-node metadata for the file-level dependency graph.
 * All fields except hubScore are optional — absent means "not available", never default to 0.
 */
export interface GraphNodeMetadata {
  /** Proven framework identity, independent of the source language. */
  framework?: Framework;
  /** Normalized hub score in [0-1]: incoming degree / max incoming degree across workspace. Guard: max === 0 → 0. */
  hubScore: number;
  /** Raw line count from file content. Absent means not computed — consumers MUST NOT use ?? 0. */
  loc?: number;
  /** File extension without leading dot, lowercase (e.g. "ts", "tsx", "py"). Absent if unknown or empty. */
  fileExtension?: string;
  /**
   * Community assignment (path or Louvain, see CommunityMode).
   * 0 = no domain. 1+ = cluster id. absent = not yet computed.
   */
  communityId?: number;
  /** Domain identity, independent of numeric assignment order; empty = no domain. */
  communityKey?: string;
  /**
   * Owning .csproj folders (workspace-relative, `/`, sorted) of a `.cs` file when a .NET model exists (#899): `[]` = no owning
   * project (unowned). Only written for nodes in a cycle. Absent = non-.cs file, no .NET model or not in a cycle — consumers MUST NOT use ?? [].
   */
  projectOwners?: string[];
  /** Set with `projectOwners: []` when the file has more than 32 owning projects (not "no .csproj"). Only on nodes in a cycle. */
  projectOwnersCapped?: true;
}

export interface GraphData {
  nodes: string[];
  edges: GraphEdge[];
  /** Optional custom labels for nodes (key: node path, value: display label) */
  nodeLabels?: Record<string, string>;
  /** Optional map of parent counts (how many files import a node). If present, used to show/hide the Find References toggle button in the UI. */
  parentCounts?: Record<string, number>;
  /** Optional list of edge IDs (source-target) that represent unused dependencies (imports that are not used in code). */
  unusedEdges?: string[];
  /** Optional per-node metadata. Key = normalizePath(filePath). */
  nodeMetadata?: Record<string, GraphNodeMetadata>;
  /** Drawn nodes the crawl never analysed (normalizePath'd), e.g. a project's compiled files (#958): each gets an expand button that loads it on demand. */
  unexpandedNodes?: string[];
}
