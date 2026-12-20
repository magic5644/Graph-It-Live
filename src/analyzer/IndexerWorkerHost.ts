/**
 * Host for the Indexer Worker Thread
 * 
 * This class manages the worker thread lifecycle and communication.
 * It provides a Promise-based API for the main thread to interact with the worker.
 */

import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import type { Dependency } from './types';
import type { IndexerStatusCallback, IndexerStatusSnapshot, IndexerState } from './IndexerStatus';

interface WorkerConfig {
  rootDir: string;
  excludeNodeModules?: boolean;
  tsConfigPath?: string;
  extensionPath?: string;
  ignoreTypeImports?: boolean;
  /**
   * Maximum ms to wait for indexing before forcefully terminating the worker.
   * Protects against hangs due to WASM initialization failures or silent crashes.
   * Defaults to 10 minutes (600 000 ms).
   */
  timeoutMs?: number;
}

interface WorkerResponse {
  type: 'progress' | 'complete' | 'error' | 'counting';
  data?: {
    processed?: number;
    total?: number;
    currentFile?: string;
    duration?: number;
    indexData?: IndexedFileData[];
    skipped?: Array<{ filePath: string; reason: string }>;
  };
  error?: string;
}

export interface IndexedFileData {
  filePath: string;
  dependencies: Dependency[];
  /** Specifiers whose target lies outside the workspace root */
  outOfRootImports?: string[];
  /** Specifiers that resolved to nothing (not outside the root) */
  unresolvedImports?: string[];
  mtime: number;
  size: number;
}

export interface IndexingResult {
  indexedFiles: number;
  duration: number;
  cancelled: boolean;
  data: IndexedFileData[];
  /** Files the worker could not read or parse, with the reason. */
  skipped?: Array<{ filePath: string; reason: string }>;
}

/**
 * Manages the worker thread for background indexing
 */
export class IndexerWorkerHost {
  private worker: Worker | null = null;
  private readonly statusCallbacks = new Set<IndexerStatusCallback>();
  private currentState: IndexerState = 'idle';
  private currentProgress = 0;
  private currentTotal = 0;
  private currentFile = '';
  private startTime: number | undefined = undefined;
  private cancelled = false;
  private stopActiveRequest: (() => void) | null = null;
  private workerTermination: Promise<void> | null = null;

  // Path to the worker script (set by esbuild output)
  private readonly workerPath: string;

  constructor(workerPath?: string) {
    // Default to the worker file in the same directory as the extension bundle
    // This will be adjusted based on the actual esbuild output structure
    this.workerPath = workerPath ?? path.join(__dirname, 'indexerWorker.js');
  }

  /**
   * Subscribe to indexing status updates
   */
  subscribeToStatus(callback: IndexerStatusCallback): () => void {
    this.statusCallbacks.add(callback);
    // Immediately notify with current state
    callback(this.getSnapshot());
    return () => this.statusCallbacks.delete(callback);
  }

  /**
   * Get the current indexing status
   */
  getSnapshot(): IndexerStatusSnapshot {
    const percentage = this.currentTotal > 0 
      ? Math.round((this.currentProgress / this.currentTotal) * 100) 
      : 0;
    
    return {
      state: this.currentState,
      processed: this.currentProgress,
      total: this.currentTotal,
      currentFile: this.currentFile,
      percentage,
      startTime: this.startTime,
      cancelled: this.cancelled,
    };
  }

  /**
   * Notify all subscribers of status changes
   */
  private notifySubscribers(): void {
    const snapshot = this.getSnapshot();
    for (const callback of this.statusCallbacks) {
      try {
        callback(snapshot);
      } catch {
        // Ignore callback errors
      }
    }
  }

  /**
   * Update the current state and notify subscribers
   */
  private updateState(state: IndexerState, progress = 0, total = 0, currentFile = ''): void {
    this.currentState = state;
    this.currentProgress = progress;
    this.currentTotal = total;
    this.currentFile = currentFile;
    this.notifySubscribers();
  }

  /**
   * Return the number of pending (in-flight) indexing requests.
   * Currently at most 1 — used for monitoring and testing.
   */
  getPendingCount(): number {
    return this.worker || this.workerTermination ? 1 : 0;
  }

