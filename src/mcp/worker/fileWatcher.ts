import { watch } from "chokidar";
import * as fs from "node:fs";
import * as path from "node:path";
import {
    IGNORED_DIRECTORIES,
    INDEXED_FILE_EXTENSIONS,
    isProjectFamilyFile,
} from "../../shared/constants";
import { inDotnetSkippedDirectory } from "../../analyzer/utils/workspaceBoundary";
import { createExclusionMatcher, createIgnoreMatcher, type IgnoreMatcher } from "../../analyzer/SourceFileFilters";
import { isAutoImportDeclaration } from "../../analyzer/callgraph/autoImports";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import { workerState } from "../shared/state";
import type { McpWorkerResponse } from "../types";

/**
 * Resolve a directory path to its real long-name form.
 *
 * On Windows, os.tmpdir() (and paths derived from it) may contain 8.3 short
 * path components (e.g. RUNNER~1). If chokidar registers a watcher with the
 * short-name path while the OS fires ReadDirectoryChangesW events using the
 * long-name path, libuv asserts `!_wcsnicmp(filename, dir, dirlen)` and calls
 * abort(), crashing the process. Resolving the real path before handing it to
 * chokidar keeps both names consistent.
 *
 * Uses fs.realpathSync.native which calls GetFinalPathNameByHandle on Windows,
 * fully resolving short names and symlinks without the forward-slash
 * normalization done by fs.realpathSync.
 */
function resolveRealPath(dirPath: string): string {
  try {
    return fs.realpathSync.native(dirPath);
  } catch {
    // Directory may not exist yet or access is denied — fall back to the
    // original path so startup is not blocked.
    return dirPath;
  }
}

const log = getLogger("McpWorker");

/** Debounce delay for file change events (ms) */
const FILE_CHANGE_DEBOUNCE_MS = 300;

/** Extensions to watch for changes */
const WATCHED_EXTENSIONS = INDEXED_FILE_EXTENSIONS;

const CSPROJ_FILE = /\.csproj$/i;

/** A Vue `<template src>` candidate: kept only when the index knows a `.vue` reading it. */
const HTML_FILE = /\.html?$/i;

/**
 * Source files, and the JSON configs their imports resolve through (#419): tsconfig / package.json and the
 * `extends` targets named otherwise (#431). Which JSON file counts is decided per event, as the set follows `extends`.
 */
const isWatchedFile = (filePath: string): boolean =>
  WATCHED_EXTENSIONS.some(ext => filePath.endsWith(ext)) || isProjectFamilyFile(filePath) || filePath.endsWith(".json") || HTML_FILE.test(filePath);

/**
 * Setup chokidar file watcher for automatic cache invalidation
 * Watches the workspace for file changes and invalidates the cache accordingly
 */
export function setupFileWatcher(
  postMessage: (msg: McpWorkerResponse) => void,
): void {
  if (!workerState.config?.rootDir) {
    log.warn("Cannot setup file watcher: no rootDir configured");
    return;
  }

  // Resolve to real long-name path to avoid Windows 8.3 short-name mismatch
  // that causes libuv to abort() when ReadDirectoryChangesW fires events.
  const watchRoot = resolveRealPath(workerState.config.rootDir);

  log.debug("Setting up file watcher for:", watchRoot);
  if (watchRoot !== workerState.config.rootDir) {
    log.debug("Resolved rootDir short path:", workerState.config.rootDir, "→", watchRoot);
  }

  const isIgnoredByRules = createIgnoreMatcher(watchRoot);
  let pollingFallbackStarted = false;
  const startWatching = (usePolling: boolean): void => {
    let initialScanComplete = false;
    let watcherActive = true;
    const watcher = watch(watchRoot, {
      // Generated auto-import declarations (`.nuxt/imports.d.ts`, often git-ignored) rebind call graph names: watched.
      ignored: (filePath, stats) => !isAutoImportDeclaration(path.relative(watchRoot, filePath)) && (
        path.relative(watchRoot, filePath).split(path.sep).some(part => IGNORED_DIRECTORIES.includes(part)) ||
      isIgnoredByRules(path.relative(watchRoot, filePath), stats?.isDirectory() === true) ||
      (stats?.isFile() === true && !isWatchedFile(filePath))),
      persistent: true,
      ignoreInitial: false,
      usePolling,
      interval: 300,
      awaitWriteFinish: {
        stabilityThreshold: 100,
        pollInterval: 50,
      },
    });
    workerState.fileWatcher = watcher;

    watcher.on("change", (filePath: string) => {
      if (!watcherActive || !initialScanComplete) return;
      handleFileChange(postMessage, "change", filePath, watchRoot);
    });

    watcher.on("add", (filePath: string) => {
      if (!watcherActive || !initialScanComplete) return;
      handleFileChange(postMessage, "add", filePath, watchRoot);
    });

    watcher.on("unlink", (filePath: string) => {
      if (!watcherActive || !initialScanComplete) return;
      handleFileChange(postMessage, "unlink", filePath, watchRoot);
    });

    watcher.on("addDir", (directory: string) => {
      if (!watcherActive || !initialScanComplete) return;
      scheduleDirectoryReconciliation(postMessage, directory, watchRoot, isIgnoredByRules);
    });

    watcher.on("error", (error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EMFILE" && !usePolling && !pollingFallbackStarted) {
        pollingFallbackStarted = true;
        watcherActive = false;
        log.warn("Native file watcher exhausted file handles; retrying with polling");
        void watcher.close().catch((closeError: Error) => {
          log.error("Could not restart file watcher with polling:", closeError.message);
        });
        if (workerState.fileWatcher === watcher) startWatching(true);
        return;
      }
      if (code === "EMFILE" && !usePolling && pollingFallbackStarted) return;
      const message = error instanceof Error ? error.message : String(error);
      log.error("File watcher error:", message);
    });

    watcher.on("ready", () => {
      initialScanComplete = true;
      log.debug("File watcher ready");
    });
  };

  try {
    // Chokidar 4+ treats globs as literal paths. Watch the directory and filter
    // files without excluding directories needed for recursive traversal.
    // macOS and Windows can hit native watcher limits in larger workspaces.
    startWatching(
      process.platform === "win32" ||
      process.platform === "darwin" ||
      process.env.CI === "true",
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    log.error("Failed to setup file watcher:", errorMessage);
  }
}

