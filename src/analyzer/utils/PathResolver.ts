import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PYTHON_EXTENSIONS, SUPPORTED_FILE_EXTENSIONS } from "../../shared/constants";
import { firstNonNull, firstNonNullConcurrent } from "../../shared/concurrency";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { isManifestName, manifestName } from "../cache/configFingerprint";
import { normalizePath, type ImportResolution } from "../types";
import { parseTsConfig, resolveExtendsTargets, type TsConfigJson } from "./tsconfig";

/** `./x` and `../x`, not an alias such as `.config/x`. */
export const isRelativePath = (modulePath: string): boolean => /^\.\.?(\/|$)/.test(modulePath);

/**
 * Resolves module paths to absolute file paths
 * Handles:
 * - Relative imports (./utils, ../components/Button)
 * - TypeScript path aliases (@/, ~/, src/, ...) from the nearest tsconfig.json
 * - Node.js subpath imports (#internal/utils) via package.json "imports" field
 * - Implicit extensions (.ts, .tsx, .js, .jsx)
 * - Index files (/index.ts)
 *
 * Monorepo-aware: discovers the nearest package.json for #imports resolution
 *
 * CRITICAL: NO vscode imports allowed - pure Node.js only
 */
export class PathResolver {
  private readonly pathAliases: Map<string, string> = new Map();
  private tsConfigPromise?: Promise<void>;
  private readonly tsConfigPath?: string;
  private isConfigLoaded = false;

  private excludeNodeModules: boolean;

  // Workspace root - limit for config file discovery
  readonly workspaceRoot?: string;

  // Cache: directory path -> nearest package.json path (or null if none found)
  private readonly directoryToPackageJson: Map<string, string | null> =
    new Map();

  // Cache: directory path -> nearest tsconfig.json path (or null if none found)
  private readonly directoryToTsConfig: Map<string, string | null> = new Map();

  // Cache: tsconfig.json path -> parsed path aliases map (alias -> target path)
  private readonly tsConfigPathAliases: Map<string, Map<string, string>> =
    new Map();

  // Cache: package name -> its folder found under the common monorepo locations
  private readonly workspacePackageDirs: Map<string, Promise<string | null>> = new Map();

  // Cache: package folder -> the output folders (outDir, declarationDir) its tsconfig files declare
  private readonly packageOutputDirs: Map<string, Promise<string[]>> = new Map();

  // Cache: explicit baseUrl folder -> its entry names, with and without extension
  private readonly baseUrlEntries: Map<string, Promise<Set<string>>> = new Map();

  // Cache: package.json path -> parsed imports map (alias -> target path)
  private readonly packageJsonImports: Map<string, Map<string, string>> =
    new Map();

  // Promises for loading package.json files (to avoid concurrent loads)
  private readonly packageJsonLoadPromises: Map<
    string,
    Promise<Map<string, string>>
  > = new Map();

  // Cache: node_modules/<package> link path -> real workspace package dir (or null).
  // ponytail: kept for the resolver's lifetime (rebuilt with the Spider config); a link created by
  // `npm install` mid-session resolves after a restart or a configuration change.
  private readonly linkedPackageDirs: Map<string, Promise<string | null>> =
    new Map();

  // Cache: directory -> whether it holds a node_modules folder
  private readonly nodeModulesDirs: Map<string, Promise<boolean>> = new Map();

  // Promises for loading tsconfig.json files (to avoid concurrent loads)
  private readonly tsConfigLoadPromises: Map<
    string,
    Promise<Map<string, string>>
  > = new Map();

  constructor(
    tsConfigPath?: string,
    excludeNodeModules: boolean = true,
    workspaceRoot?: string,
  ) {
    this.excludeNodeModules = excludeNodeModules;
    this.tsConfigPath = tsConfigPath;
    // Use provided workspaceRoot, or derive from tsConfigPath, or undefined
    this.workspaceRoot =
      workspaceRoot ?? (tsConfigPath ? path.dirname(tsConfigPath) : undefined);
  }

  /**
   * Update configuration
   */
  updateConfig(excludeNodeModules: boolean) {
    this.excludeNodeModules = excludeNodeModules;
  }

  /** Files may have come or left: the next lookup lists the `baseUrl` folders again (#1037). */
  forgetFolders(): void {
    this.baseUrlEntries.clear();
  }

  /** Forgets every tsconfig / package.json read, so the next resolve reads the current configuration (#419). */
  clearCaches(): void {
    this.forgetFolders();
    this.pathAliases.clear();
    this.tsConfigPromise = undefined;
    this.isConfigLoaded = false;
    for (const cache of [
      this.directoryToPackageJson, this.directoryToTsConfig, this.tsConfigPathAliases, this.packageJsonImports,
      this.packageJsonLoadPromises, this.linkedPackageDirs, this.nodeModulesDirs, this.tsConfigLoadPromises,
    ]) cache.clear();
  }

  /**
   * What resolution reads from a tsconfig / package.json, with workspace-relative targets:
   * two equal values resolve every import alike (#430). Null when the file is missing.
   * From a go.mod / Cargo.toml: the name of the module or the crate (#1037).
   */
  async readResolverInputs(configPath: string): Promise<string | null> {
    if (isManifestName(path.basename(configPath))) return manifestName(configPath, this.workspaceRoot ?? path.dirname(configPath));
    let content: string;
    try {
      content = await fs.readFile(configPath, "utf-8");
    } catch {
      return null;
    }
    if (path.basename(configPath) !== "package.json") {
      // Alias order is kept: the first matching alias wins in resolveAlias().
      const root = this.workspaceRoot ?? path.dirname(configPath);
      const aliases = await this.loadTsConfigPathAliases(configPath);
      return JSON.stringify([...aliases].map(([alias, target]) => [alias, normalizePath(path.relative(root, target))]));
    }
    let pkg: Record<string, unknown> = {};
    try {
      pkg = JSON.parse(content) ?? {};
    } catch {
      // Invalid JSON: the resolver reads nothing from it either.
    }
    const dependencies = { ...(pkg.dependencies as object), ...(pkg.devDependencies as object), ...(pkg.peerDependencies as object) };
    return JSON.stringify({
      imports: [...await this.loadPackageJsonImports(configPath)],
      entry: [pkg.name, pkg.source, pkg.main, pkg.module],
      fileDependencies: Object.entries(dependencies).filter(([, value]) => typeof value === "string" && value.startsWith("file:")),
    });
  }

