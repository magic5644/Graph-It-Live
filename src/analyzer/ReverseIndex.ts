import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ReverseIndexEntry,
  FileHash,
  SerializedReverseIndex,
  Dependency,
  normalizePath,
} from './types';
import { mapWithConcurrency } from '../shared/concurrency';
import { getLogger } from '../shared/logger';
import { byLineThenPath } from './utils/resolveFileImports';
import type { OutOfRootImports } from './utils/workspaceBoundary';

/** How many `fs.stat` calls validateIndex() keeps in flight */
const STAT_CONCURRENCY = 32;

/** How many skipped specifiers getOutOfRootImports() reports */
const OUT_OF_ROOT_EXAMPLES = 5;

/** Separators splitting a module specifier into the names it may refer to (paths, dotted modules, Rust paths) */
const SPECIFIER_SEGMENT = /[/\\.:]+/;

/** Logger instance for ReverseIndex */
const log = getLogger('ReverseIndex');

/**
 * Current version of the serialized index format
 * Increment when making breaking changes to the format
 * v5: Vue/Svelte import lines are those of the SFC, not of its concatenated script blocks (#644).
 * v6: Python `from pkg import sub` and `import a.b as c` depend on the submodule file; `src/` layouts resolve (#695).
 * v7: entries carry `typeOnly` for type-only imports (#740).
 * v8: a target imported statically and through import() is static; `import type` plus import() is dynamic (#741).
 * v9: Python imports under `if TYPE_CHECKING:` carry `typeOnly` (#745).
 * v10: C# file edges come from the types a file declares and uses, not from folders (#886).
 * v11: C# names bind among the projects of the file first (owners and ProjectReference closure), then the workspace (#898).
 */
const INDEX_VERSION = 11;

/**
 * ReverseIndex - Maintains a mapping from target files to their referencing files
 * 
 * This enables O(1) reverse dependency lookups instead of O(n) full workspace scans.
 * 
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 * Only Node.js built-in modules (fs, path) are permitted.
 */
export class ReverseIndex {
  /**
   * Maps target file path -> Map of source file path -> ReverseIndexEntry
   * Using nested Map for efficient updates when a source file changes
   */
  private readonly reverseMap: Map<string, Map<string, ReverseIndexEntry>> = new Map();

  /**
   * Maps source file path -> target file paths it imports, so removing a source
   * touches only its own targets instead of scanning the whole reverseMap
   */
  private readonly forwardMap: Map<string, Set<string>> = new Map();

  /**
   * Maps file path -> FileHash for staleness detection
   */
  private readonly fileHashes: Map<string, FileHash> = new Map();

  /**
   * Maps source file path -> module specifiers resolving outside the workspace
   * root, so a narrow root is reported instead of looking complete
   */
  private readonly outOfRootImports: Map<string, string[]> = new Map();

  /**
   * Maps source file path -> module specifiers that resolved to nothing (missing files, packages),
   * so creating their target can re-analyse the source (its own mtime never moves)
   */
  private readonly unresolvedImports: Map<string, string[]> = new Map();

