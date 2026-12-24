/**
 * ReviewCache — review-pr results kept in `.graph-it/cache/review/`, so a run with nothing changed
 * answers without reviewing again (#840). The CLI, the MCP server and the VS Code LM tool share it.
 *
 * The key digests every input the review reads: the commits of both refs and of HEAD, the working
 * tree (`git diff HEAD` and the untracked files), the architecture config and baseline,
 * `.graphitignore`, the options and the analyzer version. Not in the key: files git ignores that the
 * index still reads (one excluded by a nested .gitignore or re-included by a `!` line of
 * .graphitignore, a tsconfig inherited from node_modules); `--reindex` or `--no-cache` bypasses them.
 *
 * An entry is the SHA-256 of its payload, a newline, then the payload: a truncated or edited entry
 * fails the check and is reviewed again, never trusted.
 *
 * NO vscode import — pure Node.js analyzer layer.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { mapWithConcurrency } from "../../shared/concurrency";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import { ARCHITECTURE_BASELINE_FILE, ARCHITECTURE_CONFIG_FILE } from "../architecture/architectureRules";
import type { ReviewGateOptions, ReviewGateResult, ReviewRiskLevel } from "../ReviewGateAnalyzer";
import { PYTHON_PARSE_TIME_LIMIT } from "../languages/pythonSignatureParser";
import { CSHARP_DEADLINE_LIMITATION, CSHARP_INIT_LIMITATION, CSHARP_PARSE_TIME_REFUSAL } from "../utils/csharpReview";
import { PYTHON_INIT_LIMITATION } from "../utils/pythonReview";
import { createExclusionMatcher, isSupportedSourceFile } from "../SourceFileFilters";
import type { Spider } from "../Spider";
import { analyzerBuild, IndexCache, LOCK_STALE_MS, REVIEW_CACHE_DIR, writeFileAtomic } from "./IndexCache";
import { MAX_REVIEW_ENTRY_BYTES, readCacheFile, refusalMessage, refusalOf } from "./cacheRead";
import { ANALYZER_VERSION, ensureGitignore } from "./SymbolAnalysisCache";

const log = getLogger("ReviewCache");
const execFileAsync = promisify(execFile);

/** Reviews kept; the least recently used goes first. With the entry cap, the cache stays under 128 MiB. */
export const REVIEW_CACHE_MAX_ENTRIES = 16;
/** A larger review is returned but not kept. */
export const REVIEW_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
/** Format of an entry and of its key. Bump when either changes. */
const REVIEW_CACHE_SCHEMA = 1;
const ENTRY_EXTENSION = ".review";
const DIGEST_LENGTH = 64;
/** Inputs read from the workspace whether git tracks them or not. */
const KEY_FILES = [ARCHITECTURE_CONFIG_FILE, ARCHITECTURE_BASELINE_FILE, ".graphitignore"];
const UNTRACKED_LIST_MAX_BYTES = 64 * 1024 * 1024;
const GIT_OUTPUT_MAX_BYTES = 256 * 1024 * 1024;

export interface CachedReview {
  result: ReviewGateResult;
  /** Head unit edges the delta SVG draws as context. */
  headUnitEdges?: ReadonlyMap<string, number>;
}

/** The index the review reads: a review computed while it lags the working tree is not kept. */
export type ReviewIndex = Pick<Spider, "validateReverseIndex">;

/** Index settings that change what the review reads from the index. */
export interface ReviewIndexSettings {
  excludeNodeModules: boolean;
}

interface StoredEntry {
  key: string;
  result: ReviewGateResult;
  headUnitEdges?: Array<[string, number]>;
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * SHA-256 of a git command's stdout.
 * shortcut: a working-tree diff over GIT_OUTPUT_MAX_BYTES fails the key, so that review is not cached; stream it if that cap is ever hit.
 */
async function gitDigest(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "buffer", maxBuffer: GIT_OUTPUT_MAX_BYTES });
  return sha256(stdout);
}

/**
 * Promise.all that settles every promise before it rejects: a git process left running after the key failed would
 * keep the workspace folder in use (Windows refuses to delete a process's working directory).
 */
async function settleAll<T extends readonly unknown[]>(promises: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
  const settled = await Promise.allSettled(promises);
  const failure = settled.find((outcome) => outcome.status === "rejected");
  if (failure) throw failure.reason;
  return settled.map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/** SHA-256 of a file, streamed: a large untracked file is never held in memory. */
function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * A review that says the C# or Python grammar could not be loaded, or that a time limit cut the comparison, describes this run (a missing
 * asset, a slow machine), not its inputs: kept, the next run would be served the shortfall from the cache.
 */
function describesThisRun(result: ReviewGateResult): boolean {
  return result.limitations.some((limitation) => limitation.startsWith(CSHARP_INIT_LIMITATION) || limitation.startsWith(CSHARP_DEADLINE_LIMITATION) ||
    limitation.includes(CSHARP_PARSE_TIME_REFUSAL) || limitation.startsWith(PYTHON_INIT_LIMITATION) || limitation.includes(PYTHON_PARSE_TIME_LIMIT));
}