  /**
   * Ensure tsConfig is loaded before resolving
   */
  private async ensureTsConfigLoaded(): Promise<void> {
    if (this.isConfigLoaded || !this.tsConfigPath) {
      return;
    }

    this.tsConfigPromise ??= this.loadTsConfig(this.tsConfigPath);

    await this.tsConfigPromise;
    this.tsConfigPromise = undefined;
    this.isConfigLoaded = true;
  }

  /**
   * Load path aliases from tsconfig.json, including its "extends" chain
   */
  private async loadTsConfig(tsConfigPath: string): Promise<void> {
    for (const [alias, target] of await this.loadTsConfigPathAliases(tsConfigPath)) {
      this.pathAliases.set(alias, target);
    }
  }

  /**
   * Resolve a module path to an absolute file path
   */
  /**
   * Try to resolve using TypeScript config aliases (static and dynamic)
   */
  private async tryTsConfigAliases(currentFilePath: string, modulePath: string): Promise<string | null> {
    // Try static tsconfig alias (priority 1a)
    const staticAliasResolved = this.resolveAlias(modulePath);
    if (staticAliasResolved) {
      return this.resolveWithExtensions(staticAliasResolved);
    }

    // Try dynamic tsconfig alias (priority 1b)
    const dynamicAliasResolved = await this.resolveDynamicTsConfigAlias(
      currentFilePath,
      modulePath,
    );
    if (dynamicAliasResolved) {
      return this.resolveWithExtensions(dynamicAliasResolved);
    }

    return null;
  }

  /**
   * Try to resolve Python-specific imports (relative and absolute modules)
   */
  private async tryPythonImports(currentFilePath: string, modulePath: string): Promise<string | null> {
    if (!this.isPythonFile(currentFilePath)) {
      return null;
    }

    // Try Python relative imports FIRST (.helpers, ..utils, etc.)
    if (this.isPythonRelativeImport(modulePath)) {
      const pythonResolved = await this.resolvePythonRelativeImport(currentFilePath, modulePath);
      if (pythonResolved) {
        return pythonResolved;
      }
    }

    // Try Python absolute module resolution (utils.database → utils/database.py)
    if (!modulePath.includes('/') && !modulePath.startsWith('.')) {
      const pythonResolved = await this.resolvePythonModule(currentFilePath, modulePath);
      if (pythonResolved) {
        return pythonResolved;
      }
    }

    return null;
  }

  /**
   * Try to resolve special module patterns (subpath imports, Rust, scoped packages)
   */
  private async trySpecialModulePatterns(currentFilePath: string, modulePath: string): Promise<string | null> {
    // Handle #imports (Node.js subpath imports)
    if (this.isSubpathImport(modulePath)) {
      return this.resolveSubpathImport(currentFilePath, modulePath);
    }

    // Rust bare module names (e.g., `helper`, `utils::parser`)
    const rustResolved = await this.resolveRustModule(currentFilePath, modulePath);
    if (rustResolved) {
      return rustResolved;
    }

    // Handle @scope/package patterns
    if (this.isPackageJsonAliasCandidate(modulePath)) {
      return this.resolveScopedPackage(currentFilePath, modulePath);
    }

    return null;
  }

  /**
   * Try to resolve relative path with appropriate extensions
   */
  private async tryRelativePath(currentFilePath: string, modulePath: string): Promise<string | null> {
    if (!isRelativePath(modulePath)) {
      return null;
    }

    const currentDir = path.dirname(currentFilePath);
    const absolutePath = path.resolve(currentDir, modulePath);
    
    // For Python files with relative imports, try with .py extension if not already present
    if (this.isPythonFile(currentFilePath) && !this.hasFileExtension(modulePath)) {
      const resolved = await this.resolveWithExtensions(absolutePath);
      if (resolved) {
        return resolved;
      }
    }
    
    return this.resolveWithExtensions(absolutePath);
  }

  private keepWithinWorkspace(candidate: string | null): string | null {
    if (!candidate || !this.workspaceRoot || !path.isAbsolute(candidate)) {
      return candidate;
    }

    return isPathWithinRootCanonical(candidate, this.workspaceRoot)
      ? candidate
      : null;
  }

  isWithinWorkspace(candidate: string): boolean {
    return this.keepWithinWorkspace(candidate) !== null;
  }

  async resolve(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    return (await this.resolveImport(currentFilePath, modulePath)).path;
  }

  /**
   * Like resolve(), but tells an import whose target lies outside the workspace
   * root (dropped by the root boundary) apart from one that cannot be resolved.
   */
  async resolveImport(
    currentFilePath: string,
    modulePath: string,
  ): Promise<ImportResolution> {
    const candidate = await this.resolveCandidate(currentFilePath, modulePath);
    const kept = this.keepWithinWorkspace(candidate);
    return { path: kept, outsideRoot: candidate !== null && kept === null };
  }

  /**
   * Where a relative (`./x`, Python `.x`) or alias (tsconfig `paths`, package.json `#imports`) specifier points
   * in the workspace, whether the file exists or not; null for a package, another language's module name, or a
   * target outside the workspace. Tells an import that should resolve to a workspace file (a missing generated
   * file) from a package left to node_modules.
   */
  async localTargetOf(currentFilePath: string, specifier: string): Promise<string | null> {
    await this.ensureTsConfigLoaded();
    // A bundler query (`./icon.svg?raw`) names the file before it.
    const modulePath = specifier.split("?", 1)[0];
    const isPythonPackage = this.isPythonFile(currentFilePath) && /^\.+$/.test(modulePath);
    const target =
      (isRelativePath(modulePath) && !isPythonPackage ? path.resolve(path.dirname(currentFilePath), modulePath) : null) ??
      (this.isPythonFile(currentFilePath) && this.isPythonRelativeImport(modulePath)
        ? this.pythonRelativeTarget(currentFilePath, modulePath)
        : null) ??
      this.resolveAlias(modulePath) ??
      (await this.resolveDynamicTsConfigAlias(currentFilePath, modulePath)) ??
      (this.isSubpathImport(modulePath) ? await this.resolvePackageJsonImport(currentFilePath, modulePath) : null);
    return target ? this.keepWithinWorkspace(normalizePath(path.resolve(target))) : null;
  }

