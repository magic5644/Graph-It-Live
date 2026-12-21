import * as path from 'node:path';
import { Spider } from '../../analyzer/Spider';
import { shown } from '../../analyzer/architecture/dotnetXml';
import { computeNodeMetadata } from '../../analyzer/NodeMetadataBuilder';
import { collectReactReferencingPaths, enrichReactFramework } from '../../analyzer/ReactIdentity';
import { isProjectFamilyFile } from '../../shared/constants';
import { normalizePath } from '../../shared/path';
import { mapWithConcurrency } from '../../shared/concurrency';
import type { UnusedAnalysisCache } from './UnusedAnalysisCache';

type Logger = {
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  debug: (message: string, ...args: unknown[]) => void;
};

import type { CommunityMode, GraphData } from '../../shared/types';

export interface GraphViewServiceConfig {
  unusedAnalysisConcurrency: number;
  unusedAnalysisMaxEdges: number;
}

/** Facts behind one project-problems toast, for the output channel (#960). */
export interface ProjectProblemsReport {
  /** Workspace-relative with `/`, escaped. */
  file: string;
  problems: readonly string[];
  /** The CLI command that lists them; a path that is not shell-safe is `<path>` and the basename follows on its own line. */
  cli: string;
}
type WarnProjectProblems = (message: string, report: ProjectProblemsReport) => void;
const MAX_FIRST_PROBLEM = 400;
/** `warnedProblems` is cleared above this many keys: one entry per (root, problem set) must not grow without bound. */
const MAX_WARNED_KEYS = 256;

/** Path characters that mean nothing to a POSIX shell, cmd.exe or PowerShell inside double quotes; no leading `-`, read as an option. */
const SHELL_SAFE_PATH = /^(?!-)[\w./@+ -]+$/;

export class GraphViewService {
  constructor(
    private readonly spider: Spider,
    private readonly logger: Logger,
    private readonly config: GraphViewServiceConfig,
    private readonly unusedCache?: UnusedAnalysisCache,
    private readonly getCommunityMode: () => CommunityMode = () => 'path',
    /** Shows one warning for a project-family root whose links are incomplete (#958); the service keeps it to one per root and problem set. */
    private readonly warnProjectProblems?: WarnProjectProblems
  ) {}

  /** Problems of the last project-family root built (empty for any other root), read by the E2E context. */
  lastProjectProblems: string[] = [];
  private readonly warnedProblems = new Set<string>();

  async buildGraphData(
    filePath: string,
    checkUsage: boolean = false,
    existingGraphData?: GraphData,
    referencingFiles?: Set<string>
  ): Promise<GraphData> {
    const graphData: GraphData = existingGraphData ?? await this.crawlRoot(filePath);
    if (!existingGraphData) {
      this.logger.info('Crawl completed:', graphData.nodes.length, 'nodes,', graphData.edges.length, 'edges');
    }

    if (graphData.nodes.length === 0) {
      this.logger.warn('No nodes found for', filePath);
    } else if (graphData.edges.length === 0) {
      this.logger.warn('No edges found despite', graphData.nodes.length, 'nodes');
      this.logger.debug('Nodes:', graphData.nodes);
    }

    // Apply symbol-based filtering if referencingFiles is set
    let filteredNodes = graphData.nodes;
    let filteredEdges = graphData.edges;

    if (referencingFiles && referencingFiles.size > 0) {
      this.logger.debug('Filtering graph to', referencingFiles.size, 'referencing files');

      // Filter nodes to only include files that reference the selected symbol
      filteredNodes = graphData.nodes.filter(node => referencingFiles.has(node));

      // Filter edges to only include those between referencing files
      filteredEdges = graphData.edges.filter(edge =>
        referencingFiles.has(edge.source) && referencingFiles.has(edge.target)
      );

      this.logger.info(
        'Symbol filtering applied:',
        filteredNodes.length,
        'nodes,',
        filteredEdges.length,
        'edges (from',
        graphData.nodes.length,
        '/',
        graphData.edges.length,
        ')'
      );
    }

    const enrichedData: GraphData = {
      nodes: filteredNodes,
      edges: filteredEdges,
      nodeLabels: graphData.nodeLabels,
      ...(graphData.unexpandedNodes ? { unexpandedNodes: graphData.unexpandedNodes } : {}),
    };

    if (checkUsage) {
      await this.populateUnusedEdges(enrichedData);
    }

    if (await this.hasParentCounts()) {
      await this.populateParentCounts(enrichedData);
    }

    // Compute per-node metadata (hubScore, fileExtension) from parentCounts.
    // computeNodeMetadata is pure — no FS reads, no vscode imports.
    computeNodeMetadata(enrichedData, this.spider.workspaceRoot, this.getCommunityMode(), this.spider.getFileOwners(enrichedData.nodes.map(normalizePath)));
    const frameworkSources = collectReactReferencingPaths(enrichedData.nodes, file => this.spider.getIndexedReferencingFiles?.(file) ?? []);
    await enrichReactFramework(enrichedData, this.spider.workspaceRoot, frameworkSources);

    return enrichedData;
  }