  /**
   * Start background indexing in a worker thread
   */
  async startIndexing(config: WorkerConfig): Promise<IndexingResult> {
    if (this.worker || this.workerTermination) {
      throw new Error('Indexing already in progress');
    }

    this.cancelled = false;
    this.startTime = Date.now();
    this.updateState('counting');

    const timeoutMs = config.timeoutMs ?? 10 * 60 * 1000; // 10 minutes default

    return new Promise((resolve, reject) => {
      let settled = false;
      const safeResolve = (result: IndexingResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        this.stopActiveRequest = null;
        resolve(result);
      };

      const safeReject = (reason: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        this.stopActiveRequest = null;
        reject(reason);
      };

      // Safety net: terminate hung workers after timeoutMs
      const timeoutId = setTimeout(() => {
        this.cancel();
        this.updateState('error');
        void this.cleanupWorker().then(() => {
          safeReject(new Error(`Indexing timed out after ${Math.round(timeoutMs / 60_000)} minute(s)`));
        });
      }, timeoutMs);
      this.stopActiveRequest = () => {
        this.cancelled = true;
        this.updateState('complete', this.currentProgress, this.currentTotal);
        safeResolve({
          indexedFiles: this.currentProgress,
          duration: Date.now() - (this.startTime ?? Date.now()),
          cancelled: true,
          data: [],
        });
      };
      try {
        // Create the worker with the config as workerData
        this.worker = new Worker(this.workerPath, {
          workerData: config,
          // Not the parent's flags: under a debugger its --inspect-brk holds the worker before its first line.
          execArgv: [],
        });

        let result: IndexingResult = {
          indexedFiles: 0,
          duration: 0,
          cancelled: false,
          data: [],
        };

        this.worker.on('message', (msg: WorkerResponse) => {
          switch (msg.type) {
            case 'counting':
              this.updateState('counting');
              break;

            case 'progress':
              if (msg.data) {
                this.updateState(
                  'indexing',
                  msg.data.processed ?? 0,
                  msg.data.total ?? 0,
                  msg.data.currentFile ?? ''
                );
              }
              break;

            case 'complete':
              if (msg.data) {
                result = {
                  indexedFiles: msg.data.processed ?? 0,
                  duration: msg.data.duration ?? 0,
                  cancelled: this.cancelled,
                  data: msg.data.indexData ?? [],
                  skipped: msg.data.skipped ?? [],
                };
              }
              this.updateState('complete');
              void this.cleanupWorker().then(() => safeResolve(result));
              break;

            case 'error':
              this.updateState('error');
              void this.cleanupWorker().then(() => safeReject(new Error(msg.error ?? 'Unknown worker error')));
              break;
          }
        });

        this.worker.on('error', (error) => {
          this.updateState('error');
          void this.cleanupWorker().then(() => safeReject(error));
        });

        this.worker.on('exit', (code) => {
          if (code !== 0 && this.currentState !== 'complete' && this.currentState !== 'error') {
            this.updateState('error');
            void this.cleanupWorker().then(() => safeReject(new Error(`Worker stopped with exit code ${code}`)));
          }
        });

        // Start indexing
        this.worker.postMessage({ type: 'start' });
      } catch (error) {
        this.updateState('error');
        void this.cleanupWorker().then(() => safeReject(error));
      }
    });
  }

  /**
   * Cancel ongoing indexing
   */
  cancel(): void {
    this.cancelled = true;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'cancel' });
      } catch {
        // The worker may already be closing.
      }
    }
  }

  /**
   * Check if indexing is in progress
   */
  isIndexing(): boolean {
    return this.currentState === 'indexing' || this.currentState === 'counting';
  }

  /**
   * Clean up the worker
   */
  private cleanupWorker(): Promise<void> {
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      w.removeAllListeners();
      // Add a no-op error handler to prevent unhandled-error events
      // during the async termination window after removeAllListeners().
      w.on('error', () => {});
      const termination = w.terminate().then(() => undefined, () => undefined).then(() => {
        if (this.workerTermination === termination) this.workerTermination = null;
      });
      this.workerTermination = termination;
      return termination;
    }
    return this.workerTermination ?? Promise.resolve();
  }

  /**
   * Dispose of the host and terminate any running worker
   */
  async dispose(): Promise<void> {
    this.cancel();
    this.stopActiveRequest?.();
    await this.cleanupWorker();
    this.statusCallbacks.clear();
  }
}
