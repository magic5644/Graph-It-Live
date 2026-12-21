import { Spider } from '../../analyzer/Spider';
import { fileEdge } from '../../analyzer/spider/SpiderGraphCrawler';
import { normalizePath, type Dependency } from '../../analyzer/types';
import path from 'node:path';
import { isInIgnoredDirectory } from '../../analyzer/utils/PathPredicates';
import { getRelativePath } from '../../shared/path';
import { isPathWithinRootCanonical } from '../../shared/pathSecurity';
import { isProjectFamilyFile } from '../../shared/constants';
import { computeNodeMetadata } from '../../analyzer/NodeMetadataBuilder';
import { collectReactReferencingPaths, enrichReactFramework } from '../../analyzer/ReactIdentity';
import type { CommunityMode, GraphData, GraphEdge, GraphNodeMetadata } from '../../shared/types';

type Logger = {
  debug: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
};

export interface NodeExpansionResult {
  command: 'expandedGraph';
  nodeId: string;
  data: Awaited<ReturnType<Spider['crawlFrom']>> & {
    nodeMetadata?: Record<string, GraphNodeMetadata>;
  };
  /** Not sent to the webview: what the crawl skipped (#960). GraphProvider shows them as one warning. */
  notes?: string[];
}

export interface ReferencingFilesResult {
  command: 'referencingFiles';
  nodeId: string;
  data: {
    nodes: string[];
    edges: GraphEdge[];
    parentCounts?: Record<string, number>;
    unusedEdges?: string[];
    nodeMetadata?: Record<string, GraphNodeMetadata>;
  };
  /** Not sent to the webview: GraphProvider shows the notes as one warning and counts the project links apart. */
  notes?: string[];
  projectLinkCount?: number;
}

export interface ExpansionCallbacks {
  signal?: AbortSignal;
  onBatch?: (
    batch: Awaited<ReturnType<Spider['crawlFrom']>>,
    totals: { nodes: number; edges: number }
  ) => Promise<void> | void;
  totalHint?: number;
}

/** Longest node id an expansion accepts (a path; PATH_MAX on Linux is 4,096). */
const MAX_NODE_ID_CHARS = 4096;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

export class NodeInteractionService {
  constructor(
    private readonly spider: Spider,
    private readonly logger: Logger,
    private readonly getCommunityMode: () => CommunityMode = () => 'path'
  ) {}

  /**
   * Why `nodeId` must not be expanded, or undefined. The id comes from the webview: only a workspace file
   * the graph shows, outside ignored directories, is analyzed. A file outside the workspace is not named.
   */
  private expansionRefusal(nodeId: string, knownNodes: Set<string>): string | undefined {
    // Checked first: the canonical check below walks every segment of the path, synchronously.
    if (nodeId.length > MAX_NODE_ID_CHARS || nodeId.includes('\0')) {
      return `Cannot expand this node: its id is not a file path of at most ${MAX_NODE_ID_CHARS} characters.`;
    }
    const root = this.spider.workspaceRoot;
    // The crawl reads the id as given: a relative id (or a drive-less one on Windows) would resolve against the
    // process directory or drive, not the root, so the id must resolve to the same path from both.
    if (path.resolve(nodeId) !== path.resolve(root, nodeId) || !isPathWithinRootCanonical(nodeId, root)) {
      return 'Cannot expand a file outside the workspace: only workspace files are analyzed.';
    }
    const relative = getRelativePath(nodeId, root);
    // The root itself may sit under a directory named like an ignored one; macOS and Windows names ignore case.
    if (isInIgnoredDirectory(CASE_INSENSITIVE_FS ? relative.toLowerCase() : relative)) {
      return `Cannot expand ${relative}: it is in an ignored directory (such as node_modules), which is not analyzed.`;
    }
    const id = normalizePath(nodeId);
    if (![...knownNodes].some((known) => normalizePath(known) === id)) {
      return `Cannot expand ${relative}: it is not in the current graph. Refresh the graph, then expand a node it shows.`;
    }
    return undefined;
  }

  async expandNode(
    nodeId: string,
    knownNodes: string[] | undefined,
    callbacks?: ExpansionCallbacks
  ): Promise<NodeExpansionResult> {
    this.logger.debug('Expanding node', nodeId);
    const knownNodesSet = new Set(knownNodes || []);
    const refusal = this.expansionRefusal(nodeId, knownNodesSet);
    if (refusal) throw new Error(refusal);
    const aggregatedNodes = new Set<string>();
    const aggregatedEdges: { source: string; target: string }[] = [];
    const aggregatedLabels: Record<string, string> = {};

    const edgeIds = new Set<string>();

    const addEdge = (edge: { source: string; target: string }): void => {
      const id = `${edge.source}->${edge.target}`;
      if (edgeIds.has(id)) return;
      edgeIds.add(id);
      aggregatedEdges.push(edge);
    };

    const handleBatch = async (batch: Awaited<ReturnType<Spider['crawlFrom']>>): Promise<void> => {
      batch.nodes.forEach((node) => aggregatedNodes.add(node));
      batch.edges.forEach(addEdge);
      if (batch.nodeLabels) {
        Object.assign(aggregatedLabels, batch.nodeLabels);
      }
      await callbacks?.onBatch?.(batch, { nodes: aggregatedNodes.size, edges: aggregatedEdges.length });
    };

    const newGraphData = await this.spider.crawlFrom(nodeId, knownNodesSet, 10, {
      onBatch: callbacks?.onBatch ? handleBatch : undefined,
      signal: callbacks?.signal,
      totalHint: callbacks?.totalHint,
      projectLinks: true,
    });

    // Ensure final batch is captured even if no streaming callback
    await handleBatch(newGraphData);

    // Recompute community metadata over the FULL known+new node set (GH #122):
    // community detection is path-based and needs the whole graph to stay
    // self-consistent, otherwise newly expanded nodes render with no cluster color.
    const fullNodes = Array.from(new Set([...knownNodesSet, ...aggregatedNodes]));
    const nodeMetadata = await this.computeMetadataForNodes(fullNodes);

    return {
      command: 'expandedGraph',
      nodeId,
      data: {
        nodes: Array.from(aggregatedNodes),
        edges: aggregatedEdges,
        nodeLabels: Object.keys(aggregatedLabels).length > 0 ? aggregatedLabels : undefined,
        nodeMetadata,
        ...(newGraphData.unexpandedNodes ? { unexpandedNodes: newGraphData.unexpandedNodes } : {}),
      },
      ...(newGraphData.notes?.length ? { notes: newGraphData.notes } : {}),
    };
  }

