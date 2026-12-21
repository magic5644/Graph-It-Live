import * as path from 'node:path';
import type { Dependency, SpiderConfig } from '../types';
import { isProjectLink, normalizePath, SpiderError, SpiderErrorCode } from '../types';
import { MAX_PROJECT_CRAWL_NODES } from '../../shared/constants';
import { isInIgnoredDirectory } from '../utils/PathPredicates';
import { isIndexedFile } from '../SourceFileFilters';
import { SpiderDependencyAnalyzer } from './SpiderDependencyAnalyzer';
import { getLogger } from '../../shared/logger';
import { describeSkippedFiles, isSkipError, MAX_REPORTED_FILES, relativeSkippedFiles, skipReason, skipSentence, visibleText, type SkippedFile } from '../utils/skippedFiles';
import type { GraphEdge } from '../../shared/graph-types';

const log = getLogger('SpiderGraphCrawler');

/** A file edge; a Rust `mod x;` one is marked containment, so cycle detection skips it (#595). */
export function fileEdge(source: string, target: string, { type, typeOnly }: Pick<Dependency, 'type' | 'typeOnly'>): GraphEdge {
  // A solution or project listing its files (#958) is containment too: a project referencing back is no cycle.
  if (type === 'mod' || type === 'contains') return { source, target, relationType: 'containment' };
  return typeOnly ? { source, target, typeOnly } : { source, target };
}

/**
 * The project links one crawl follows (#958): nodes they add are charged to MAX_PROJECT_CRAWL_NODES, past it they are
 * left out and the crawl says so; a `contains` target is drawn, never expanded (a project can list thousands of files).
 */
class ProjectLinkGate {
  private added = 0;
  private stopped = false;

  /** Whether the dependency may be drawn; `isNew` = it adds a node. */
  admit(dep: Dependency, isNew: boolean): boolean {
    if (!isProjectLink(dep) || !isNew) return true;
    if (this.added >= MAX_PROJECT_CRAWL_NODES) {
      this.stopped = true;
      return false;
    }
    this.added += 1;
    return true;
  }

  static expands(dep: Dependency): boolean {
    return dep.type !== 'contains';
  }

  notes(): string[] | undefined {
    return this.stopped ? [`crawl stopped at ${MAX_PROJECT_CRAWL_NODES} files reached through project links (limit); open one project for the rest`] : undefined;
  }
}

/** Files a crawl skipped (too large, timed out): never dropped silently, one note names them (#960 A2). */
class CrawlSkips {
  private readonly files: SkippedFile[] = [];
  private count = 0;

  add(filePath: string, error: SpiderError): void {
    this.count += 1;
    if (this.files.length < MAX_REPORTED_FILES) this.files.push({ file: filePath, reason: skipReason(error, filePath) });
  }

  note(rootDir: string): string | null {
    return describeSkippedFiles(relativeSkippedFiles(this.files, rootDir), this.count);
  }
}

/** The gate note and the skip note, absent when neither has anything to say. */
function crawlNotes(gate: ProjectLinkGate, skips: CrawlSkips, rootDir: string): { notes?: string[] } {
  const skipNote = skips.note(rootDir);
  const notes = [...(gate.notes() ?? []), ...(skipNote ? [skipNote] : [])];
  return notes.length > 0 ? { notes } : {};
}

/** Why the start file failed, never its raw message: an fs or parser message carries the absolute path (user contract). */
function failureReason(error: Error): string {
  const code = error instanceof SpiderError ? error.code : undefined;
  if (code === SpiderErrorCode.FILE_NOT_FOUND) return 'file not found';
  if (code === SpiderErrorCode.PERMISSION_DENIED) return 'permission denied';
  if (code === SpiderErrorCode.PARSE_ERROR) return 'parse error';
  return 'see the Graph-It-Live output for details';
}

/** The error an expansion reports for its start file; a cancellation passes through unchanged. */
export function expansionFailure(filePath: string, error: unknown): Error {
  // A non-Error throw has no message worth showing: the overlay gives the generic reason, the log keeps the value.
  const reason = error instanceof Error ? error : new Error('non-Error thrown', { cause: error });
  if (reason.name === 'AbortError') return reason;
  // The overlay names a reason only: the full error, path included, goes to the output channel. A skip is no failure: the reason is the file itself (size, read time), stated with its numbers (#960).
  if (isSkipError(reason)) {
    log.warn(`Expansion of ${filePath} skipped:`, reason.message);
    return new Error(`Skipped: ${skipSentence(reason, path.basename(filePath))}. Its dependencies are not shown.`, { cause: reason });
  }
  log.error(`Expansion of ${filePath} failed:`, reason);
  return new Error(`Could not analyse ${visibleText(path.basename(filePath))}: ${failureReason(reason)}`, { cause: error });
}