  private async crawlRoot(filePath: string): Promise<GraphData> {
    const crawled = await this.spider.crawl(filePath, { projectLinks: true });
    await this.recordProjectProblems(filePath, crawled.notes);
    return crawled;
  }

  /** Problems of the root's project links plus a crawl cut: kept for the E2E context and warned once per (root, problem set). */
  private async recordProjectProblems(filePath: string, crawlNotes: readonly string[] | undefined): Promise<void> {
    if (!isProjectFamilyFile(filePath)) {
      this.lastProjectProblems = [];
      return;
    }
    const problems = [...(await this.spider.getProjectLinks(filePath)).notes.problems, ...(crawlNotes ?? [])];
    this.lastProjectProblems = problems;
    const key = `${normalizePath(filePath)}\n${problems.join('\n')}`;
    if (problems.length === 0 || !this.warnProjectProblems || this.warnedProblems.has(key)) return;
    if (this.warnedProblems.size >= MAX_WARNED_KEYS) this.warnedProblems.clear();
    this.warnedProblems.add(key);
    const { message, report } = this.projectProblemsReport(filePath, problems);
    this.warnProjectProblems(message, report);
  }

  /**
   * Count and first problem (no command: the toast stays short, the channel holds the rest). The CLI path is inlined in double
   * quotes only when it holds characters no shell reads (POSIX shells, cmd.exe, PowerShell alike); any other path is `<path>`.
   */
  private projectProblemsReport(filePath: string, problems: readonly string[]): { message: string; report: ProjectProblemsReport } {
    const relative = path.relative(this.spider.workspaceRoot, filePath).replaceAll('\\', '/');
    const command = 'graph-it tool analyze_dependencies --filePath';
    const cli = SHELL_SAFE_PATH.test(relative) ? `${command} "${relative}"` : `${command} <path>\n${shown(path.basename(filePath))}`;
    const count = problems.length === 1 ? '1 problem' : `${problems.length} problems`;
    const first = shown(problems[0].slice(0, MAX_FIRST_PROBLEM)).replace(/\.$/, '');
    return { message: `Graph-It-Live: ${count} in the project links of ${shown(relative)}. First: ${first}`, report: { file: shown(relative), problems, cli } };
  }

  private async hasParentCounts(): Promise<boolean> {
    return this.spider.hasReverseIndex();
  }

  private async populateParentCounts(graphData: GraphData): Promise<void> {
    const parentCounts: Record<string, number> = {};
    for (const node of graphData.nodes) {
      // A `.cs` badge stays code-only (its owning project is one Find References away); a project file counts its links.
      const count = this.spider.getCallerCount(node) + (isProjectFamilyFile(node) ? this.spider.getProjectLinkCount(node) : 0);
      if (count > 0) {
        parentCounts[normalizePath(node)] = count;
      }
    }

    if (Object.keys(parentCounts).length > 0) {
      graphData.parentCounts = parentCounts;
    }
  }

  private async populateUnusedEdges(
    graphData: GraphData,
    onProgress?: (current: number, total: number) => void
  ): Promise<void> {
    // Check if graph exceeds threshold
    if (this.shouldSkipAnalysis(graphData.edges.length)) {
      return;
    }
    
    // Group edges by source file
    const edgesBySource = this.groupEdgesBySource(graphData.edges);
    this.logger.info(`Analyzing ${edgesBySource.size} source files for unused edges (${graphData.edges.length} total edges)`);

    // Analyze in batches with configurable concurrency
    const unusedEdges = await this.analyzeBatches(edgesBySource, onProgress);

    this.logAnalysisResults(unusedEdges.length, graphData.edges.length);
    if (unusedEdges.length > 0) {
      graphData.unusedEdges = unusedEdges;
    }
  }

