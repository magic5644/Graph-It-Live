import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AstWorkerHost } from './ast/AstWorkerHost';
import { SymbolAnalysisCache } from './cache/SymbolAnalysisCache';
import { Cache } from './Cache';
import { FileReader } from './FileReader';
import { IndexerStatus, type IndexerStatusSnapshot } from './IndexerStatus';
import { markUnsettled } from './utils/unsettledResults';
import { LanguageService } from './LanguageService';
import { importersToReadAgain } from './movedImports';
import { ReferencingFilesFinder } from './ReferencingFilesFinder';
import { ReverseIndexManager } from './ReverseIndexManager';
import { ignoredFilesOf, SourceFileCollector } from './SourceFileCollector';
import { createExclusionMatcher, IGNORE_FILES, isIndexedFile, isSupportedSourceFile } from './SourceFileFilters';
import { extendsConfigFiles, isManifestOf, manifestFiles, resolverConfigFiles } from './cache/configFingerprint';
import { SpiderCacheCoordinator } from './spider/SpiderCacheCoordinator';
import { SpiderDependencyAnalyzer } from './spider/SpiderDependencyAnalyzer';
import { expansionFailure, fileEdge, SpiderGraphCrawler } from './spider/SpiderGraphCrawler';
import { SpiderIndexingCancellation } from './spider/SpiderIndexingCancellation';
import { SpiderIndexingService } from './spider/SpiderIndexingService';
import { SpiderReferenceLookup } from './spider/SpiderReferenceLookup';
import { SpiderSymbolService, type SymbolRequest } from './spider/SpiderSymbolService';

export type { SymbolRequest } from './spider/SpiderSymbolService';
import { SpiderWorkerManager } from './spider/SpiderWorkerManager';
import { SymbolDependencyHelper } from './SymbolDependencyHelper';
import { isProjectLink, SpiderError, type Dependency, type ILanguageAnalyzer, type IndexingProgressCallback, type ProjectLinksResult, type ProjectNotes, type SpiderConfig, type WorkspaceListing } from './types';
import { isProjectFamilyFile, MAX_PROJECT_LINKS_SHOWN, RESOLVER_CONFIG_FILE_REGEX } from '@/shared/constants';
import { mapWithConcurrency } from '@/shared/concurrency';
import { getLogger } from '@/shared/logger';
import { normalizePath } from '@/shared/path';
import type { GraphEdge } from '@/shared/graph-types';
import { YIELD_INTERVAL_MS, yieldToEventLoop } from './utils/EventLoopYield';
import { PathResolver } from './utils/PathResolver';
import type { OutOfRootImports } from './utils/workspaceBoundary';
import { ReportReads } from './utils/ReportReads';
import { relativeSkippedFiles, skipReason, type SkippedFile } from './utils/skippedFiles';
import { resolveTargets } from './utils/resolveFileImports';
import { attributeNameAt, caseVariantOf, sameCaseFileOf, locateUnfollowedImports, projectFolders, shownAmbiguous, writtenName, type UnfollowedImport, type UnresolvedImport } from './utils/unresolvedImports';

const log = getLogger('Spider');

// Some file systems store mtimes in whole seconds: an edit during indexing may predate its start by that much.
const MTIME_GRANULARITY_MS = 2000;

/** What a review of moved files did: the files read again, and those that left the index. */
export interface MovedFilesReview {
  reread: string[];
  removed: string[];
}

/**
 * Internal interface defining all services required by Spider.
 * This interface is used by SpiderBuilder to pass fully initialized services to Spider's constructor.
 * 
 * @internal
 */
export interface SpiderServices {
  /** Spider configuration object */
  config: SpiderConfig;
  
  /** Language service for TypeScript/JavaScript analysis */
  languageService: LanguageService;
  
  /** Path resolver for module resolution */
  resolver: PathResolver;
  
  /** Cache for dependency analysis results */
  cache: Cache<Dependency[]>;
  
  /** Cache for symbol analysis results */
  symbolCache: Cache<{
    symbols: import('./types').SymbolInfo[];
    dependencies: import('./types').SymbolDependency[];
  }>;
  
  /** File reader utility */
  fileReader: FileReader;
  
  /** AST worker host for isolated ts-morph operations */
  astWorkerHost: AstWorkerHost;
  
  /** Reverse index manager for O(1) reverse dependency lookups */
  reverseIndexManager: ReverseIndexManager;
  
  /** Indexer status tracker */
  indexerStatus: IndexerStatus;
  
  /** Worker manager for background indexing */
  workerManager: SpiderWorkerManager;
  
  /** Cancellation token for indexing operations */
  cancellation: SpiderIndexingCancellation;
  
  /** Source file collector for finding project files */
  sourceFileCollector: SourceFileCollector;
  
  /** Finder for files that reference a target file */
  referencingFilesFinder: ReferencingFilesFinder;
  
  /** Helper for resolving symbol dependencies */
  symbolDependencyHelper: SymbolDependencyHelper;
  
  /** Core dependency analyzer */
  dependencyAnalyzer: SpiderDependencyAnalyzer;
  
  /** Reference lookup service (handles circular dependency with referencingFilesFinder) */
  referenceLookup: SpiderReferenceLookup;
  
  /** Symbol analysis service */
  symbolService: SpiderSymbolService;
  
  /** Graph crawler for dependency graph traversal */
  graphCrawler: SpiderGraphCrawler;
  
  /** Indexing service for background analysis */
  indexingService: SpiderIndexingService;
  
  /** Cache coordinator for managing all caches */
  cacheCoordinator: SpiderCacheCoordinator;
}

/**
 * Main analyzer class - "The Spider"
 *
 * This class is a thin facade that composes multiple single-responsibility services
 * for dependency analysis, symbol extraction, and graph traversal.
 *
 * **IMPORTANT:** Use {@link SpiderBuilder} to construct Spider instances. The builder provides
 * a fluent, type-safe API for configuration and handles complex service initialization automatically.
 *
 * @example Basic usage with SpiderBuilder
 * ```typescript
 * import { SpiderBuilder } from './SpiderBuilder';
 * 
 * const spider = new SpiderBuilder()
 *   .withRootDir('/path/to/project')
 *   .withMaxDepth(50)
 *   .withReverseIndex(true)
 *   .build();
 * 
 * // Analyze a file
 * const deps = await spider.analyze('src/index.ts');
 * 
 * // Crawl dependency graph
 * const graph = await spider.crawl('src/index.ts');
 * 
 * // Clean up
 * await spider.dispose();
 * ```
 *
 * @example Advanced configuration
 * ```typescript
 * const spider = new SpiderBuilder()
 *   .withRootDir('/path/to/project')
 *   .withTsConfigPath('./tsconfig.json')
 *   .withMaxDepth(100)
 *   .withExcludeNodeModules(true)
 *   .withReverseIndex(true)
 *   .withIndexingConcurrency(8)
 *   .withCacheConfig({
 *     maxCacheSize: 1000,
 *     maxSymbolCacheSize: 500,
 *     maxSymbolAnalyzerFiles: 200
 *   })
 *   .build();
 * ```
 *
 * @example Testing with custom services
 * ```typescript
 * const mockCache = new Cache({ maxSize: 10 });
 * const mockLanguageService = createMockLanguageService();
 * 
 * const spider = new SpiderBuilder()
 *   .withRootDir('/test/project')
 *   .withCache(mockCache)
 *   .withLanguageService(mockLanguageService)
 *   .build();
 * ```
 *
 * @example Symbol-level analysis
 * ```typescript
 * const spider = new SpiderBuilder()
 *   .withRootDir('/path/to/project')
 *   .build();
 * 
 * // Get symbol graph for a file
 * const { symbols, dependencies } = await spider.getSymbolGraph('src/utils.ts');
 * 
 * // Find unused symbols
 * const unused = await spider.findUnusedSymbols('src/utils.ts');
 * 
 * // Trace function execution
 * const trace = await spider.traceFunctionExecution('src/app.ts', 'handleRequest', 10);
 * ```
 *
 * @example Background indexing
 * ```typescript
 * const spider = new SpiderBuilder()
 *   .withRootDir('/path/to/project')
 *   .withReverseIndex(true)
 *   .withIndexingConcurrency(4)
 *   .build();
 * 
 * // Build full index with progress callback
 * const result = await spider.buildFullIndex((progress) => {
 *   console.log(`Indexed ${progress.completed}/${progress.total} files`);
 * });
 * 
 * console.log(`Indexed ${result.indexedFiles} files in ${result.duration}ms`);
 * ```
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 * Only Node.js built-in modules (fs, path) are permitted (indirectly via services).
 *
 * @see {@link SpiderBuilder} for the recommended way to construct Spider instances
 */
