import { type FSWatcher, watch } from "chokidar";
import * as fs from "node:fs";
import * as path from "node:path";
import {
    IGNORED_DIRECTORIES,
    INDEXED_FILE_EXTENSIONS,
    isProjectFamilyFile,
} from "../../shared/constants";
import { inDotnetSkippedDirectory } from "../../analyzer/utils/workspaceBoundary";
import { isManifestName } from "../../analyzer/cache/configFingerprint";
import { createExclusionMatcher, createIgnoreMatcher, IGNORE_FILES, type IgnoreMatcher } from "../../analyzer/SourceFileFilters";
import { isAutoImportDeclaration } from "../../analyzer/callgraph/autoImports";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import { workerState } from "../shared/state";
import type { McpWorkerResponse } from "../types";

type WatchEvent = "change" | "add" | "unlink";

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

/** The file whose event stands for a reload of the ignore rules: one for a burst of edits of both files. */
const IGNORE_RULES_KEY = ".gitignore";

/** The wait during which a new watcher and the one it replaces both report. */
const HANDOVER_KEY = "watcher handover";

/**
 * Source files, the go.mod and Cargo.toml naming what they import (#1037), and the JSON configs their imports resolve through (#419): tsconfig / package.json and the
 * `extends` targets named otherwise (#431). Which JSON file counts is decided per event, as the set follows `extends`.
 */
