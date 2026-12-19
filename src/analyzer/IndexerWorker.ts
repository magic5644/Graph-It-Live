/**
 * Worker Thread for background indexing
 *
 * This runs in a separate thread to avoid blocking the VS Code extension host.
 * Node.js Worker Threads allow CPU-intensive work without affecting responsiveness.
 *
 * ## WASM Parser Usage in Worker Threads
 *
 * This worker uses WASM-based parsers (PythonParser, RustParser) for dependency analysis.
 * The parsers require the `extensionPath` to locate WASM files in the dist/ directory.
 *
 * **Current Implementation:**
 * - Worker receives `extensionPath` via `WorkerConfig`
 * - Passes `extensionPath` to `LanguageService` constructor
 * - `LanguageService` creates parsers with `extensionPath`
 * - Parsers initialize WASM from extension's dist/ directory
 *
 * **Known Limitations:**
 * - web-tree-sitter has known compatibility issues in Node.js Worker Thread contexts
 * - WASM initialization may fail with LinkError in some environments
 * - If WASM fails, parsing errors will be caught and files will be skipped
 *
 * **Alternative Approach (if WASM issues persist):**
 * If WASM parsing proves unreliable in worker threads, consider delegating parsing
 * to the extension host via message passing:
 * 1. Worker sends file path to extension host
 * 2. Extension host performs parsing (WASM works reliably in Electron)
 * 3. Extension host sends parsed dependencies back to worker
 * 4. Worker continues with indexing
 *
 * This would add message passing overhead but ensure reliable parsing.
 *
 * @see Requirements 5.3 - Support Electron Environment (workers delegate to extension host)
 */

import { ConsoleLogger } from "@/shared/logger";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { LanguageService } from "./LanguageService";
import {
  isIndexedFile,
  isSupportedSourceFile,
  shouldSkipDirectory,
} from "./SourceFileFilters";
import type { Dependency } from "./types";
import { inDotnetSkippedDirectory } from "./utils/workspaceBoundary";
import { isPathWithinRootCanonical } from "@/shared/pathSecurity";
import { resolveFileImports } from "./utils/resolveFileImports";
import { skipReason } from "./utils/skippedFiles";

const log = new ConsoleLogger("IndexerWorker");

interface WorkerConfig {
  rootDir: string;
  maxDepth?: number;
  excludeNodeModules?: boolean;
  tsConfigPath?: string;
  progressInterval?: number;
  /**
   * Path to the VS Code extension directory.
   * Required for WASM parser initialization (locating .wasm files in dist/).
   *
   * **IMPORTANT:** This must be provided by the extension host when creating the worker.
   * Without it, WASM parsers cannot initialize and parsing will fail.
   *
   * Example: context.extensionPath from VS Code extension activation
   */
  extensionPath?: string;
  /** When true, type-only imports/exports are not treated as file dependencies. */
  ignoreTypeImports?: boolean;
}

interface WorkerMessage {
  type: "start" | "cancel";
}

interface WorkerResponse {
  type: "progress" | "complete" | "error" | "counting";
  data?: {
    processed?: number;
    total?: number;
    currentFile?: string;
    duration?: number;
    indexData?: IndexedFileData[];
    /** Files the analysis could not read or parse, with the reason. */
    skipped?: Array<{ filePath: string; reason: string }>;
  };
  error?: string;
}

interface IndexedFileData {
  filePath: string;
  dependencies: Dependency[];
  outOfRootImports: string[];
  unresolvedImports: string[];
  mtime: number;
  size: number;
}

let cancelled = false;

/**
 * Post a message to the parent thread
 */
function postMessage(msg: WorkerResponse): void {
  parentPort?.postMessage(msg);
}

/** Code files, and the .NET project-family files outside build output (#958), as SourceFileCollector.collectIndexedFiles. */
function isWalkedFile(name: string, fullPath: string, root: string): boolean {
  if (isSupportedSourceFile(name)) return true;
  return isIndexedFile(name) && !inDotnetSkippedDirectory(path.relative(root, fullPath));
}

/**
 * Async generator that streams supported source file paths from a directory tree.
 * Never accumulates all paths in memory — yields one path at a time.
 * Safe to cancel mid-stream via the module-level `cancelled` flag.
 */
async function* walkSourceFilesAsync(
  dir: string,
  excludeNodeModules: boolean,
  root: string = dir,
): AsyncGenerator<string> {
  if (cancelled) return;

  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    // Silently skip directories that don't exist or can't be read
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      (error as NodeJS.ErrnoException).code !== "EACCES"
    ) {
      log.error("Error reading directory in IndexerWorker", dir, error);
    }
    return;
  }

  for (const entry of entries) {
    if (cancelled) return;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!shouldSkipDirectory(entry.name, excludeNodeModules)) {
        yield* walkSourceFilesAsync(fullPath, excludeNodeModules, root);
      }
    } else if (entry.isFile() && isWalkedFile(entry.name, fullPath, root)) {
      yield fullPath;
    }
  }
}

