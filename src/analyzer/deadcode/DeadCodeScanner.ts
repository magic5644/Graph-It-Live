import path from "node:path";
import type { Spider } from "../Spider";
import { DEAD_CODE_EXTENSIONS } from "../../shared/constants";
import { getRelativePath, normalizePath } from "../../shared/path";
import { validateWorkspacePath } from "../../shared/pathSecurity";
import { unresolvedImportsField, unresolvedImportsReaching, type UnresolvedImport, type UnresolvedImportsField } from "../utils/unresolvedImports";
import { withOutsideProject, countByConfidence, meetsConfidence, type DeadCodeConfidence, type DeadCodeReason, type ExcludedExport, type UnreferencedFile, type UnusedSymbol } from "./deadCodeConfidence";
import { isGeneratedReason } from "./declaredEntryPoints";

export interface DeadCodeScanOptions {
  scopePath?: string;
  maxFiles?: number;
  /** Lowest confidence listed (default `high`); the others are only counted in `byConfidence`. */
  minConfidence?: DeadCodeConfidence;
  /** Also return `excluded`: the unused exports left out, and why */
  verbose?: boolean;
  /** Called after each scanned file with the files done and the total. */
  onProgress?: (done: number, total: number) => void;
}

export interface DeadCodeScanEntry {
  filePath: string;
  relativePath: string;
  unusedCount: number;
  unusedSymbols: UnusedSymbol[];
}

export interface DeadCodeScanResult {
  rootDir: string;
  scopePath: string;
  scannedFiles: number;
  /** Files listed: with at least one unused export at minConfidence or above */
  filesWithDeadCode: number;
  /** Unused exports listed */
  totalUnusedSymbols: number;
  minConfidence: DeadCodeConfidence;
  /** Every unused export found, listed or not, per confidence */
  byConfidence: Record<DeadCodeConfidence, number>;
  /** How to list the items below minConfidence, and the Python warning when a listed file is Python */
  hint?: string;
  entries: DeadCodeScanEntry[];
  /** Files a graphql-codegen config generates whose unused exports are left out (reason `generated:<config>#generates[...]`) */
  generatedFiles: number;
  /** verbose only: unused exports left out, and why */
  excluded?: Array<Omit<ExcludedExport, "filePath"> & { relativePath: string }>;
  skippedFiles: number;
  /** True when maxFiles stopped the scan: unscanned files may hold dead code too. */
  truncated: boolean;
  /** Analysable files left out by maxFiles */
  filesBeyondLimit: number;
  /** Relative and alias imports resolving to no file: the files they would import look unused (absent when not tracked) */
  unresolvedImports: UnresolvedImportsField;
  analysisTimeMs: number;
}

/** The items at `minConfidence` or above, and every item counted per confidence. */
export function filterByConfidence(
  items: readonly UnusedSymbol[],
  minConfidence: DeadCodeConfidence,
): { listed: UnusedSymbol[]; byConfidence: Record<DeadCodeConfidence, number> } {
  return { listed: items.filter((item) => meetsConfidence(item.confidence, minConfidence)), byConfidence: countByConfidence(items) };
}

const PYTHON_UNUSED_HINT = "Python: a use through a module attribute (`package.module.name`) may be missed; check by hand before you remove a listed symbol.";

/** A pointer to the unlisted items, plus a warning when a listed file is Python (#1002); undefined when neither applies. */
export function confidenceHint(
  byConfidence: Record<DeadCodeConfidence, number>,
  minConfidence: DeadCodeConfidence,
  listedFiles: readonly string[] = [],
): string | undefined {
  const hidden = (["medium", "low"] as const).filter((level) => !meetsConfidence(level, minConfidence) && byConfidence[level] > 0);
  const counts = hidden.map((level) => `${byConfidence[level]} ${level}`).join(", ");
  const hints = [
    ...(hidden.length > 0 ? [`${counts}-confidence item(s) not listed: pass minConfidence ${hidden.at(-1)} to list them.`] : []),
    ...(listedFiles.some((file) => file.toLowerCase().endsWith(".py")) ? [PYTHON_UNUSED_HINT] : []),
  ];
  return hints.join(" ") || undefined;
}