  private shouldSkipAnalysis(edgeCount: number): boolean {
    if (this.config.unusedAnalysisMaxEdges > 0 && edgeCount > this.config.unusedAnalysisMaxEdges) {
      this.logger.warn(
        `Skipping unused analysis: ${edgeCount} edges exceeds threshold of ${this.config.unusedAnalysisMaxEdges}. ` +
        `Use toolbar button for manual analysis or increase graph-it-live.unusedAnalysisMaxEdges setting.`
      );
      return true;
    }
    return false;
  }

  private groupEdgesBySource(edges: Array<{ source: string; target: string }>): Map<string, Array<{ source: string; target: string }>> {
    const edgesBySource = new Map<string, Array<{ source: string; target: string }>>();
    for (const edge of edges) {
      const group = edgesBySource.get(edge.source) || [];
      group.push(edge);
      edgesBySource.set(edge.source, group);
    }
    return edgesBySource;
  }

  private async analyzeBatches(
    edgesBySource: Map<string, Array<{ source: string; target: string }>>,
    onProgress?: (current: number, total: number) => void
  ): Promise<string[]> {
    const unusedEdges: string[] = [];
    const CONCURRENCY = this.config.unusedAnalysisConcurrency;
    const sourceFiles = Array.from(edgesBySource.keys());
    let processedFiles = 0;
    
    // Bounded pool: a slow file no longer holds back a whole batch; results stay in source order.
    const allResults = await mapWithConcurrency(sourceFiles, CONCURRENCY, async (sourceFile) => {
      const results = await this.analyzeSourceFile(sourceFile, edgesBySource.get(sourceFile) ?? []);
      processedFiles = this.reportProgress(processedFiles + 1, sourceFiles.length, onProgress);
      return results;
    });

    for (const results of allResults) {
      for (const { edge, isUsed } of results) {
        if (!isUsed) {
          unusedEdges.push(`${edge.source}->${edge.target}`);
        }
      }
    }

    return unusedEdges;
  }

  private async analyzeSourceFile(
    sourceFile: string,
    edges: Array<{ source: string; target: string }>
  ): Promise<Array<{ edge: { source: string; target: string }; isUsed: boolean }>> {
    const targetFiles = edges.map(e => e.target);
    
    try {
      const usageMap = await this.getUsageMap(sourceFile, targetFiles);
      return edges.map(edge => ({ edge, isUsed: usageMap.get(edge.target) ?? true }));
    } catch (error) {
      this.logger.warn(`Failed to analyze ${sourceFile}, assuming all edges used:`, error);
      return edges.map(edge => ({ edge, isUsed: true }));
    }
  }

  private async getUsageMap(sourceFile: string, targetFiles: string[]): Promise<Map<string, boolean>> {
    // Try cache first
    let usageMap = await this.unusedCache?.get(sourceFile, targetFiles) ?? null;
    
    if (usageMap) {
      this.logger.debug(`Cache hit for ${sourceFile} (${targetFiles.length} targets)`);
      return usageMap;
    }

    // Cache miss - perform analysis
    usageMap = await this.spider.verifyDependencyUsageBatch(sourceFile, targetFiles);
    
    // Store in cache
    if (this.unusedCache && usageMap.size > 0) {
      await this.unusedCache.set(sourceFile, usageMap);
    }

    return usageMap;
  }

  private reportProgress(processed: number, total: number, onProgress?: (current: number, total: number) => void): number {
    const count = Math.min(processed, total);
    this.logger.debug(`Progress: ${count}/${total} source files analyzed`);
    onProgress?.(count, total);
    return count;
  }

  private logAnalysisResults(unusedCount: number, totalCount: number): void {
    if (unusedCount > 0) {
      this.logger.info(`Found ${unusedCount} unused edges out of ${totalCount} total`);
    } else {
      this.logger.info(`All ${totalCount} edges are in use`);
    }
  }
}
