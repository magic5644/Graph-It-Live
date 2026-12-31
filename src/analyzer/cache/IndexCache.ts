/**
 * IndexCache — the `.graph-it/cache/` directory shared by the VS Code extension,
 * the MCP server and the CLI, so whichever starts first indexes the workspace
 * and the others start warm.
 *
 * NO vscode import — pure Node.js analyzer layer.
 *
 * - `meta.json` guards both payloads. It is written last, so a payload is only
 *   trusted once its guard is on disk.
 * - Payloads are written to a temp file then renamed, so a reader never sees a
 *   half-written file.
 * - `index.lock` serializes indexing across processes: a process that finds it
 *   held waits, then restores what the holder wrote instead of indexing again.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ignoredFilesOf, SourceFileCollector } from "../SourceFileCollector";
import { isSupportedSourceFile } from "../SourceFileFilters";
import type { Spider } from "../Spider";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import { DECLARATIONS_SCHEMA } from "../languages/declarationIndex";
import type { SkippedFile } from "../utils/skippedFiles";
import {
  cacheFileRefusal, type CacheRefusal, MAX_DECLARATIONS_BYTES, MAX_REVERSE_INDEX_BYTES, MAX_SMALL_FILE_BYTES, readCacheFile,
} from "./cacheRead";
import { configFingerprint } from "./configFingerprint";
import { ANALYZER_VERSION, ensureGitignore, SYMBOLS_FILE } from "./SymbolAnalysisCache";

const log = getLogger("IndexCache");

/** Layout version of .graph-it/cache/ itself. Bump when file names or roles change. */
export const INDEX_CACHE_SCHEMA = 2;


/**
 * Above this fraction of added/changed/deleted files, a full rebuild is cheaper
 * and safer than an incremental pass.
 */
const STALE_THRESHOLD = 0.2;

/** A lock older than this, or whose process is gone, is taken over. */
export const LOCK_STALE_MS = 10 * 60_000;
const LOCK_POLL_MS = 250;

const META_FILE = "meta.json";
const REVERSE_INDEX_FILE = "reverse-index.json";
const CALLGRAPH_FILE = "callgraph.db";
export const DECLARATIONS_FILE = "declarations.json";
const LOCK_FILE = "index.lock";
const CAPS: Record<string, number> = { [REVERSE_INDEX_FILE]: MAX_REVERSE_INDEX_BYTES, [DECLARATIONS_FILE]: MAX_DECLARATIONS_BYTES };
export { MAX_DECLARATIONS_BYTES };
/** Sub-directory of the cached review-pr results (#840): `--reindex` clears it with the index. */
export const REVIEW_CACHE_DIR = "review";

/** Spider options that change the reverse index content. The call graph ignores them. */
export interface ReverseIndexOptions {
  excludeNodeModules: boolean;
  ignoreTypeImports: boolean;
}

/** Id of the dev build running (esbuild define), empty in a release and in unbundled tests. */
export function analyzerBuild(): string {
  return process.env.GRAPH_IT_BUILD ?? "";
}

interface IndexCacheMeta {
  schema: number;
  version: string;
  /** Id of the dev build that wrote the cache (empty in a release): see analyzerBuild(). */
  build?: string;
  savedAt: string;
  workspaceRoot: string;
  configFingerprint: string;
  /** Options the cached reverse index was built with; absent when there is none. */
  reverseIndexOptions?: ReverseIndexOptions;
}

interface LockHolder {
  pid: number;
  acquiredAt: number;
}

/** Releases a lock taken by IndexCache.lock() or IndexCache.tryLock(). */
export type ReleaseLock = () => void;

/** Lock files this process holds, with a re-entry count: the lock is per process. */
const heldLocks = new Map<string, number>();

const NO_LOCK: ReleaseLock = () => undefined;

/**
 * Write a file atomically: temp file in the same directory, then rename.
 * The pid suffix keeps concurrent processes from colliding on the temp name.
 */
export function writeFileAtomic(filePath: string, data: string | Uint8Array): void {
  const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function pushOnce(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item);
}

function sameOptions(a: ReverseIndexOptions | undefined, b: ReverseIndexOptions): boolean {
  return a?.excludeNodeModules === b.excludeNodeModules && a?.ignoreTypeImports === b.ignoreTypeImports;
}