  async getReferencingFiles(
    nodeId: string,
    knownNodes?: string[]
  ): Promise<ReferencingFilesResult> {
    this.logger.debug('Finding referencing files for', nodeId);
    const codeReferences = await this.spider.findReferencingFiles(nodeId);
    const projectLinks = this.projectReferences(nodeId);
    // Solutions, projects and importers of a project file, and the owning projects of a `.cs`, come from the project-link maps.
    const referencingFiles = [...codeReferences, ...projectLinks.links];
    this.logger.debug('Found', referencingFiles.length, 'referencing files');

    const unusedEdges: string[] = [];

    // Check usage for each referencing file
    await Promise.all(codeReferences.map(async (d) => {
      try {
        const isUsed = await this.spider.verifyDependencyUsage(d.path, nodeId);
        if (isUsed) {
            this.logger.debug(`✓ Used import: ${d.path} uses ${nodeId}`);
        } else {
            // Add to unusedEdges
            const source = normalizePath(d.path);
            const target = normalizePath(nodeId);
            unusedEdges.push(`${source}->${target}`);
            this.logger.error(`⚠️ Unused import detected: ${source} imports but doesn't use ${target}`);
        }
      } catch (err) {
        this.logger.error(`Error checking usage for ${d.path} -> ${nodeId}:`, err);
      }
    }));

    const nodes = referencingFiles.map((d) => d.path);
    const edges = referencingFiles.map((d) => fileEdge(d.path, nodeId, d));

    const parentCounts = await this.populateParentCounts(nodes);

    // Recompute community metadata over the FULL known+new node set (GH #122):
    // extension never sent nodeMetadata for on-demand referencing-file lookups,
    // so the merged graph lost all cluster/color assignments for these nodes.
    const fullNodes = Array.from(new Set([...(knownNodes ?? []), ...nodes, nodeId]));
    const nodeMetadata = await this.computeMetadataForNodes(fullNodes);

    return {
      command: 'referencingFiles',
      nodeId,
      data: {
        nodes,
        edges,
        parentCounts: Object.keys(parentCounts).length > 0 ? parentCounts : undefined,
        unusedEdges: unusedEdges.length > 0 ? unusedEdges : undefined,
        nodeMetadata,
      },
      notes: projectLinks.notes,
      projectLinkCount: projectLinks.links.length,
    };
  }

  /** Project links naming a project-family file or a `.cs`; `notes` holds what the user must read (the index-off text, problems). */
  private projectReferences(nodeId: string): { links: Dependency[]; notes: string[] } {
    if (!isProjectFamilyFile(nodeId) && !/\.cs$/i.test(nodeId)) return { links: [], notes: [] };
    const { links, notes } = this.spider.findProjectLinksTo(nodeId);
    return { links, notes: notes.problems };
  }

  private async computeMetadataForNodes(
    nodes: string[]
  ): Promise<Record<string, GraphNodeMetadata> | undefined> {
    if (nodes.length === 0) return undefined;

    const parentCounts = await this.populateParentCounts(nodes);
    const communityMode = this.getCommunityMode();
    const tempData: GraphData = {
      nodes,
      edges: communityMode === 'louvain' ? await this.collectEdgesBetween(nodes) : [],
      parentCounts: Object.keys(parentCounts).length > 0 ? parentCounts : undefined,
    };
    computeNodeMetadata(tempData, this.spider.workspaceRoot, communityMode);
    const frameworkSources = collectReactReferencingPaths(nodes, file => this.spider.getIndexedReferencingFiles?.(file) ?? []);
    await enrichReactFramework(tempData, this.spider.workspaceRoot, frameworkSources);
    return tempData.nodeMetadata;
  }

  // Louvain needs the import edges between the known nodes, but the webview only sends their paths.
  private async collectEdgesBetween(nodes: string[]): Promise<GraphEdge[]> {
    const known = new Set(nodes.map(normalizePath));
    const edgeLists = await Promise.all(nodes.map(async (source) => {
      try {
        const dependencies = await this.spider.analyze(source);
        return dependencies
          .filter((dependency) => known.has(normalizePath(dependency.path)))
          .map((dependency) => ({ source, target: dependency.path }));
      } catch (err) {
        this.logger.debug('Failed to read dependencies for', source, err instanceof Error ? err.message : String(err));
        return [];
      }
    }));
    return edgeLists.flat();
  }

  private async populateParentCounts(nodes: string[]): Promise<Record<string, number>> {
    if (!this.spider.hasReverseIndex()) {
      return {};
    }

    const parentCounts: Record<string, number> = {};
    for (const node of nodes) {
      try {
        const count = this.spider.getCallerCount(node) + (isProjectFamilyFile(node) ? this.spider.getProjectLinkCount(node) : 0);
        if (count > 0) {
          parentCounts[node] = count;
        }
      } catch (err) {
        this.logger.debug(
          'Failed to compute parent counts for',
          node,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    return parentCounts;
  }
}
