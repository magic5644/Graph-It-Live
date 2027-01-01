import { existsSync, lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ReverseIndexEntry,
  FileHash,
  SerializedReverseIndex,
  Dependency,
  type DependencyType,
  type WorkspaceListing,
  isProjectLink,
  normalizePath,
  normalizePathForComparison,
} from './types';
import { mapWithConcurrency } from '../shared/concurrency';
import { getLogger } from '../shared/logger';
import { isPathWithinRoot, isPathWithinRootCanonical } from '../shared/pathSecurity';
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
 * v12: .NET project-family files carry project links in `projectReverseMap`; cached `.csproj` entries had none (#958).
 * v13: `ignoredFiles` lists the source files left out; an older index may hold imports that files moved since (#1037).
 */
const INDEX_VERSION = 13;

/** Project-link entries accepted from a restored index (#958, CWE-400). */
export const MAX_PROJECT_LINK_ENTRIES = 500_000;
const MAX_ENTRY_MODULE = 4096;

/** A forward and a reverse map of one kind of edge: code edges and project links never share one (#958 D4). */
interface EdgeMaps {
  reverse: Map<string, Map<string, ReverseIndexEntry>>;
  forward: Map<string, Set<string>>;
}

const toDependency = (path: string, entry: ReverseIndexEntry): Dependency => ({
  path,
  type: entry.type,
  line: entry.line,
  module: entry.module,
  ...(entry.typeOnly ? { typeOnly: true } : {}),
});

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

  /** .NET project links (#958): read only by the opt-in project-link methods, so every code reader stays code-only. */
  private readonly project: EdgeMaps = { reverse: new Map(), forward: new Map() };
  private readonly code: EdgeMaps = { reverse: this.reverseMap, forward: this.forwardMap };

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

  /** Targets whose edges were dropped on load, a link taking them out of the workspace: kept, `clear()` included, until one is back. */
  private readonly droppedTargets: Set<string> = new Set();

  /** Files the analysis skipped (too large, unreadable): without a hash they look new on every run, but their folder is known. */
  private readonly skippedFiles: Set<string> = new Set();

  /** Source files an ignore rule leaves out, seen when the index was made: an import can resolve to one, or stop to. */
  private readonly ignoredFiles: Set<string> = new Set();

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
      const maps = isProjectLink(dep) ? this.project : this.code;
      addForward(maps, normalizedSourcePath, normalizedTargetPath);

      const entry: ReverseIndexEntry = {
        sourcePath: normalizedSourcePath,
        type: dep.type,
        line: dep.line,
        module: dep.module,
        ...(dep.typeOnly ? { typeOnly: true } : {}),
      };

      let targetMap = maps.reverse.get(normalizedTargetPath);
      if (!targetMap) {
        targetMap = new Map();
        maps.reverse.set(normalizedTargetPath, targetMap);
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
    
    for (const maps of [this.code, this.project]) {
      for (const targetPath of maps.forward.get(normalizedSourcePath) ?? []) {
        maps.reverse.get(targetPath)?.delete(normalizedSourcePath);
        // NOTE: Do NOT delete empty maps here - they will be cleaned up lazily
        // This prevents losing references when addDependencies() is called immediately after
      }
      maps.forward.delete(normalizedSourcePath);
    }
    this.fileHashes.delete(normalizedSourcePath);
    this.outOfRootImports.delete(normalizedSourcePath);
    this.unresolvedImports.delete(normalizedSourcePath);
    this.skippedFiles.delete(normalizedSourcePath);
  }

  /** Remembers a file the analysis skipped, until it is analyzed or gone. The links of its last reading go: a cold index has none. */
  addSkippedFile(filePath: string): void {
    this.removeDependenciesFromSource(filePath);
    this.skippedFiles.add(normalizePath(filePath));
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

  /** Project links (#958) naming the target: solutions, projects and importers of a project-family file, owners of a `.cs`. */
  getProjectLinksTo(targetPath: string): Dependency[] {
    const normalizedTargetPath = normalizePath(targetPath);
    const sourceMap = this.project.reverse.get(normalizedTargetPath);
    // Lazy cleanup, as getReferencingFiles.
    if (sourceMap?.size === 0) this.project.reverse.delete(normalizedTargetPath);
    return [...(sourceMap?.values() ?? [])].map((entry) => toDependency(entry.sourcePath, entry));
  }

  /** O(1): how many files hold a project link to the target (#958). */
  getProjectLinkCount(targetPath: string): number {
    return this.project.reverse.get(normalizePath(targetPath))?.size ?? 0;
  }

  /** The project links a source holds while it is unchanged on disk, as getFreshDependencies (#958). */
  async getProjectLinksFrom(sourcePath: string): Promise<Dependency[] | undefined> {
    return this.freshFrom(this.project, sourcePath);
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
    return this.freshFrom(this.code, sourcePath);
  }

  private async freshFrom(maps: EdgeMaps, sourcePath: string): Promise<Dependency[] | undefined> {
    const normalizedSourcePath = normalizePath(sourcePath);
    if (!this.fileHashes.has(normalizedSourcePath)) return undefined;
    const currentHash = await ReverseIndex.getFileHashFromDisk(sourcePath);
    // Checked after the await: the file may have been re-indexed or removed meanwhile.
    if (!currentHash || this.isFileStale(normalizedSourcePath, currentHash)) return undefined;

    const dependencies: Dependency[] = [];
    for (const targetPath of maps.forward.get(normalizedSourcePath) ?? []) {
      const entry = maps.reverse.get(targetPath)?.get(normalizedSourcePath);
      if (entry) dependencies.push(toDependency(targetPath, entry));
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
    this.project.reverse.clear();
    this.project.forward.clear();
    this.fileHashes.clear();
    this.outOfRootImports.clear();
    this.unresolvedImports.clear();
    this.skippedFiles.clear();
    this.ignoredFiles.clear();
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
    const reverseMapObj = serializeMap(this.reverseMap, this.rootDir);
    const projectMapObj = serializeMap(this.project.reverse, this.rootDir);

    const fileHashesObj: Record<string, FileHash> = {};
    for (const [filePath, hash] of this.fileHashes) {
      if (isWorkspacePath(filePath, this.rootDir)) fileHashesObj[filePath] = hash;
    }

    return {
      version: INDEX_VERSION,
      timestamp: Date.now(),
      rootDir: this.rootDir,
      reverseMap: reverseMapObj,
      fileHashes: fileHashesObj,
      outOfRootImports: Object.fromEntries(this.outOfRootImports),
      unresolvedImports: Object.fromEntries(this.unresolvedImports),
      ...(Object.keys(projectMapObj).length > 0 ? { projectReverseMap: projectMapObj } : {}),
      ...(this.droppedTargets.size > 0 ? { droppedTargets: [...this.droppedTargets] } : {}),
      ...(this.skippedFiles.size > 0 ? { skippedFiles: [...this.skippedFiles].filter((file) => isWorkspacePath(file, this.rootDir)) } : {}),
      ...(this.ignoredFiles.size > 0 ? { ignoredFiles: [...this.ignoredFiles].filter((file) => isWorkspacePath(file, this.rootDir)) } : {}),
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

    if (!validCodeSections(data, rootDir)) {
      log.warn('Malformed entry; the cached index is rebuilt');
      return null;
    }

    const staysInside = linkCheck(rootDir);
    index.restoreFiles(data, staysInside);
    restoreSpecifiers(data.outOfRootImports, index.outOfRootImports, rootDir, staysInside);
    restoreSpecifiers(data.unresolvedImports, index.unresolvedImports, rootDir, staysInside);

    // A project link in the code map would cross the storage split of #958 (a forged or foreign cache): rebuild.
    if (Object.values(data.reverseMap).some((entries) => Array.isArray(entries) && entries.some((entry: ReverseIndexEntry | null) => entry !== null && typeof entry === 'object' && isProjectLink(entry)))) {
      log.warn('Project link found among code edges; the cached index is rebuilt');
      return null;
    }
    if (!validProjectSection(data.projectReverseMap, rootDir)) {
      log.warn('Malformed project-link section; the cached index is rebuilt');
      return null;
    }

    const drops: DropRecord = { fileHashes: index.fileHashes, droppedTargets: index.droppedTargets };
    restoreMap(data.reverseMap, index.code, staysInside, drops);
    restoreMap(data.projectReverseMap ?? {}, index.project, staysInside, drops);

    return index;
  }

  /** Takes the file hashes and the dropped targets; a target that is back marks every file stale. */
  private restoreFiles(data: SerializedReverseIndex, staysInside: (filePath: string) => boolean): void {
    let targetIsBack = false;
    for (const target of data.droppedTargets ?? []) {
      if (staysInside(target) && existsSync(target)) targetIsBack = true;
      else this.droppedTargets.add(target);
    }
    for (const file of (data.skippedFiles ?? []).filter(staysInside)) this.skippedFiles.add(file);
    for (const file of (data.ignoredFiles ?? []).filter(staysInside)) this.ignoredFiles.add(file);
    if (targetIsBack) log.info('A folder that was a link is back in the workspace; every file is analyzed again');
    for (const [filePath, hash] of Object.entries(data.fileHashes)) {
      // No importer changed, and its specifier may not name the target (an alias, a project reference): only analyzing every file finds them all.
      if (staysInside(filePath)) this.fileHashes.set(filePath, targetIsBack ? STALE_HASH : hash);
    }
  }

  /**
   * Validate the index by checking if files are stale
   * @param staleThreshold Percentage of stale files (0-1) above which to reject
   * @param filesOnDisk Current source files on disk. Without it, only already-indexed
   *   files are checked, so a file created since the index was built stays invisible.
   *   The extension papers over that with a file watcher; the CLI has no watcher
   *   because its process dies between commands, so it must pass this list.
   * @param listing Set when filesOnDisk is the whole listing: the files that came, left or are ignored now are then followed.
   * @returns Object with validation results
   */
  async validateIndex(
    staleThreshold: number = 0.2,
    filesOnDisk?: readonly string[],
    filesToCheck?: readonly string[],
    listing?: WorkspaceListing,
  ): Promise<{
    isValid: boolean;
    staleFiles: string[];
    stalePercentage: number;
    missingFiles: string[];
  }> {
    let staleFiles: string[] = [];
    let missingFiles: string[] = [];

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

    const skipped = new Set(this.skippedFiles);
    const excluded = this.excludedFiles(filesOnDisk, listing);
    if (excluded.size > 0) {
      const isKept = (file: string) => !excluded.has(file);
      staleFiles = staleFiles.filter(isKept);
      missingFiles = [...missingFiles.filter(isKept), ...excluded];
    }

    const newFiles = filesOnDisk ? this.addUnindexedFiles(filesOnDisk, staleFiles) : 0;
    this.addImportersOfDeleted(missingFiles, staleFiles);
    if (listing) {
      const added = staleFiles.filter((file) => !this.fileHashes.has(file) && !skipped.has(file));
      await this.addImportersOfMoved([...added, ...missingFiles, ...this.ignoredFilesMoved(listing.ignoredFiles), ...(listing.moved ?? [])], listing, missingFiles, staleFiles);
    }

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

  /** Indexed files the listing no longer has because a rule leaves them out now: for the index they are deleted. */
  private excludedFiles(filesOnDisk?: readonly string[], listing?: WorkspaceListing): Set<string> {
    if (!filesOnDisk || !listing) return new Set();
    const listed = new Set(filesOnDisk.map((file) => normalizePath(file)));
    return new Set([...this.fileHashes.keys()].filter((file) => !listed.has(file) && listing.isExcluded(file)));
  }

  /** The ignored files that came or left since the list was recorded. */
  private ignoredFilesMoved(ignoredFiles: readonly string[]): string[] {
    const current = new Set(ignoredFiles.map((file) => normalizePath(file)));
    return [...[...current].filter((file) => !this.ignoredFiles.has(file)), ...[...this.ignoredFiles].filter((file) => !current.has(file))];
  }

  /** Records the ignored source files of the workspace; returns whether the list changed. */
  setIgnoredFiles(ignoredFiles: readonly string[]): boolean {
    if (this.ignoredFilesMoved(ignoredFiles).length === 0) return false;
    this.ignoredFiles.clear();
    for (const file of ignoredFiles) this.ignoredFiles.add(normalizePath(file));
    return true;
  }

  /** Appends to staleFiles the files whose imports have another answer: a target out of the index is gone, or `moved` files changed it (#1037). */
  private async addImportersOfMoved(moved: readonly string[], listing: WorkspaceListing, missingFiles: readonly string[], staleFiles: string[]): Promise<void> {
    const read = new Set([...missingFiles, ...staleFiles]);
    const append = (importer: string) => {
      if (read.has(importer)) return;
      read.add(importer);
      staleFiles.push(importer);
    };
    for (const importer of await this.importersOfLostTargets()) append(importer);

    const imports = [...this.reverseMap].flatMap(([targetPath, sources]) => [...sources].map(([sourcePath, entry]) => ({ sourcePath, specifier: entry.module, targetPath })));
    const unresolved = this.getUnresolvedImports().map((entry) => ({ ...entry, targetPath: null }));
    for (const importer of await listing.importersToReadAgain([...imports, ...unresolved].filter(({ sourcePath }) => !read.has(sourcePath)), moved)) append(importer);
  }

  /** The importers of the files out of the index (an ignored one, an asset) that are gone. */
  private async importersOfLostTargets(): Promise<string[]> {
    // With node_modules indexed, a package target is its bare name, not a path.
    const outside = [...this.reverseMap].filter(([target]) => path.isAbsolute(target) && !this.fileHashes.has(target));
    const present = await mapWithConcurrency(outside, STAT_CONCURRENCY, ([target]) => fs.access(target).then(() => true, () => false));
    return outside.flatMap(([, sources], index) => (present[index] ? [] : [...sources.keys()]));
  }

  /** Whether an import has another answer while no event told it: a file out of the index is gone, or an import without a target has one now (#1037). */
  async hasMovedTarget(importersToReadAgain: WorkspaceListing['importersToReadAgain']): Promise<boolean> {
    if ((await this.importersOfLostTargets()).length > 0) return true;
    return (await importersToReadAgain(this.getUnresolvedImports().map((entry) => ({ ...entry, targetPath: null })), [])).length > 0;
  }

  /** Appends the importers of deleted files to staleFiles: re-analysed, their import is recorded as unresolved (#774). */
  private addImportersOfDeleted(missingFiles: readonly string[], staleFiles: string[]): void {
    const skip = new Set([...missingFiles, ...staleFiles]);
    for (const missing of missingFiles) {
      // A deleted project or `.cs` re-reads the solutions and projects naming it too (#958).
      for (const importer of [...(this.reverseMap.get(missing)?.keys() ?? []), ...(this.project.reverse.get(missing)?.keys() ?? [])]) {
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
    this.forgetSkippedFilesGoneFrom(filesOnDisk);
    const folders = this.outOfRootImports.size > 0 ? new Set([...this.fileHashes.keys(), ...this.skippedFiles].map((file) => path.dirname(file))) : undefined;
    for (const filePath of filesOnDisk) {
      const normalized = normalizePath(filePath);
      if (!this.fileHashes.has(normalized) && !stale.has(normalized)) {
        append(normalized);
        added++;
        for (const importer of this.getUnresolvedImportersOf(normalized, folders)) append(importer);
      }
    }
    return added;
  }

  private forgetSkippedFilesGoneFrom(filesOnDisk: readonly string[]): void {
    if (this.skippedFiles.size === 0) return;
    const onDisk = new Set(filesOnDisk.map((file) => normalizePath(file)));
    for (const file of this.skippedFiles) if (!onDisk.has(file)) this.skippedFiles.delete(file);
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
   * The first file of a folder also brings every source with an import that left the workspace, whatever its name (an
   * alias): the folder may have been a link out of it.
   * @param indexedFolders Folders of the indexed files, for a caller that asks about many files.
   */
  getUnresolvedImportersOf(filePath: string, indexedFolders?: Set<string>): string[] {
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
    if (this.outOfRootImports.size > 0 && !this.holdsFolder(normalizedFilePath, indexedFolders)) {
      for (const sourcePath of this.outOfRootImports.keys()) if (sourcePath !== normalizedFilePath) importers.push(sourcePath);
    }
    return [...new Set(importers)];
  }

  /** Whether another file of the same folder is known already; adds the folder to indexedFolders. */
  private holdsFolder(filePath: string, indexedFolders?: Set<string>): boolean {
    const folder = path.dirname(filePath);
    if (indexedFolders) return indexedFolders.has(folder) || !indexedFolders.add(folder);
    for (const files of [this.fileHashes.keys(), this.skippedFiles]) {
      for (const file of files) if (file !== filePath && path.dirname(file) === folder) return true;
    }
    return false;
  }
}

/** Records that sourcePath links to targetPath (both already normalized). */
function addForward(maps: EdgeMaps, sourcePath: string, targetPath: string): void {
  let targets = maps.forward.get(sourcePath);
  if (!targets) {
    targets = new Set();
    maps.forward.set(sourcePath, targets);
  }
  targets.add(targetPath);
}

function serializeMap(reverse: ReadonlyMap<string, ReadonlyMap<string, ReverseIndexEntry>>, rootDir: string): Record<string, ReverseIndexEntry[]> {
  const out: Record<string, ReverseIndexEntry[]> = {};
  for (const [targetPath, sourceMap] of reverse) {
    if (!isWorkspacePath(targetPath, rootDir)) continue;
    const entries = [...sourceMap.values()].filter((entry) => isWorkspacePath(entry.sourcePath, rootDir));
    if (entries.length > 0) out[targetPath] = entries;
  }
  return out;
}

/** A `.` or `..` segment, or a NUL: the file system can read such a path otherwise than its text says. */
const UNSAFE_PATH = /\/\.{1,2}(?:\/|$)|\0/;

/** The readers open the restored paths (CWE-22): one outside the workspace, or not normalized, is never written, so it makes a loaded index invalid. */
function isWorkspacePath(filePath: string, rootDir: string): boolean {
  return filePath.length <= MAX_ENTRY_MODULE && filePath === normalizePath(filePath) && !UNSAFE_PATH.test(filePath)
    && path.isAbsolute(filePath) && sameVolume(filePath, rootDir) && isPathWithinRoot(filePath, rootDir);
}

/** Windows reads a rooted path without a drive (`/ws/x.ts`) on the drive of the process, not on the one of the workspace. */
function sameVolume(filePath: string, rootDir: string): boolean {
  return normalizePathForComparison(path.parse(filePath).root) === normalizePathForComparison(path.parse(rootDir).root);
}

/**
 * True for a path that no link takes out of the workspace (CWE-59). The file scan skips the others, but opening one
 * records it, so a restored index drops them and keeps the rest.
 */
function linkCheck(rootDir: string): (filePath: string) => boolean {
  const canonical = memoize((filePath) => isPathWithinRootCanonical(filePath, rootDir));
  // A folder is resolved once, and a file only when it is a link itself: resolving every file costs ten times more.
  return memoize((filePath) => canonical(path.dirname(filePath)) && (!isLink(filePath) || canonical(filePath)));
}

function memoize(test: (filePath: string) => boolean): (filePath: string) => boolean {
  const known = new Map<string, boolean>();
  return (filePath) => {
    const result = known.get(filePath) ?? test(filePath);
    known.set(filePath, result);
    return result;
  };
}

function isLink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false; // deleted, or its folder is now a file: nothing to open
  }
}

interface DropRecord {
  fileHashes: Map<string, FileHash>;
  droppedTargets: Set<string>;
}

/** Matches no file on disk: the next validation analyzes the file again. */
const STALE_HASH: FileHash = { mtime: -1, size: -1 };

function restoreMap(data: Record<string, ReverseIndexEntry[]>, maps: EdgeMaps, staysInside: (filePath: string) => boolean, { fileHashes, droppedTargets }: DropRecord): void {
  for (const [targetPath, entries] of Object.entries(data)) {
    if (!staysInside(targetPath)) {
      droppedTargets.add(targetPath);
      // Its importers did not change, yet they lose an edge: analyzed again, they record the import as it is now.
      for (const { sourcePath } of entries) if (fileHashes.has(sourcePath)) fileHashes.set(sourcePath, STALE_HASH);
      continue;
    }
    const kept = entries.filter((entry) => staysInside(entry.sourcePath));
    maps.reverse.set(targetPath, new Map(kept.map((entry) => [entry.sourcePath, { ...entry }])));
    for (const { sourcePath } of kept) addForward(maps, sourcePath, targetPath);
  }
}

/** A restored project section is untrusted input (#958, CWE-400): every entry a project link, bounded in count and size. */
function validProjectSection(section: unknown, rootDir: string): boolean {
  if (section === undefined) return true;
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return false;
  let count = 0;
  for (const [targetPath, entries] of Object.entries(section)) {
    if (!Array.isArray(entries) || !isWorkspacePath(targetPath, rootDir)) return false;
    count += entries.length;
    if (count > MAX_PROJECT_LINK_ENTRIES) return false;
    if (!entries.every((entry) => validEntry(entry, rootDir) && isProjectLink(entry))) return false;
  }
  return true;
}

const DEPENDENCY_TYPES: ReadonlySet<unknown> = new Set<DependencyType>(['import', 'require', 'export', 'dynamic', 'side-effect', 'mod', 'project', 'contains']);

/** The code edges and file hashes hold what `serialize` writes: their values reach answers as they are. */
function validCodeSections({ reverseMap, fileHashes, droppedTargets = [], skippedFiles = [], ignoredFiles = [] }: SerializedReverseIndex, rootDir: string): boolean {
  return [droppedTargets, skippedFiles, ignoredFiles].every((paths: unknown) => Array.isArray(paths) && paths.every((filePath: unknown) => typeof filePath === 'string' && isWorkspacePath(filePath, rootDir)))
    && Object.entries(reverseMap).every(([targetPath, entries]: [string, unknown]) => isWorkspacePath(targetPath, rootDir)
      && Array.isArray(entries) && entries.every((entry) => validEntry(entry, rootDir)))
    && Object.entries(fileHashes).every(([filePath, hash]: [string, FileHash | null]) => isWorkspacePath(filePath, rootDir) && Number.isFinite(hash?.mtime) && Number.isFinite(hash?.size));
}

function validEntry(entry: unknown, rootDir: string): entry is ReverseIndexEntry {
  if (entry === null || typeof entry !== 'object') return false;
  const { type, sourcePath, line, module, typeOnly } = entry as Record<string, unknown>;
  return DEPENDENCY_TYPES.has(type)
    && (typeOnly === undefined || typeof typeOnly === 'boolean')
    && typeof sourcePath === 'string' && isWorkspacePath(sourcePath, rootDir)
    && typeof line === 'number' && Number.isFinite(line) && line >= 1
    && typeof module === 'string' && module.length <= MAX_ENTRY_MODULE;
}

/** Restores a serialized source path -> specifiers map, dropping malformed entries. */
function restoreSpecifiers(data: Record<string, string[]> | undefined, target: Map<string, string[]>, rootDir: string, staysInside: (filePath: string) => boolean): void {
  for (const [sourcePath, specifiers] of Object.entries(data ?? {})) {
    if (Array.isArray(specifiers) && isWorkspacePath(sourcePath, rootDir) && staysInside(sourcePath)) {
      target.set(sourcePath, specifiers.filter((s) => typeof s === 'string' && s.length <= MAX_ENTRY_MODULE));
    }
  }
}