export class IndexCache {
  readonly dir: string;
  /** The files fingerprinted; a restored index must cover them, not only its own entries. */
  readonly sourceFiles: readonly string[];
  /** The ignored source files of the walk that gave sourceFiles; undefined for a list of another origin. */
  readonly ignoredFiles: readonly string[] | undefined;
  private readonly workspaceRoot: string;
  /** Undefined when resolver configs cannot be fingerprinted: the cache is then disabled. */
  private readonly fingerprint: string | undefined;

  /**
   * @param sourceFiles Workspace source files, as collected with node_modules excluded.
   *                    Every surface must fingerprint the same list to share the cache.
   */
  constructor(workspaceRoot: string, sourceFiles: readonly string[]) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.dir = IndexCache.dirFor(this.workspaceRoot);
    this.sourceFiles = sourceFiles;
    this.ignoredFiles = ignoredFilesOf(sourceFiles);
    // Resolver configs sit beside code: .NET project-family files (#958) never add a folder to look in.
    this.fingerprint = configFingerprint(this.workspaceRoot, sourceFiles.filter((file) => isSupportedSourceFile(path.basename(file))));
  }

  static dirFor(workspaceRoot: string): string {
    return path.join(workspaceRoot, ".graph-it", "cache");
  }

  /**
   * Collect the workspace source files, then open the cache.
   * Never cancelled: a partial walk would fingerprint another configuration.
   */
  static async open(workspaceRoot: string): Promise<IndexCache> {
    const sourceFiles = await new SourceFileCollector({
      excludeNodeModules: true,
      yieldIntervalMs: 30,
      isCancelled: () => false,
    }).collectIndexedFiles(workspaceRoot);
    return new IndexCache(workspaceRoot, sourceFiles);
  }

  get enabled(): boolean {
    return this.fingerprint !== undefined;
  }

  get callGraphPath(): string {
    return path.join(this.dir, CALLGRAPH_FILE);
  }

  /**
   * Whether the guard matches this workspace, configuration and analyzer version.
   *
   * A local build keeps version "0.0.0-dev": its build id (stamped by esbuild) drops a cache an older
   * build wrote, so a rebuilt analyzer never reuses imports resolved by the previous one (#774).
   */
  isValid(): boolean {
    return this.matches(this.readMeta());
  }

  /** The cached reverse index, or null when it is missing or built with other options. */
  readReverseIndex(options: ReverseIndexOptions): string | null {
    const meta = this.readMeta();
    if (!this.matches(meta) || !sameOptions(meta?.reverseIndexOptions, options)) return null;
    try {
      return readCacheFile(path.join(this.dir, REVERSE_INDEX_FILE), MAX_REVERSE_INDEX_BYTES).toString("utf-8");
    } catch {
      return null;
    }
  }

  /** The cached workspace declarations (#886 A1), or null when missing or written for another configuration. */
  readDeclarations(): string | null {
    if (!this.isValid()) return null;
    try {
      return readCacheFile(path.join(this.dir, DECLARATIONS_FILE), MAX_DECLARATIONS_BYTES).toString("utf-8");
    } catch {
      return null;
    }
  }

  /**
   * Write the given payloads, then the guard. A payload left out is kept when the
   * guard already matches, and deleted otherwise: a new guard must never bless a
   * file written for another configuration.
   * Best-effort: a cache that fails to write only costs the next start some time.
   */
  save(payload: {
    reverseIndex?: { data: string; options: ReverseIndexOptions };
    callGraph?: Uint8Array;
    declarations?: string;
  }): boolean {
    const fingerprint = this.currentFingerprint();
    if (!fingerprint) return false;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      ensureGitignore(this.dir);
      const previous = this.readMeta();
      const keepOthers = this.matches(previous, fingerprint);

      const reverseIndexPath = path.join(this.dir, REVERSE_INDEX_FILE);
      if (payload.reverseIndex) writeFileAtomic(reverseIndexPath, payload.reverseIndex.data);
      else if (!keepOthers) fs.rmSync(reverseIndexPath, { force: true });

      if (payload.callGraph) writeFileAtomic(this.callGraphPath, payload.callGraph);
      else if (!keepOthers) fs.rmSync(this.callGraphPath, { force: true });

      const declarationsPath = path.join(this.dir, DECLARATIONS_FILE);
      if (payload.declarations) writeFileAtomic(declarationsPath, payload.declarations);
      else if (!keepOthers) fs.rmSync(declarationsPath, { force: true });

      const meta: IndexCacheMeta = {
        schema: INDEX_CACHE_SCHEMA,
        version: ANALYZER_VERSION,
        build: analyzerBuild(),
        savedAt: new Date().toISOString(),
        workspaceRoot: this.workspaceRoot,
        configFingerprint: fingerprint,
        reverseIndexOptions: payload.reverseIndex?.options ?? (keepOthers ? previous?.reverseIndexOptions : undefined),
      };
      writeFileAtomic(path.join(this.dir, META_FILE), JSON.stringify(meta, null, 2));
      const sizes = IndexCache.fileSizes(this.dir);
      log.info(`Saved index cache: ${REVERSE_INDEX_FILE} ${sizes.reverseIndexBytes} B, ${CALLGRAPH_FILE} ${sizes.callGraphBytes} B, ${SYMBOLS_FILE} ${sizes.symbolsBytes} B`);
      return true;
    } catch (error) {
      log.warn("Could not save index cache:", error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /** On-disk size of each payload cached in `dir`, 0 when missing or unreadable. Makes cache growth visible. */
  static fileSizes(dir: string): { reverseIndexBytes: number; callGraphBytes: number; symbolsBytes: number } {
    const size = (file: string): number => {
      try {
        return fs.statSync(path.join(dir, file)).size;
      } catch {
        return 0;
      }
    };
    return { reverseIndexBytes: size(REVERSE_INDEX_FILE), callGraphBytes: size(CALLGRAPH_FILE), symbolsBytes: size(SYMBOLS_FILE) };
  }

  /** Delete the cached payloads and guard. Leaves another process's lock in place. */
  clear(): void {
    for (const file of [META_FILE, REVERSE_INDEX_FILE, CALLGRAPH_FILE, DECLARATIONS_FILE, SYMBOLS_FILE]) {
      fs.rmSync(path.join(this.dir, file), { force: true });
    }
    fs.rmSync(path.join(this.dir, REVIEW_CACHE_DIR), { recursive: true, force: true });
    try {
      fs.rmdirSync(this.dir);
    } catch {
      // Missing, or still holding a lock: either way there is nothing to clear.
    }
  }

  /**
   * Take the lock without waiting. Returns null when another live process holds it.
   * Re-entrant within one process, which only ever writes synchronously.
   */
  tryLock(): ReleaseLock | null {
    if (!this.enabled) return NO_LOCK;
    const lockPath = path.join(this.dir, LOCK_FILE);
    const count = heldLocks.get(normalizePath(lockPath));
    if (count) {
      heldLocks.set(normalizePath(lockPath), count + 1);
      return this.releaser(lockPath);
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (!this.createLockFile(lockPath)) {
        if (!this.isLockStale(lockPath)) return null;
        // ponytail: two waiters breaking the same stale lock at once can both
        // win. Only reachable after a crash or a 10 min index; add an flock if it
        // ever shows up.
        fs.rmSync(lockPath, { force: true });
        if (!this.createLockFile(lockPath)) return null;
      }
    } catch (error) {
      // An unwritable cache directory: work without a lock, the save fails anyway.
      log.warn("Could not lock index cache:", error instanceof Error ? error.message : String(error));
      return NO_LOCK;
    }
    heldLocks.set(normalizePath(lockPath), 1);
    return this.releaser(lockPath);
  }

  /**
   * Take the lock, waiting while another live process holds it.
   * Bounded by LOCK_STALE_MS: a lock older than that is taken over.
   */
  async lock(onWait?: (holderPid: number | undefined) => void): Promise<ReleaseLock> {
    let notified = false;
    for (;;) {
      const release = this.tryLock();
      if (release) return release;
      if (!notified) {
        notified = true;
        onWait?.(this.readLockHolder(path.join(this.dir, LOCK_FILE))?.pid);
      }
      // eslint-disable-next-line no-await-in-loop -- lock polling: each wait must end before the next tryLock
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  private releaser(lockPath: string): ReleaseLock {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const key = normalizePath(lockPath);
      const count = (heldLocks.get(key) ?? 1) - 1;
      if (count > 0) {
        heldLocks.set(key, count);
        return;
      }
      heldLocks.delete(key);
      // Never delete a lock another process took over after ours went stale.
      if (this.readLockHolder(lockPath)?.pid === process.pid) {
        fs.rmSync(lockPath, { force: true });
      }
    };
  }

  private createLockFile(lockPath: string): boolean {
    const holder: LockHolder = { pid: process.pid, acquiredAt: Date.now() };
    try {
      fs.writeFileSync(lockPath, JSON.stringify(holder), { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  private readLockHolder(lockPath: string): LockHolder | undefined {
    try {
      const holder = JSON.parse(readCacheFile(lockPath, MAX_SMALL_FILE_BYTES).toString("utf-8")) as LockHolder;
      return typeof holder.pid === "number" ? holder : undefined;
    } catch {
      return undefined;
    }
  }

  private isLockStale(lockPath: string): boolean {
    const holder = this.readLockHolder(lockPath);
    if (!holder) {
      // Unreadable: maybe being written right now. Only its age can tell.
      try {
        return Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        return true;
      }
    }
    // Our own pid without an entry in heldLocks: left behind by an earlier process.
    if (holder.pid === process.pid) return true;
    return Date.now() - holder.acquiredAt > LOCK_STALE_MS || !isProcessAlive(holder.pid);
  }

  /**
   * Cache files present but not valid JSON (a write cut short): readers treat them as absent, so the
   * caller must say why the index was rebuilt. The reverse index is parsed only when the guard matches,
   * the one case where a reader would have used it.
   */
  unreadableFiles(): string[] {
    const isUnparsable = (file: string): boolean => {
      const target = path.join(this.dir, file);
      const cap = CAPS[file] ?? MAX_SMALL_FILE_BYTES;
      try {
        JSON.parse(readCacheFile(target, cap).toString("utf-8"));
        return false;
      } catch (error) {
        // A refused file is never parsed: refusedFiles() says why.
        return (error as NodeJS.ErrnoException).code !== "ENOENT" && cacheFileRefusal(target, cap) === null;
      }
    };
    const unreadable = isUnparsable(META_FILE) ? [META_FILE] : [];
    if (unreadable.length === 0 && this.isValid() && isUnparsable(REVERSE_INDEX_FILE)) unreadable.push(REVERSE_INDEX_FILE);
    if (unreadable.length === 0 && this.isValid() && isUnparsable(DECLARATIONS_FILE)) unreadable.push(DECLARATIONS_FILE);
    return unreadable;
  }

  /** The index cache files refused unread (a link, a pipe, a directory, a device, or above their cap), with why. */
  refusedFiles(): RefusedCacheFile[] {
    return [META_FILE, REVERSE_INDEX_FILE, DECLARATIONS_FILE].flatMap((file) => {
      const refusal = cacheFileRefusal(path.join(this.dir, file), CAPS[file] ?? MAX_SMALL_FILE_BYTES);
      return refusal ? [{ file, refusal }] : [];
    });
  }

  private readMeta(): IndexCacheMeta | undefined {
    try {
      return JSON.parse(readCacheFile(path.join(this.dir, META_FILE), MAX_SMALL_FILE_BYTES).toString("utf-8")) as IndexCacheMeta;
    } catch {
      return undefined;
    }
  }

  /**
   * Read at each use, not once at construction: the extension and the MCP server keep one
   * IndexCache for a whole session, and a resolver config edited meanwhile changes what
   * the payloads they save and restore were built with.
   */
  private currentFingerprint(): string | undefined {
    return this.fingerprint && configFingerprint(this.workspaceRoot, this.sourceFiles);
  }

  private matches(meta: IndexCacheMeta | undefined, fingerprint = this.currentFingerprint()): boolean {
    return (
      fingerprint !== undefined &&
      meta?.schema === INDEX_CACHE_SCHEMA &&
      meta.version === ANALYZER_VERSION &&
      (meta.build ?? "") === analyzerBuild() &&
      meta.configFingerprint === fingerprint &&
      typeof meta.workspaceRoot === "string" &&
      normalizePath(meta.workspaceRoot) === normalizePath(this.workspaceRoot)
    );
  }
}

/** What one restoreOrBuildIndex() call did. */
export interface CachedIndexOutcome {
  /** Source files held in the index once this run finished. */
  filesIndexed: number;
  /** Source files discovered on disk. */
  filesFound: number;
  /** Files parsed during this run — 0 on a fully warm cache hit. */
  filesAnalyzed: number;
  /** Whether the index was restored from the cache rather than rebuilt. */
  fromCache: boolean;
  cancelled: boolean;
  /** Set when a cache file could not be read and the index was rebuilt instead. */
  cacheWarning?: string;
  /** Files this run could not read or parse (binary, unreadable): counted out of the index and named, never silent. */
  skippedFiles?: SkippedFile[];
}

/** One run's outcome, plus the deleted files it dropped from a restored index. */
type IndexRun = CachedIndexOutcome & { deleted: number };

export interface RestoreOrBuildOptions {
  /** Null runs without any cache: always a full build, nothing written. */
  cache: IndexCache | null;
  reverseIndexOptions: ReverseIndexOptions;
  /** Full build used when nothing usable is cached (in-process or worker). */
  buildFullIndex: () => Promise<{ indexedFiles: number; cancelled: boolean }>;
  onWait?: (holderPid: number | undefined) => void;
  onReindexStart?: (changedFiles: number) => void;
}

/**
 * Restore the cached reverse index and re-index only what changed, or build it
 * from scratch; then write it back. Holds the cache lock for the whole run, so
 * a second process waits and restores this one's result instead of indexing.
 */
export async function restoreOrBuildIndex(
  spider: Spider,
  options: RestoreOrBuildOptions,
): Promise<CachedIndexOutcome> {
  const { cache } = options;
  const release = cache ? await cache.lock(options.onWait) : NO_LOCK;
  try {
    spider.useSymbolAnalysisCache(cache?.enabled ? cache.dir : null);
    // Before the reverse index: re-analysing a changed file reads the declarations.
    const declarations = cache?.readDeclarations() ?? null;
    const declarationsUsable = declarations !== null && spider.restoreDeclarations(declarations);
    const cached = cache?.readReverseIndex(options.reverseIndexOptions);
    // enableReverseIndex() re-checks the index version and rootDir on its own.
    const restored = cached ? spider.enableReverseIndex(cached) : false;
    if (restored) log.info("Restored reverse index from cache");

    const incremental = cache && restored ? await reindexChanged(spider, cache, options) : null;
    // Checked before the rebuild below overwrites the damaged file.
    const unreadable = restored || !cache ? [] : cache.unreadableFiles();
    const refused = cache?.refusedFiles() ?? [];
    // A payload that parses but cannot be used (a malformed entry) is as unreadable as a truncated one; another schema is only old.
    const otherVersion: string[] = [];
    if (declarations !== null && !declarationsUsable) pushOnce(isOtherSchema(declarations) ? otherVersion : unreadable, DECLARATIONS_FILE);
    const { deleted, ...outcome } = incremental ?? (await buildFromScratch(spider, options));
    const cacheWarning = describeCacheProblems(unreadable, otherVersion, refused);
    if (cacheWarning) outcome.cacheWarning = cacheWarning;
    Object.assign(outcome, skippedOf(spider));

    const ignoredChanged = recordIgnoredFiles(spider, cache?.ignoredFiles);
    const changed = !outcome.fromCache || outcome.filesAnalyzed > 0 || deleted > 0 || ignoredChanged;
    if (cache && !outcome.cancelled) saveIndex(spider, cache, options, changed);
    return outcome;
  } finally {
    release();
  }
}

/** Whether the list of ignored files changed; a list that is not known leaves the recorded one. */
const recordIgnoredFiles = (spider: Spider, files: readonly string[] | undefined): boolean => files !== undefined && spider.setIgnoredFiles(files);

const cacheNames = (files: string[]): string => files.map((file) => ".graph-it/cache/" + file).join(", ");

/** A cache file refused unread, and why. */
export interface RefusedCacheFile {
  file: string;
  refusal: CacheRefusal;
}

/** One phrase per refused file, the same on the CLI, MCP and VS Code: `.graph-it/cache/x above 64 MB, not read`. */
export function describeRefusedFiles(refused: RefusedCacheFile[]): string[] {
  return refused.map(({ file, refusal }) => refusal === "ECACHE_TOO_LARGE"
    ? `${cacheNames([file])} above ${(CAPS[file] ?? MAX_SMALL_FILE_BYTES) / (1024 * 1024)} MB, not read`
    : `${cacheNames([file])} not a regular file (a link, a pipe or a directory), not read`);
}

/** The `skippedFiles` of an outcome: absent when the analysis skipped nothing. */
function skippedOf(spider: Spider): Pick<CachedIndexOutcome, "skippedFiles"> {
  const skippedFiles = spider.getSkippedFiles();
  return skippedFiles.length > 0 ? { skippedFiles } : {};
}

/** What the cache files that could not be used were, and that the index was rebuilt; undefined when all were usable. */
function describeCacheProblems(unreadable: string[], otherVersion: string[], refused: RefusedCacheFile[]): string | undefined {
  const problems = [
    ...(unreadable.length > 0 ? [`${cacheNames(unreadable)} unreadable (truncated?)`] : []),
    ...(otherVersion.length > 0 ? [`${cacheNames(otherVersion)} from another version`] : []),
    ...describeRefusedFiles(refused),
  ];
  return problems.length > 0 ? `${problems.join("; ")}; the index was rebuilt` : undefined;
}

/** A payload that parses and carries a schema number other than the current one (written by another version). */
function isOtherSchema(payload: string): boolean {
  try {
    const { schema } = JSON.parse(payload) as { schema?: unknown };
    return typeof schema === "number" && schema !== DECLARATIONS_SCHEMA;
  } catch {
    return false;
  }
}

/** Writes the reverse index when it changed, and the declarations whenever they differ from what was restored. */
function saveIndex(spider: Spider, cache: IndexCache, options: RestoreOrBuildOptions, changed: boolean): void {
  const data = spider.getSerializedReverseIndex();
  const declarations = spider.getSerializedDeclarations() ?? undefined;
  if (data && (changed || declarations)) {
    cache.save({ reverseIndex: { data, options: options.reverseIndexOptions }, declarations });
  }
}

async function reindexChanged(
  spider: Spider,
  cache: IndexCache,
  options: RestoreOrBuildOptions,
): Promise<IndexRun | null> {
  // Files on disk the index never saw count as stale: an index persisted
  // mid-build would otherwise validate against its own few entries only.
  const validation = await spider.validateReverseIndex(STALE_THRESHOLD, cache.sourceFiles, undefined, cache.ignoredFiles);
  if (!validation?.isValid) {
    log.info("Cached index too stale, rebuilding from scratch");
    return null;
  }

  for (const deleted of validation.missingFiles) {
    spider.handleFileDeleted(deleted);
  }
  if (validation.staleFiles.length > 0) {
    options.onReindexStart?.(validation.staleFiles.length);
  }
  const reindexed = await spider.reindexStaleFiles(validation.staleFiles, undefined, validation.missingFiles);
  log.info(`Incremental index: ${reindexed} changed, ${validation.missingFiles.length} deleted`);

  const filesIndexed = spider.getCacheStats().reverseIndexStats?.indexedFiles ?? 0;
  return {
    filesIndexed,
    filesFound: cache.sourceFiles.length,
    filesAnalyzed: reindexed,
    fromCache: true,
    cancelled: false,
    deleted: validation.missingFiles.length,
  };
}

async function buildFromScratch(spider: Spider, options: RestoreOrBuildOptions): Promise<IndexRun> {
  // A restored index may still contain deleted files when churn forces a full rebuild.
  spider.clearCache();
  const result = await options.buildFullIndex();
  spider.markBindingsCurrent();
  return {
    // A full build counts every file it attempted, including ones that failed to
    // parse; the reverse index holds only the files actually indexed.
    filesIndexed: spider.getCacheStats().reverseIndexStats?.indexedFiles ?? result.indexedFiles,
    filesFound: result.indexedFiles,
    filesAnalyzed: result.indexedFiles,
    fromCache: false,
    cancelled: result.cancelled,
    deleted: 0,
  };
}