const RISK_LEVELS: ReadonlySet<unknown> = new Set<ReviewRiskLevel>(["low", "medium", "high", "critical"]);
const isEdgeCount = (value: unknown): boolean => Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "number";

const isTextList = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");
const isObjectList = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "object" && item !== null);

function isReviewResult(value: unknown): value is ReviewGateResult {
  const result = value as Partial<ReviewGateResult> | null;
  return typeof result === "object" && result !== null &&
    typeof result.baseRef === "string" && typeof result.headRef === "string" &&
    isTextList(result.changedFiles) && isObjectList(result.symbols) && isObjectList(result.cycles) &&
    isTextList(result.limitations) && typeof result.score === "number" &&
    RISK_LEVELS.has(result.risk) && typeof result.isPartial === "boolean";
}

/** The review an entry holds; null when its digest, key or shape does not match. */
function parseEntry(text: string, key: string): CachedReview | null {
  const payload = text.slice(DIGEST_LENGTH + 1);
  if (text[DIGEST_LENGTH] !== "\n" || text.slice(0, DIGEST_LENGTH) !== sha256(payload)) return null;
  let entry: Partial<StoredEntry>;
  try {
    entry = JSON.parse(payload) as Partial<StoredEntry>;
  } catch {
    return null;
  }
  if (entry.key !== key || !isReviewResult(entry.result)) return null;
  if (entry.headUnitEdges !== undefined && !(Array.isArray(entry.headUnitEdges) && entry.headUnitEdges.every(isEdgeCount))) return null;
  return { result: entry.result, ...(entry.headUnitEdges ? { headUnitEdges: new Map(entry.headUnitEdges) } : {}) };
}

export class ReviewCache {
  readonly dir: string;
  private readonly workspaceRoot: string;

