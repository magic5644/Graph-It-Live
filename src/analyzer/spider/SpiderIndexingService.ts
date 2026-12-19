import { mapWithConcurrency } from '../../shared/concurrency';
import { getLogger } from '../../shared/logger';
import { Cache } from '../Cache';
import { IndexerStatus } from '../IndexerStatus';
import { ReverseIndexManager } from '../ReverseIndexManager';
import { SourceFileCollector } from '../SourceFileCollector';
import type { Dependency, IndexingProgressCallback, SpiderConfig, SymbolDependency, SymbolInfo } from '../types';
import { normalizePath, SpiderError } from '../types';
import { YIELD_INTERVAL_MS } from '../utils/EventLoopYield';
import { skipReason } from '../utils/skippedFiles';
import { SpiderDependencyAnalyzer } from './SpiderDependencyAnalyzer';
import { SpiderIndexingCancellation } from './SpiderIndexingCancellation';
import { SpiderWorkerManager } from './SpiderWorkerManager';

const log = getLogger('SpiderIndexingService');

type GetSymbolGraph = (filePath: string) => Promise<{ symbols: SymbolInfo[]; dependencies: SymbolDependency[] }>;

/**
 * Single responsibility: build and maintain the reverse index (full and incremental),
 * including status reporting and cancellation.
 */
export class SpiderIndexingService {
  constructor(
    private readonly dependencyAnalyzer: SpiderDependencyAnalyzer,
    private readonly dependencyCache: Cache<Dependency[]>,
    private readonly reverseIndexManager: ReverseIndexManager,
    private readonly sourceFileCollector: SourceFileCollector,
    private readonly indexerStatus: IndexerStatus,
    private readonly workerManager: SpiderWorkerManager,
    private readonly cancellation: SpiderIndexingCancellation,
    private readonly getConfig: () => SpiderConfig,
    private readonly yieldToEventLoop: () => Promise<void>,
    private readonly getSymbolGraph?: GetSymbolGraph,
    private readonly affectedBy?: (filePath: string, event?: 'create' | 'change' | 'delete') => Promise<string[]>
  ) {}

  cancel(): void {
    this.cancellation.cancel();
    this.workerManager.cancel();
  }

  async disposeWorker(): Promise<void> {
    await this.workerManager.dispose();
  }

  /**
   * Analyze a single file and update the reverse index.
   * Handles both file dependencies and symbol dependencies.
   * @param filePath - Path to the file to analyze
   * @param fileIndex - Position of the file in the indexing order (for symbol analysis limit)
   * @returns true if analysis succeeded, false otherwise
   */
  private async analyzeFileForIndex(filePath: string, fileIndex: number): Promise<boolean> {
    // Skip failed files (malformed/binary/inaccessible)
    const analyzed = await this.dependencyAnalyzer.analyze(filePath).then(() => true, (error: unknown) => {
      this.reverseIndexManager.recordSkipped(filePath, skipReason(error, filePath));
      return false;
    });
    const getSymbolGraph = this.getSymbolGraph;
    // A `.cs` symbol graph binds names and reads target declarations: asked on demand, never at index time (#912).
    if (!analyzed || !getSymbolGraph || fileIndex >= (this.getConfig().maxSymbolAnalyzerFiles ?? 100) || /\.cs$/i.test(filePath)) {
      return analyzed;
    }
    return this.addSymbolDependencies(filePath, getSymbolGraph);
  }

  /** Adds the symbol dependencies of an analyzed file; never rejects. */
  private async addSymbolDependencies(
    filePath: string,
    getSymbolGraph: GetSymbolGraph,
  ): Promise<true> {
    try {
      const symbolGraph = await getSymbolGraph(filePath);
      if (symbolGraph.dependencies.length > 0) {
        this.reverseIndexManager.addSymbolDependencies(filePath, symbolGraph.dependencies);
      }
    } catch {
      // Skip files where symbol analysis fails (non-TypeScript/Python/Rust, etc.)
    }
    return true;
  }

  /**
   * Check if indexing was cancelled and update status accordingly.
   * @param processed - Number of files processed so far
   * @returns Indexing result if cancelled, undefined otherwise
   */
  private checkCancellation(processed: number): { indexedFiles: number; duration: number; cancelled: boolean } | undefined {
    if (!this.cancellation.isCancelled()) {
      return undefined;
    }

    this.indexerStatus.setCancelled();
    return {
      indexedFiles: processed,
      duration: Date.now() - (this.indexerStatus.getSnapshot().startTime ?? Date.now()),
      cancelled: true,
    };
  }