  private async resolveCandidate(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    // Load static tsconfig if provided (legacy behavior for backwards compatibility)
    await this.ensureTsConfigLoaded();

    return (
      // Try TypeScript config aliases
      (await this.tryTsConfigAliases(currentFilePath, modulePath)) ||
      // Try special module patterns (subpath imports, Rust, scoped packages)
      (await this.trySpecialModulePatterns(currentFilePath, modulePath)) ||
      // Try Python-specific imports
      (await this.tryPythonImports(currentFilePath, modulePath)) ||
      (this.isNodeModule(modulePath)
        ? ((await this.resolveLinkedWorkspacePackage(currentFilePath, modulePath)) ??
          this.nodeModuleCandidate(modulePath))
        : await this.tryRelativePath(currentFilePath, modulePath))
    );
  }

  private nodeModuleCandidate(modulePath: string): string | null {
    return this.excludeNodeModules ? null : modulePath;
  }

  /**
   * Resolve Node.js subpath import (#import)
   */
  private async resolveSubpathImport(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    const resolved = await this.resolvePackageJsonImport(
      currentFilePath,
      modulePath,
    );
    if (resolved) {
      return this.resolveWithExtensions(resolved);
    }
    return null;
  }

  /**
   * Resolve @scope/package pattern (package.json imports, workspace package, or node_module)
   */
  private async resolveScopedPackage(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    // Try package.json imports field
    const pkgJsonResolved = await this.resolvePackageJsonImport(
      currentFilePath,
      modulePath,
    );
    if (pkgJsonResolved) {
      return this.resolveWithExtensions(pkgJsonResolved);
    }

    // Try file: dependency resolution (from package.json dependencies)
    const fileDependencyResolved = await this.resolveWorkspacePackage(
      currentFilePath,
      modulePath,
    );
    if (fileDependencyResolved) {
      return fileDependencyResolved;
    }

    const linkedResolved = await this.resolveLinkedWorkspacePackage(
      currentFilePath,
      modulePath,
    );
    if (linkedResolved) {
      return linkedResolved;
    }

    // Treat as node_module
    return this.excludeNodeModules ? null : modulePath;
  }

  /**
   * Resolve an alias using the nearest tsconfig.json (dynamic discovery)
   */
  private async resolveDynamicTsConfigAlias(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    // tsconfig "paths" may map any non-relative specifier (@/, ~/, src/, #app/)
    if (isRelativePath(modulePath) || path.isAbsolute(modulePath)) {
      return null;
    }

    const tsConfigPath = await this.findNearestTsConfig(currentFilePath);
    if (!tsConfigPath) {
      return null;
    }

    const aliases = await this.getTsConfigPathAliases(tsConfigPath);

    for (const [alias, target] of aliases.entries()) {
      if (modulePath === alias || modulePath.startsWith(alias + "/")) {
        const resolved = modulePath.replace(alias, target);
        return normalizePath(resolved);
      }
    }

    // TypeScript then resolves a bare specifier from an explicit baseUrl (`app/_utils` with baseUrl "."). Only when its first
    // segment is an entry of that folder, so a package name (`react`) costs one cached readdir, not a stat per extension.
    const baseUrl = aliases.get(BASE_URL_KEY);
    if (baseUrl && (await this.entriesOf(baseUrl)).has(modulePath.split("/")[0])) {
      return normalizePath(path.join(baseUrl, modulePath));
    }

    return null;
  }

  private entriesOf(dir: string): Promise<Set<string>> {
    let entries = this.baseUrlEntries.get(dir);
    if (!entries) {
      entries = fs.readdir(dir).then(
        (names) => new Set(names.flatMap((name) => [name, path.parse(name).name])),
        () => new Set<string>(),
      );
      this.baseUrlEntries.set(dir, entries);
    }
    return entries;
  }

  /**
   * Find the nearest tsconfig.json by traversing up from the file's directory
   * Stops at workspaceRoot
   */
  private async findNearestTsConfig(filePath: string): Promise<string | null> {
    const startDir = path.dirname(filePath);

    // Check cache first for this directory
    if (this.directoryToTsConfig.has(startDir)) {
      return this.directoryToTsConfig.get(startDir) ?? null;
    }

    const result = await this.searchTsConfigUpward(startDir);
    return result;
  }

  /**
   * Search for tsconfig.json by traversing up directories
   * Caches results for all checked directories
   */
  private async searchTsConfigUpward(startDir: string): Promise<string | null> {
    const checkedDirs: string[] = [];
    let currentDir = startDir;

    while (!this.shouldStopSearch(currentDir)) {
      checkedDirs.push(currentDir);

      // Check if we already know the result for this directory
      const cachedResult = this.directoryToTsConfig.get(currentDir);
      if (cachedResult !== undefined) {
        this.cacheTsConfigResultForDirs(checkedDirs, cachedResult);
        return cachedResult;
      }

      const tsConfigPath = path.join(currentDir, "tsconfig.json");
      // eslint-disable-next-line no-await-in-loop -- nearest-first upward walk: each level consults the per-directory cache before probing, and stops at the first hit instead of statting every ancestor
      const exists = await this.fileExists(tsConfigPath);
      if (exists) {
        this.cacheTsConfigResultForDirs(checkedDirs, tsConfigPath);
        return tsConfigPath;
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break; // Reached filesystem root
      }
      currentDir = parentDir;
    }

    // No tsconfig.json found
    this.cacheTsConfigResultForDirs(checkedDirs, null);
    return null;
  }