  constructor(workspaceRoot: string, private readonly settings: ReviewIndexSettings) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.dir = ReviewCache.dirFor(this.workspaceRoot);
  }

  static dirFor(workspaceRoot: string): string {
    return path.join(IndexCache.dirFor(path.resolve(workspaceRoot)), REVIEW_CACHE_DIR);
  }

  /** Drop every cached review of the workspace. */
  static clear(workspaceRoot: string): void {
    fs.rmSync(ReviewCache.dirFor(workspaceRoot), { recursive: true, force: true });
  }

  /**
   * The cached review for these options, else `compute()`'s. It is kept only when no input changed while it ran (a
   * file saved meanwhile may have been read before or after the edit) and, with `index`, when that index has caught
   * up with the working tree: a server's file watcher reports an edit after the save, so the review may have read
   * the old graph.
   */
  async getOrCompute(options: ReviewGateOptions, compute: () => Promise<CachedReview>, index?: ReviewIndex): Promise<CachedReview & { fromCache: boolean }> {
    const inputs = await this.inputs(options);
    const hit = inputs === null ? null : this.read(inputs.key);
    if (hit) return { ...hit, fromCache: true };
    const review = await compute();
    if (inputs !== null && !describesThisRun(review.result) && inputs.key === (await this.key(options)) && (await this.indexCaughtUp(index, [...review.result.changedFiles, ...inputs.untracked]))) {
      this.write(inputs.key, review);
    }
    return { ...review, fromCache: false };
  }

  /** Digest of every input of the review; null (no cache) when git cannot answer: the review then says why. */
  async key(options: ReviewGateOptions): Promise<string | null> {
    return (await this.inputs(options))?.key ?? null;
  }

  private async inputs(options: ReviewGateOptions): Promise<{ key: string; untracked: string[] } | null> {
    const headRef = options.headRef ?? "HEAD";
    // Same refusal as the review: a ref starting with "-" would be read as a git option.
    if ([options.baseRef, headRef].some((ref) => ref.length === 0 || ref.startsWith("-"))) return null;
    try {
      const [commits, workingTree, untracked, files] = await settleAll([
        gitDigest(this.workspaceRoot, ["rev-parse", `${options.baseRef}^{commit}`, `${headRef}^{commit}`, "HEAD^{commit}"]),
        gitDigest(this.workspaceRoot, ["diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--"]),
        this.untrackedFiles(),
        Promise.all(KEY_FILES.map((file) => this.fileDigest(file, true))),
      ] as const);
      const key = sha256(JSON.stringify({
        schema: REVIEW_CACHE_SCHEMA,
        version: ANALYZER_VERSION,
        build: analyzerBuild(),
        excludeNodeModules: this.settings.excludeNodeModules,
        baseRef: options.baseRef,
        headRef,
        maxFiles: options.maxFiles ?? null,
        maxDepth: options.maxDepth ?? null,
        fileCycles: options.fileCycles !== false,
        commits,
        workingTree,
        untracked: untracked.digest,
        files,
      }));
      return { key, untracked: untracked.files };
    } catch (error) {
      log.debug(`Review cache skipped: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async untrackedFiles(): Promise<{ files: string[]; digest: string }> {
    // .graph-it/ holds this cache: it is not a review input, even before its own .gitignore exists.
    const { stdout } = await execFileAsync("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ":(exclude).graph-it"], {
      cwd: this.workspaceRoot,
      maxBuffer: UNTRACKED_LIST_MAX_BYTES,
    });
    const files = stdout.split("\0").filter(Boolean).sort((left, right) => left.localeCompare(right));
    const digests = await mapWithConcurrency(files, 8, (file) => this.fileDigest(file, false));
    return { files, digest: sha256(JSON.stringify(files.map((file, index) => [file, digests[index]]))) };
  }

  /**
   * Content digest of a workspace file. An untracked link counts by its target, never followed; a key file
   * (`keyFile`, null when missing) is read through its link, as the review reads it.
   */
  private async fileDigest(relativePath: string, keyFile: boolean): Promise<string | null> {
    const file = path.join(this.workspaceRoot, relativePath);
    let stat: fs.Stats;
    try {
      stat = await (keyFile ? fsp.stat(file) : fsp.lstat(file));
    } catch (error) {
      if (keyFile && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (stat.isSymbolicLink()) return `link:${await fsp.readlink(file)}`;
    // A FIFO or device would block or never end, and a nested repository is a folder: their type is enough.
    if (!stat.isFile()) return `type:${stat.mode}`;
    return fileSha256(file);
  }

  /** Whether `index` matches the disk for the files it holds and for each changed or untracked source file it should hold. */
  private async indexCaughtUp(index: ReviewIndex | undefined, files: readonly string[]): Promise<boolean> {
    if (!index) return true;
    const excluded = createExclusionMatcher(this.workspaceRoot);
    const sources = files
      .map((file) => path.join(this.workspaceRoot, file))
      .filter((file) => isSupportedSourceFile(file) && !excluded(file) && fs.existsSync(file))
      .map((file) => normalizePath(file));
    // A failed check keeps the review out of the cache; it never fails the review.
    const validation = await index.validateReverseIndex(1, sources).catch(() => null);
    const current = validation !== null && validation.staleFiles.length === 0 && validation.missingFiles.length === 0;
    if (!current) log.info("Review not cached: the index has not caught up with the working tree yet");
    return current;
  }

  private entryPath(key: string): string {
    return path.join(this.dir, `${key}${ENTRY_EXTENSION}`);
  }

  private read(key: string): CachedReview | null {
    const file = this.entryPath(key);
    let text: string;
    try {
      text = readCacheFile(file, MAX_REVIEW_ENTRY_BYTES).toString("utf-8");
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal) log.warn(refusalMessage(`review/${path.basename(file)}`, refusal));
      return null;
    }
    const review = parseEntry(text, key);
    if (!review) {
      log.info(`Review cache entry ${path.basename(file)} is corrupt: reviewing again`);
      fs.rmSync(file, { force: true });
      return null;
    }
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch {
      // Removed by another process meanwhile: the review read is still whole.
    }
    return review;
  }

  private write(key: string, review: CachedReview): void {
    const entry: StoredEntry = { key, result: review.result, ...(review.headUnitEdges ? { headUnitEdges: [...review.headUnitEdges] } : {}) };
    const payload = JSON.stringify(entry);
    if (Buffer.byteLength(payload) > REVIEW_CACHE_MAX_ENTRY_BYTES) {
      log.info(`Review not cached: over ${REVIEW_CACHE_MAX_ENTRY_BYTES} bytes`);
      return;
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      ensureGitignore(path.dirname(this.dir));
      writeFileAtomic(this.entryPath(key), `${sha256(payload)}\n${payload}`);
      this.prune();
    } catch (error) {
      log.warn(`Review cache not written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Keep the REVIEW_CACHE_MAX_ENTRIES most recently used entries; drop temp files a crashed writer left. */
  private prune(): void {
    const names = fs.readdirSync(this.dir);
    for (const name of names.filter((entry) => entry.endsWith(".tmp"))) {
      const file = path.join(this.dir, name);
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) fs.rmSync(file, { force: true });
      } catch {
        // Renamed by its writer meanwhile.
      }
    }
    const entries = names
      .filter((name) => name.endsWith(ENTRY_EXTENSION))
      .flatMap((name) => {
        try {
          return [{ name, usedAt: fs.statSync(path.join(this.dir, name)).mtimeMs }];
        } catch {
          return []; // Pruned by another process.
        }
      })
      .sort((left, right) => right.usedAt - left.usedAt);
    for (const { name } of entries.slice(REVIEW_CACHE_MAX_ENTRIES)) {
      fs.rmSync(path.join(this.dir, name), { force: true });
    }
  }
}