interface ReadOnlyGraphState {
  nodes: Set<string>;
  edges: Array<GraphEdge & { sourceLine?: number }>;
  nodeLabels: Record<string, string>;
  seenResolvedPaths: Map<string, GraphEdge>;
}

/** One resolved target of `imported` into the read-only graph: a repeated target keeps one edge. */
function addReadOnlyEdge(source: string, dependencyPath: string, imported: Dependency, state: ReadOnlyGraphState): void {
  const seen = state.seenResolvedPaths.get(dependencyPath);
  if (seen) {
    // A runtime import of a target also imported as a type keeps the edge runtime.
    if (!imported.typeOnly) delete seen.typeOnly;
    return;
  }
  state.nodes.add(dependencyPath);
  const edge = {
    ...fileEdge(source, dependencyPath, imported),
    ...(imported.line > 0 ? { sourceLine: imported.line } : {}),
  };
  state.seenResolvedPaths.set(dependencyPath, edge);
  state.edges.push(edge);
  if (imported.module.startsWith('@') && imported.module.includes('/') && !imported.module.startsWith('@/')) {
    state.nodeLabels[dependencyPath] = imported.module;
  }
}

/** The note of an incomplete reverse project-link list (#958 D4e); every surface prints this text. */
export const PROJECT_LINKS_INCOMPLETE = 'project links not listed: the reverse index is off (setting graph-it-live.enableBackgroundIndexing) or not built; run graph-it scan';

const MAX_NOTES_SHOWN = 20;

/** At most 20 lines per list, then `+N more`. */
function capNotes(notes: ProjectNotes): ProjectNotes {
  const cap = (lines: string[]) => (lines.length > MAX_NOTES_SHOWN ? [...lines.slice(0, MAX_NOTES_SHOWN), `+${lines.length - MAX_NOTES_SHOWN} more`] : lines);
  return { problems: cap(notes.problems), info: cap(notes.info) };
}

export class Spider {
  private readonly activeIndexingOperations = new Set<Promise<unknown>>();
  /** Files waiting for re-analysis after a declaration change elsewhere; drained by one shared run. */
  private readonly pendingDependents = new Set<string>();
  private dependentsDrain: Promise<void> | null = null;
  private readonly queuingDependents = new Set<Promise<unknown>>();
  private readonly rereads = new Set<Promise<unknown>>();
  /** Files that came or left since the last review of the imports they may change, normalized (#1037). */
  private readonly movedFiles = new Set<string>();
  private followingMoves: Promise<unknown> | null = null;
  private movedReview: Promise<unknown> = Promise.resolve();
  private queuedMovedReview: Promise<MovedFilesReview> | null = null;
  /** The pending worker cold build: an edit made meanwhile may be missed by the worker, so its file is queued. */
  private coldBuild: Promise<unknown> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private workerShutdownPromise: Promise<void> | null = null;
  private readonly config: SpiderConfig;

  private readonly languageService: LanguageService;
  private readonly resolver: PathResolver;
  // Resolver inputs of each config the index was built with: unchanged inputs skip a re-index (#430).
  private resolverInputs: Promise<Map<string, string | null>> = Promise.resolve(new Map());
  // In-workspace `extends` targets the tsconfig*.json / package.json pattern misses, by normalized path (#431).
  private extendsConfigs = new Set<string>();
  // Resolver configs changed since the queued re-index was created, by normalized path.
  private readonly pendingResolverConfigs = new Map<string, string>();
  private resolverReindex: Promise<unknown> = Promise.resolve();
  private queuedResolverReindex: Promise<number | null> | null = null;

  // Kept as `cache` for backward compatibility (some tests/tools access it dynamically).
  private readonly cache: Cache<Dependency[]>;
  private readonly symbolCache: Cache<{
    symbols: import('./types').SymbolInfo[];
    dependencies: import('./types').SymbolDependency[];
  }>;
  private readonly fileReader: FileReader;
  private readonly astWorkerHost: AstWorkerHost;

  private readonly reverseIndexManager: ReverseIndexManager;
  private readonly indexerStatus: IndexerStatus;
  private readonly workerManager: SpiderWorkerManager;
  private readonly cancellation: SpiderIndexingCancellation;

  private readonly sourceFileCollector: SourceFileCollector;
  private readonly referencingFilesFinder: ReferencingFilesFinder;
  private readonly symbolDependencyHelper: SymbolDependencyHelper;

  private readonly dependencyAnalyzer: SpiderDependencyAnalyzer;
  private readonly referenceLookup: SpiderReferenceLookup;
  private readonly symbolService: SpiderSymbolService;
  private readonly graphCrawler: SpiderGraphCrawler;
  private readonly indexingService: SpiderIndexingService;
  private readonly cacheCoordinator: SpiderCacheCoordinator;