/** Throws when the unused-export check does not read `filePath`'s language: never an empty success (story F2). */
export function assertUnusedExportsSupported(filePath: string, rootDir: string): void {
  const ext = path.extname(filePath).toLowerCase();
  if ((DEAD_CODE_EXTENSIONS as readonly string[]).includes(ext)) return;
  throw new Error(
    `Unsupported file type '${ext || path.basename(filePath)}' for the unused-export check: ${getRelativePath(filePath, rootDir)}. ` +
      `Supported extensions: ${DEAD_CODE_EXTENSIONS.join(", ")}. Run the check on a source file of one of these languages, or on a folder.`,
  );
}

export async function scanDeadCode(
  spider: Spider,
  rootDir: string,
  options: DeadCodeScanOptions,
  signal?: AbortSignal,
): Promise<DeadCodeScanResult> {
  const scopePath = validateWorkspacePath(options.scopePath ?? rootDir, rootDir);
  const minConfidence = options.minConfidence ?? "high";
  const startTime = Date.now();
  const rawResult = await spider.scanDeadCode(scopePath, { maxFiles: options.maxFiles, signal, onProgress: options.onProgress });
  // A C# file no .NET project owns is never high confidence (#898).
  const checked = rawResult.entries.map((entry) => {
    const outside = spider.isOutsideAnyProject(entry.filePath);
    return outside ? { ...entry, unusedSymbols: entry.unusedSymbols.map((symbol) => withOutsideProject(symbol, true)) } : entry;
  });
  const byConfidence = countByConfidence(checked.flatMap((entry) => entry.unusedSymbols));
  const entries = checked.flatMap((entry) => {
    const { listed } = filterByConfidence(entry.unusedSymbols, minConfidence);
    if (listed.length === 0) return [];
    return [{
      filePath: entry.filePath,
      relativePath: getRelativePath(entry.filePath, rootDir),
      unusedCount: listed.length,
      unusedSymbols: listed,
    }];
  });
  const hint = rawResult.scannedFiles === 0
    ? `No source file the unused-export check reads in ${getRelativePath(scopePath, rootDir) || "."}: it reads ${DEAD_CODE_EXTENSIONS.join(", ")} files.`
    : confidenceHint(byConfidence, minConfidence, entries.map((entry) => entry.filePath));

  return {
    rootDir,
    scopePath,
    scannedFiles: rawResult.scannedFiles,
    filesWithDeadCode: entries.length,
    totalUnusedSymbols: entries.reduce((sum, entry) => sum + entry.unusedCount, 0),
    minConfidence,
    byConfidence,
    ...(hint ? { hint } : {}),
    entries,
    generatedFiles: generatedFiles(rawResult.excluded),
    ...(options.verbose ? { excluded: excludedItems(rawResult.excluded, rootDir) } : {}),
    skippedFiles: rawResult.skippedFiles,
    truncated: rawResult.filesBeyondLimit > 0,
    filesBeyondLimit: rawResult.filesBeyondLimit,
    ...unresolvedImportsField(await spider.getUnresolvedImports(), rootDir),
    analysisTimeMs: Date.now() - startTime,
  };
}

/** The distinct files left out because a codegen config generates them. */
function generatedFiles(excluded: ReadonlyArray<{ filePath: string; reason: string }>): number {
  return new Set(excluded.filter((item) => isGeneratedReason(item.reason)).map((item) => item.filePath)).size;
}

/** Workspace-relative, sorted by file then line. */
function excludedItems(excluded: readonly ExcludedExport[], rootDir: string): NonNullable<DeadCodeScanResult["excluded"]> {
  return excluded
    .map(({ filePath, ...item }) => ({ relativePath: getRelativePath(filePath, rootDir), ...item }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath) || a.line - b.line);
}