/**
 * Drawn nodes the crawl never analysed (a `contains` target, a node past the depth limit): the webview offers to expand
 * them (#958). Only files the index can analyse: a `.resx`, `.json` or image leaf would expand to nothing.
 */
function unexpanded(nodes: Iterable<string>, visited: ReadonlySet<string>, rootDir: string): { unexpandedNodes?: string[] } {
  const left = [...new Set([...nodes].map((node) => normalizePath(node)))].filter((node) => !visited.has(node) && !isInIgnoredDirectory(node, rootDir) && isIndexedFile(node));
  return left.length > 0 ? { unexpandedNodes: left } : {};
}

/**
 * Single responsibility: traverse the dependency graph and build (or extend) a graph view model.
 */
export class SpiderGraphCrawler {
  constructor(
    private readonly dependencyAnalyzer: SpiderDependencyAnalyzer,
    private readonly getConfig: () => SpiderConfig
  ) {}

  async crawl(
    startPath: string,
    options?: { maxDepth?: number; signal?: AbortSignal; projectLinks?: boolean },
  ): Promise<{ nodes: string[]; edges: GraphEdge[]; nodeLabels?: Record<string, string>; notes?: string[]; unexpandedNodes?: string[] }> {
    const gate = new ProjectLinkGate();
    const skips = new CrawlSkips();
    const nodes = new Set<string>();
    const edges: GraphEdge[] = [];
    const edgeIds = new Set<string>();
    const visited = new Set<string>();
    const nodeLabels: Record<string, string> = {};
    const maxDepth = options?.maxDepth ?? this.getConfig().maxDepth ?? 3;

    const throwIfAborted = (): void => {
      if (options?.signal?.aborted) {
        const error = new Error('Crawl cancelled');
        error.name = 'AbortError';
        throw error;
      }
    };

    log.debug(`Starting crawl from: ${startPath}`);

    const record = (from: string, dep: Dependency): void => {
      const edgeId = `${from}->${dep.path}`;
      if (!edgeIds.has(edgeId)) {
        edgeIds.add(edgeId);
        edges.push(fileEdge(from, dep.path, dep));
        log.debug(`Added edge: ${from} -> ${dep.path}`);
      }
      if (dep.module.startsWith('@') && dep.module.includes('/') && !dep.module.startsWith('@/')) {
        nodeLabels[dep.path] = dep.module;
      }
    };

    const crawlRecursive = async (filePath: string, depth: number) => {
      throwIfAborted();
      const normalizedFile = normalizePath(filePath);
      if (depth > maxDepth) {
        log.debug(`Skipping ${filePath}: max depth ${maxDepth} reached`);
        return;
      }

      if (visited.has(normalizedFile)) {
        log.debug(`Skipping ${filePath}: already visited`);
        return;
      }
      visited.add(normalizedFile);
      nodes.add(normalizedFile);

      try {
        const dependencies = await this.dependencyAnalyzer.analyze(filePath, { projectLinks: options?.projectLinks, strict: true });
        throwIfAborted();
        log.debug(`Found ${dependencies.length} dependencies for ${filePath}`);

        for (const dep of dependencies) {
          throwIfAborted();
          if (!gate.admit(dep, !nodes.has(dep.path))) continue;
          nodes.add(dep.path);
          record(normalizedFile, dep);

          if (isInIgnoredDirectory(dep.path, this.getConfig().rootDir)) {
            log.debug(`Skipping ${dep.path}: in ignored directory`);
          } else if (ProjectLinkGate.expands(dep)) {
            // eslint-disable-next-line no-await-in-loop -- depth-first crawl: the shared visited set and maxDepth make the reached nodes and edge order depend on this sequential order
            await crawlRecursive(dep.path, depth + 1);
          }
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        if (isSkipError(error)) skips.add(filePath, error);
        // External package/unreadable: skip
        log.debug(`Failed to analyze ${filePath}: ${error}`);
      }
    };

    await crawlRecursive(startPath, 0);

    log.debug(`Crawl completed: ${nodes.size} nodes, ${edges.length} edges`);

    return {
      nodes: Array.from(nodes),
      edges,
      nodeLabels: Object.keys(nodeLabels).length > 0 ? nodeLabels : undefined,
      ...crawlNotes(gate, skips, this.getConfig().rootDir),
      ...unexpanded(nodes, visited, this.getConfig().rootDir),
    };
  }

  async crawlFrom(
    startNode: string,
    existingNodes: Set<string>,
    extraDepth: number = 10,
    options?: {
      onBatch?: (batch: { nodes: string[]; edges: GraphEdge[]; nodeLabels?: Record<string, string> }) => Promise<void> | void;
      batchSize?: number;
      signal?: AbortSignal;
      totalHint?: number;
      projectLinks?: boolean;
    }
  ): Promise<{ nodes: string[]; edges: GraphEdge[]; nodeLabels?: Record<string, string>; notes?: string[]; unexpandedNodes?: string[] }> {
    const gate = new ProjectLinkGate();
    const skips = new CrawlSkips();
    const newNodes = new Set<string>();
    const newEdges: GraphEdge[] = [];
    const visited = new Set<string>();
    const nodeLabels: Record<string, string> = {};

    const normalizedExisting = new Set(Array.from(existingNodes).map((n) => normalizePath(n)));
    const normalizedStartNode = normalizePath(startNode);

    const batchNodes = new Set<string>();
    const batchEdges: GraphEdge[] = [];
    const edgeIds = new Set<string>();
    const batchLabels: Record<string, string> = {};
    const batchSize = options?.batchSize ?? 200;

    const throwIfAborted = (): void => {
      if (options?.signal?.aborted) {
        const error = new Error('Expansion cancelled');
        error.name = 'AbortError';
        throw error;
      }
    };

    const shouldSkipNode = (normalizedFile: string, depth: number): boolean => {
      if (depth > extraDepth) return true;
      if (normalizedFile === normalizedStartNode) {
        return depth !== 0 && visited.has(normalizedFile);
      }
      return visited.has(normalizedFile);
    };

    const processNewNode = (normalizedFile: string): void => {
      if (!normalizedExisting.has(normalizedFile)) {
        newNodes.add(normalizedFile);
        batchNodes.add(normalizedFile);
      }
    };

    const processDependency = (dep: Dependency, normalizedFile: string): void => {
      const edgeId = `${normalizedFile}->${dep.path}`;
      if (!edgeIds.has(edgeId)) {
        edgeIds.add(edgeId);
        newEdges.push(fileEdge(normalizedFile, dep.path, dep));
        batchEdges.push(fileEdge(normalizedFile, dep.path, dep));
      }

      if (!visited.has(dep.path) && !normalizedExisting.has(dep.path)) {
        newNodes.add(dep.path);
        batchNodes.add(dep.path);
      }

      if (dep.module.startsWith('@') && dep.module.includes('/') && !dep.module.startsWith('@/')) {
        nodeLabels[dep.path] = dep.module;
        batchLabels[dep.path] = dep.module;
      }
    };

    const flushBatch = async (): Promise<void> => {
      if (!options?.onBatch) {
        batchNodes.clear();
        batchEdges.length = 0;
        return;
      }

      if (batchNodes.size === 0 && batchEdges.length === 0) {
        return;
      }

      const payload = {
        nodes: Array.from(batchNodes),
        edges: [...batchEdges],
        nodeLabels: Object.keys(batchLabels).length > 0 ? { ...batchLabels } : undefined,
      };

      batchNodes.clear();
      batchEdges.length = 0;
      for (const key of Object.keys(batchLabels)) {
        delete batchLabels[key];
      }

      await options.onBatch(payload);
    };

    const crawlRecursive = async (filePath: string, depth: number): Promise<void> => {
      throwIfAborted();
      const normalizedFile = normalizePath(filePath);

      if (shouldSkipNode(normalizedFile, depth)) return;

      visited.add(normalizedFile);
      processNewNode(normalizedFile);

      try {
        const dependencies = await this.dependencyAnalyzer.analyze(filePath, { projectLinks: options?.projectLinks, strict: true });

        for (const dep of dependencies) {
          if (!gate.admit(dep, !visited.has(dep.path) && !normalizedExisting.has(dep.path) && !newNodes.has(dep.path))) continue;
          processDependency(dep, normalizedFile);

          if (!isInIgnoredDirectory(dep.path, this.getConfig().rootDir) && ProjectLinkGate.expands(dep)) {
            // eslint-disable-next-line no-await-in-loop -- depth-first crawl: the shared visited set, depth limit and onBatch flushes depend on this sequential order
            await crawlRecursive(dep.path, depth + 1);
          }
        }

        if (batchNodes.size + batchEdges.length >= batchSize) {
          await flushBatch();
        }
      } catch (error) {
        // The node the user asked to expand failing is an error, not an empty expansion; deeper files are skipped.
        if (depth === 0) throw expansionFailure(filePath, error);
        if (isSkipError(error)) skips.add(filePath, error);
        // External package/unreadable: skip
      }
    };

    await crawlRecursive(startNode, 0);
    await flushBatch();

    return {
      nodes: Array.from(newNodes),
      edges: newEdges,
      nodeLabels: Object.keys(nodeLabels).length > 0 ? nodeLabels : undefined,
      ...crawlNotes(gate, skips, this.getConfig().rootDir),
      ...unexpanded(newNodes, visited, this.getConfig().rootDir),
    };
  }
}

