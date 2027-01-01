import { ReverseIndex } from './ReverseIndex';
import { SymbolReverseIndex } from './SymbolReverseIndex';
import { normalizePath, type Dependency, type FileHash, type SymbolDependency, type WorkspaceListing } from './types';
import { MISSING_FILE } from './utils/skippedFiles';
import type { OutOfRootImports } from './utils/workspaceBoundary';

/**
 * Encapsulates reverse index lifecycle and operations for Spider/MCP.
 */
export class ReverseIndexManager {
  private reverseIndex: ReverseIndex | null = null;
  private symbolReverseIndex: SymbolReverseIndex | null = null;
  /** Files the last analysis could not read or parse (binary, unreadable), keyed by normalized path: file -> reason. */
  private readonly skipped = new Map<string, string>();
  private built = false;

  constructor(private readonly rootDir: string) {}

  enable(serializedData?: string): boolean {
    let restored = false;
    this.reverseIndex ??= new ReverseIndex(this.rootDir);
    this.symbolReverseIndex ??= new SymbolReverseIndex(this.rootDir);

    if (serializedData) {
      try {
        const data = JSON.parse(serializedData);
        const restoredIndex = ReverseIndex.deserialize(data, this.rootDir);
        if (restoredIndex) {
          this.reverseIndex = restoredIndex;
          restored = true;
          this.built = true;
        }
      } catch {
        restored = false;
      }
    }

    return restored;
  }

  disable(): void {
    this.built = false;
    this.reverseIndex?.clear();
    this.reverseIndex = null;
    this.symbolReverseIndex?.clear();
    this.symbolReverseIndex = null;
    this.skipped.clear();
  }

  clear(): void {
    this.built = false;
    this.skipped.clear();
    this.reverseIndex?.clear();
    this.symbolReverseIndex?.clear();
  }

  markBuilt(): void {
    this.built = true;
  }

  /** Whether the index was restored, or built to the end: until then it only holds the files read one by one. */
  isBuilt(): boolean {
    return this.built;
  }

  isEnabled(): boolean {
    return this.reverseIndex !== null;
  }

  hasEntries(): boolean {
    return this.reverseIndex?.hasEntries() ?? false;
  }

  ensure(): void {
    this.reverseIndex ??= new ReverseIndex(this.rootDir);
  }

  addDependencies(
    sourcePath: string,
    dependencies: Dependency[],
    fileHash?: FileHash,
    outOfRootImports?: string[],
    unresolvedImports?: string[],
  ): void {
    this.reverseIndex?.addDependencies(sourcePath, dependencies, fileHash, outOfRootImports, unresolvedImports);
  }

  /** A re-analysis records the file again when it still fails. */
  forgetSkipped(filePath: string): void {
    this.skipped.delete(normalizePath(filePath));
  }

  removeDependenciesFromSource(sourcePath: string): void {
    this.forgetSkipped(sourcePath);
    this.reverseIndex?.removeDependenciesFromSource(sourcePath);
  }

  /** Remembers a file the analysis skipped, so every surface can name it (#886 AC18.5); a file that no longer exists is forgotten instead. */
  recordSkipped(filePath: string, reason: string): void {
    if (reason === MISSING_FILE) {
      this.removeDependenciesFromSource(filePath);
      return;
    }
    this.skipped.set(normalizePath(filePath), reason);
    this.rememberSkipped(filePath);
  }

  /** Tells the reverse index alone, for a file answered with no dependency instead of an error (too large, timed out). */
  rememberSkipped(filePath: string): void {
    this.reverseIndex?.addSkippedFile(filePath);
  }

  /** A full build starts from no skipped file. */
  clearSkipped(): void {
    this.skipped.clear();
  }

  /** Skipped files with their reason, sorted by path. */
  getSkippedFiles(): Array<{ file: string; reason: string }> {
    return [...this.skipped].map(([file, reason]) => ({ file, reason })).sort((a, b) => a.file.localeCompare(b.file));
  }