  async buildFullIndex(
    progressCallback?: IndexingProgressCallback
  ): Promise<{ indexedFiles: number; duration: number; cancelled: boolean }> {
    this.reverseIndexManager.ensure();
    this.reverseIndexManager.clearSkipped();
    this.cancellation.reset();

    this.indexerStatus.startCounting();
    const allFiles = await this.sourceFileCollector.collectIndexedFiles(this.getConfig().rootDir);

    const cancellationResult = this.checkCancellation(0);
    if (cancellationResult) {
      return cancellationResult;
    }

    const totalFiles = allFiles.length;
    this.indexerStatus.setTotal(totalFiles);
    await this.yieldToEventLoop();

    this.indexerStatus.startIndexing();
    let processed = 0;
    let cancelled = false;
    let lastYieldTime = Date.now();

    try {
      // `index` (list position) gates symbol analysis, so the same first files get it as before.
      await mapWithConcurrency(allFiles, this.getConfig().indexingConcurrency ?? 8, async (filePath, index) => {
        if (cancelled || this.cancellation.isCancelled()) {
          cancelled = true;
          return;
        }

        await this.analyzeFileForIndex(filePath, index);

        processed++;
        this.indexerStatus.updateProgress(processed, filePath);
        progressCallback?.(processed, totalFiles, filePath);

        if (Date.now() - lastYieldTime >= YIELD_INTERVAL_MS) {
          lastYieldTime = Date.now();
          await this.yieldToEventLoop();
        }
      });

      const cancellationResult = cancelled ? this.checkCancellation(processed) : undefined;
      if (cancellationResult) {
        return cancellationResult;
      }

      this.indexerStatus.complete();
      const snapshot = this.indexerStatus.getSnapshot();
      const duration = Date.now() - (snapshot.startTime ?? Date.now());

      return { indexedFiles: processed, duration, cancelled: false };
    } catch (error) {
      const spiderError = SpiderError.fromError(error);
      this.indexerStatus.setError(spiderError.toUserMessage());
      log.error('Indexing failed:', spiderError.toUserMessage(), spiderError.code);
      throw spiderError;
    }
  }

  async buildFullIndexInWorker(
    workerPath: string,
    progressCallback?: IndexingProgressCallback
  ): Promise<{ indexedFiles: number; duration: number; cancelled: boolean }> {
    this.cancellation.reset();
    const config = this.getConfig();
    return this.workerManager.buildFullIndexInWorker({
      workerPath,
      progressCallback,
      config: {
        rootDir: config.rootDir,
        excludeNodeModules: config.excludeNodeModules,
        tsConfigPath: config.tsConfigPath,
        progressInterval: config.indexingProgressInterval,
        extensionPath: config.extensionPath,
        ignoreTypeImports: config.ignoreTypeImports,
      },
    });
  }

  /**
   * Files whose edges depend on the declarations of the stale or deleted ones (C#: a type moved, a namespace changed):
   * their own mtime never moves, so the validation does not list them.
   */
  private async withAffectedFiles(staleFiles: string[], deletedFiles: string[]): Promise<string[]> {
    const affectedBy = this.affectedBy;
    // Keyed by normalized path, first spelling kept: the stale list is analysed as given.
    const merged = new Map(staleFiles.map((file) => [normalizePath(file), file] as const));
    if (affectedBy) {
      const gone = new Set(deletedFiles.map((file) => normalizePath(file)));
      // A stale file may be new or edited (a warm run cannot tell): `undefined`; a deleted one is a `delete` (#958 D8).
      const events = [...staleFiles.map((file) => [file, undefined] as const), ...deletedFiles.map((file) => [file, 'delete'] as const)];
      const lists = await Promise.all(events.map(([file, event]) => affectedBy(file, event).catch((error: unknown) => {
        log.warn(`Cannot list the files affected by ${file}:`, error);
        return [] as string[];
      })));
      // A deleted file is never re-analysed because another file's list names it.
      for (const file of lists.flat()) {
        const key = normalizePath(file);
        if (!gone.has(key) && !merged.has(key)) merged.set(key, file);
      }
    }
    return [...merged.values()];
  }

  async reindexStaleFiles(
    staleFiles: string[],
    progressCallback?: IndexingProgressCallback,
    deletedFiles: string[] = [],
  ): Promise<number> {
    if (!this.reverseIndexManager.isEnabled()) {
      return 0;
    }

    this.cancellation.reset();
    const files = await this.withAffectedFiles(staleFiles, deletedFiles);
    log.info(`Re-indexing ${files.length} stale files`);

    // Drive the same status lifecycle as buildFullIndex: callers that restored a
    // persisted index reach a ready state through here, and would otherwise keep
    // reporting "idle" forever.
    this.indexerStatus.startCounting();
    this.indexerStatus.setTotal(files.length);
    this.indexerStatus.startIndexing();

    const concurrency = this.getConfig().indexingConcurrency ?? 8;
    let processed = 0;

    await mapWithConcurrency(files, concurrency, async (filePath) => {
      if (this.cancellation.isCancelled()) return;
      const normalized = normalizePath(filePath);
      log.debug(`Re-indexing stale file: ${filePath}`);
      try {
        this.reverseIndexManager.removeDependenciesFromSource(normalized);
        this.dependencyCache.delete(normalized);
        log.debug(`Deleted cache for ${filePath}, re-analyzing...`);
        await this.dependencyAnalyzer.analyze(filePath);
        log.debug(`Successfully re-analyzed ${filePath}`);
      } catch (error) {
        log.error(`Failed to re-index ${filePath}:`, error);
        this.reverseIndexManager.removeDependenciesFromSource(normalized);
        this.reverseIndexManager.recordSkipped(filePath, skipReason(error, filePath));
      }

      processed++;
      this.indexerStatus.updateProgress(processed, filePath);
      progressCallback?.(processed, files.length, filePath);
      // Yield once per `concurrency` files, as the former batch loop did.
      if (processed % concurrency === 0) await this.yieldToEventLoop();
    });

    if (this.cancellation.isCancelled()) {
      this.indexerStatus.setCancelled();
      return processed;
    }
    this.indexerStatus.complete();
    log.info(`Completed re-indexing ${processed} files`);
    return processed;
  }
}
