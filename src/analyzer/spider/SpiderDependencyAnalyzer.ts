import { LanguageService } from '../LanguageService';
import { PathResolver } from '../utils/PathResolver';
import { resolveFileImports } from '../utils/resolveFileImports';
import { Cache } from '../Cache';
import { ReverseIndex } from '../ReverseIndex';
import { ReverseIndexManager } from '../ReverseIndexManager';
import { Dependency, SpiderError, SpiderErrorCode, isProjectLink, normalizePath } from '../types';
import { getLogger } from '../../shared/logger';

const log = getLogger('SpiderDependencyAnalyzer');

/** The code edges of a list: the same array when it holds no project link (#958 D4). */
export function codeOnly(dependencies: Dependency[]): Dependency[] {
  return dependencies.some((dep) => isProjectLink(dep)) ? dependencies.filter((dep) => !isProjectLink(dep)) : dependencies;
}

/**
 * Single responsibility: read/parse/resolve a file into resolved dependencies,
 * with caching and reverse-index synchronization.
 */
export class SpiderDependencyAnalyzer {
  constructor(
    private readonly languageService: LanguageService,
    private readonly resolver: PathResolver,
    private readonly dependencyCache: Cache<Dependency[]>,
    private readonly reverseIndexManager: ReverseIndexManager
  ) {}

  /**
   * Resolved dependencies of a file. The cache holds everything; only `projectLinks: true` returns the .NET project
   * links (#958): this is the one reader of the cache, so every default caller stays code-only. `strict: true` throws
   * the FILE_TOO_LARGE / TIMEOUT error a default call answers with `[]` (#960): the caller shows the skip.
   */
  async analyze(filePath: string, options?: { projectLinks?: boolean; strict?: boolean }): Promise<Dependency[]> {
    const all = await this.analyzeAll(filePath, options?.strict ?? false);
    return options?.projectLinks ? all : codeOnly(all);
  }

  private async analyzeAll(filePath: string, strict: boolean): Promise<Dependency[]> {
    const key = normalizePath(filePath);

    const cached = this.dependencyCache.get(key);
    if (cached) {
      log.debug(`Returning ${cached.length} cached dependencies for ${filePath}`);
      await this.updateReverseIndexIfEnabled(filePath, key, cached);
      return cached;
    }

    log.debug(`Analyzing ${filePath}...`);
    try {
      // Use LanguageService to get the appropriate analyzer for this file
      const analyzer = this.languageService.getAnalyzer(filePath);
      const parsedImports = await analyzer.parseImports(filePath);

      log.debug(`Parsed ${parsedImports.length} imports from ${filePath}`);

      const { dependencies, outOfRootImports, unresolvedImports } = await resolveFileImports(
        analyzer,
        filePath,
        parsedImports,
        (resolvedPath) => this.resolver.isWithinWorkspace(resolvedPath),
      );

      log.debug(`Resolved ${dependencies.length} dependencies for ${filePath}`);
      this.dependencyCache.set(key, dependencies);
      await this.updateReverseIndexIfEnabled(filePath, key, dependencies, outOfRootImports, unresolvedImports);

      return dependencies;
    } catch (error) {
      const spiderError = SpiderError.fromError(error, filePath);
      if (spiderError.code === SpiderErrorCode.FILE_TOO_LARGE || spiderError.code === SpiderErrorCode.TIMEOUT) {
        // Strict only for a code the reader set (SpiderError or errno), never one fromError read in a message (#960 A13).
        const coded = error instanceof SpiderError || (error instanceof Error && (error as NodeJS.ErrnoException).code !== undefined);
        this.reverseIndexManager.rememberSkipped(filePath);
        if (strict && coded) throw spiderError;
        log.warn(`Skipping ${filePath}: ${spiderError.toUserMessage()}`);
        return [];
      }
      log.error('Analysis failed:', spiderError.toUserMessage(), spiderError.code);
      throw spiderError;
    }
  }

  async resolveModuleSpecifier(fromFilePath: string, moduleSpecifier: string): Promise<string | null> {
    try {
      return await this.resolver.resolve(fromFilePath, moduleSpecifier);
    } catch {
      return null;
    }
  }

  invalidateDependencyCache(filePath: string): void {
    this.dependencyCache.delete(normalizePath(filePath));
  }

  private async updateReverseIndexIfEnabled(
    diskFilePath: string,
    normalizedFilePath: string,
    dependencies: Dependency[],
    outOfRootImports?: string[],
    unresolvedImports?: string[]
  ): Promise<void> {
    if (!this.reverseIndexManager.isEnabled()) {
      return;
    }

    // A file with no dependencies still gets a hash recorded. fileHashes is the
    // "which files have been analyzed" set, so skipping dependency-less files
    // would make them permanently indistinguishable from never-indexed ones —
    // they would never be detected as stale, and a restored index would look
    // massively incomplete to validateIndex().

    const fileHash = await ReverseIndex.getFileHashFromDisk(diskFilePath);
    if (fileHash) {
      this.reverseIndexManager.addDependencies(normalizedFilePath, dependencies, fileHash, outOfRootImports, unresolvedImports);
    } else {
      // Gone since it was read.
      this.reverseIndexManager.removeDependenciesFromSource(normalizedFilePath);
    }
  }
}