  getReferencingFiles(targetPath: string): Dependency[] {
    return this.reverseIndex ? this.reverseIndex.getReferencingFiles(targetPath) : [];
  }

  /** Undefined when the reverse index is off, or the file is unknown to it or changed since. */
  async getFreshDependencies(sourcePath: string): Promise<Dependency[] | undefined> {
    return this.reverseIndex?.getFreshDependencies(sourcePath);
  }

  /** Empty when the reverse index is off: unresolved imports are recorded only while it is built. */
  getUnresolvedImportersOf(filePath: string): string[] {
    return this.reverseIndex?.getUnresolvedImportersOf(filePath) ?? [];
  }

  /** Empty when the reverse index is off. */
  getUnindexedTargets(): Array<{ sourcePath: string; specifier: string; targetPath: string }> {
    return this.reverseIndex?.getUnindexedTargets() ?? [];
  }

  /** Null when the reverse index is off: unresolved imports are recorded only while it is built. */
  getUnresolvedImports(): Array<{ sourcePath: string; specifier: string }> | null {
    return this.reverseIndex?.getUnresolvedImports() ?? null;
  }

  /** Empty when the reverse index is off. */
  getIndexedFiles(): string[] {
    return this.reverseIndex?.getIndexedFiles() ?? [];
  }

  getCallerCount(targetPath: string): number {
    return this.reverseIndex ? this.reverseIndex.getCallerCount(targetPath) : 0;
  }

  /** Project links naming the target (#958); empty when the reverse index is off. */
  getProjectLinksTo(targetPath: string): Dependency[] {
    return this.reverseIndex?.getProjectLinksTo(targetPath) ?? [];
  }

  getProjectLinkCount(targetPath: string): number {
    return this.reverseIndex?.getProjectLinkCount(targetPath) ?? 0;
  }

  getSerialized(): string | null {
    return this.reverseIndex ? JSON.stringify(this.reverseIndex.serialize()) : null;
  }

  validate(staleThreshold = 0.2, filesOnDisk?: readonly string[], filesToCheck?: readonly string[], listing?: WorkspaceListing) {
    return this.reverseIndex?.validateIndex(staleThreshold, filesOnDisk, filesToCheck, listing) ?? null;
  }

  hasMovedTarget(importersToReadAgain: WorkspaceListing['importersToReadAgain']): Promise<boolean> {
    return this.reverseIndex?.hasMovedTarget(importersToReadAgain) ?? Promise.resolve(false);
  }

  setIgnoredFiles(ignoredFiles: readonly string[]): boolean {
    return this.reverseIndex?.setIgnoredFiles(ignoredFiles) ?? false;
  }

  getStats() {
    return this.reverseIndex?.getStats();
  }

  /** Null when the reverse index is off: skipped imports are recorded only while it is built. */
  getOutOfRootImports(): OutOfRootImports | null {
    return this.reverseIndex?.getOutOfRootImports() ?? null;
  }

  // ===========================
  // Symbol Reverse Index Methods
  // ===========================

  /**
   * Add symbol dependencies to the symbol reverse index
   */
  addSymbolDependencies(sourcePath: string, dependencies: SymbolDependency[], fileHash?: FileHash): void {
    this.symbolReverseIndex?.addDependencies(sourcePath, dependencies, fileHash);
  }

  /**
   * Remove symbol dependencies from a source file
   */
  removeSymbolDependenciesFromSource(sourcePath: string): void {
    this.symbolReverseIndex?.removeDependenciesFromSource(sourcePath);
  }

  /**
   * Get all files that reference a symbol
   * @param symbolId Symbol ID in format "filePath:symbolName"
   * @returns Array of file paths that import/reference the symbol
   */
  getSymbolReferencingFiles(symbolId: string): string[] {
    return this.symbolReverseIndex?.getCallerFiles(symbolId) ?? [];
  }

  /**
   * Get symbol reverse index stats
   */
  getSymbolStats() {
    return this.symbolReverseIndex?.getStats();
  }
}