const isWatchedFile = (filePath: string): boolean =>
  WATCHED_EXTENSIONS.some(ext => filePath.endsWith(ext)) || isProjectFamilyFile(filePath) || isManifestName(path.basename(filePath)) || filePath.endsWith(".json") || HTML_FILE.test(filePath);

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

  const isIgnoreFile = (filePath: string): boolean => IGNORE_FILES.includes(path.relative(watchRoot, filePath));
  let isIgnoredByRules = createIgnoreMatcher(watchRoot);
  let pollingFallbackStarted = false;
  /** Whether the newest watcher reports: its first scan is over. */
  let isNewestReady = false;
  const startWatching = (usePolling: boolean, afterRulesChange = false): void => {
    let initialScanComplete = false;
    isNewestReady = false;
    const watcher = watch(watchRoot, {
      // Generated auto-import declarations (`.nuxt/imports.d.ts`, often git-ignored) rebind call graph names: watched.
      ignored: (filePath, stats) => !isAutoImportDeclaration(path.relative(watchRoot, filePath)) && (
        path.relative(watchRoot, filePath).split(path.sep).some(part => IGNORED_DIRECTORIES.includes(part)) ||
      // An ignored folder stays out; an ignored file is watched, since an import can name it (#1037).
      (stats?.isDirectory() === true && isIgnoredByRules(path.relative(watchRoot, filePath), true)) ||
      (stats?.isFile() === true && !isWatchedFile(filePath) && !isIgnoreFile(filePath))),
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
    // Only a new watcher sees a folder the rules let in again. The one in place reports until then: an event that no
    // watcher reports is lost, and a config or a template has nothing else to bring it back.
    const reloadIgnoreRules = (): void => {
      // The server stopped watching during the wait.
      if (workerState.fileWatcher === null) return;
      isIgnoredByRules = createIgnoreMatcher(watchRoot);
      noteIgnoreRulesChange();
      if (isNewestReady) {
        closeReplaced(workerState.outgoingFileWatcher);
        workerState.outgoingFileWatcher = workerState.fileWatcher;
      } else closeReplaced(workerState.fileWatcher);
      startWatching(usePolling || pollingFallbackStarted, true);
    };

    for (const event of ["change", "add", "unlink"] as const) {
      watcher.on(event, (filePath: string) => {
        if (!initialScanComplete) return;
        if (isIgnoreFile(filePath)) debounce(IGNORE_RULES_KEY, reloadIgnoreRules);
        else handleFileChange(postMessage, event, filePath, watchRoot);
      });
    }

    watcher.on("addDir", (directory: string) => {
      if (!initialScanComplete) return;
      scheduleDirectoryReconciliation(postMessage, directory, watchRoot, isIgnoredByRules);
    });

    watcher.on("error", (error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EMFILE" && !usePolling && !pollingFallbackStarted) {
        pollingFallbackStarted = true;
        log.warn("Native file watcher exhausted file handles; retrying with polling");
        // Both share their file handles: the one that reports the error may be the one on its way out.
        const isHandover = workerState.outgoingFileWatcher !== null;
        closeReplaced(workerState.outgoingFileWatcher);
        workerState.outgoingFileWatcher = null;
        closeReplaced(workerState.fileWatcher);
        startWatching(true, afterRulesChange || isHandover);
        return;
      }
      if (code === "EMFILE" && !usePolling && pollingFallbackStarted) return;
      const message = error instanceof Error ? error.message : String(error);
      log.error("File watcher error:", message);
    });

    watcher.on("ready", () => {
      initialScanComplete = true;
      isNewestReady = true;
      log.debug("File watcher ready");
      if (!afterRulesChange) return;
      // What moved in a folder that no watcher listened to is found by the listing of this review.
      noteIgnoreRulesChange();
      // Not at once: a write still in progress may be known to the old watcher only.
      debounce(HANDOVER_KEY, () => {
        // The rules changed again: the watcher that starts now takes over when it is ready.
        if (!isNewestReady) return;
        closeReplaced(workerState.outgoingFileWatcher);
        workerState.outgoingFileWatcher = null;
        reviewAfterBurst();
      });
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

function closeReplaced(watcher: FSWatcher | null): void {
  void watcher?.close().catch((error: Error) => {
    log.error("Could not close the replaced file watcher:", error.message);
  });
}

function scheduleDirectoryReconciliation(
  postMessage: (msg: McpWorkerResponse) => void,
  directory: string,
  watchRoot: string,
  isIgnoredByRules: IgnoreMatcher,
): void {
  debounce(normalizePath(restoreConfiguredPath(directory, watchRoot)), () => {
    void reportNewDirectoryFiles(postMessage, directory, watchRoot, isIgnoredByRules).then(reviewAfterBurst);
  });
}

/** Runs `handle` once the events of `key` stop. */
function debounce(key: string, handle: () => void): void {
  clearTimeout(workerState.pendingInvalidations.get(key));
  const timeout = setTimeout(() => {
    workerState.pendingInvalidations.delete(key);
    handle();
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
      const ignored = relative.split(path.sep).some(part => IGNORED_DIRECTORIES.includes(part)) || (entry.isDirectory() && isIgnoredByRules(relative, true));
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
  closeReplaced(workerState.outgoingFileWatcher);
  workerState.outgoingFileWatcher = null;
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
  event: WatchEvent,
  filePath: string,
  watchRoot: string,
): void {
  // Generated project files (obj/x.nuget.g.props) are no project links; chokidar may call `ignored` without stats, so check here too.
  // On the raw chokidar path: after restoreConfiguredPath an 8.3 root would give `..` segments, and a root under `bin` is not build output.
  if (isProjectFamilyFile(filePath) && inDotnetSkippedDirectory(path.relative(watchRoot, filePath))) return;
  filePath = restoreConfiguredPath(filePath, watchRoot);
  filePath = normalizePath(filePath);
  debounce(filePath, () => {
    performFileInvalidation(postMessage, event, filePath);
    reviewAfterBurst();
  });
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

/** Solution, props, targets and shared-project files hold no code: only .csproj (read as C#) reaches the call graph. */
const reachesCallGraph = (filePath: string): boolean => !isProjectFamilyFile(filePath) || CSPROJ_FILE.test(filePath);

/** The root ignore files changed: the next review of the moved files reads the rules again. */
function noteIgnoreRulesChange(): void {
  const rootDir = workerState.config?.rootDir;
  if (rootDir) workerState.spider?.noteMovedFile(path.join(rootDir, IGNORE_FILES[0]));
}

/** One review for a burst: after its last event. A query that comes earlier does it. */
function reviewAfterBurst(): void {
  if (workerState.pendingInvalidations.size === 0 && workerState.spider?.hasMovedFiles) void reviewMovedFiles();
}

/**
 * Follows the files that moved, before a query too: ignored folders and assets send no event (#1037). Never rejects:
 * a failed review is logged, and the next query reviews again.
 */
export async function reviewMovedFiles(): Promise<void> {
  try {
    const review = await workerState.spider?.reviewMovedFiles();
    if (!review || review.reread.length + review.removed.length === 0) return;
    workerState.resolver?.clearCaches();
    workerState.markCallGraphStale(review.reread.filter(reachesCallGraph));
    for (const file of review.removed.filter(reachesCallGraph)) workerState.callGraphIndexer?.invalidateFile(file);
    for (const file of [...review.reread, ...review.removed]) workerState.symbolReverseIndex?.removeDependenciesFromSource(file);
  } catch (error) {
    log.warn("Could not follow the files that moved; the next query tries again:", error instanceof Error ? error.message : String(error));
  }
}

const DEPENDENTS_EVENT = { add: "create", change: "change", unlink: "delete" } as const;

/**
 * The call graph has its own database; Spider invalidation does not refresh it.
 * Re-extract the file on the next graph query, even if its mtime did not move.
 */
function refreshCallGraph(event: WatchEvent, filePath: string): void {
  if (!reachesCallGraph(filePath)) return;
  workerState.markCallGraphStale([filePath]);
  if (event === "unlink") workerState.callGraphIndexer?.invalidateFile(filePath);
}

/**
 * Actually perform the file invalidation after debounce
 */
function performFileInvalidation(
  postMessage: (msg: McpWorkerResponse) => void,
  event: WatchEvent,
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
  // Any other JSON, HTML, go.mod or Cargo.toml file is no source: it only reached here to be checked against the
  // resolver configs, the `extends` targets or the external templates.
  if (filePath.endsWith(".json") || HTML_FILE.test(filePath) || isManifestName(path.basename(filePath))) return;
  if (event !== "change") workerState.spider.noteMovedFile(filePath);

  // The watcher sees more files than the index holds (`.nuxt`, `.storybook`, a git-ignored `components.d.ts`): none
  // of those is an importer.
  const rootDir = workerState.config?.rootDir;
  const isLeftOut = rootDir !== undefined && createExclusionMatcher(rootDir)(filePath);
  // Only an auto-import declaration counts for the call graph then.
  if (!isLeftOut || isAutoImportDeclaration(path.relative(rootDir, filePath))) refreshCallGraph(event, filePath);

  if (event === "unlink") workerState.spider.handleFileDeleted(filePath);
  else if (isLeftOut) workerState.spider.invalidateFile(filePath);
  // Not only invalidated: no query on another file puts this one back in the reverse index (#986). Never rejects.
  else void workerState.spider.reanalyzeFile(filePath);

  // Also invalidate symbol reverse index to prevent stale cache
  workerState.symbolReverseIndex?.removeDependenciesFromSource(filePath);
  reanalyzeDependents(filePath, DEPENDENTS_EVENT[event]);

  // Notify parent about cache invalidation (optional, for debugging)
  postMessage({
    type: "file-invalidated" as const,
    filePath,
    event,
  } as McpWorkerResponse);
}