function scheduleDirectoryReconciliation(
  postMessage: (msg: McpWorkerResponse) => void,
  directory: string,
  watchRoot: string,
  isIgnoredByRules: IgnoreMatcher,
): void {
  const key = normalizePath(restoreConfiguredPath(directory, watchRoot));
  const existingTimeout = workerState.pendingInvalidations.get(key);
  if (existingTimeout) clearTimeout(existingTimeout);
  const timeout = setTimeout(() => {
    workerState.pendingInvalidations.delete(key);
    void reportNewDirectoryFiles(postMessage, directory, watchRoot, isIgnoredByRules);
  }, FILE_CHANGE_DEBOUNCE_MS);
  workerState.pendingInvalidations.set(key, timeout);
}

/**
 * Chokidar can classify files created with a new directory as that directory's
 * initial scan. Reconcile only that directory so nested source files are not
 * lost without turning the watcher into a workspace-wide polling scan.
 */
async function reportNewDirectoryFiles(
  postMessage: (msg: McpWorkerResponse) => void,
  directory: string,
  watchRoot: string,
  isIgnoredByRules: IgnoreMatcher,
): Promise<void> {
  try {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const filePath = path.join(directory, entry.name);
      const relative = path.relative(watchRoot, filePath);
      const ignored = relative.split(path.sep).some(part => IGNORED_DIRECTORIES.includes(part)) || isIgnoredByRules(relative, entry.isDirectory());
      if (ignored && !isAutoImportDeclaration(relative)) continue;
      if (entry.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop -- depth-first and one directory at a time, like SourceFileCollector: `add` events go out as files are found, and a large new tree does not flood the libuv pool
        await reportNewDirectoryFiles(postMessage, filePath, watchRoot, isIgnoredByRules);
      } else if (entry.isFile() && isWatchedFile(entry.name)) {
        handleFileChange(postMessage, "add", filePath, watchRoot);
      }
    }
  } catch (error) {
    log.debug("Could not reconcile new directory:", error instanceof Error ? error.message : String(error));
  }
}

/**
 * Stop the file watcher and cleanup
 */
export async function stopFileWatcher(): Promise<void> {
  if (workerState.fileWatcher) {
    const watcher = workerState.fileWatcher;
    workerState.fileWatcher = null;
    log.debug("Stopping file watcher...");
    await watcher.close().catch((error: Error) => {
      log.error("Error closing file watcher:", error.message);
    });
  }

  // Clear any pending debounced invalidations
  for (const timeout of workerState.pendingInvalidations.values()) {
    clearTimeout(timeout);
  }
  workerState.pendingInvalidations.clear();
}

/**
 * Handle a file change event with debouncing
 * Debounces rapid changes to the same file to avoid excessive cache invalidations
 */
function handleFileChange(
  postMessage: (msg: McpWorkerResponse) => void,
  event: "change" | "add" | "unlink",
  filePath: string,
  watchRoot: string,
): void {
  // Generated project files (obj/x.nuget.g.props) are no project links; chokidar may call `ignored` without stats, so check here too.
  // On the raw chokidar path: after restoreConfiguredPath an 8.3 root would give `..` segments, and a root under `bin` is not build output.
  if (isProjectFamilyFile(filePath) && inDotnetSkippedDirectory(path.relative(watchRoot, filePath))) return;
  filePath = restoreConfiguredPath(filePath, watchRoot);
  filePath = normalizePath(filePath);
  // Clear any pending invalidation for this file
  const existingTimeout = workerState.pendingInvalidations.get(filePath);
  if (existingTimeout) {
    clearTimeout(existingTimeout);
  }

  // Schedule a debounced invalidation
  const timeout = setTimeout(() => {
    workerState.pendingInvalidations.delete(filePath);
    performFileInvalidation(postMessage, event, filePath);
  }, FILE_CHANGE_DEBOUNCE_MS);

  workerState.pendingInvalidations.set(filePath, timeout);
}