  /**
   * Construct a Spider instance.
   * 
   * **IMPORTANT:** This constructor is internal and should not be called directly.
   * Use {@link SpiderBuilder} instead for a fluent, type-safe configuration API.
   * 
   * @internal
   * 
   * @example Recommended approach (use SpiderBuilder)
   * ```typescript
   * import { SpiderBuilder } from './SpiderBuilder';
   * 
   * const spider = new SpiderBuilder()
   *   .withRootDir('/path/to/project')
   *   .withMaxDepth(50)
   *   .withReverseIndex(true)
   *   .build();
   * ```
   * 
   * @example Legacy approach (backward compatibility only)
   * ```typescript
   * // Direct construction is supported for backward compatibility
   * // but SpiderBuilder is strongly recommended for new code
   * const spider = new Spider({
   *   rootDir: '/path/to/project',
   *   maxDepth: 50,
   *   enableReverseIndex: true
   * });
   * ```
   * 
   * @param configOrServices - Either a SpiderConfig (legacy) or fully initialized SpiderServices (used by SpiderBuilder)
   */
  constructor(configOrServices: SpiderConfig | SpiderServices) {
    // Check if we received SpiderServices (has dependencyAnalyzer property) or SpiderConfig
    if ('dependencyAnalyzer' in configOrServices) {
      // SpiderServices path (used by SpiderBuilder)
      const services = configOrServices;
      this.config = services.config;
      this.languageService = services.languageService;
      this.resolver = services.resolver;
      this.cache = services.cache;
      this.symbolCache = services.symbolCache;
      this.fileReader = services.fileReader;
      this.astWorkerHost = services.astWorkerHost;
      this.reverseIndexManager = services.reverseIndexManager;
      this.indexerStatus = services.indexerStatus;
      this.workerManager = services.workerManager;
      this.cancellation = services.cancellation;
      this.sourceFileCollector = services.sourceFileCollector;
      this.referencingFilesFinder = services.referencingFilesFinder;
      this.symbolDependencyHelper = services.symbolDependencyHelper;
      this.dependencyAnalyzer = services.dependencyAnalyzer;
      this.referenceLookup = services.referenceLookup;
      this.symbolService = services.symbolService;
      this.graphCrawler = services.graphCrawler;
      this.indexingService = services.indexingService;
      this.cacheCoordinator = services.cacheCoordinator;
    } else {
      // SpiderConfig path (backward compatibility - initialize services inline)
      const config = configOrServices;
      
      // Apply defaults
      this.config = {
        maxDepth: 50,
        excludeNodeModules: true,
        enableReverseIndex: false,
        indexingConcurrency: 4,
        maxCacheSize: 500,
        maxSymbolCacheSize: 200,
        maxSymbolAnalyzerFiles: 100,
        ...config,
      };

      // Initialize services in dependency order
      this.languageService = new LanguageService(
        config.rootDir,
        config.tsConfigPath,
        config.extensionPath
      );
      this.resolver = new PathResolver(config.tsConfigPath, this.config.excludeNodeModules, config.rootDir);
      this.cache = new Cache({ maxSize: this.config.maxCacheSize, enableLRU: true });
      this.symbolCache = new Cache({ maxSize: this.config.maxSymbolCacheSize, enableLRU: true });
      this.astWorkerHost = new AstWorkerHost(undefined, config.extensionPath, config.rootDir);
      this.reverseIndexManager = new ReverseIndexManager(this.config.rootDir);
      this.fileReader = new FileReader();
      this.indexerStatus = new IndexerStatus();
      this.cancellation = new SpiderIndexingCancellation();

      this.workerManager = new SpiderWorkerManager(this.indexerStatus, this.reverseIndexManager, this.cache);
      this.dependencyAnalyzer = new SpiderDependencyAnalyzer(
        this.languageService,
        this.resolver,
        this.cache,
        this.reverseIndexManager
      );
      this.sourceFileCollector = new SourceFileCollector({
        excludeNodeModules: this.config.excludeNodeModules ?? true,
        yieldIntervalMs: YIELD_INTERVAL_MS,
        yieldCallback: () => yieldToEventLoop(),
        isCancelled: () => this.cancellation.isCancelled(),
      });

      this.referenceLookup = new SpiderReferenceLookup(
        this.reverseIndexManager,
        this.dependencyAnalyzer,
        this.fileReader,
        () => this.indexerStatus.isReady(),
        () => this.indexerStatus.isActive()
      );
      this.referencingFilesFinder = new ReferencingFilesFinder({
        sourceFileCollector: this.sourceFileCollector,
        getRootDir: () => this.config.rootDir,
        getConcurrency: () => this.config.indexingConcurrency,
        findReferencesInFile: (filePath, targets) =>
          this.referenceLookup.findReferencesInFile(filePath, targets),
      });
      this.referenceLookup.setFallbackFinder(this.referencingFilesFinder);

      this.symbolDependencyHelper = new SymbolDependencyHelper({
        resolve: async (from, to) => {
          try {
            return await this.resolver.resolve(from, to);
          } catch {
            return null;
          }
        },
      });

      this.symbolService = new SpiderSymbolService(
        this.astWorkerHost,
        this.symbolCache,
        this.fileReader,
        this.resolver,
        this.symbolDependencyHelper,
        () => this.config,
        (targetPath) => this.findReferencingFiles(targetPath),
        this.languageService
      );

      this.graphCrawler = new SpiderGraphCrawler(this.dependencyAnalyzer, () => this.config);

      this.indexingService = new SpiderIndexingService(
        this.dependencyAnalyzer,
        this.cache,
        this.reverseIndexManager,
        this.sourceFileCollector,
        this.indexerStatus,
        this.workerManager,
        this.cancellation,
        () => this.config,
        () => yieldToEventLoop(),
        (filePath) => this.symbolService.getSymbolGraph(filePath),
        (filePath, event) => this.languageService.affectedBy(filePath, event)
      );

      this.cacheCoordinator = new SpiderCacheCoordinator(this.cache, this.symbolCache, this.reverseIndexManager);

      if (config.enableReverseIndex) {
        this.enableReverseIndex();
      }
    }
  }

  get workspaceRoot(): string {
    return this.config.rootDir;
  }

  /**
   * Stop the Spider and clean up resources
   */
  dispose(): Promise<void> {
    this.disposed = true;
    this.disposePromise ??= this.disposeResources();
    return this.disposePromise;
  }

  private async disposeResources(): Promise<void> {
    let shutdownError: unknown;
    try { await this.beginShutdown(); }
    catch (error) { shutdownError = error; }
    this.pendingDependents.clear();
    await this.dependentsDrain;
    await this.drainIndexingOperations();
    // Parsers are shared per root: a later Spider on it rescans lazily (correct edges, one extra scan).
    LanguageService.releaseWorkspace(this.config.rootDir);
    if (shutdownError !== undefined) throw shutdownError;
  }

  /** Waits until no indexing operation runs, including ones started while waiting. */
  private async drainIndexingOperations(): Promise<void> {
    if (this.activeIndexingOperations.size === 0) return;
    await Promise.allSettled([...this.activeIndexingOperations]);
    return this.drainIndexingOperations();
  }

  beginShutdown(): Promise<void> {
    this.disposed = true;
    this.cancelIndexing();
    this.workerShutdownPromise ??= this.stopWorkers();
    return this.workerShutdownPromise;
  }