  /**
   * Root directory of the workspace (used for validation on deserialize)
   */
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = normalizePath(rootDir);
  }

  /**
   * Add dependencies from a source file to the reverse index
   * @param sourcePath The file that contains the imports
   * @param dependencies The resolved dependencies from that file
   * @param fileHash Optional hash for staleness tracking
   * @param outOfRootImports Specifiers dropped by the workspace-root boundary;
   *   undefined keeps the ones already recorded (a cached re-add)
   * @param unresolvedImports In-root specifiers that resolved to nothing;
   *   undefined keeps the ones already recorded (a cached re-add)
   */
  addDependencies(
    sourcePath: string,
    dependencies: Dependency[],
    fileHash?: FileHash,
    outOfRootImports?: string[],
    unresolvedImports?: string[]
  ): void {
    // Normalize paths for cross-platform consistency
    const normalizedSourcePath = normalizePath(sourcePath);
    const skipped = outOfRootImports ?? this.outOfRootImports.get(normalizedSourcePath);
    const unresolved = unresolvedImports ?? this.unresolvedImports.get(normalizedSourcePath);
    
    // First, remove all existing entries from this source file
    // This handles the case where imports were removed
    this.removeDependenciesFromSource(normalizedSourcePath);
    if (skipped && skipped.length > 0) {
      this.outOfRootImports.set(normalizedSourcePath, skipped);
    }
    if (unresolved && unresolved.length > 0) {
      this.unresolvedImports.set(normalizedSourcePath, unresolved);
    }

    // Add new entries
    for (const dep of dependencies) {
      const normalizedTargetPath = normalizePath(dep.path);
      this.addForwardEntry(normalizedSourcePath, normalizedTargetPath);
      
      const entry: ReverseIndexEntry = {
        sourcePath: normalizedSourcePath,
        type: dep.type,
        line: dep.line,
        module: dep.module,
        ...(dep.typeOnly ? { typeOnly: true } : {}),
      };

      let targetMap = this.reverseMap.get(normalizedTargetPath);
      if (!targetMap) {
        targetMap = new Map();
        this.reverseMap.set(normalizedTargetPath, targetMap);
      }
      targetMap.set(normalizedSourcePath, entry);
    }

    // Update file hash if provided
    if (fileHash) {
      this.fileHashes.set(normalizedSourcePath, fileHash);
    }
  }

  /**
   * Remove all dependencies originating from a source file
   * Call this when a file is deleted or before re-analyzing
   * 
   * NOTE: Empty maps are NOT cleaned up here to avoid race conditions during re-analysis.
   * They are removed lazily in getReferencingFiles() instead.
   */
  removeDependenciesFromSource(sourcePath: string): void {
    const normalizedSourcePath = normalizePath(sourcePath);
    
    for (const targetPath of this.forwardMap.get(normalizedSourcePath) ?? []) {
      this.reverseMap.get(targetPath)?.delete(normalizedSourcePath);
      // NOTE: Do NOT delete empty maps here - they will be cleaned up lazily
      // This prevents losing references when addDependencies() is called immediately after
    }
    this.forwardMap.delete(normalizedSourcePath);
    this.fileHashes.delete(normalizedSourcePath);
    this.outOfRootImports.delete(normalizedSourcePath);
    this.unresolvedImports.delete(normalizedSourcePath);
  }

  /**
   * Get all files that reference the given target file
   * This is the O(1) lookup that replaces the expensive directory scan
   * @param targetPath The file to find references for
   * @returns Array of dependencies pointing to the target
   */
  getReferencingFiles(targetPath: string): Dependency[] {
    const normalizedTargetPath = normalizePath(targetPath);
    const sourceMap = this.reverseMap.get(normalizedTargetPath);
    
    // Lazy cleanup: remove empty maps when accessed
    if (sourceMap?.size === 0) {
      this.reverseMap.delete(normalizedTargetPath);
      return [];
    }
    
    if (!sourceMap) {
      return [];
    }

    return Array.from(sourceMap.values()).map((entry) => ({
      path: entry.sourcePath,
      type: entry.type,
      line: entry.line,
      module: entry.module,
      ...(entry.typeOnly ? { typeOnly: true } : {}),
    }));
  }

  /**
   * Get the number of callers referencing the target file
   */
  getCallerCount(targetPath: string): number {
    const normalizedTargetPath = normalizePath(targetPath);
    const sourceMap = this.reverseMap.get(normalizedTargetPath);
    return sourceMap?.size ?? 0;
  }

  /**
   * Check if a file's hash indicates it has changed since last indexing
   * @param filePath The file to check
   * @param currentHash The current file hash
   * @returns true if the file is stale (changed), false if unchanged
   */
  isFileStale(filePath: string, currentHash: FileHash): boolean {
    const normalizedPath = normalizePath(filePath);
    const storedHash = this.fileHashes.get(normalizedPath);
    if (!storedHash) {
      return true; // Not indexed yet = stale
    }
    return storedHash.mtime !== currentHash.mtime || storedHash.size !== currentHash.size;
  }

  /**
   * The dependencies recorded for a source file while it is unchanged on disk (same
   * mtime and size), so a caller can skip parsing it again.
   * @returns undefined when the file was never indexed, is gone, or changed since
   */
  // ponytail: mtime and size only, like validateIndex; an edit keeping both is missed. Hash contents if that bites.
  async getFreshDependencies(sourcePath: string): Promise<Dependency[] | undefined> {
    const normalizedSourcePath = normalizePath(sourcePath);
    if (!this.fileHashes.has(normalizedSourcePath)) return undefined;
    const currentHash = await ReverseIndex.getFileHashFromDisk(sourcePath);
    // Checked after the await: the file may have been re-indexed or removed meanwhile.
    if (!currentHash || this.isFileStale(normalizedSourcePath, currentHash)) return undefined;

    const dependencies: Dependency[] = [];
    for (const targetPath of this.forwardMap.get(normalizedSourcePath) ?? []) {
      const entry = this.reverseMap.get(targetPath)?.get(normalizedSourcePath);
      if (entry) dependencies.push({ path: targetPath, type: entry.type, line: entry.line, module: entry.module, ...(entry.typeOnly ? { typeOnly: true } : {}) });
    }
    // A restored index lists targets in serialized order; analyze() lists them by line, then path.
    dependencies.sort(byLineThenPath);
    return dependencies;
  }

  /**
   * Get the stored hash for a file
   */
  getFileHash(filePath: string): FileHash | undefined {
    return this.fileHashes.get(normalizePath(filePath));
  }

  /**
   * Update the hash for a file without changing its dependencies
   */
  updateFileHash(filePath: string, fileHash: FileHash): void {
    this.fileHashes.set(normalizePath(filePath), fileHash);
  }

  /**
   * Whether the index was built: it has an import edge or an analyzed file. A workspace whose files import
   * nothing of each other (a few Python scripts) has no edge, yet its index is complete, not missing.
   */
  hasEntries(): boolean {
    return this.reverseMap.size > 0 || this.fileHashes.size > 0;
  }

  /**
   * Check if a specific file has been indexed
   */
  hasFile(filePath: string): boolean {
    return this.fileHashes.has(normalizePath(filePath));
  }

  /** Indexed source files (normalized) */
  getIndexedFiles(): string[] {
    return [...this.fileHashes.keys()];
  }

  /**
   * Get the number of indexed source files
   */
  get indexedFileCount(): number {
    return this.fileHashes.size;
  }

  /**
   * Get the number of target files with references
   */
  get targetFileCount(): number {
    return this.reverseMap.size;
  }

  /**
   * Clear all index data
   */
  clear(): void {
    this.reverseMap.clear();
    this.forwardMap.clear();
    this.fileHashes.clear();
    this.outOfRootImports.clear();
    this.unresolvedImports.clear();
  }

  /**
   * Count the number of target entries in the reverse map that have no
   * remaining source references (empty Maps). Useful for monitoring memory
   * pressure and verifying that lazy eviction is working.
   */
  getEmptyMapCount(): number {
    let count = 0;
    for (const sourceMap of this.reverseMap.values()) {
      if (sourceMap.size === 0) count++;
    }
    return count;
  }

  /**
   * Get a file's hash from the filesystem
   * Uses mtime + size for fast staleness detection without reading content
   */
  static async getFileHashFromDisk(filePath: string): Promise<FileHash | null> {
    try {
      const stats = await fs.stat(filePath);
      return {
        mtime: stats.mtimeMs,
        size: stats.size,
      };
    } catch {
      return null; // File doesn't exist or can't be read
    }
  }

  /**
   * Serialize the index for persistence
   * @returns JSON-serializable object
   */
  serialize(): SerializedReverseIndex {
    const reverseMapObj: Record<string, ReverseIndexEntry[]> = {};
    for (const [targetPath, sourceMap] of this.reverseMap) {
      if (sourceMap.size === 0) continue;
      reverseMapObj[targetPath] = Array.from(sourceMap.values());
    }

    const fileHashesObj: Record<string, FileHash> = {};
    for (const [filePath, hash] of this.fileHashes) {
      fileHashesObj[filePath] = hash;
    }

    return {
      version: INDEX_VERSION,
      timestamp: Date.now(),
      rootDir: this.rootDir,
      reverseMap: reverseMapObj,
      fileHashes: fileHashesObj,
      outOfRootImports: Object.fromEntries(this.outOfRootImports),
      unresolvedImports: Object.fromEntries(this.unresolvedImports),
    };
  }

  /**
   * Deserialize and validate a persisted index
   * @param data The serialized index data
   * @param rootDir The current workspace root (must match)
   * @returns A new ReverseIndex instance, or null if validation fails
   */
  static deserialize(
    data: SerializedReverseIndex,
    rootDir: string
  ): ReverseIndex | null {
    const normalizedRootDir = normalizePath(rootDir);
    const normalizedDataRootDir = normalizePath(data.rootDir);
    
    // Validate version
    if (data.version !== INDEX_VERSION) {
      log.warn('Version mismatch:', data.version, '!==', INDEX_VERSION);
      return null;
    }

    // Validate rootDir matches (using normalized paths)
    if (normalizedDataRootDir !== normalizedRootDir) {
      log.warn('Root dir mismatch:', data.rootDir, '!==', rootDir);
      return null;
    }

    const index = new ReverseIndex(rootDir);

    // Restore file hashes (paths are already normalized in serialized data)
    for (const [filePath, hash] of Object.entries(data.fileHashes)) {
      index.fileHashes.set(normalizePath(filePath), hash);
    }

    restoreSpecifiers(data.outOfRootImports, index.outOfRootImports);
    restoreSpecifiers(data.unresolvedImports, index.unresolvedImports);

    // Restore reverse map (paths are already normalized in serialized data)
    for (const [targetPath, entries] of Object.entries(data.reverseMap)) {
      const normalizedTargetPath = normalizePath(targetPath);
      const sourceMap = new Map<string, ReverseIndexEntry>();
      for (const entry of entries) {
        const normalizedSourcePath = normalizePath(entry.sourcePath);
        sourceMap.set(normalizedSourcePath, {
          ...entry,
          sourcePath: normalizedSourcePath,
        });
        index.addForwardEntry(normalizedSourcePath, normalizedTargetPath);
      }
      index.reverseMap.set(normalizedTargetPath, sourceMap);
    }

    return index;
  }

  /**
   * Validate the index by checking if files are stale
   * @param staleThreshold Percentage of stale files (0-1) above which to reject
   * @param filesOnDisk Current source files on disk. Without it, only already-indexed
   *   files are checked, so a file created since the index was built stays invisible.
   *   The extension papers over that with a file watcher; the CLI has no watcher
   *   because its process dies between commands, so it must pass this list.
   * @returns Object with validation results
   */
  async validateIndex(
    staleThreshold: number = 0.2,
    filesOnDisk?: readonly string[],
    filesToCheck?: readonly string[],
  ): Promise<{
    isValid: boolean;
    staleFiles: string[];
    stalePercentage: number;
    missingFiles: string[];
  }> {
    const staleFiles: string[] = [];
    const missingFiles: string[] = [];

    const candidates = filesToCheck
      ? [...new Set(filesToCheck.map(normalizePath))]
      : [...this.fileHashes.keys()];
    const hashes = await mapWithConcurrency(candidates, STAT_CONCURRENCY, filePath => ReverseIndex.getFileHashFromDisk(filePath));
    for (const [index, filePath] of candidates.entries()) {
      const currentHash = hashes[index];

      if (!currentHash) {
        // Absent from disk and from the index is the correct state for a deleted file.
        if (this.fileHashes.has(filePath)) missingFiles.push(filePath);
        continue;
      }

      if (!this.fileHashes.has(filePath) || this.isFileStale(filePath, currentHash)) {
        staleFiles.push(filePath);
      }
    }

    const newFiles = filesOnDisk ? this.addUnindexedFiles(filesOnDisk, staleFiles) : 0;
    this.addImportersOfDeleted(missingFiles, staleFiles);

    // Denominator covers every distinct file considered: indexed ∪ on-disk.
    const totalFiles = (filesToCheck ? candidates.length : this.fileHashes.size) + newFiles;
    const staleCount = staleFiles.length + missingFiles.length;
    const stalePercentage = totalFiles > 0 ? staleCount / totalFiles : 0;

    return {
      isValid: stalePercentage <= staleThreshold,
      staleFiles,
      stalePercentage,
      missingFiles,
    };
  }

  /** Records that sourcePath imports targetPath (both already normalized). */
  private addForwardEntry(sourcePath: string, targetPath: string): void {
    let targets = this.forwardMap.get(sourcePath);
    if (!targets) {
      targets = new Set();
      this.forwardMap.set(sourcePath, targets);
    }
    targets.add(targetPath);
  }

  /** Appends the importers of deleted files to staleFiles: re-analysed, their import is recorded as unresolved (#774). */
  private addImportersOfDeleted(missingFiles: readonly string[], staleFiles: string[]): void {
    const skip = new Set([...missingFiles, ...staleFiles]);
    for (const missing of missingFiles) {
      for (const importer of this.reverseMap.get(missing)?.keys() ?? []) {
        if (!skip.has(importer)) {
          skip.add(importer);
          staleFiles.push(importer);
        }
      }
    }
  }

  /**
   * Appends on-disk files absent from the index to staleFiles, with the indexed files whose unresolved import may
   * name them: their own mtime never moves, so a generated file emitted between runs would stay unresolved (#774).
   * Returns how many on-disk files were added.
   */
  private addUnindexedFiles(filesOnDisk: readonly string[], staleFiles: string[]): number {
    const stale = new Set(staleFiles);
    const append = (filePath: string) => {
      if (!stale.has(filePath)) {
        stale.add(filePath);
        staleFiles.push(filePath);
      }
    };
    let added = 0;
    for (const filePath of filesOnDisk) {
      const normalized = normalizePath(filePath);
      if (!this.fileHashes.has(normalized) && !stale.has(normalized)) {
        append(normalized);
        added++;
        for (const importer of this.getUnresolvedImportersOf(normalized)) append(importer);
      }
    }
    return added;
  }

  /**
   * Get statistics about the index
   */
  getStats(): {
    indexedFiles: number;
    targetFiles: number;
    totalReferences: number;
  } {
    let totalReferences = 0;
    for (const sourceMap of this.reverseMap.values()) {
      totalReferences += sourceMap.size;
    }

    return {
      indexedFiles: this.fileHashes.size,
      targetFiles: this.reverseMap.size,
      totalReferences,
    };
  }

  /** Imports dropped by the workspace-root boundary across all indexed files. */
  getOutOfRootImports(): OutOfRootImports {
    let count = 0;
    const specifiers = new Set<string>();
    for (const skipped of this.outOfRootImports.values()) {
      count += skipped.length;
      for (const specifier of skipped) specifiers.add(specifier);
    }
    return { count, examples: [...specifiers].sort((a, b) => a.localeCompare(b)).slice(0, OUT_OF_ROOT_EXAMPLES) };
  }

  /** Imports whose resolved target was never indexed (excluded from the analysis, or not analysable), with their source. */
  getUnindexedTargets(): Array<{ sourcePath: string; specifier: string; targetPath: string }> {
    const found: Array<{ sourcePath: string; specifier: string; targetPath: string }> = [];
    for (const [targetPath, sources] of this.reverseMap) {
      if (this.fileHashes.has(targetPath)) continue;
      for (const [sourcePath, entry] of sources) found.push({ sourcePath, specifier: entry.module, targetPath });
    }
    return found;
  }

  /** Every recorded import that resolved to nothing (packages included), with its source file. */
  getUnresolvedImports(): Array<{ sourcePath: string; specifier: string }> {
    return [...this.unresolvedImports].flatMap(([sourcePath, specifiers]) => specifiers.map((specifier) => ({ sourcePath, specifier })));
  }

  /**
   * Source files with an unresolved import that may name the given file, to re-analyse once it exists.
   * Names are the file stem and its folder (`dir/index.ts`, Go packages), ignoring case for
   * case-insensitive file systems.
   * shortcut: matches specifier segments against those names, so false positives cost one re-analysis;
   * a resolver-exact reverse lookup would need every analyzer to expose its candidate paths.
   */
  getUnresolvedImportersOf(filePath: string): string[] {
    const normalizedFilePath = normalizePath(filePath);
    const names = new Set(
      [path.basename(normalizedFilePath).split('.')[0], path.basename(path.dirname(normalizedFilePath))]
        .filter((name) => name !== '')
        .map((name) => name.toLowerCase()),
    );

    const importers: string[] = [];
    for (const [sourcePath, specifiers] of this.unresolvedImports) {
      if (sourcePath === normalizedFilePath) continue;
      if (specifiers.some((specifier) => specifier.split(SPECIFIER_SEGMENT).some((segment) => names.has(segment.toLowerCase())))) {
        importers.push(sourcePath);
      }
    }
    return importers;
  }
}

/** Restores a serialized source path -> specifiers map, dropping malformed entries. */
function restoreSpecifiers(data: Record<string, string[]> | undefined, target: Map<string, string[]>): void {
  for (const [sourcePath, specifiers] of Object.entries(data ?? {})) {
    if (Array.isArray(specifiers)) {
      target.set(normalizePath(sourcePath), specifiers.filter((s) => typeof s === 'string'));
    }
  }
}