  /**
   * Cache the tsconfig.json result for all checked directories
   */
  private cacheTsConfigResultForDirs(
    dirs: string[],
    result: string | null,
  ): void {
    for (const dir of dirs) {
      this.directoryToTsConfig.set(dir, result);
    }
  }

  /**
   * Get parsed path aliases from a tsconfig.json file (cached)
   */
  private async getTsConfigPathAliases(
    tsConfigPath: string,
  ): Promise<Map<string, string>> {
    // Return from cache if already loaded
    const cachedAliases = this.tsConfigPathAliases.get(tsConfigPath);
    if (cachedAliases !== undefined) {
      return cachedAliases;
    }

    // Check if already loading
    const loadingAliasPromise = this.tsConfigLoadPromises.get(tsConfigPath);
    if (loadingAliasPromise !== undefined) {
      return loadingAliasPromise;
    }

    // Start loading and cache the promise
    const loadPromise = this.loadTsConfigPathAliases(tsConfigPath);
    this.tsConfigLoadPromises.set(tsConfigPath, loadPromise);

    try {
      const aliases = await loadPromise;
      this.tsConfigPathAliases.set(tsConfigPath, aliases);
      return aliases;
    } finally {
      this.tsConfigLoadPromises.delete(tsConfigPath);
    }
  }

  /**
   * Load and parse path aliases from a tsconfig.json file
   * Follows the "extends" chain to inherit aliases from parent configs
   */
  private async loadTsConfigPathAliases(
    tsConfigPath: string,
  ): Promise<Map<string, string>> {
    const aliases = new Map<string, string>();
    const visited = new Set<string>();

    await this.loadTsConfigPathAliasesRecursive(tsConfigPath, aliases, visited);

    return aliases;
  }

  /**
   * Recursively load path aliases, following "extends" chain
   */
  private async loadTsConfigPathAliasesRecursive(
    tsConfigPath: string,
    aliases: Map<string, string>,
    visited: Set<string>,
  ): Promise<void> {
    // Prevent infinite loops
    const normalizedPath = path.resolve(tsConfigPath);
    if (visited.has(normalizedPath)) {
      return;
    }
    visited.add(normalizedPath);

    try {
      const content = await fs.readFile(tsConfigPath, "utf-8");
      const tsConfig = parseTsConfig(tsConfigPath, content);
      if (!tsConfig) {
        return;
      }
      const tsConfigDir = path.dirname(tsConfigPath);

      // Parents first, in declaration order: later configs override earlier aliases.
      // A missing parent fails readFile above and is skipped.
      for (const parentPath of resolveExtendsTargets(tsConfigPath, tsConfig.extends)) {
        // eslint-disable-next-line no-await-in-loop -- parents fill the shared alias map and visited set in declaration order: order defines precedence
        await this.loadTsConfigPathAliasesRecursive(parentPath, aliases, visited); // NOSONAR S9382: order defines precedence
      }

      addPathAliases(tsConfig, tsConfigDir, aliases);
    } catch {
      // Gracefully handle missing or invalid tsconfig
      // Silent failure - tsconfig is optional
    }
  }

  /**
   * Resolve path aliases
   */
  private resolveAlias(modulePath: string): string | null {
    for (const [alias, target] of this.pathAliases.entries()) {
      if (modulePath === alias || modulePath.startsWith(alias + "/")) {
        // Replace alias with target path
        const resolved = modulePath.replace(alias, target);
        return resolved;
      }
    }
    return null;
  }

  /**
   * Try different file extensions
   */
  private async resolveWithExtensions(
    requestedPath: string,
  ): Promise<string | null> {
    const extensions = SUPPORTED_FILE_EXTENSIONS;
    // An alias target keeps the `.` and `..` of its specifier (`@/a/../b`): one file, one path key.
    const basePath = path.normalize(requestedPath);

    // Try exact path first
    if (await this.fileExists(basePath)) {
      return normalizePath(basePath);
    }

    // TypeScript's NodeNext/ESM resolution requires import specifiers to carry the
    // *emitted* extension: `./commands/scan.js` is how you import `scan.ts`. Without
    // this remap the source file is never found, and every such edge — including all
    // dynamic imports in an ESM codebase — is silently missing from the graph.
    const emittedToSource = await this.resolveEmittedExtension(basePath);
    if (emittedToSource) {
      return emittedToSource;
    }

    // Try with extensions, then index files
    return (
      (await this.firstExistingFile(extensions.map((ext) => basePath + ext))) ??
      this.firstExistingFile(extensions.map((ext) => path.join(basePath, `index${ext}`)))
    );
  }

  /**
   * First candidate that is a file, in candidate order (normalized). By default, probes stop at the first
   * hit: most imports match their first candidate, and a missed stat throws, which is costly.
   */
  private firstExistingFile(candidates: readonly string[], find = firstNonNull): Promise<string | null> {
    return find(candidates, async (candidate) => ((await this.fileExists(candidate)) ? normalizePath(candidate) : null));
  }