  private async stopWorkers(): Promise<void> {
    const results = await Promise.allSettled([this.disposeWorker(), this.astWorkerHost.stop()]);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  updateConfig(config: Partial<SpiderConfig>) {
    this.config.excludeNodeModules = config.excludeNodeModules ?? this.config.excludeNodeModules;
    this.config.maxDepth = config.maxDepth ?? this.config.maxDepth;

    if (config.excludeNodeModules !== undefined) {
      this.resolver.updateConfig(config.excludeNodeModules);
      this.sourceFileCollector.updateOptions({ excludeNodeModules: config.excludeNodeModules });
    }

    if (config.enableReverseIndex !== undefined) {
      this.config.enableReverseIndex = config.enableReverseIndex;
      if (config.enableReverseIndex) {
        this.reverseIndexManager.enable();
      } else {
        this.reverseIndexManager.disable();
      }
    }

    if (config.indexingConcurrency !== undefined) {
      this.config.indexingConcurrency = config.indexingConcurrency;
    }

    this.clearCache();
  }

  analyze(filePath: string, options?: { strict?: boolean }): Promise<Dependency[]> {
    return this.dependencyAnalyzer.analyze(filePath, options);
  }

  /**
   * Same dependencies as analyze(), read from the reverse index while the file is unchanged. A file the index does not
   * hold fresh (new, or edited with no file event) is analysed and then handled as a 'create' event would: the files
   * that use what it declares, and the importers it may resolve, are re-analysed before the next call returns. A
   * workspace-wide pass (architecture graph) asks again for the results `isUnsettled` flags.
   */
  async analyzeFromIndex(filePath: string): Promise<Dependency[]> {
    if (this.pendingDependents.size > 0 || this.dependentsDrain !== null) await this.drainDependents();
    const fresh = await this.reverseIndexManager.getFreshDependencies(filePath);
    if (fresh) return fresh;
    // Without a reverse index nothing is stored, so no edge can go stale: analysis is lazy.
    if (!this.reverseIndexManager.isEnabled()) return this.analyze(filePath);
    // Tracked like a queuing event: a drain waits for it, else its late write of a pre-declaration result could
    // overwrite the re-analysis of this same file.
    const working = this.analyzeAndQueue(filePath);
    this.queuingDependents.add(working);
    void working.finally(() => this.queuingDependents.delete(working)).catch(() => {});
    return markUnsettled(await working);
  }

  private async analyzeAndQueue(filePath: string): Promise<Dependency[]> {
    const dependencies = await this.analyze(filePath);
    // Not itself: it was just analysed, and queueing it would loop on a file whose edges never settle.
    await this.queueDependentsOf(filePath, 'create', false);
    return dependencies;
  }

  clearCache(): void {
    this.cacheCoordinator.clearAll();
    this.referenceLookup.clearFallbackCache();
  }

  invalidateFile(filePath: string): boolean {
    this.referenceLookup.clearFallbackCache();
    return this.cacheCoordinator.invalidateFile(filePath);
  }

  invalidateFiles(filePaths: string[]): number {
    this.referenceLookup.clearFallbackCache();
    return this.cacheCoordinator.invalidateFiles(filePaths);
  }

  async reanalyzeFile(filePath: string): Promise<Dependency[] | null> {
    const reread = this.readAgain(filePath);
    this.rereads.add(reread);
    try {
      return await reread;
    } finally {
      this.rereads.delete(reread);
    }
  }

  private async readAgain(filePath: string): Promise<Dependency[] | null> {
    this.referenceLookup.clearFallbackCache();
    this.cacheCoordinator.invalidateForReread(filePath);
    try {
      return await this.analyze(filePath);
    } catch (error) {
      this.reverseIndexManager.recordSkipped(filePath, skipReason(error, filePath));
      return null;
    }
  }

  /** Indexed files whose unresolved imports may resolve to `filePath` once it exists. */
  getUnresolvedImportersOf(filePath: string): string[] {
    return this.reverseIndexManager.getUnresolvedImportersOf(filePath);
  }

  /**
   * Re-analyses the files whose edges may change with `filePath`: importers whose unresolved imports it may
   * resolve (create), and, for an analyzer indexing declarations (C#), the files that use a type it declares
   * or declared. Their own mtime never moves, so the reverse index would keep the stale edge. For such an
   * analyzer the file itself is queued on create and change too (the MCP watcher only invalidates it).
   * One drain runs at a time and every caller shares it; a drain never rejects.
   * @returns The files this call queued
   */
  async reanalyzeDependentsOf(filePath: string, event: 'create' | 'change' | 'delete'): Promise<string[]> {
    if (this.disposed) return [];
    const queuing = this.queueDependentsOf(filePath, event);
    this.queuingDependents.add(queuing);
    void queuing.finally(() => this.queuingDependents.delete(queuing)).catch(() => {});
    const queued = await queuing;
    if (this.pendingDependents.size > 0) await this.drainDependents();
    return queued;
  }

  private async queueDependentsOf(filePath: string, event: 'create' | 'change' | 'delete', includeSelf = true): Promise<string[]> {
    const importers = event === 'create' ? this.reverseIndexManager.getUnresolvedImportersOf(filePath) : [];
    const queued = new Set(importers.map((importer) => normalizePath(importer)));
    try {
      const declares = LanguageService.isSupported(filePath) && this.languageService.getAnalyzer(filePath).affectedBy !== undefined;
      if (declares) {
        for (const file of await this.languageService.affectedBy(filePath, event)) queued.add(normalizePath(file));
        if (event !== 'delete' && includeSelf) queued.add(normalizePath(filePath));
      }
    } catch (error) {
      // The index could not be read: warn, and still re-analyse what is known.
      log.warn(`Cannot list the files affected by ${filePath}:`, error);
    }
    if (this.coldBuild !== null && includeSelf) queued.add(normalizePath(filePath));
    // An event tells of a file the index leaves out too: only its importers are read again (#1037).
    if (queued.has(normalizePath(filePath)) && createExclusionMatcher(this.config.rootDir)(filePath)) queued.delete(normalizePath(filePath));
    for (const file of queued) this.pendingDependents.add(file);
    return [...queued];
  }

  private drainDependents(): Promise<void> {
    this.dependentsDrain ??= this.runDependentsDrain();
    return this.dependentsDrain;
  }

  private async runDependentsDrain(): Promise<void> {
    // A failed or cancelled build still drains.
    await this.coldBuild?.catch((error: unknown) => log.warn('Cold index build failed; re-analysing queued files anyway:', error));
    await this.drainPendingDependents();
  }

  /** Waits for the events still working out their files: a burst of events on one file re-analyses it once. */
  private async settleQueuing(): Promise<void> {
    if (this.queuingDependents.size === 0) return;
    await Promise.allSettled(this.queuingDependents);
    return this.settleQueuing();
  }

  private async drainPendingDependents(): Promise<void> {
    await this.settleQueuing();
    if (this.disposed || this.pendingDependents.size === 0) {
      // Cleared in the same turn as the emptiness check: a file queued after it starts the next drain.
      this.dependentsDrain = null;
      return;
    }
    const snapshot = [...this.pendingDependents];
    this.pendingDependents.clear();
    await mapWithConcurrency(snapshot, this.config.indexingConcurrency ?? 8, (file) =>
      this.reanalyzeFile(file).catch((error: unknown) => {
        log.warn(`Cannot re-analyse ${file}:`, error);
        return null;
      }));
    return this.drainPendingDependents();
  }

  /**
   * A tsconfig / package.json changed: any import may resolve elsewhere while no importer's mtime moves,
   * so drop the resolver caches and re-index every indexed file. The reverse index is kept meanwhile:
   * each file's edges are replaced as it is re-analysed, so queries never see an empty index.
   * Skipped when what resolution reads from the config (aliases, imports, package entry) is unchanged.
   * One re-index runs at a time: the configs changed meanwhile share the next one. Concurrent runs
   * reported an idle index when the first ended and overwrote each other's snapshot (#478).
   * @returns The number of re-indexed files (0 without a reverse index: analysis is lazy then),
   * or null when the effective resolver configuration did not change
   */
  handleResolverConfigChange(configPath: string): Promise<number | null> {
    this.pendingResolverConfigs.set(normalizePath(configPath), configPath);
    if (!this.queuedResolverReindex) {
      const queued = this.resolverReindex.then(() => {
        this.queuedResolverReindex = null;
        return this.reindexForResolverConfigs();
      });
      this.queuedResolverReindex = queued;
      this.resolverReindex = queued.catch(() => null);
    }
    return this.queuedResolverReindex;
  }

  /** Whether a change to this file can alter import resolution: a tsconfig / package.json, a config they extend (#431), or the go.mod / Cargo.toml of indexed sources (#1037). */
  isResolverConfig(filePath: string): boolean {
    return RESOLVER_CONFIG_FILE_REGEX.test(filePath) || this.extendsConfigs.has(normalizePath(filePath))
      || isManifestOf(filePath, () => this.codeFiles());
  }

  private async reindexForResolverConfigs(): Promise<number | null> {
    // Taken before the first await: a config changed from now on queues the next run.
    const configs = [...this.pendingResolverConfigs];
    this.pendingResolverConfigs.clear();
    const snapshot = await this.resolverInputs;
    const inputs = await Promise.all(configs.map(([, configPath]) => this.resolver.readResolverInputs(configPath)));
    if (configs.every(([key], index) => snapshot.has(key) && snapshot.get(key) === inputs[index])) {
      // An edited `extends` may have added or dropped a target without changing what resolves.
      this.extendsConfigs = this.readExtendsConfigs();
      return null;
    }

    await this.settleRereads();
    this.resolver.clearCaches();
    // Import parsers are shared per workspace and each holds its own resolver.
    LanguageService.releaseWorkspace(this.config.rootDir);
    this.referenceLookup.clearFallbackCache();
    this.cache.clear();
    this.symbolCache.clear();
    const startedAt = Date.now();
    const reindexed = await this.reindexStaleFiles([...new Set([...this.reverseIndexManager.getIndexedFiles(), ...this.followIndexedConfigs(configs, inputs)])]);
    // An edited `extends` can bring new configs in; a config outside the snapshot is still compared next time.
    this.snapshotResolverInputs(startedAt);
    // Read before the re-index: an edit during it differs from this value, so its own event re-indexes.
    const next = await this.resolverInputs;
    // A config edited within the mtime granularity is left out of the read: keep what an earlier run applied.
    for (const [key, value] of snapshot) if (!next.has(key)) next.set(key, value);
    configs.forEach(([key], index) => next.set(key, inputs[index]));
    return reindexed;
  }

  /** A Cargo.toml is an indexed file too: one that is gone leaves the index. Returns those to read, new ones included. */
  private followIndexedConfigs(configs: [string, string][], inputs: (string | null)[]): string[] {
    const isExcluded = createExclusionMatcher(this.config.rootDir);
    const indexed = configs.map(([key], index) => ({ key, input: inputs[index] })).filter(({ key }) => isSupportedSourceFile(path.basename(key)));
    for (const { key, input } of indexed) if (input === null) this.handleFileDeleted(key);
    return indexed.filter(({ key, input }) => input !== null && !isExcluded(key)).map(({ key }) => key);
  }

  /** @param indexedSince When the indexing began: a config modified since may not be what it read. */
  private snapshotResolverInputs(indexedSince: number): void {
    this.resolverInputs = this.readResolverInputs(indexedSince);
  }

  private async readResolverInputs(indexedSince: number): Promise<Map<string, string | null>> {
    const inputs = new Map<string, string | null>();
    try {
      const files = resolverConfigFiles(this.config.rootDir, this.codeFiles());
      this.extendsConfigs = new Set(extendsConfigFiles(this.config.rootDir, files));
      await Promise.all([...files, ...manifestFiles(this.config.rootDir, this.codeFiles())].map(async (file) => {
        // Stat after reading: an edit in between leaves the config out, so its event re-indexes.
        const fileInputs = await this.resolver.readResolverInputs(file);
        if ((await fs.stat(file)).mtimeMs < indexedSince - MTIME_GRANULARITY_MS) inputs.set(file, fileInputs);
      }));
    } catch {
      // A source outside the workspace or a config deleted meanwhile: without a snapshot every config change re-indexes.
      inputs.clear();
      this.extendsConfigs.clear();
    }
    return inputs;
  }

  private readExtendsConfigs(): Set<string> {
    try {
      const files = resolverConfigFiles(this.config.rootDir, this.codeFiles());
      return new Set(extendsConfigFiles(this.config.rootDir, files));
    } catch {
      return new Set();
    }
  }

  /** Indexed code files, the .NET project-family ones left out (#958): what resolver configs are looked up beside, as on main. */
  private codeFiles(): string[] {
    return this.reverseIndexManager.getIndexedFiles().filter((file) => isSupportedSourceFile(path.basename(file)));
  }

  handleFileDeleted(filePath: string): void {
    this.referenceLookup.clearFallbackCache();
    this.cacheCoordinator.handleFileDeleted(filePath);
  }

  enableReverseIndex(serializedData?: string): boolean {
    const restored = this.reverseIndexManager.enable(serializedData);
    this.config.enableReverseIndex = true;
    this.snapshotResolverInputs(Date.now());
    return restored;
  }

  disableReverseIndex(): void {
    this.config.enableReverseIndex = false;
    this.reverseIndexManager.disable();
  }

  /** Loads the declarations persisted by an earlier run (#886 A1); false when none are usable. */
  restoreDeclarations(data: string): boolean {
    return this.languageService.restoreDeclarations(data);
  }

  /**
   * The indexed `.cs` files no .NET project owns (count, up to five with the reason), or undefined when the workspace has
   * no .NET project (#898). Read from the parser's project model of this thread: another thread may hold an older one
   * until its next change event.
   */
  getFilesOutsideProjects(): { count: number; examples: { file: string; reason: string }[] } | undefined {
    return this.languageService.filesOutsideProjects(this.reverseIndexManager.getIndexedFiles().filter((file) => file.toLowerCase().endsWith(".cs")));
  }

  /** Owners of each `.cs` file among `files` (workspace-relative project folders, `[]` = unowned); undefined without a .NET project or `.cs` file (#899). */
  getFileOwners(files: readonly string[]): Record<string, readonly string[]> | undefined {
    return this.languageService.fileOwners(files);
  }

  /** `.csproj` files that could not be read (workspace-relative, with the reason): the cause of a `.cs` file read as unowned (#899). */
  getUnreadableProjects(): { file: string; reason: string }[] {
    return this.languageService.unreadableProjects();
  }

  /** True when the file is a C# file of a .NET workspace that no project owns (#898). */
  isOutsideAnyProject(filePath: string): boolean {
    return this.languageService.isOutsideAnyProject(filePath);
  }

  /** A full build bound every edge against the current declarations and project model: nothing restored is in doubt (#898). */
  markBindingsCurrent(): void {
    this.languageService.bindingsCurrent();
  }

  /** The declarations to persist next to the reverse index, or null (#886 A1). */
  getSerializedDeclarations(): string | null {
    return this.languageService.serializeDeclarations();
  }

  getSerializedReverseIndex(): string | null {
    return this.reverseIndexManager.getSerialized();
  }

  /**
   * @param ignoredFiles The ignored source files of the walk that gave filesOnDisk, only when that list is the whole workspace.
   * @param moved Files known to have come or left, whatever the index holds.
   */
  async validateReverseIndex(staleThreshold = 0.2, filesOnDisk?: readonly string[], filesToCheck?: readonly string[], ignoredFiles?: readonly string[], moved?: readonly string[]): Promise<{
    isValid: boolean;
    staleFiles: string[];
    stalePercentage: number;
    missingFiles: string[];
  } | null> {
    const isExcluded = createExclusionMatcher(this.config.rootDir);
    return await this.reverseIndexManager.validate(staleThreshold, filesOnDisk, filesToCheck, ignoredFiles && {
      ignoredFiles,
      moved,
      // A .NET project file that is no source file (`.sln`, `.props`) is indexed only when the listing has it.
      isExcluded: (file) => isExcluded(file) || (isProjectFamilyFile(file) && !isSupportedSourceFile(file)),
      importersToReadAgain: this.importersToReadAgain,
    });
  }

  private readonly importersToReadAgain: WorkspaceListing['importersToReadAgain'] = (imports, moved) =>
    importersToReadAgain(imports, moved, this.languageService, this.resolver);

  /** Tells that a file came or left, ignored ones and the ignore files included: the next review follows it (#1037). */
  noteMovedFile(filePath: string): void {
    this.movedFiles.add(normalizePath(filePath));
  }

  get hasMovedFiles(): boolean {
    return this.movedFiles.size > 0;
  }

  /**
   * Brings the index to the answers of a new one after the files given to `noteMovedFile`, one pass for all of them.
   * Without any, it only looks for what no event tells (ignored folders, assets): cheap enough to run before each query.
   * It waits for the events being handled; calls made meanwhile share the next pass. Rejects when the pass failed: the
   * files stay noted, so the next call reviews them again.
   */
  reviewMovedFiles(): Promise<MovedFilesReview> {
    if (!this.queuedMovedReview) {
      const queued = this.movedReview.then(() => {
        this.queuedMovedReview = null;
        return this.reviewMoves();
      });
      this.queuedMovedReview = queued;
      this.movedReview = queued.catch(() => null);
    }
    return this.queuedMovedReview;
  }

  private async reviewMoves(): Promise<MovedFilesReview> {
    await this.settleReads();
    if (this.disposed || !this.reverseIndexManager.isEnabled()) return { reread: [], removed: [] };
    // An index being built, or not built yet: the noted files wait for the next review.
    if (!this.reverseIndexManager.isBuilt() || this.coldBuild !== null || this.activeIndexingOperations.size > 0) return { reread: [], removed: [] };
    this.resolver.forgetFolders();
    this.languageService.forgetFolders();
    if (this.movedFiles.size === 0 && !(await this.reverseIndexManager.hasMovedTarget(this.importersToReadAgain))) return { reread: [], removed: [] };
    const moved = [...this.movedFiles];
    this.movedFiles.clear();
    const following = this.followMoves(moved);
    this.followingMoves = following;
    try {
      return await following;
    } catch (error) {
      for (const file of moved) this.movedFiles.add(file);
      throw error;
    } finally {
      this.followingMoves = null;
    }
  }

  private async followMoves(moved: readonly string[]): Promise<MovedFilesReview> {
    const { rootDir } = this.config;
    const ignoreFiles = new Set(IGNORE_FILES.map((name) => normalizePath(path.join(rootDir, name))));
    this.languageService.filesMoved(moved.some((file) => ignoreFiles.has(file)));
    this.referenceLookup.clearFallbackCache();
    // Its own collector: that of the index stops when an indexing is cancelled, and half a listing reads as deleted files.
    const files = await new SourceFileCollector({ excludeNodeModules: true }).collectIndexedFiles(rootDir);
    const ignoredFiles = ignoredFilesOf(files) ?? [];
    const validation = await this.validateReverseIndex(1, files, undefined, ignoredFiles, moved);
    const reread = validation?.staleFiles ?? [];
    const removed = validation?.missingFiles ?? [];
    for (const file of removed) this.handleFileDeleted(file);
    if (reread.length + removed.length > 0) {
      await this.reindexStaleFiles(reread, undefined, removed);
      if (this.cancellation.isCancelled()) throw new Error('the indexing was cancelled');
    }
    this.setIgnoredFiles(ignoredFiles);
    return { reread, removed };
  }

  /** Waits for the files being read, resolved with the old config: one the index does not hold yet would be left out of the re-index. */
  private async settleRereads(): Promise<void> {
    if (this.rereads.size === 0 && this.followingMoves === null) return;
    await Promise.allSettled([...this.rereads, this.followingMoves]);
    return this.settleRereads();
  }

  /** Waits for the reads that events started, and those they lead to. */
  private async settleReads(): Promise<void> {
    await this.resolverReindex;
    const running = [...this.rereads, ...this.queuingDependents, this.dependentsDrain].filter((read) => read !== null);
    // The dependents wait for a cold build: no query does.
    if (running.length === 0 || this.coldBuild !== null) return;
    await Promise.allSettled(running);
    return this.settleReads();
  }

  /** Whether the index follows every event and every resolver config: a half-followed one must not be saved, nothing would correct it (#1037). */
  async isIndexSettled(): Promise<boolean> {
    if (this.followingMoves !== null || this.movedFiles.size + this.rereads.size + this.queuingDependents.size + this.activeIndexingOperations.size > 0 || this.dependentsDrain !== null) return false;
    const [applied, current] = await Promise.all([this.resolverInputs, this.readResolverInputs(Infinity)]);
    // A deleted config that was followed stays as null.
    return [...new Set([...applied.keys(), ...current.keys()])].every((file) => (applied.get(file) ?? null) === (current.get(file) ?? null));
  }

  /** Records the ignored source files the index was made beside; returns whether the list changed. */
  setIgnoredFiles(ignoredFiles: readonly string[]): boolean {
    return this.reverseIndexManager.setIgnoredFiles(ignoredFiles);
  }

  /**
   * Imports of workspace files the analysis cannot follow: those resolving to no file (a generated file not built
   * yet), then those resolving to a file the analysis excludes (`excluded`); null when the reverse index is off.
   * Packages and imports of an existing non-source file are left out.
   */
  async getUnresolvedImports(): Promise<UnresolvedImport[] | null> {
    const recorded = this.reverseIndexManager.getUnresolvedImports();
    if (!recorded) return null;
    const unindexed = this.reverseIndexManager.getUnindexedTargets();
    const indexedFiles = this.reverseIndexManager.getIndexedFiles();
    // One report per index state: a CLI command asks for it more than once (init: unused exports, then dead files).
    // shortcut: a non-source file created since (`settings.json`) changes no index entry, so the report keeps
    // calling its import missing until the next index change; key on folder mtimes if that ever matters.
    // An ambiguous candidate can move between two files with no index entry changing: the declaration index revisions are part of the key.
    const key = JSON.stringify([recorded, unindexed, indexedFiles, this.languageService.indexRevisions()]);
    if (this.unresolvedReport?.key !== key) {
      const report = this.collectUnresolvedImports(recorded, unindexed, indexedFiles);
      this.unresolvedReport = { key, report };
      // A failed report is computed again on the next call, not served.
      report.catch(() => {
        if (this.unresolvedReport?.report === report) this.unresolvedReport = null;
      });
    }
    return this.unresolvedReport.report;
  }

  /** The last unresolved-import report and the index state it was computed from. */
  private unresolvedReport: { key: string; report: Promise<UnresolvedImport[]> } | null = null;

  private async collectUnresolvedImports(
    recorded: ReadonlyArray<{ sourcePath: string; specifier: string }>,
    unindexed: ReadonlyArray<{ sourcePath: string; specifier: string; targetPath: string }>,
    indexedFiles: readonly string[],
  ): Promise<UnresolvedImport[]> {
    const reads = new ReportReads();
    // A file holds many imports: its analyzer is looked up once.
    const analyzers = new Map<string, ILanguageAnalyzer>();
    const ambiguous: UnresolvedImport[] = [];
    const missing = await Promise.all(recorded.map(async ({ sourcePath, specifier }): Promise<UnfollowedImport[]> => {
      let analyzer = analyzers.get(sourcePath);
      if (!analyzer) {
        analyzer = this.languageService.getAnalyzer(sourcePath);
        analyzers.set(sourcePath, analyzer);
      }
      // A type name several files declare: reported apart, never as a missing file (#886).
      const candidateFiles = await analyzer.ambiguityOf?.(sourcePath, specifier);
      if (candidateFiles) {
        const candidates = specifier.split(" | ");
        ambiguous.push({ importer: sourcePath, specifier, ambiguous: { name: writtenName(candidates), line: 0, candidates, candidateFiles: candidateFiles.map(normalizePath) } });
        return [];
      }
      const target = await (analyzer.localTargetOf ? analyzer.localTargetOf(sourcePath, specifier, reads) : this.resolver.localTargetOf(sourcePath, specifier));
      if (!target) return [];
      // An import with no edge is always reported: by what exists under its name, the same on every OS.
      const notAnalyzed = sameCaseFileOf(target, reads);
      const caseOf = notAnalyzed ? null : caseVariantOf(target, reads);
      return [{ importer: sourcePath, specifier, target, ...(notAnalyzed ? { notAnalyzed } : {}), ...(caseOf ? { caseOf } : {}) }];
    }));
    const isExcluded = createExclusionMatcher(this.config.rootDir);
    // An edge to a file never indexed: an excluded file, or (macOS, Windows) one the import names in another case.
    const excluded = unindexed.flatMap(({ sourcePath, specifier, targetPath }): UnfollowedImport[] => {
      if (isExcluded(targetPath)) return [{ importer: sourcePath, specifier, target: targetPath, excluded: true }];
      const caseOf = caseVariantOf(targetPath, reads);
      return caseOf ? [{ importer: sourcePath, specifier, target: targetPath, caseOf }] : [];
    });
    const root = normalizePath(path.resolve(this.config.rootDir));
    const projectOf = projectFolders(root);
    const located = locateUnfollowedImports([...missing.flat(), ...excluded], root, indexedFiles, projectOf, reads);
    return [...located, ...(await this.locateAmbiguous(ambiguous))];
  }

  /** The line and written name of the ambiguous imports the report shows: only those files are parsed again. */
  private locateAmbiguous(ambiguous: UnresolvedImport[]): Promise<UnresolvedImport[]> {
    const shown = new Set(shownAmbiguous(ambiguous));
    return mapWithConcurrency(ambiguous, 4, async (item) => {
      if (!shown.has(item) || !item.ambiguous) return item;
      const analyzer = this.languageService.getAnalyzer(item.importer);
      const line = (await analyzer.parseImports(item.importer)).find((dep) => dep.module === item.specifier)?.line ?? 0;
      const name = await attributeNameAt(item.importer, line, item.ambiguous.name);
      return { ...item, ambiguous: { ...item.ambiguous, line, name } };
    });
  }

  /** Imports the workspace-root boundary dropped from the reverse index; null when it is off. */
  getOutOfRootImports(): OutOfRootImports | null {
    return this.reverseIndexManager.getOutOfRootImports();
  }

  /** Files the analysis skipped (unreadable, binary), workspace-relative; empty when none. */
  getSkippedFiles(): SkippedFile[] {
    return relativeSkippedFiles(this.reverseIndexManager.getSkippedFiles(), this.workspaceRoot);
  }

  getIndexStatus(): IndexerStatusSnapshot {
    return this.indexerStatus.getSnapshot();
  }

  subscribeToIndexStatus(callback: (snapshot: IndexerStatusSnapshot) => void): () => void {
    return this.indexerStatus.subscribe(callback);
  }

  isReverseIndexEnabled(): boolean {
    return this.reverseIndexManager.isEnabled();
  }

  hasReverseIndex(): boolean {
    return this.reverseIndexManager.hasEntries();
  }

  getCallerCount(targetPath: string): number {
    if (!this.reverseIndexManager.hasEntries()) {
      return 0;
    }
    return this.reverseIndexManager.getCallerCount(targetPath);
  }

  cancelIndexing(): void {
    this.indexingService.cancel();
  }

  async buildFullIndex(
    progressCallback?: IndexingProgressCallback
  ): Promise<{ indexedFiles: number; duration: number; cancelled: boolean }> {
    if (this.disposed) return { indexedFiles: 0, duration: 0, cancelled: true };
    const startedAt = Date.now();
    const result = await this.trackIndexingOperation(this.indexingService.buildFullIndex(progressCallback));
    if (!result.cancelled) this.reverseIndexManager.markBuilt();
    this.snapshotResolverInputs(startedAt);
    return result;
  }

  async buildFullIndexInWorker(
    workerPath: string,
    progressCallback?: IndexingProgressCallback
  ): Promise<{ indexedFiles: number; duration: number; cancelled: boolean }> {
    if (this.disposed) return { indexedFiles: 0, duration: 0, cancelled: true };
    const startedAt = Date.now();
    const build = this.trackIndexingOperation(this.indexingService.buildFullIndexInWorker(workerPath, progressCallback));
    this.coldBuild = build;
    void build.finally(() => { if (this.coldBuild === build) this.coldBuild = null; }).catch(() => {});
    const result = await build;
    if (!result.cancelled) this.reverseIndexManager.markBuilt();
    this.snapshotResolverInputs(startedAt);
    return result;
  }

  async disposeWorker(): Promise<void> {
    await this.indexingService.disposeWorker();
  }

  async reindexStaleFiles(staleFiles: string[], progressCallback?: IndexingProgressCallback, deletedFiles?: string[]): Promise<number> {
    if (this.disposed) return 0;
    return this.trackIndexingOperation(this.indexingService.reindexStaleFiles(staleFiles, progressCallback, deletedFiles));
  }

  private trackIndexingOperation<T>(operation: Promise<T>): Promise<T> {
    this.activeIndexingOperations.add(operation);
    void operation.finally(() => this.activeIndexingOperations.delete(operation)).catch(() => {});
    return operation;
  }

  async crawl(
    startPath: string,
    options?: { maxDepth?: number; signal?: AbortSignal; projectLinks?: boolean },
  ): Promise<{ nodes: string[]; edges: GraphEdge[]; nodeLabels?: Record<string, string>; notes?: string[]; unexpandedNodes?: string[] }> {
    return this.graphCrawler.crawl(startPath, options);
  }

  /**
   * Read one file's direct dependency graph without writing Spider cache or
   * reverse-index state. This deliberately bypasses SpiderDependencyAnalyzer.
   * It writes no Spider or reverse-index state, but `parseImports` refreshes the declaration index entry of each file it reads.
   */
  async getReadOnlyDependencyGraph(
    filePath: string,
  ): Promise<{
    nodes: string[];
    edges: (GraphEdge & { sourceLine?: number })[];
    nodeLabels?: Record<string, string>;
  }> {
    const normalizedFilePath = normalizePath(filePath);
    const nodes = new Set<string>([normalizedFilePath]);
    const edges: Array<GraphEdge & { sourceLine?: number }> = [];
    const nodeLabels: Record<string, string> = {};

    try {
      const analyzer = this.languageService.getAnalyzer(filePath);
      // Code edges only: .NET project links have their own readers (#958 D4).
      const parsedImports = (await analyzer.parseImports(filePath)).filter((dep) => !isProjectLink(dep));
      const seenResolvedPaths = new Map<string, GraphEdge>();

      const isWithinWorkspace = (resolvedPath: string) => this.resolver.isWithinWorkspace(resolvedPath);
      const resolutions = await Promise.all(parsedImports.map((imported) => resolveTargets(analyzer, filePath, imported.module, isWithinWorkspace)));
      // A use of the file's own types resolves to the file itself; only a multi-target analyzer drops it (as resolveFileImports does).
      const self = analyzer.resolvePaths ? normalizedFilePath : null;
      for (const [i, imported] of parsedImports.entries()) {
        for (const { path: resolvedPath } of resolutions[i]) {
          if (!resolvedPath || !isWithinWorkspace(resolvedPath)) continue;

          const dependencyPath = normalizePath(resolvedPath);
          if (dependencyPath === self) continue;
          addReadOnlyEdge(normalizedFilePath, dependencyPath, imported, { nodes, edges, nodeLabels, seenResolvedPaths });
        }
      }
    } catch {
      // Preserve crawl semantics: unreadable sources remain graph nodes without edges.
    }

    return {
      nodes: [...nodes],
      edges,
      nodeLabels: Object.keys(nodeLabels).length > 0 ? nodeLabels : undefined,
    };
  }

  async crawlFrom(
    startNode: string,
    existingNodes: Set<string>,
    extraDepth: number = 10,
    options?: {
      onBatch?: (batch: { nodes: string[]; edges: { source: string; target: string }[]; nodeLabels?: Record<string, string> }) => Promise<void> | void;
      batchSize?: number;
      signal?: AbortSignal;
      totalHint?: number;
      projectLinks?: boolean;
    }
  ): Promise<{ nodes: string[]; edges: { source: string; target: string }[]; nodeLabels?: Record<string, string>; notes?: string[]; unexpandedNodes?: string[] }> {
    // The dependency cache outlives a rename or a chmod until the watcher event: a file gone or unreadable is an error,
    // not a cached success (#958). fromError maps ENOENT and EACCES/EPERM to their reason. Only a file the index can
    // analyse is probed: any other path keeps failing with the generic reason, without telling whether it exists.
    if (isIndexedFile(startNode)) {
      await fs.access(startNode, fs.constants.R_OK).catch((error: unknown) => {
        throw expansionFailure(startNode, SpiderError.fromError(error, startNode));
      });
    }
    return this.graphCrawler.crawlFrom(startNode, existingNodes, extraDepth, options);
  }

  /**
   * The .NET project links a project-family file holds (#958), with its notes: compiled files sorted by path and cut at
   * MAX_PROJECT_LINKS_SHOWN (the note counts the rest), so every surface lists the same files. Opt-in: no other reader
   * returns project links.
   */
  async getProjectLinks(filePath: string): Promise<ProjectLinksResult> {
    const links = (await this.dependencyAnalyzer.analyze(filePath, { projectLinks: true })).filter(isProjectLink);
    const notes = await this.languageService.projectNotes(filePath);
    const contains = links.filter((link) => link.type === 'contains').sort((left, right) => (left.path < right.path ? -1 : Number(left.path > right.path)));
    const kept = [...links.filter((link) => link.type !== 'contains'), ...contains.slice(0, MAX_PROJECT_LINKS_SHOWN)];
    const problems = [...notes.problems];
    if (contains.length > MAX_PROJECT_LINKS_SHOWN) {
      problems.push(`${contains.length - MAX_PROJECT_LINKS_SHOWN} compiled files not listed (limit ${MAX_PROJECT_LINKS_SHOWN}); find_referencing_files on a .cs still returns its project`);
    }
    return { links: kept, notes: capNotes({ problems, info: notes.info }), complete: true };
  }

  /**
   * Project links naming `target` (#958): the solutions, projects and importers of a project-family file, the projects
   * compiling a `.cs`. Read from the reverse index only; `complete` is false (with the note) when it is off or not built.
   */
  findProjectLinksTo(targetPath: string): ProjectLinksResult {
    const links = this.reverseIndexManager.getProjectLinksTo(normalizePath(targetPath)).sort((left, right) => (left.path < right.path ? -1 : Number(left.path > right.path)));
    const complete = this.reverseIndexManager.isEnabled() && this.reverseIndexManager.hasEntries();
    const problems = complete ? [] : [PROJECT_LINKS_INCOMPLETE];
    return { links, notes: { problems, info: [] }, complete };
  }

  /** O(1): how many files hold a project link to `target` (#958); 0 without a reverse index. */
  getProjectLinkCount(targetPath: string): number {
    return this.reverseIndexManager.getProjectLinkCount(normalizePath(targetPath));
  }

  async findReferencingFiles(targetPath: string): Promise<Dependency[]> {
    return this.referenceLookup.findReferencingFiles(targetPath);
  }

  /** Indexed importers only: no fallback scan and no file read, for paths that run on every file event. */
  getIndexedReferencingFiles(targetPath: string): Dependency[] {
    return this.reverseIndexManager.getReferencingFiles(normalizePath(targetPath));
  }

  /**
   * The indexed `.vue` files whose `<template src>` is `filePath`, an HTML file: they read it, so its events are
   * theirs. Empty for any other file.
   */
  getExternalTemplateOwners(filePath: string): string[] {
    if (!/\.html?$/i.test(filePath)) return [];
    return this.getIndexedReferencingFiles(filePath).map((dependency) => dependency.path).filter((owner) => /\.vue$/i.test(owner));
  }

  /** Direct referencers, then consumers behind re-export barrels with the barrel as `via`. */
  async findReferencingFilesThroughBarrels(targetPath: string): Promise<import('./types').ReferencingFile[]> {
    return this.symbolService.findReferencingFilesThroughBarrels(targetPath);
  }

  /** Paths of the files to link again when `files` changed: one search for them all, barrels included. */
  findImportersOfFiles(files: readonly string[]): Promise<string[]> {
    return this.symbolService.findImportersOfFiles(files);
  }

  async findReferencingFilesWithFallback(targetPath: string): Promise<Dependency[]> {
    return this.referenceLookup.findReferencingFilesWithFallback(targetPath);
  }

  /** findReferencingFilesWithFallback for every target, by normalized target path, with one fallback scan. */
  findManyReferencingFilesWithFallback(targetPaths: readonly string[]): Promise<Map<string, Dependency[]>> {
    return this.referenceLookup.findManyReferencingFilesWithFallback(targetPaths);
  }

  /**
   * Get files that reference a specific exported symbol
   * @param symbolId Symbol ID in format "filePath:symbolName" (e.g., "src/utils.ts:formatDate")
   * @returns Set of file paths that import/reference the symbol
   */
  getSymbolReferencingFiles(symbolId: string): Set<string> {
    if (!this.reverseIndexManager.hasEntries()) {
      return new Set();
    }
    const files = this.reverseIndexManager.getSymbolReferencingFiles(symbolId);
    return new Set(files);
  }

  /** @param request one scan's shared state (`newSymbolRequest()`): C# target files are read once and capped across its calls. */
  getSymbolGraph(filePath: string, request?: SymbolRequest): Promise<{
    symbols: import('./types').SymbolInfo[];
    dependencies: import('./types').SymbolDependency[];
  }> {
    return this.symbolService.getSymbolGraph(filePath, request);
  }

  /** State to share across the `getSymbolGraph` calls of one scan (a Symbol View incoming-links scan). */
  newSymbolRequest(): SymbolRequest {
    return this.symbolService.newSymbolRequest();
  }

  /** Reuse the AST analyses of unchanged files across runs, kept in `cacheDir`; null analyzes every file again. */
  useSymbolAnalysisCache(cacheDir: string | null): void {
    this.symbolService.useAnalysisCache(cacheDir === null ? null : new SymbolAnalysisCache(cacheDir, this.astWorkerHost.buildId()));
  }

  async resolveModuleSpecifier(fromFilePath: string, moduleSpecifier: string): Promise<string | null> {
    return this.dependencyAnalyzer.resolveModuleSpecifier(fromFilePath, moduleSpecifier);
  }

  async findUnusedSymbols(filePath: string): Promise<import('./deadcode/deadCodeConfidence').UnusedSymbol[]> {
    return this.symbolService.findUnusedSymbols(filePath);
  }

  /** Exported symbols as the unused-export check counts them (Go included, ADR-699). */
  getExportedSymbols(filePath: string): Promise<import('./types').SymbolInfo[]> {
    return this.symbolService.getExportedSymbols(filePath);
  }

  async scanDeadCode(
    scopePath?: string,
    options?: { maxFiles?: number; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }
  ): Promise<{ entries: Array<{ filePath: string; unusedSymbols: import('./deadcode/deadCodeConfidence').UnusedSymbol[] }>; excluded: import('./deadcode/deadCodeConfidence').ExcludedExport[]; scannedFiles: number; skippedFiles: number; filesBeyondLimit: number }> {
    const resolvedScope = scopePath ?? this.config.rootDir;
    return this.symbolService.scanDeadCode(resolvedScope, {
      maxFiles: options?.maxFiles,
      hasReverseIndex: this.hasReverseIndex(),
      signal: options?.signal,
      onProgress: options?.onProgress,
    });
  }

  async scanUnreferencedFiles(
    scopePath?: string,
    options?: { maxFiles?: number; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }
  ): ReturnType<SpiderSymbolService['scanUnreferencedFiles']> {
    return this.symbolService.scanUnreferencedFiles(scopePath ?? this.config.rootDir, {
      maxFiles: options?.maxFiles,
      hasReverseIndex: this.hasReverseIndex(),
      signal: options?.signal,
      onProgress: options?.onProgress,
    });
  }

  async verifyDependencyUsage(sourceFile: string, targetFile: string): Promise<boolean> {
    return this.symbolService.verifyDependencyUsage(sourceFile, targetFile);
  }

  async verifyDependencyUsageBatch(sourceFile: string, targetFiles: string[]): Promise<Map<string, boolean>> {
    return this.symbolService.verifyDependencyUsageBatch(sourceFile, targetFiles);
  }

  /** C#: the symbols of `target` that `source` uses (workspace-relative ids), for `verify_dependency_usage`. */
  getSymbolUsesBetween(source: string, target: string): Promise<{ usedSymbols: string[]; usedSymbolCount: number }> {
    return this.symbolService.getSymbolUsesBetween(source, target);
  }

  async getSymbolDependents(filePath: string, symbolName: string): Promise<import('./types').SymbolDependency[]> {
    return this.symbolService.getSymbolDependents(filePath, symbolName);
  }

  async traceFunctionExecution(
    filePath: string,
    symbolName: string,
    maxDepth: number = 10
  ): ReturnType<SpiderSymbolService['traceFunctionExecution']> {
    return this.symbolService.traceFunctionExecution(filePath, symbolName, maxDepth);
  }

  /**
   * Get cache stats (synchronous, file count may be 0 if worker not queried yet)
   */
  getCacheStats(): {
    dependencyCache: import('./Cache').CacheStats;
    symbolCache: import('./Cache').CacheStats;
    symbolAnalyzerFileCount: number;
    reverseIndexStats?: { indexedFiles: number; targetFiles: number; totalReferences: number };
  } {
    return {
      dependencyCache: this.cache.getStats(),
      symbolCache: this.symbolCache.getStats(),
      symbolAnalyzerFileCount: 0, // Use getCacheStatsAsync() for accurate count
      reverseIndexStats: this.reverseIndexManager.getStats(),
    };
  }

  /**
   * Get cache stats with accurate AST worker file count (async)
   */
  async getCacheStatsAsync(): Promise<{
    dependencyCache: import('./Cache').CacheStats;
    symbolCache: import('./Cache').CacheStats;
    symbolAnalyzerFileCount: number;
    reverseIndexStats?: { indexedFiles: number; targetFiles: number; totalReferences: number };
  }> {
    // Get file count from worker (returns 0 if worker not started yet)
    let fileCount = 0;
    try {
      fileCount = await this.astWorkerHost.getFileCount();
    } catch {
      // Worker not started yet or error - return 0
    }
    
    return {
      dependencyCache: this.cache.getStats(),
      symbolCache: this.symbolCache.getStats(),
      symbolAnalyzerFileCount: fileCount,
      reverseIndexStats: this.reverseIndexManager.getStats(),
    };
  }
}