export interface UnreferencedFilesScanResult {
  rootDir: string;
  scopePath: string;
  scannedFiles: number;
  /** Files listed: at minConfidence or above */
  totalUnreferencedFiles: number;
  /** Default `low`: every file found is listed */
  minConfidence: DeadCodeConfidence;
  /** Every file found, listed or not, per confidence: `low` nothing imports it, `medium` only tests do */
  byConfidence: Record<DeadCodeConfidence, number>;
  hint?: string;
  /** Sorted by path, the files dead by cascade (`via`) last */
  unreferencedFiles: Array<UnreferencedFile & { relativePath: string }>;
  /** Unreferenced files left out because a graphql-codegen config generates them */
  generatedFiles: number;
  /** verbose only: unreferenced files left out, and why (test file, manifest entry point, generated file, framework default export) */
  excluded?: Array<{ relativePath: string; reason: string }>;
  skippedFiles: number;
  /** True when maxFiles stopped the scan: unscanned files may be unreferenced too. */
  truncated: boolean;
  filesBeyondLimit: number;
  /** Relative and alias imports resolving to no file; the files they may import carry `unresolved-import-in-workspace` (absent when not tracked) */
  unresolvedImports: UnresolvedImportsField;
  analysisTimeMs: number;
}

const LOWER: Readonly<Record<DeadCodeConfidence, DeadCodeConfidence>> = { high: "medium", medium: "low", low: "low" };

/** A file a missing or excluded file may import (#774): one level less sure, with the reason of each kind. */
export function withUnresolvedImports<T extends UnreferencedFile>(file: T, imports: readonly UnresolvedImport[]): T {
  const reaching = unresolvedImportsReaching(file.filePath, imports);
  // An ambiguous use draws no edge to any candidate: none of them may look dead (#886).
  const candidate = imports.some((item) => item.ambiguous?.candidateFiles.includes(normalizePath(file.filePath)));
  if (reaching.length === 0 && !candidate) return file;
  const reasons: DeadCodeReason[] = [];
  if (candidate || reaching.some((item) => !item.excluded)) reasons.push("unresolved-import-in-workspace");
  if (reaching.some((item) => item.excluded)) reasons.push("excluded-importer-in-workspace");
  return { ...file, confidence: LOWER[file.confidence], reasons: [...file.reasons, ...reasons] };
}

/** The files of the scope no production file imports (#711): the export scan's `unreferencedFiles` option. */
export async function scanUnreferencedFiles(
  spider: Spider,
  rootDir: string,
  options: DeadCodeScanOptions,
  signal?: AbortSignal,
): Promise<UnreferencedFilesScanResult> {
  const scopePath = validateWorkspacePath(options.scopePath ?? rootDir, rootDir);
  const minConfidence = options.minConfidence ?? "low";
  const startTime = Date.now();
  const raw = await spider.scanUnreferencedFiles(scopePath, { maxFiles: options.maxFiles, signal, onProgress: options.onProgress });
  const unresolved = await spider.getUnresolvedImports();
  const files = raw.files.map((file) => withOutsideProject(withUnresolvedImports(file, unresolved ?? []), spider.isOutsideAnyProject(file.filePath)));
  const byConfidence = countByConfidence(files);
  const unreferencedFiles = files
    .filter((file) => meetsConfidence(file.confidence, minConfidence))
    .map((file) => ({ ...file, relativePath: getRelativePath(file.filePath, rootDir) }))
    // Files nothing imports first, then those dead by cascade (#726).
    .sort((a, b) => Number(a.via !== undefined) - Number(b.via !== undefined) || a.relativePath.localeCompare(b.relativePath));
  const hint = confidenceHint(byConfidence, minConfidence);
  return {
    rootDir,
    scopePath,
    scannedFiles: raw.scannedFiles,
    totalUnreferencedFiles: unreferencedFiles.length,
    minConfidence,
    byConfidence,
    ...(hint ? { hint } : {}),
    unreferencedFiles,
    generatedFiles: generatedFiles(raw.excluded),
    ...(options.verbose
      ? { excluded: raw.excluded.map(({ filePath, reason }) => ({ relativePath: getRelativePath(filePath, rootDir), reason })).sort((a, b) => a.relativePath.localeCompare(b.relativePath)) }
      : {}),
    skippedFiles: raw.skippedFiles,
    truncated: raw.filesBeyondLimit > 0,
    filesBeyondLimit: raw.filesBeyondLimit,
    ...unresolvedImportsField(unresolved, rootDir),
    analysisTimeMs: Date.now() - startTime,
  };
}