/**
 * Chokidar reports paths using the real path passed to it. On Windows that can
 * differ from the configured 8.3 workspace path, so map events back to the
 * same path namespace used by the index and MCP responses.
 */
function restoreConfiguredPath(filePath: string, watchRoot: string): string {
  const configuredRoot = workerState.config?.rootDir;
  if (!configuredRoot || configuredRoot === watchRoot) return filePath;

  const relativePath = path.relative(watchRoot, filePath);
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) return filePath;
  return path.join(configuredRoot, relativePath);
}

/** Cross-file call edges were resolved with the old configuration: rebuild the call graph (#432). */
function refreshAfterResolverChange(): void {
  workerState.resolver?.clearCaches();
  workerState.markCallGraphStale();
}

/** No importer's mtime moves when imports resolve elsewhere: re-index them all (#419), unless resolution is unchanged (#430). */
function reindexForResolverConfig(spider: NonNullable<typeof workerState.spider>, filePath: string): void {
  spider.handleResolverConfigChange(filePath).then((reindexed) => {
    if (reindexed !== null) refreshAfterResolverChange();
  }).catch((error: unknown) => {
    refreshAfterResolverChange();
    log.warn("Could not re-index after a resolver configuration change:", error instanceof Error ? error.message : String(error));
  });
}

/** Re-resolve the files using what this file declares (C# edges follow declared types, #886). */
function reanalyzeDependents(filePath: string, kind: "create" | "change" | "delete"): void {
  workerState.spider?.reanalyzeDependentsOf(filePath, kind).catch((error: unknown) => {
    log.warn("Could not re-analyse dependents of", kind + "d file:", error instanceof Error ? error.message : String(error));
  });
}

/**
 * Not only invalidated: no query on another file puts this one back in the reverse index (#986). Never rejects.
 * Except a file the full index leaves out (`.nuxt`, `.storybook`, a git-ignored `components.d.ts`): the watcher
 * sees more files than the index holds, and none of those is an importer.
 */
function refreshFile(spider: NonNullable<typeof workerState.spider>, filePath: string): void {
  const rootDir = workerState.config?.rootDir;
  if (rootDir && createExclusionMatcher(rootDir)(filePath)) spider.invalidateFile(filePath);
  else void spider.reanalyzeFile(filePath);
}

/**
 * Actually perform the file invalidation after debounce
 */
function performFileInvalidation(
  postMessage: (msg: McpWorkerResponse) => void,
  event: "change" | "add" | "unlink",
  filePath: string,
): void {
  if (!workerState.spider) {
    return;
  }

  log.debug("File", event + ":", path.basename(filePath));

  if (workerState.spider.isResolverConfig(filePath)) {
    reindexForResolverConfig(workerState.spider, filePath);
    postMessage({ type: "file-invalidated" as const, filePath, event } as McpWorkerResponse);
    return;
  }
  // An external Vue template: its owners re-read it, whatever happened to it.
  for (const owner of workerState.spider.getExternalTemplateOwners(filePath)) performFileInvalidation(postMessage, "change", owner);
  // Any other JSON or HTML file is no source: it only reached here to be checked against the `extends` targets
  // or the external templates.
  if (filePath.endsWith(".json") || HTML_FILE.test(filePath)) return;

  // The call graph has its own database; Spider invalidation does not refresh it.
  // Re-extract the file on the next graph query, even if its mtime did not move.
  // Solution, props, targets and shared-project files hold no code: only .csproj (read as C#) reaches it.
  if (!isProjectFamilyFile(filePath) || CSPROJ_FILE.test(filePath)) {
    workerState.markCallGraphStale([filePath]);
    if (event === "unlink") {
      workerState.callGraphIndexer?.invalidateFile(filePath);
    }
  }

  switch (event) {
    case "change":
    case "add":
      refreshFile(workerState.spider, filePath);

      // Also invalidate symbol reverse index to prevent stale cache
      if (workerState.symbolReverseIndex) {
        workerState.symbolReverseIndex.removeDependenciesFromSource(filePath);
      }

      reanalyzeDependents(filePath, event === "add" ? "create" : "change");
      break;

    case "unlink":
      // File was deleted
      workerState.spider.handleFileDeleted(filePath);

      // Remove file from symbol reverse index
      if (workerState.symbolReverseIndex) {
        workerState.symbolReverseIndex.removeDependenciesFromSource(filePath);
      }
      reanalyzeDependents(filePath, "delete");
      break;
  }

  // Notify parent about cache invalidation (optional, for debugging)
  postMessage({
    type: "file-invalidated" as const,
    filePath,
    event,
  } as McpWorkerResponse);
}
