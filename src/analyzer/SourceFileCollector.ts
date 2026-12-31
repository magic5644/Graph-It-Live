import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isProjectFamilyFile } from '../shared/constants';
import { createIgnoreMatcher, isIndexedFile, isSupportedSourceFile, shouldSkipDirectory } from './SourceFileFilters';
import { inDotnetSkippedDirectory } from './utils/workspaceBoundary';
import { getLogger } from '../shared/logger';

const log = getLogger('SourceFileCollector');

/** The ignored source files each complete walk met, by the list it returned: its callers only carry that list. */
const ignoredByListing = new WeakMap<readonly string[], readonly string[]>();

/** The source files the walk that returned `files` left out by an ignore rule; undefined for any other list. An ignored folder is not entered. */
export const ignoredFilesOf = (files: readonly string[]): readonly string[] | undefined => ignoredByListing.get(files);

export interface SourceFileCollectorOptions {
  excludeNodeModules: boolean;
  yieldIntervalMs?: number;
  yieldCallback?: () => Promise<void>;
  isCancelled?: () => boolean;
}

/**
 * Walks the workspace tree and returns the list of supported source files.
 * Honors the root `.gitignore`/`.graphitignore` and the default ignore patterns.
 * Extracted from Spider to keep traversal/cancellation logic isolated.
 */
export class SourceFileCollector {
  private excludeNodeModules: boolean;
  private readonly yieldIntervalMs: number;
  private readonly yieldCallback: () => Promise<void>;
  private readonly isCancelled: () => boolean;

  constructor(options: SourceFileCollectorOptions) {
    this.excludeNodeModules = options.excludeNodeModules;
    this.yieldIntervalMs = options.yieldIntervalMs ?? 50;
    this.yieldCallback = options.yieldCallback ?? (async () => {});
    this.isCancelled = options.isCancelled ?? (() => false);
  }

  updateOptions(options: Partial<Pick<SourceFileCollectorOptions, 'excludeNodeModules'>>): void {
    if (options.excludeNodeModules !== undefined) {
      this.excludeNodeModules = options.excludeNodeModules;
    }
  }

  async collectAllSourceFiles(rootDir: string): Promise<string[]> {
    return this.collectFiles(rootDir, isSupportedSourceFile);
  }

  /**
   * What the index walks (#958): the source files plus the .NET project-family files, those under `bin`, `obj`,
   * `node_modules` or `.git` left out (build output). Only the indexers read this list; code consumers keep
   * `collectAllSourceFiles`. Code files come first in walk order: a code file keeps its list position (it gates symbol analysis).
   */
  async collectIndexedFiles(rootDir: string): Promise<string[]> {
    const files = await this.collectFiles(rootDir, isIndexedFile);
    // `.csproj` stays where it was: it is a supported source file.
    const isProject = (file: string) => isProjectFamilyFile(file) && !isSupportedSourceFile(path.basename(file));
    const project = files.filter((file) => isProject(file) && !inDotnetSkippedDirectory(path.relative(rootDir, file)));
    const indexed = [...files.filter((file) => !isProject(file)), ...project];
    const ignored = ignoredByListing.get(files);
    if (ignored) ignoredByListing.set(indexed, ignored);
    return indexed;
  }

  /** The files whose name `accept`s, walked like the source files (same ignore rules and order). */
  async collectFiles(rootDir: string, accept: (fileName: string) => boolean): Promise<string[]> {
    const files: string[] = [];
    const ignored: string[] = [];
    let lastYieldTime = Date.now();
    const isIgnoredByRules = createIgnoreMatcher(rootDir);

    const processEntry = async (entry: import('node:fs').Dirent, currentDir: string): Promise<void> => {
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = path.relative(rootDir, fullPath);
      // `.gitignore` usually lists node_modules; keep the excludeNodeModules opt-out effective
      const insideIncludedNodeModules = !this.excludeNodeModules && relativePath.split(path.sep).includes('node_modules');
      if (!insideIncludedNodeModules && isIgnoredByRules(relativePath, entry.isDirectory())) {
        if (entry.isFile() && isSupportedSourceFile(entry.name)) ignored.push(fullPath);
        return;
      }

      if (entry.isDirectory() && !shouldSkipDirectory(entry.name, this.excludeNodeModules)) {
        await walkDir(fullPath);
      } else if (entry.isFile() && accept(entry.name)) {
        files.push(fullPath);
      }
    };

    const walkDir = async (currentDir: string): Promise<void> => {
      if (this.isCancelled()) {
        return;
      }

      const now = Date.now();
      if (now - lastYieldTime >= this.yieldIntervalMs) {
        await this.yieldCallback();
        lastYieldTime = Date.now();
      }

      try {
        const entries = await fs.readdir(currentDir, { withFileTypes: true });
        for (const entry of entries) {
          if (this.isCancelled()) {
            return;
          }
          // eslint-disable-next-line no-await-in-loop -- depth-first walk: one readdir in flight keeps file order stable for consumers (maxFiles slice, symbol cutoff) and does not flood the libuv pool on large trees
          await processEntry(entry, currentDir);
        }
      } catch (error) {
        // Silently skip directories that don't exist or can't be read
        // This can happen with symbolic links or permission issues
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' &&
            (error as NodeJS.ErrnoException).code !== 'EACCES') {
          log.error('Error reading directory', currentDir, error);
        }
      }
    };

    await walkDir(rootDir);
    if (!this.isCancelled()) ignoredByListing.set(files, ignored);
    return files;
  }

}