/**
 * Count supported source files without storing their paths.
 * Uses `walkSourceFilesAsync` under the hood so it consumes O(1) memory.
 */
async function countSourceFiles(
  dir: string,
  excludeNodeModules: boolean,
): Promise<number> {
  let count = 0;
  for await (const _file of walkSourceFilesAsync(dir, excludeNodeModules)) {
    if (cancelled) break;
    count++;
  }
  return count;
}


/**
 * Analyze a single file and extract its dependencies
 *
 * Uses LanguageService to get the appropriate analyzer (parser) for the file type.
 * For Python and Rust files, this will use WASM-based parsers.
 *
 * **Error Handling:**
 * If parsing fails (including WASM initialization failures), the function returns the reason
 * and the file is skipped (and reported). This ensures the indexing process continues even if
 * individual files cannot be parsed.
 *
 * **WASM Considerations:**
 * - First call to parseImports() triggers WASM initialization
 * - WASM files must be available in extension's dist/ directory
 * - If WASM fails to load, parsing will throw and file will be skipped
 */
async function analyzeFile(
  filePath: string,
  languageService: LanguageService,
  rootDir: string,
): Promise<IndexedFileData | { skipped: string }> {
  try {
    const stats = await fs.stat(filePath);

    // Use LanguageService to get the appropriate analyzer for this file
    const analyzer = languageService.getAnalyzer(filePath);
    const parsedImports = await analyzer.parseImports(filePath);
    const { dependencies, outOfRootImports, unresolvedImports } = await resolveFileImports(
      analyzer,
      filePath,
      parsedImports,
      (resolvedPath) => isPathWithinRootCanonical(resolvedPath, rootDir),
    );

    return {
      filePath,
      dependencies,
      outOfRootImports,
      unresolvedImports,
      mtime: stats.mtimeMs,
      size: stats.size,
    };
  } catch (error) {
    return { skipped: skipReason(error, filePath) };
  }
}

/**
 * Main indexing function
 */
async function runIndexing(config: WorkerConfig): Promise<void> {
  const startTime = Date.now();
  const progressInterval = config.progressInterval ?? 100;

  try {
    // Create language service with root directory and tsconfig path
    // The extensionPath is passed to enable WASM parser initialization
    // Parsers (PythonParser, RustParser) need extensionPath to locate WASM files
    // in the extension's dist/ directory (tree-sitter-python.wasm, tree-sitter-rust.wasm)
    const languageService = new LanguageService(
      config.rootDir,
      config.tsConfigPath,
      config.extensionPath,
      config.ignoreTypeImports,
    );

    // Phase 1: Count files without loading paths into memory
    postMessage({ type: "counting" });
    const totalFiles = await countSourceFiles(
      config.rootDir,
      config.excludeNodeModules ?? true,
    );

    if (cancelled) {
      postMessage({
        type: "complete",
        data: { duration: Date.now() - startTime, indexData: [] },
      });
      return;
    }

    const indexedData: IndexedFileData[] = [];
    const skipped: Array<{ filePath: string; reason: string }> = [];
    let processed = 0;

    // Phase 2: Stream files one at a time — never stores all paths in memory
    for await (const filePath of walkSourceFilesAsync(
      config.rootDir,
      config.excludeNodeModules ?? true,
    )) {
      if (cancelled) {
        break;
      }

      const result = await analyzeFile(filePath, languageService, config.rootDir);
      if ("skipped" in result) {
        skipped.push({ filePath, reason: result.skipped });
      } else {
        indexedData.push(result);
      }
      processed++;

      // Send progress update periodically
      if (processed % progressInterval === 0 || processed === totalFiles) {
        postMessage({
          type: "progress",
          data: {
            processed,
            total: totalFiles,
            currentFile: filePath,
          },
        });
      }
    }

    const duration = Date.now() - startTime;
    postMessage({
      type: "complete",
      data: {
        duration,
        processed: indexedData.length,
        total: totalFiles,
        indexData: indexedData,
        skipped,
      },
    });
  } catch (error) {
    postMessage({
      type: "error",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

// Listen for messages from the parent thread
parentPort?.on("message", (msg: WorkerMessage) => {
  switch (msg.type) {
    case "start":
      cancelled = false;
      runIndexing(workerData as WorkerConfig);
      break;
    case "cancel":
      cancelled = true;
      break;
  }
});

// Export for testing
export type { IndexedFileData, WorkerConfig, WorkerMessage, WorkerResponse };