  /**
   * Map an emitted-JavaScript specifier back to the TypeScript source it compiles
   * from: `.js` → `.ts`/`.tsx`, `.mjs` → `.mts`, `.cjs` → `.cts`.
   * Returns null when the specifier carries no such extension.
   */
  private async resolveEmittedExtension(basePath: string): Promise<string | null> {
    const sourceExtensions: Record<string, string[]> = {
      ".js": [".ts", ".tsx"],
      ".jsx": [".tsx"],
      ".mjs": [".mts"],
      ".cjs": [".cts"],
    };
    const emitted = path.extname(basePath).toLowerCase();
    const candidates = sourceExtensions[emitted];
    if (!candidates) {
      return null;
    }

    const withoutExtension = basePath.slice(0, -emitted.length);
    return this.firstExistingFile(candidates.map((extension) => withoutExtension + extension));
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      const stats = await fs.stat(filePath);
      return stats.isFile();
    } catch {
      return false;
    }
  }

  private async resolveRustModule(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    // Only apply to Rust sources and bare/qualified module identifiers (no slashes or leading dot/@/#)
    if (!currentFilePath.endsWith(".rs")) {
      return null;
    }

    if (
      modulePath.startsWith(".") ||
      modulePath.startsWith("@") ||
      modulePath.startsWith("#") ||
      modulePath.startsWith("/")
    ) {
      return null;
    }

    // Accept plain identifiers or path segments separated by '::'
    const isRustLike = /^\w+(?:::\w+)*$/u.test(modulePath);
    if (!isRustLike) {
      return null;
    }

    const fromDir = path.dirname(currentFilePath);
    const moduleRelPath = modulePath.replaceAll("::", path.sep);

    return this.firstExistingFile([
      path.join(fromDir, `${moduleRelPath}.rs`),
      path.join(fromDir, moduleRelPath, "mod.rs"),
    ]);
  }

  private isNodeModule(modulePath: string): boolean {
    // Node modules don't start with . or / or # or @
    // Note: @scoped/packages are handled separately via isPackageJsonAliasCandidate
    return (
      !modulePath.startsWith(".") &&
      !modulePath.startsWith("/") &&
      !modulePath.startsWith("#") &&
      !modulePath.startsWith("@")
    );
  }

  /**
   * Check if module path is a Node.js subpath import (#import)
   */
  private isSubpathImport(modulePath: string): boolean {
    return modulePath.startsWith("#");
  }

  /**
   * Check if module path could be an alias defined in package.json imports
   * This covers @alias patterns like @shared/*, @components/*, etc.
   */
  private isPackageJsonAliasCandidate(modulePath: string): boolean {
    // Match @something/* patterns that could be defined in package.json imports
    return modulePath.startsWith("@");
  }

  /**
   * Check if a file is a Python file
   */
  private isPythonFile(filePath: string): boolean {
    return PYTHON_EXTENSIONS.some(ext => filePath.endsWith(ext));
  }

  /**
   * Check if a path has a file extension
   */
  private hasFileExtension(modulePath: string): boolean {
    const basename = path.basename(modulePath);
    return basename.includes('.') && !basename.startsWith('.');
  }

  /**
   * Check if a path is a Python relative import (.helpers, ..utils, etc.)
   * Python uses . and .. prefixes for relative imports
   */
  private isPythonRelativeImport(modulePath: string): boolean {
    // Starts with . or .. but is not a file path (no /)
    return (modulePath.startsWith('.') || modulePath.startsWith('..')) && 
           !modulePath.includes('/') &&
           modulePath !== '.' && modulePath !== '..';
  }

  /**
   * Resolve Python relative import (.helpers → ./helpers.py, ..utils → ../utils.py)
   */
  private async resolvePythonRelativeImport(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    const target = this.pythonRelativeTarget(currentFilePath, modulePath);
    if (target) {
      const moduleFilePath = target + '.py';
      if (await this.fileExists(moduleFilePath)) {
        return normalizePath(moduleFilePath);
      }
      
      // Try __init__.py
      const initPath = path.join(target, '__init__.py');
      if (await this.fileExists(initPath)) {
        return normalizePath(initPath);
      }
    }

    return null;
  }

  /** The module a Python relative import names, without extension (`..pkg.mod` → ../pkg/mod); null for dots only. */
  private pythonRelativeTarget(currentFilePath: string, modulePath: string): string | null {
    // Count leading dots to determine relative level
    let level = 0;
    while (modulePath[level] === '.') level++;
    const moduleName = modulePath.slice(level);
    if (!moduleName) return null;

    // Navigate up 'level - 1' directories (one dot is current dir)
    let targetDir = path.dirname(currentFilePath);
    for (let i = 1; i < level; i++) {
      targetDir = path.dirname(targetDir);
    }
    // `.pkg.mod` → pkg/mod
    return path.join(targetDir, ...moduleName.split('.'));
  }

  /**
   * Resolve Python module path (utils.database → utils/database.py)
   * Walks up from current file directory to workspace root
   */
  private async resolvePythonModule(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    // Convert module.submodule to module/submodule
    const moduleDirPath = modulePath.replaceAll('.', '/');
    const currentDir = path.dirname(currentFilePath);
    const workspaceRoot = this.workspaceRoot || currentDir;

    // Walk up from current directory to workspace root: module.py then module/__init__.py per level,
    // nearest level first. Absolute imports mostly miss (stdlib, site-packages): probe every level at once.
    const candidates: string[] = [];
    let searchDir = currentDir;
    while (true) {
      candidates.push(
        path.resolve(searchDir, moduleDirPath + '.py'),
        path.resolve(searchDir, moduleDirPath, '__init__.py'),
      );

      // Stop at workspace root
      if (normalizePath(searchDir) === normalizePath(workspaceRoot)) {
        break;
      }

      // Move up one directory
      const parentDir = path.dirname(searchDir);
      if (parentDir === searchDir) {
        // Reached filesystem root
        break;
      }
      searchDir = parentDir;
    }

    return this.firstExistingFile(candidates, firstNonNullConcurrent);
  }

  /**
   * Resolve an import via the nearest package.json imports field
   * Supports both #imports and @alias imports
   */
  private async resolvePackageJsonImport(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    const packageJsonPath = await this.findNearestPackageJson(currentFilePath);
    if (!packageJsonPath) {
      return null;
    }

    const imports = await this.getPackageJsonImports(packageJsonPath);
    const packageDir = path.dirname(packageJsonPath);

    // Try exact match first
    const target = imports.get(modulePath);
    if (target !== undefined) {
      return normalizePath(path.resolve(packageDir, target));
    }

    // Try wildcard match (e.g., #internal/* -> ./src/internal/*)
    for (const [alias, target] of imports.entries()) {
      if (alias.endsWith("/*")) {
        const aliasPrefix = alias.slice(0, -2); // Remove /*
        if (modulePath.startsWith(aliasPrefix + "/")) {
          const suffix = modulePath.slice(aliasPrefix.length + 1); // Get part after prefix/
          const targetPrefix = target.endsWith("/*")
            ? target.slice(0, -2)
            : target;
          const resolved = path.resolve(packageDir, targetPrefix, suffix);
          return normalizePath(resolved);
        }
      }
    }

    return null;
  }

  /**
   * Find the nearest package.json by traversing up from the file's directory
   * Stops at workspaceRoot
   */
  private async findNearestPackageJson(
    filePath: string,
  ): Promise<string | null> {
    const startDir = path.dirname(filePath);

    // Check cache first for this directory
    if (this.directoryToPackageJson.has(startDir)) {
      return this.directoryToPackageJson.get(startDir) ?? null;
    }

    const result = await this.searchPackageJsonUpward(startDir);
    return result;
  }

  /**
   * Search for package.json by traversing up directories
   * Caches results for all checked directories
   */
  private async searchPackageJsonUpward(
    startDir: string,
  ): Promise<string | null> {
    const checkedDirs: string[] = [];
    let currentDir = startDir;

    while (!this.shouldStopSearch(currentDir)) {
      checkedDirs.push(currentDir);

      // Check if we already know the result for this directory
      const cachedResult = this.directoryToPackageJson.get(currentDir);
      if (cachedResult !== undefined) {
        this.cacheResultForDirs(checkedDirs, cachedResult);
        return cachedResult;
      }

      const packageJsonPath = path.join(currentDir, "package.json");
      // eslint-disable-next-line no-await-in-loop -- nearest-first upward walk: each level consults the per-directory cache before probing, and stops at the first hit instead of statting every ancestor
      if (await this.fileExists(packageJsonPath)) {
        this.cacheResultForDirs(checkedDirs, packageJsonPath);
        return packageJsonPath;
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break; // Reached filesystem root
      }
      currentDir = parentDir;
    }

    // No package.json found
    this.cacheResultForDirs(checkedDirs, null);
    return null;
  }

  /**
   * Check if we should stop searching for package.json
   */
  private shouldStopSearch(currentDir: string): boolean {
    return Boolean(
      this.workspaceRoot && currentDir === path.dirname(this.workspaceRoot),
    );
  }

  /**
   * Cache the package.json result for all checked directories
   */
  private cacheResultForDirs(dirs: string[], result: string | null): void {
    for (const dir of dirs) {
      this.directoryToPackageJson.set(dir, result);
    }
  }

  /**
   * Get parsed imports from a package.json file (cached)
   */
  private async getPackageJsonImports(
    packageJsonPath: string,
  ): Promise<Map<string, string>> {
    // Return from cache if already loaded
    const cachedImports = this.packageJsonImports.get(packageJsonPath);
    if (cachedImports !== undefined) {
      return cachedImports;
    }

    // Check if already loading
    const loadingImportPromise = this.packageJsonLoadPromises.get(packageJsonPath);
    if (loadingImportPromise !== undefined) {
      return loadingImportPromise;
    }

    // Start loading and cache the promise
    const loadPromise = this.loadPackageJsonImports(packageJsonPath);
    this.packageJsonLoadPromises.set(packageJsonPath, loadPromise);

    try {
      const imports = await loadPromise;
      this.packageJsonImports.set(packageJsonPath, imports);
      return imports;
    } finally {
      this.packageJsonLoadPromises.delete(packageJsonPath);
    }
  }

  /**
   * Load and parse the imports field from a package.json file
   * Also loads aliases field if present (custom extension for @alias support)
   */
  private async loadPackageJsonImports(
    packageJsonPath: string,
  ): Promise<Map<string, string>> {
    const imports = new Map<string, string>();

    try {
      const content = await fs.readFile(packageJsonPath, "utf-8");
      const packageJson = JSON.parse(content);

      // Load standard Node.js subpath imports (#imports)
      this.parseImportsField(packageJson?.imports, imports);

      // Also check "aliases" field (some projects use this for @scope/package mappings)
      this.parseAliasesField(packageJson?.aliases, imports);
    } catch {
      // Gracefully handle missing or invalid package.json
    }

    return imports;
  }

  /**
   * Parse the imports field from package.json
   */
  private parseImportsField(
    importsField: unknown,
    imports: Map<string, string>,
  ): void {
    if (!importsField || typeof importsField !== "object") {
      return;
    }

    for (const [alias, target] of Object.entries(importsField)) {
      const resolved = this.resolveImportTarget(target);
      if (resolved) {
        imports.set(alias, resolved);
      }
    }
  }

  /**
   * Resolve an import target (handles simple strings and conditional exports)
   */
  private resolveImportTarget(target: unknown): string | null {
    if (typeof target === "string") {
      return target;
    }

    if (typeof target === "object" && target !== null) {
      const obj = target as Record<string, unknown>;
      const resolved = obj.default ?? obj.import ?? obj.require ?? obj.node;
      if (typeof resolved === "string") {
        return resolved;
      }
    }

    return null;
  }

  /**
   * Parse the aliases field from package.json (custom extension)
   */
  private parseAliasesField(
    aliasesField: unknown,
    imports: Map<string, string>,
  ): void {
    if (!aliasesField || typeof aliasesField !== "object") {
      return;
    }

    for (const [alias, target] of Object.entries(aliasesField)) {
      if (typeof target === "string") {
        imports.set(alias, target);
      }
    }
  }

  /**
   * Try to resolve @scope/package as a local workspace package
   * This handles monorepos where @company/auth-lib points to packages/auth-lib
   * Supports:
   * 1. "file:" dependencies in package.json (e.g., "@company/auth-lib": "file:../packages/auth-lib")
   * 2. Common monorepo package locations (packages/, libs/, modules/)
   */
  private async resolveWorkspacePackage(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    if (!modulePath.startsWith("@")) {
      return null;
    }

    // Extract scope and package name: @company/auth-lib -> company, auth-lib
    const regex = /^@([^/]+)\/([^/]+)(\/.*)?$/;
    const match = regex.exec(modulePath);
    if (!match) {
      return null;
    }

    const [, , packageName, subpath] = match;
    const fullPackageName = modulePath.split("/").slice(0, 2).join("/"); // @company/auth-lib

    // Try file: dependency resolution first (from nearest package.json dependencies)
    const fileDependencyDir = await this.resolveFileDependency(
      currentFilePath,
      fullPackageName,
    );
    if (fileDependencyDir) {
      return this.resolvePackageEntry(fileDependencyDir, modulePath, subpath);
    }

    // Fallback: try common monorepo package locations
    if (this.workspaceRoot) {
      const packageDir = await this.findWorkspacePackageDir(packageName);
      if (packageDir) {
        return this.resolvePackageEntry(packageDir, modulePath, subpath);
      }
    }

    return null;
  }

  /**
   * Resolve a workspace package imported by name through the node_modules link
   * the package manager created (npm/yarn/pnpm workspaces): `@scope/lib` or
   * `lib` lands on the package's source files when the link points to a folder
   * inside the workspace root. Installed copies (real folders) stay external.
   */
  private async resolveLinkedWorkspacePackage(
    currentFilePath: string,
    modulePath: string,
  ): Promise<string | null> {
    const match = /^((?:@[^/]+\/)?[^/:]+)(\/.*)?$/.exec(modulePath);
    if (!match || !this.workspaceRoot) {
      return null;
    }
    const [, packageName, subpath] = match;
    // A subpath never leaves its package.
    if (subpath?.split("/").includes("..")) {
      return null;
    }

    let currentDir = path.dirname(currentFilePath);
    while (!this.shouldStopSearch(currentDir)) {
      // eslint-disable-next-line no-await-in-loop -- nearest node_modules wins (Node resolution order); stopping there avoids a realpath per ancestor
      const packageDir = await this.hasNodeModules(currentDir).then((hasNodeModules) =>
        hasNodeModules ? this.linkedPackageDir(path.join(currentDir, "node_modules", packageName)) : null,
      );
      if (packageDir) {
        return this.resolvePackageEntry(packageDir, packageName, subpath);
      }
      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;
    }
    return null;
  }

  /** One stat per directory, so a bare import does not cost a realpath per ancestor and package. */
  private hasNodeModules(dir: string): Promise<boolean> {
    const key = normalizePath(dir);
    let cached = this.nodeModulesDirs.get(key);
    if (!cached) {
      cached = fs.stat(path.join(dir, "node_modules")).then((stats) => stats.isDirectory(), () => false);
      this.nodeModulesDirs.set(key, cached);
    }
    return cached;
  }

  /** Real folder behind a node_modules link when it is a workspace package, else null (cached). */
  private linkedPackageDir(linkPath: string): Promise<string | null> {
    const key = normalizePath(linkPath);
    let cached = this.linkedPackageDirs.get(key);
    if (!cached) {
      cached = this.readLinkedPackageDir(linkPath);
      this.linkedPackageDirs.set(key, cached);
    }
    return cached;
  }

  private async readLinkedPackageDir(linkPath: string): Promise<string | null> {
    try {
      // Both sides through the native realpath (Windows 8.3 short names, macOS /var -> /private/var
      // expanded alike), then re-rooted on the workspace root as given, like every collected file.
      const workspaceRoot = this.workspaceRoot as string;
      const relative = path.relative(await fs.realpath(workspaceRoot), await fs.realpath(linkPath));
      const isWorkspacePackage =
        relative !== "" &&
        !path.isAbsolute(relative) &&
        !relative.split(path.sep).some((segment) => segment === ".." || segment === "node_modules");
      return isWorkspacePackage ? path.join(workspaceRoot, relative) : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve a package that's defined as "file:" dependency in package.json
   * Searches upward through all package.json files to find the dependency
   * In monorepos, file: dependencies may be declared in a parent package.json
   * e.g., "@company/auth-lib": "file:../packages/auth-lib"
   */
  private async resolveFileDependency(
    currentFilePath: string,
    packageName: string,
  ): Promise<string | null> {
    const startDir = path.dirname(currentFilePath);
    let currentDir = startDir;

    // Search upward through all package.json files
    while (!this.shouldStopSearch(currentDir)) {
      const packageJsonPath = path.join(currentDir, "package.json");

      // eslint-disable-next-line no-await-in-loop -- nearest declaring package.json wins; stopping there avoids reading and parsing every ancestor package.json
      const result = await this.fileExists(packageJsonPath).then((exists) =>
        exists ? this.findFileDependencyInPackageJson(packageJsonPath, packageName) : null,
      );
      if (result) {
        return result;
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break; // Reached filesystem root
      }
      currentDir = parentDir;
    }

    return null;
  }

  /**
   * Look for a file: dependency in a package.json file
   */
  private async findFileDependencyInPackageJson(
    packageJsonPath: string,
    packageName: string,
  ): Promise<string | null> {
    try {
      const content = await fs.readFile(packageJsonPath, "utf-8");
      const pkgJson = JSON.parse(content);
      const packageDir = path.dirname(packageJsonPath);

      // Check dependencies, devDependencies, and peerDependencies for file: references
      const allDeps = {
        ...pkgJson.dependencies,
        ...pkgJson.devDependencies,
        ...pkgJson.peerDependencies,
      };

      const depValue = allDeps[packageName];

      if (typeof depValue === "string" && depValue.startsWith("file:")) {
        // Remove "file:" prefix and resolve relative to package.json directory
        const relativePath = depValue.slice(5);
        const absolutePath = path.resolve(packageDir, relativePath);
        const normalized = normalizePath(absolutePath);

        // Verify the directory exists and has a package.json
        const depPackageJson = path.join(absolutePath, "package.json");
        const exists = await this.fileExists(depPackageJson);

        if (exists) {
          return normalized;
        }
      }
    } catch {
      // Ignore errors reading package.json
    }

    return null;
  }

  /**
   * Find the package directory in the workspace
   */
  private async findWorkspacePackageDir(
    packageName: string,
  ): Promise<string | null> {
    const workspaceRoot = this.workspaceRoot;
    if (!workspaceRoot) {
      return null;
    }

    let found = this.workspacePackageDirs.get(packageName);
    if (!found) {
      // Common monorepo package locations (apps/: Turborepo, Nx), then one folder deeper (packages/embeds/embed-core).
      const locations = ["packages", "apps", "libs", "modules"].map((loc) => path.join(workspaceRoot, loc));
      const hasManifest = async (packageDir: string) => ((await this.fileExists(path.join(packageDir, "package.json"))) ? packageDir : null);
      found = firstNonNull(locations.map((loc) => path.join(loc, packageName)), hasManifest).then(async (direct) => {
        if (direct) return direct;
        const groups = await Promise.all(locations.map((loc) => fs.readdir(loc, { withFileTypes: true }).catch(() => [])));
        const nested = groups.flatMap((entries, i) => entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(locations[i], entry.name, packageName)));
        return firstNonNull(nested, hasManifest);
      });
      this.workspacePackageDirs.set(packageName, found);
    }
    return found;
  }

  /**
   * Where a subpath into a folder a tsconfig of the package emits to (outDir, declarationDir) comes from: the rest of the
   * path from the package root, from src/, or from the source folder the output folder is named after
   * (`types/server/routers/_app` from `server/routers/_app`). Empty when the subpath enters no output folder.
   */
  private async emittedSourceSubpaths(packageDir: string, subpath: string): Promise<string[]> {
    let outputs = this.packageOutputDirs.get(packageDir);
    if (!outputs) {
      outputs = this.readOutputDirs(packageDir);
      this.packageOutputDirs.set(packageDir, outputs);
    }
    const posixSubpath = normalizePath(subpath).replace(/^\//, "");
    return (await outputs).flatMap((dir) => {
      if (!posixSubpath.startsWith(`${dir}/`)) return [];
      const rest = posixSubpath.slice(dir.length + 1);
      return [rest, `src/${rest}`, `${path.posix.basename(dir)}/${rest}`];
    });
  }

  /** The output folders (outDir, declarationDir) the tsconfig*.json files of a package declare, package-relative. */
  private async readOutputDirs(packageDir: string): Promise<string[]> {
    const names = await fs.readdir(packageDir).catch(() => []);
    const dirs = await Promise.all(names.filter((name) => /^tsconfig.*\.json$/.test(name)).map(async (name) => {
      const file = path.join(packageDir, name);
      const config = parseTsConfig(file, await fs.readFile(file, "utf-8").catch(() => ""));
      return [config?.compilerOptions?.declarationDir, config?.compilerOptions?.outDir]
        .filter((dir): dir is string => typeof dir === "string")
        .map((dir) => path.posix.normalize(normalizePath(dir)).replace(/\/$/, ""));
    }));
    return [...new Set(dirs.flat())].filter((dir) => dir !== "." && !dir.startsWith(".."));
  }

  /**
   * Resolve the entry point of a workspace package
   */
  private async resolvePackageEntry(
    packageDir: string,
    modulePath: string,
    subpath?: string,
  ): Promise<string | null> {
    const packageJsonPath = path.join(packageDir, "package.json");

    try {
      const content = await fs.readFile(packageJsonPath, "utf-8");
      const pkgJson = JSON.parse(content);

      // Verify this is the right package
      // Package can be named @scope/package or just package (for file: dependencies)
      const expectedName = modulePath.split("/").slice(0, 2).join("/"); // @company/auth-lib
      const shortName = modulePath.split("/").slice(1, 2).join("/"); // auth-lib
      const pkgName = pkgJson.name as string;

      // Accept if package name matches either the full scoped name or just the short name
      if (pkgName !== expectedName && pkgName !== shortName) {
        return null;
      }

      // Handle subpath imports; a subpath never leaves its package.
      if (subpath?.split("/").includes("..")) {
        return null;
      }
      if (subpath) {
        const srcDir = pkgJson.source ? path.dirname(pkgJson.source) : "src";
        // The package root, as Node resolves a subpath when there is no `exports`, then the source folder; a subpath into
        // a tsconfig output folder (declarationDir "types/server") lands on the source it is emitted from.
        const candidates = [subpath, path.join(srcDir, subpath), ...(await this.emittedSourceSubpaths(packageDir, subpath))];
        return firstNonNull(candidates, (candidate) => this.resolveWithExtensions(path.join(packageDir, candidate)));
      }

      // Try common entry points
      return this.findPackageEntryPoint(packageDir, pkgJson);
    } catch {
      return null;
    }
  }

  /**
   * Find the entry point of a package
   */
  private async findPackageEntryPoint(
    packageDir: string,
    pkgJson: Record<string, unknown>,
  ): Promise<string | null> {
    const main =
      (pkgJson.main as string) || (pkgJson.module as string) || "index";

    const entryPoints = [
      path.join(packageDir, "src", "index"),
      path.join(packageDir, main),
      path.join(packageDir, "index"),
    ];

    // Only stats behind each entry point: probe them concurrently, keep the first in priority order.
    const resolved = await Promise.all(entryPoints.map((entry) => this.resolveWithExtensions(entry)));
    return resolved.find((entry) => entry !== null) ?? null;
  }
}

/** Alias-map key of the explicit baseUrl folder of a config chain; no specifier can equal or start with it. */
const BASE_URL_KEY = "\0baseUrl";

/** Add a config's "paths" (first target only) to the alias map, resolved against its baseUrl, and its explicit baseUrl. */
function addPathAliases(tsConfig: TsConfigJson, tsConfigDir: string, aliases: Map<string, string>): void {
  if (typeof tsConfig.compilerOptions?.baseUrl === "string") {
    aliases.set(BASE_URL_KEY, normalizePath(path.resolve(tsConfigDir, tsConfig.compilerOptions.baseUrl)));
  }
  const paths = tsConfig.compilerOptions?.paths;
  if (!paths || typeof paths !== "object") {
    return;
  }
  const baseUrl = typeof tsConfig.compilerOptions?.baseUrl === "string" ? tsConfig.compilerOptions.baseUrl : ".";
  for (const [alias, targets] of Object.entries(paths)) {
    const target: unknown = Array.isArray(targets) ? targets[0] : undefined;
    if (typeof target === "string" && target) {
      // Strip trailing /* from both sides; resolve relative to the declaring config
      aliases.set(alias.replace(/\/\*$/, ""), normalizePath(path.resolve(tsConfigDir, baseUrl, target.replace(/\/\*$/, ""))));
    }
  }
}
