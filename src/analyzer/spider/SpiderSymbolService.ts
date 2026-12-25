import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { mapWithConcurrency } from '../../shared/concurrency';
import { SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS } from '../../shared/constants';
import { getLogger } from '../../shared/logger';
import { AstWorkerHost } from '../ast/AstWorkerHost';
import type { SymbolAnalysisCache } from '../cache/SymbolAnalysisCache';
import { Cache } from '../Cache';
import { FileReader } from '../FileReader';
import { LanguageService } from '../LanguageService';
import { SourceFileCollector } from '../SourceFileCollector';
import { createNestedGitignoreMatcher, type IgnoreMatcher } from '../SourceFileFilters';
import { SymbolDependencyHelper } from '../SymbolDependencyHelper';
import type { Dependency, ReferencingFile, SpiderConfig, SymbolDependency, SymbolInfo } from '../types';
import { SpiderError, SpiderErrorCode, isProjectLink, normalizePath } from '../types';
import { isInIgnoredDirectory } from '../utils/PathPredicates';
import { PathResolver } from '../utils/PathResolver';
import { importBindings, namespaceUse, type ImportBinding, type NamespaceUse } from '../utils/namespaceUsage';
import { extractFilePath } from '../utils/PathExtractor';
import { resolveTargets } from '../utils/resolveFileImports';
import { isPythonOrRust, namesModule, pythonStarExports, readImportBindings } from '../utils/pyRsImports';
import { mayReExport, readModuleReExports, type ModuleReExports, type ReExportTarget } from '../utils/reExports';
import { DEFAULT_ONLY, findDeclaration, type DeclarationReads } from '../utils/declarations';
import { getRelativePath } from '../../shared/path';
import { isPathWithinRootCanonical, toWorkspaceRelativePath } from '../../shared/pathSecurity';
import { classifyUnused, codeForNames, EVIDENCE_PATHS, inDeepImportedPackage, isGeneratedFile, isMigrationFile, isTestFile, runsAsProgram, loadsReaching, namedAgain, rustQualifiedUse, type DeadCodeConfidence, type ExcludedExport, type ExcludedFile, type UnreferencedFile, type UnusedSymbol } from '../deadcode/deadCodeConfidence';
import { declaredReason, isDeployCommandReason, type DeclaredEntryPoints } from '../deadcode/declaredEntryPoints';
import { DeadCodeTextIndex, type WorkspaceTextFacts } from '../deadcode/DeadCodeTextIndex';
import { NAME_USE_FILE, SpiderNameUseScan, withoutGraphFields, type NameUseContext } from './SpiderNameUseScan';
import { CSharpSymbolGraph, newSymbolRequest, type SymbolRequest } from './SpiderCSharpSymbols';
import { MAX_DEPENDENT_FILES, limitError } from '../languages/csharpLimits';
import { cascadeConfidence, deadByCascade } from '../deadcode/deadCodeCascade';
import { FRAMEWORK_ROUTE, isFrameworkRoute } from '../deadcode/frameworkRoutes';

const log = getLogger('SpiderSymbolService');

type SymbolGraph = { symbols: SymbolInfo[]; dependencies: SymbolDependency[] };
export type { SymbolRequest };
export { newSymbolRequest };

/** Symbol id of the code at file scope (module-level statements), as the language analyzers write it. */
const fileScopeId = (filePath: string) => `${filePath}:(file)`;

/**
 * The internal export graph (TS/JS only: ts-morph) plus the same-file calls of the symbol graph, which every
 * analyzer reports, and an edge from each class, type or function to its members: a Python or Rust export
 * called by another export, by a method of a used class, or at file scope, is reached through it.
 */
function withSameFileCalls(
  internalGraph: Map<string, Set<string>>,
  symbols: readonly SymbolInfo[],
  dependencies: readonly SymbolDependency[],
  target: string,
): Map<string, Set<string>> {
  const link = (from: string, to: string) => {
    if (from === to) return;
    let callees = internalGraph.get(from);
    if (!callees) {
      callees = new Set();
      internalGraph.set(from, callees);
    }
    callees.add(to);
  };
  for (const symbol of symbols) {
    if (symbol.parentSymbolId) link(normalizePath(symbol.parentSymbolId), normalizePath(symbol.id));
  }
  for (const dep of dependencies) {
    if (normalizePath(dep.targetFilePath) === target) link(normalizePath(dep.sourceSymbolId), normalizePath(dep.targetSymbolId));
  }
  return internalGraph;
}

/** Which referencing files count as consumers, and the barrel usage computed with that filter. */
interface ConsumerFilter {
  accept: (filePath: string) => boolean;
  barrelUsage: Map<string, Promise<Set<string>>>;
}

/** One file's exports and what the unused-export check reads about them. */
interface ExportsOfFile {
  target: string;
  graph: SymbolGraph;
  referencingFiles: Dependency[];
  internalGraph: Map<string, Set<string>>;
  /** Why an export counts as used though no file imports it (a manifest declares it, a framework loads it), memoized */
  entryReason: (symbol: SymbolInfo) => Promise<string | undefined>;
}

/** A JSX or Vue default export may be a framework entry point with no in-workspace importer. */
const FRAMEWORK_DEFAULT_EXPORT = 'convention:framework-default-export';

/** Shared by every target of a dead-code scan: each file's re-exports and the workspace's computed loads read once. */
export interface DeadCodeContext extends NameUseContext {
  reExportMemo: ReExportMemo;
  /** How a barrel's consumers use its exports, per consumer filter: the same for every target of a scan. */
  barrelUsage?: { production: Map<string, Promise<Set<string>>>; all: Map<string, Promise<Set<string>>> };
  textFacts?: Promise<WorkspaceTextFacts>;
  /** Unused exports left out of the result, and why; filled when set */
  excluded?: ExcludedExport[];
}

/** One traced dependency: `line` is 1-based; `relation` is set for a runtime reference that is not a call. */
export interface TraceCallEntry {
  depth: number;
  callerSymbolId: string;
  calledSymbolId: string;
  calledFilePath: string;
  resolvedFilePath: string | null;
  line?: number;
  relation?: NonNullable<SymbolDependency['relation']>;
}

/** JS/TS modules, whose barrels and default exports `findDeclaration` follows. */
const JS_TS_MODULE = /\.[cm]?[jt]sx?$/i;
const VUE_FILE = /\.vue$/i;
const SVELTE_FILE = /\.svelte$/i;
// `vercel.ts` (Vercel), `codegen.ts` (graphql-codegen), `serverless.ts` and `.<tool>rc.ts` files are configs loaded by name like a `*.config.ts`.
const CONFIG_FILE = /(?:\.config|(?:^|\/)(?:vercel|codegen|serverless|\.[\w-]+rc))\.[cm]?[jt]s$/i;
const MIGRATION = 'convention:migration';
const TYPE_DECLARATION = /\.d\.[cm]?ts$/i;
const PYTHON_FILE = /\.pyi?$/i;
const RUST_FILE = /\.rs$/i;
const CSHARP_FILE = /\.cs$/i;

const SYMBOL_ANALYSIS_EXTENSIONS: ReadonlySet<string> = new Set(SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS);

export type ReferencingFilesProvider = (targetPath: string) => Promise<Dependency[]>;

/** Files whose unused exports `scanDeadCode` computes at once. */
const DEAD_CODE_SCAN_CONCURRENCY = 8;

/** Referencing files of a C# `getSymbolDependents` analysed at once. */
const DEPENDENTS_CONCURRENCY = 8;

/** Per-file re-exports read once; shared by every target of a scan. */
type ReExportMemo = Map<string, Promise<ModuleReExports>>;

/** Names a file takes from the changed files; `all` when any name of it may be one. */
type TakenNames = 'all' | Set<string>;
/** `star` for `export *`; no `imported` for a namespace (`export * as ns`), which takes any name. */
type OnwardExport = 'star' | { imported?: string; exported: string };
interface ImporterWalk {
  taken: Map<string, TakenNames>;
  found: Set<string>;
  reExportMemo: ReExportMemo;
  resolvedMemo: Map<string, Promise<Map<string, OnwardExport[]>>>;
}
/** Files looked at in parallel by a grouped importer search. */
const IMPORTER_SEARCHES = 8;

/** Adds `names` to what `filePath` takes; whether that is more than before. */
function addTaken(taken: Map<string, TakenNames>, filePath: string, names: TakenNames): boolean {
  const known = taken.get(filePath);
  if (known === 'all') return false;
  if (names === 'all') {
    taken.set(filePath, 'all');
    return true;
  }
  const merged = new Set([...known ?? [], ...names]);
  taken.set(filePath, merged);
  return merged.size > (known?.size ?? 0);
}

/**
 * Single responsibility: symbol-level analysis/features built on top of file analysis
 * (drill-down, unused exports, dependents, execution tracing).
 */
export class SpiderSymbolService {
  constructor(
    private readonly astWorkerHost: AstWorkerHost,
    private readonly symbolCache: Cache<SymbolGraph>,
    private readonly fileReader: FileReader,
    private readonly resolver: PathResolver,
    private readonly symbolDependencyHelper: SymbolDependencyHelper,
    private readonly getConfig: () => SpiderConfig,
    private readonly findReferencingFiles: ReferencingFilesProvider,
    private readonly languageService: LanguageService
  ) {
    this.textIndex = new DeadCodeTextIndex(fileReader);
    this.csharp = new CSharpSymbolGraph({
      readFile: (file) => fileReader.readFile(file),
      analyze: (key, content) => this.analyzeContent(key, content),
      resolve: (from, specifier) => this.resolveDependencyTarget(from, specifier),
      languageService,
      rootDir: () => getConfig().rootDir,
    });
    this.nameUseScan = new SpiderNameUseScan({
      analyze: (file, content) => this.analyzeContent(normalizePath(file), content),
      fileReader,
      findReferencingFiles,
      getConfig,
    });
  }

  private readonly textIndex: DeadCodeTextIndex;
  /** `.cs` symbol graphs: bound on demand, never kept in the LRU cache (their edges depend on other files). */
  private readonly csharp: CSharpSymbolGraph;
  /** Go: unused exports read by name (ADR-699) */
  private readonly nameUseScan: SpiderNameUseScan;
  /** AST analyses persisted across runs, keyed by content hash; null analyzes every file. */
  private analysisCache: SymbolAnalysisCache | null = null;
  /** Module resolutions shared by the targets of a running dead-code scan, which reads one snapshot. */
  private scanResolutions: Map<string, Promise<string | null>> | undefined;
  /** Dependency targets resolved during the running dead-code scan (resolveDependencyTarget). */
  private scanDependencyResolutions: Map<string, Promise<string[]>> | undefined;
  /** Edge indexes by target name, keyed by graph object so an evicted or rebuilt graph drops its index. */
  private readonly edgeIndexes = new WeakMap<SymbolGraph, Map<string, SymbolDependency[]>>();

  /** @param request what one scan shares across its calls (C# target files read once, capped); omitted: this call alone. */
  async getSymbolGraph(filePath: string, request?: SymbolRequest): Promise<SymbolGraph> {
    if (!path.isAbsolute(filePath)) {
      try {
        const maybeResolved = await this.resolveModuleSpecifier(this.getConfig().rootDir, filePath);
        if (maybeResolved) {
          filePath = maybeResolved;
        }
      } catch {
        // ignore
      }
    }

    const key = normalizePath(filePath);
    // The AST worker parses every non-Python/Rust file with ts-morph, so other
    // languages (Go, C#, Java...) would yield bogus TypeScript symbols.
    if (this.isAstUnsupportedFile(key)) {
      return { symbols: [], dependencies: [] };
    }
    if (CSHARP_FILE.test(key)) return this.csharpGraph(filePath, key, request ?? newSymbolRequest());
    const cached = this.symbolCache.get(key);
    if (cached) {
      return cached;
    }

    try {
      const content = await this.fileReader.readFile(filePath);
      const result = await this.analyzeContent(key, content);
      
      // Resolve targetFilePath in dependencies from module specifier to absolute path
      // This is critical for cross-platform path comparison in verifyDependencyUsage
      // Use language-specific resolver (Python, TypeScript, etc.), once per specifier: a file's
      // dependencies repeat the specifier of each import they come through.
      const resolutions = new Map<string, Promise<string[]>>();
      const resolveOnce = (specifier: string): Promise<string[]> => {
        let resolved = resolutions.get(specifier);
        if (!resolved) {
          resolved = this.resolveDependencyTarget(key, specifier);
          resolutions.set(specifier, resolved);
        }
        return resolved;
      };
      const resolvedDependencies = (await Promise.all(
        result.dependencies.map(async (dep) => {
          try {
            const targets = await resolveOnce(dep.targetFilePath);
            // One name can be declared in several files (a `partial` type): each part is used.
            if (targets.length > 0) {
              return targets.map((resolved) => {
                const targetFilePath = normalizePath(resolved);
                const symbolName = this.symbolDependencyHelper.extractSymbolName(dep.targetSymbolId);
                return {
                  ...dep,
                  targetFilePath,
                  targetSymbolId: this.symbolDependencyHelper.buildUsedSymbolId(targetFilePath, symbolName),
                };
              });
            }
          } catch {
            // If resolution fails, keep original module specifier
          }
          return [dep];
        })
      )).flat();

      const resolvedResult = {
        symbols: result.symbols,
        dependencies: resolvedDependencies,
      };
      
      this.symbolCache.set(key, resolvedResult);
      return resolvedResult;
    } catch (error) {
      const spiderError = SpiderError.fromError(error, filePath);
      log.error('Symbol analysis failed:', spiderError.toUserMessage());
      if (spiderError.isRecoverable()) {
        return { symbols: [], dependencies: [] };
      }
      throw spiderError;
    }
  }

  private async csharpGraph(filePath: string, key: string, request: SymbolRequest): Promise<SymbolGraph> {
    try {
      return await this.csharp.build(filePath, key, request);
    } catch (error) {
      const spiderError = SpiderError.fromError(error, filePath);
      log.error('Symbol analysis failed:', spiderError.toUserMessage());
      // Only a file that is gone or closed has no symbols; a limit or a parse failure is an error, never an empty graph.
      if (spiderError.code === SpiderErrorCode.FILE_NOT_FOUND || spiderError.code === SpiderErrorCode.PERMISSION_DENIED) {
        return { symbols: [], dependencies: [] };
      }
      throw spiderError;
    }
  }

  /** A request to share across the `getSymbolGraph` calls of one scan: target files read once, at most `MAX_TARGET_FILES_PER_REQUEST`. */
  newSymbolRequest(): SymbolRequest {
    return newSymbolRequest();
  }

  /** The exported symbols of a file, as the unused-export check counts them (Go read by its own analyzer, ADR-699). */
  async getExportedSymbols(filePath: string): Promise<SymbolInfo[]> {
    const key = normalizePath(filePath);
    return (await this.listedSymbols(key)).filter((symbol) => symbol.isExported).map((symbol) => withoutGraphFields(symbol));
  }

  /** The symbols of a file without its cross-file edges: a `.go`, `.java` or `.cs` file is not resolved against the others (that is `getSymbolGraph`). */
  private async listedSymbols(filePath: string): Promise<SymbolInfo[]> {
    const key = normalizePath(filePath);
    const { symbols } = NAME_USE_FILE.test(key) ? await this.analyzeContent(key, await this.fileReader.readFile(key)) : await this.getSymbolGraph(filePath);
    return symbols;
  }

  useAnalysisCache(cache: SymbolAnalysisCache | null): void {
    this.analysisCache = cache;
  }

  private async analyzeContent(key: string, content: string): Promise<SymbolGraph> {
    const cached = this.analysisCache?.getGraph(key, content);
    if (cached) return cached;
    const result = await this.astWorkerHost.analyzeFile(key, content);
    this.analysisCache?.setGraph(key, content, result);
    return result;
  }

  /**
   * A dependency's specifier resolved by its file's language analyzer, null when it resolves to no file. A
   * dead-code scan reads each (file, specifier) once: the symbol graphs of a scan's files outlive the LRU cache.
   */
  private resolveDependencyTarget(fromFilePath: string, specifier: string): Promise<string[]> {
    const resolveNow = async () => {
      try {
        const targets = await resolveTargets(this.languageService.getAnalyzer(fromFilePath), fromFilePath, specifier);
        return targets.flatMap(({ path: target }) => (target ? [target] : []));
      } catch {
        return [];
      }
    };
    const memo = this.scanDependencyResolutions;
    if (!memo) return resolveNow();
    const key = `${normalizePath(fromFilePath)}\0${specifier}`;
    let resolved = memo.get(key);
    if (!resolved) {
      resolved = resolveNow();
      memo.set(key, resolved);
    }
    return resolved;
  }

  private async internalExportGraph(key: string, content: string): Promise<Map<string, Set<string>>> {
    const cached = this.analysisCache?.getInternalGraph(key, content);
    if (cached) return cached;
    const graph = await this.astWorkerHost.getInternalExportDependencyGraph(key, content);
    this.analysisCache?.setInternalGraph(key, content, graph);
    return graph;
  }

  /**
   * Unused exports of a file, each with its confidence and reasons (`deadCodeConfidence.ts`). An export only
   * test files use is listed too, at `medium`. `context` lets a workspace scan read each file's re-exports and
   * the workspace's computed loads once across all its targets.
   */
  async findUnusedSymbols(filePath: string, scanContext?: DeadCodeContext): Promise<UnusedSymbol[]> {
    const context: DeadCodeContext = scanContext ?? { reExportMemo: new Map() };
    // Go: an analysis failure propagates, so a scan counts the file as skipped rather than clean (ADR-699).
    if (NAME_USE_FILE.test(filePath)) {
      return this.nameUseScan.findUnused(normalizePath(filePath), context, (await this.workspaceTextFacts(context)).entryPoints, context.excluded);
    }
    try {
      const target = normalizePath(filePath);
      if (SVELTE_FILE.test(target)) return [];
      const { symbols, dependencies } = await this.getSymbolGraph(target);
      const exportedSymbols = symbols.filter((s) => s.isExported);
      if (exportedSymbols.length === 0) {
        return [];
      }

      const referencingFiles = await this.findReferencingFiles(target);
      const content = await this.fileReader.readFile(target);
      const internalGraph = withSameFileCalls(await this.internalExportGraph(target, content), symbols, dependencies, target);
      const textFacts = this.workspaceTextFacts(context);
      const { entryPoints, packageDeepImport, frameworksByPackage } = await textFacts;
      const publishedDeepImport = inDeepImportedPackage(target, packageDeepImport);
      const loadedByConvention = this.conventionReason(target, frameworksByPackage);
      const generated = isGeneratedFile(content);
      const reasons = new Map<string, Promise<string | undefined>>();
      const entryReason = (symbol: SymbolInfo): Promise<string | undefined> => {
        let reason = reasons.get(symbol.id);
        if (!reason) {
          reason = loadedByConvention
            ? Promise.resolve(loadedByConvention)
            : this.entryReason(target, content, symbol, referencingFiles, entryPoints, context.reExportMemo);
          reasons.set(symbol.id, reason);
        }
        return reason;
      };
      const exports: ExportsOfFile = { target, graph: { symbols: exportedSymbols, dependencies }, referencingFiles, internalGraph, entryReason };
      // A test file's own helpers are used by tests by design: every importer counts for it.
      const targetIsTest = isTestFile(this.relativeToRoot(target));
      context.barrelUsage ??= { production: new Map(), all: new Map() };
      const everyFile: ConsumerFilter = { accept: () => true, barrelUsage: context.barrelUsage.all };
      const inProduction: ConsumerFilter = targetIsTest
        ? everyFile
        : { accept: (p) => !isTestFile(this.relativeToRoot(p)), barrelUsage: context.barrelUsage.production };
      const production = await this.unusedExports(exports, context.reExportMemo, inProduction);
      context.excluded?.push(...production.excluded.map(({ symbol, reason }) => ({ filePath: target, name: symbol.name, kind: symbol.kind, line: symbol.line, reason })));
      const unusedInProduction = await this.withoutRustQualifiedUse(target, content, production.unused, textFacts);
      if (unusedInProduction.length === 0) return [];
      const unusedAnywhere = targetIsTest
        ? new Set(unusedInProduction.map((s) => s.id))
        : new Set((await this.unusedExports(exports, context.reExportMemo, everyFile)).unused.map((s) => s.id));

      const dynamicLoads = await this.dynamicLoadsReaching(target, referencingFiles, textFacts);
      const code = codeForNames(target, content);
      // What a decorated definition calls is as live as the definition a decorator registers.
      const decorated = this.expandUsedSymbolsViaInternalGraph(new Set(exportedSymbols.filter((s) => s.isDecorated).map((s) => s.id)), internalGraph);
      return await Promise.all(
        unusedInProduction.map(async (symbol) => ({
          ...symbol,
          ...classifyUnused({
            importers: await this.consumersOf(target, symbol, referencingFiles, context.reExportMemo),
            testOnlyUse: !unusedAnywhere.has(symbol.id),
            testFile: targetIsTest,
            decorated: decorated.has(symbol.id),
            nameWrittenElsewhere: await this.rustNameWrittenElsewhere(target, symbol, textFacts),
            namedInOwnFile: namedAgain(code, symbol.name),
            publishedDeepImport,
            generated,
            dynamicLoads,
          }),
        }))
      );
    } catch (error) {
      const spiderError = SpiderError.fromError(error, filePath);
      log.error('Find unused symbols failed:', spiderError.toUserMessage());
      return [];
    }
  }

  /**
   * Exports no file `accept`s uses: directly, through a barrel or through the file's own code. An export a manifest
   * declares or a framework loads (`entryReason`), and what it calls, is `excluded` instead, with the reason.
   */
  private async unusedExports(
    exports: ExportsOfFile,
    reExportMemo: ReExportMemo,
    filter: ConsumerFilter
  ): Promise<{ unused: SymbolInfo[]; excluded: Array<{ symbol: SymbolInfo; reason: string }> }> {
    const { target, graph, internalGraph } = exports;
    const referencingFiles = exports.referencingFiles.filter((ref) => filter.accept(ref.path));
    const usedSymbolIds = await this.collectUsedSymbolIds(referencingFiles, target);
    // A namespace import used as a whole (`import * as ns` passed on, a dynamic import's module object) may read every export.
    if (usedSymbolIds.has(this.symbolDependencyHelper.buildUsedSymbolId(target, '*'))) return { unused: [], excluded: [] };
    // Code at file scope runs when the module loads: what it calls is used.
    for (const id of internalGraph.get(fileScopeId(target)) ?? []) usedSymbolIds.add(id);
    this.addJsxConsumers(target, graph, usedSymbolIds);
    // `import Panel from` uses the default export, listed under its declared name.
    const defaultExport = graph.symbols.find((s) => s.isDefaultExport);
    if (defaultExport && usedSymbolIds.has(this.symbolDependencyHelper.buildUsedSymbolId(target, 'default'))) {
      usedSymbolIds.add(defaultExport.id);
    }
    await this.addSymbolsUsedThroughBarrels(target, graph.symbols, referencingFiles, usedSymbolIds, reExportMemo, filter);
    const usedWithClosure = this.expandUsedSymbolsViaInternalGraph(usedSymbolIds, internalGraph);
    const unused = graph.symbols.filter((s) => !usedWithClosure.has(s.id));
    const reasons = await Promise.all(unused.map((symbol) => exports.entryReason(symbol)));
    const seeds = new Map(unused.flatMap((symbol, i) => (reasons[i] ? [[symbol.id, reasons[i]] as const] : [])));
    if (seeds.size === 0) return { unused, excluded: [] };
    // What an entry point calls is used too: it inherits the reason of the first entry point that reaches it.
    const reasonById = new Map<string, string>();
    for (const [id, reason] of seeds) {
      for (const reached of this.expandUsedSymbolsViaInternalGraph(new Set([id]), internalGraph)) {
        if (!reasonById.has(reached)) reasonById.set(reached, reason);
      }
    }
    const excluded = unused.flatMap((symbol) => {
      const reason = reasonById.get(symbol.id);
      return reason ? [{ symbol, reason }] : [];
    });
    return { unused: unused.filter((s) => !reasonById.has(s.id)), excluded };
  }

  /**
   * Why `symbol` counts as used though no file imports it: a JSX/Vue default export (a framework may load it), or a
   * manifest declares it, its file, or a barrel that re-exports it (`export *`, `from x import *`, `pub use`).
   */
  private async entryReason(
    target: string,
    content: string,
    symbol: SymbolInfo,
    referencingFiles: Dependency[],
    entryPoints: DeclaredEntryPoints,
    reExportMemo: ReExportMemo
  ): Promise<string | undefined> {
    if (isFrameworkDefault(target, symbol)) return FRAMEWORK_DEFAULT_EXPORT;
    if (entryPoints.size === 0 || (RUST_FILE.test(target) && restrictedRustItem(content, symbol))) return undefined;
    const names = symbol.isDefaultExport && symbol.name !== 'default' ? [symbol.name, 'default'] : [symbol.name];
    const direct = names.map((name) => declaredReason(entryPoints, target, name)).find(Boolean);
    if (direct) return direct;
    // No referencer re-exports anything (the common case): there is no barrel chain to follow.
    const modules = await Promise.all(referencingFiles.map((ref) => this.moduleReExports(ref.path, reExportMemo)));
    if (modules.every((m) => m.reExports.length === 0 && m.namespaces.length === 0)) return undefined;
    const chain = (await Promise.all(names.map((name) => this.collectReexportAliases(target, name, reExportMemo, true)))).flat();
    const namespaces = await this.collectNamespaceAliases(modules, target, reExportMemo);
    return [...chain, ...namespaces].map((alias) => declaredReason(entryPoints, alias.filePath, alias.name)).find(Boolean);
  }

  private relativeToRoot(filePath: string): string {
    return getRelativePath(filePath, this.getConfig().rootDir);
  }

  /**
   * Workspace-relative files that import `target` or a barrel re-exporting `symbol`, the barrels of that chain
   * excluded: an export only re-exported by barrels nobody imports has no importer.
   */
  private async consumersOf(target: string, symbol: SymbolInfo, referencingFiles: Dependency[], reExportMemo: ReExportMemo): Promise<string[]> {
    // No referencer re-exports anything (the common case): there is no barrel chain to follow.
    const modules = await Promise.all(referencingFiles.map((ref) => this.moduleReExports(ref.path, reExportMemo)));
    const reExported = modules.some((m) => m.reExports.length > 0 || m.namespaces.length > 0);
    const names = symbol.isDefaultExport && symbol.name !== 'default' ? [symbol.name, 'default'] : [symbol.name];
    const chain = reExported ? (await Promise.all(names.map((name) => this.collectReexportAliases(target, name, reExportMemo, true)))).flat() : [];
    const barrels = new Set([target, ...chain.map((alias) => alias.filePath)]);
    const viaBarrels = await Promise.all([...barrels].filter((barrel) => barrel !== target).map((barrel) => this.findReferencingFiles(barrel)));
    const consumers = new Set<string>();
    for (const ref of [...referencingFiles, ...viaBarrels.flat()]) {
      const refPath = normalizePath(ref.path);
      if (!barrels.has(refPath)) consumers.add(this.relativeToRoot(refPath));
    }
    return [...consumers].sort((a, b) => a.localeCompare(b));
  }

  /** The workspace text facts, read once per scan (and per single-file check). */
  private workspaceTextFacts(context: DeadCodeContext): Promise<WorkspaceTextFacts> {
    context.textFacts ??= this.textIndex.collect(this.getConfig().rootDir, this.getConfig().excludeNodeModules ?? true);
    return context.textFacts;
  }

  /** A Rust export a qualified path reaches (`module::name`, an inline `mod`) is used, even from a file that never imports it. */
  private async withoutRustQualifiedUse(target: string, content: string, unused: SymbolInfo[], textFacts: Promise<WorkspaceTextFacts>): Promise<SymbolInfo[]> {
    if (!RUST_FILE.test(target) || unused.length === 0) return unused;
    const { rustPaths } = await textFacts;
    return unused.filter((symbol) => !rustQualifiedUse(target, content, symbol.name, rustPaths));
  }

  /**
   * Whether another Rust file writes the export's name: the Rust symbol analysis does not see type uses,
   * `Type::new()` or nested grouped `use`, so such an export may be used.
   */
  private async rustNameWrittenElsewhere(target: string, symbol: SymbolInfo, textFacts: Promise<WorkspaceTextFacts>): Promise<boolean> {
    return RUST_FILE.test(target) && ((await textFacts).rustTokenFiles.get(symbol.name) ?? 0) >= 2;
  }

  /**
   * Computed loads (`import(name)`, `importlib.import_module(name)`) of the workspace that may reach `target`, plus
   * the Python importers of `target` that read attributes by computed name (`getattr(mod, name)`).
   */
  private async dynamicLoadsReaching(target: string, referencingFiles: Dependency[], textFacts: Promise<WorkspaceTextFacts>): Promise<string[]> {
    const { loads, computedAttributeReaders } = await textFacts;
    const reaching = loadsReaching(target, loads);
    if (!PYTHON_FILE.test(target)) return reaching;
    const getattrImporters = referencingFiles
      .filter((ref) => computedAttributeReaders.has(normalizePath(ref.path)))
      .map((ref) => `${this.relativeToRoot(ref.path)}:getattr`);
    return [...reaching, ...getattrImporters];
  }

  private addJsxConsumers(filePath: string, graph: SymbolGraph, used: Set<string>): void {
    // Same-file JSX consumers count too; self references alone do not establish a consumer.
    for (const dep of graph.dependencies) {
      if (dep.relation === "REFERENCES" && normalizePath(dep.targetFilePath) === filePath && normalizePath(dep.sourceSymbolId) !== normalizePath(dep.targetSymbolId)) {
        used.add(normalizePath(dep.targetSymbolId));
      }
    }
  }

  /**
   * A consumer behind a barrel targets the barrel's id, never the declaring file's. Marks each
   * exported symbol used when any `(barrel, name)` alias of it, or a namespace re-export of the
   * whole file (`export * as ns`), is imported by a file other than the barrel itself.
   * A namespace alias credits only the members its consumers access (`ns.name`); a use of the
   * namespace as a whole credits every member, so live code is never reported.
   */
  private async addSymbolsUsedThroughBarrels(
    target: string,
    exportedSymbols: SymbolInfo[],
    referencingFiles: Dependency[],
    usedSymbolIds: Set<string>,
    reExportMemo: ReExportMemo,
    filter: ConsumerFilter
  ): Promise<void> {
    // Most files are only imported by plain consumers: nothing to follow unless a referencer re-exports.
    const modules = await Promise.all(referencingFiles.map((ref) => this.moduleReExports(ref.path, reExportMemo)));
    if (modules.every((m) => m.reExports.length === 0 && m.namespaces.length === 0)) return;

    const namespaceAliases = await this.collectNamespaceAliases(modules, target, reExportMemo);
    const namespaceUses = await Promise.all(namespaceAliases.map((alias) => this.collectNamespaceUse(alias, filter.accept)));
    const isImported = async (alias: ReExportTarget): Promise<boolean> => {
      let usage = filter.barrelUsage.get(alias.filePath);
      if (!usage) {
        usage = this.findReferencingFiles(alias.filePath).then((refs) => this.collectUsedSymbolIds(refs.filter((ref) => filter.accept(ref.path)), alias.filePath));
        filter.barrelUsage.set(alias.filePath, usage);
      }
      return (await usage).has(this.symbolDependencyHelper.buildUsedSymbolId(alias.filePath, alias.name));
    };

    const unusedSymbols = exportedSymbols.filter((symbol) => !usedSymbolIds.has(symbol.id));
    const throughBarrel = await Promise.all(
      unusedSymbols.map(async (symbol) => {
        const names = symbol.isDefaultExport && symbol.name !== 'default' ? [symbol.name, 'default'] : [symbol.name];
        const chain = (await Promise.all(names.map((name) => this.collectReexportAliases(target, name, reExportMemo, true)))).flat();
        const used = await Promise.all(chain.filter((alias) => alias.filePath !== target).map(isImported));
        return used.some(Boolean) || namespaceUses.some((use) => use.escapes || use.members.has(symbol.name));
      })
    );
    unusedSymbols.forEach((symbol, i) => {
      if (throughBarrel[i]) usedSymbolIds.add(symbol.id);
    });
  }

  /** Merged use of the namespace object `alias` across every file that imports it. */
  private async collectNamespaceUse(alias: ReExportTarget, accept: (filePath: string) => boolean): Promise<NamespaceUse> {
    const refs = (await this.findReferencingFiles(alias.filePath)).filter((ref) => accept(ref.path));
    const perFile = await Promise.all(refs.map((ref) => this.namespaceUseInFile(ref.path, alias)));
    const merged: NamespaceUse = { members: new Set(), escapes: false };
    for (const use of perFile.flat()) {
      for (const member of use.members) merged.members.add(member);
      merged.escapes ||= use.escapes;
    }
    return merged;
  }

  /** Uses of `alias` through each import binding of one file; an unreadable file has none. */
  private async namespaceUseInFile(filePath: string, alias: ReExportTarget): Promise<NamespaceUse[]> {
    let content: string;
    try {
      content = await this.fileReader.readFile(filePath);
    } catch {
      return [];
    }
    const uses = await Promise.all(
      importBindings(filePath, content).map((binding) => this.namespaceUseOfBinding(binding, filePath, content, alias))
    );
    return uses.filter((use): use is NamespaceUse => use !== null);
  }

  /** Use of `alias` through one import binding of `fromPath`, or null when the binding is unrelated. */
  private async namespaceUseOfBinding(
    binding: ImportBinding,
    fromPath: string,
    content: string,
    alias: ReExportTarget
  ): Promise<NamespaceUse | null> {
    if (binding.imported !== alias.name && binding.imported !== '*') return null;
    const resolved = await this.resolveModuleSpecifier(fromPath, binding.specifier);
    if (!resolved || normalizePath(resolved) !== alias.filePath) return null;
    // `import * as b` reaches the namespace as `b.ns`, which is not followed: treat it as a whole use.
    if (binding.imported === '*') return { members: new Set(), escapes: true };
    return namespaceUse(fromPath, content, binding.local);
  }

  /** `export * as ns from target` in each barrel, plus the barrels that re-export `ns` onwards. */
  private async collectNamespaceAliases(
    modules: Array<ModuleReExports & { path: string }>,
    target: string,
    reExportMemo: ReExportMemo
  ): Promise<ReExportTarget[]> {
    const declared = modules.flatMap(({ path: barrelPath, namespaces }) =>
      namespaces.map(({ specifier, alias }) => ({ barrelPath, specifier, alias }))
    );
    const chains = await Promise.all(
      declared.map(async ({ barrelPath, specifier, alias }) => {
        const resolved = await this.resolveModuleSpecifier(barrelPath, specifier);
        if (!resolved || normalizePath(resolved) !== target || !namesModule(specifier, target)) return [];
        return this.collectReexportAliases(barrelPath, alias, reExportMemo, true);
      })
    );
    return [...new Map(chains.flat().map((onward) => [`${onward.filePath}:${onward.name}`, onward])).values()];
  }

  /**
   * C#: the symbols of `target` that `source` uses, from the binder-proven uses of the symbol graph (a `using` alone
   * is none). Ids are workspace-relative (`Lib/Thing.cs:Thing.Make`), distinct and sorted; a cap or a parse failure of
   * the source file is an error, never an empty answer.
   */
  async getSymbolUsesBetween(source: string, target: string): Promise<{ usedSymbols: string[]; usedSymbolCount: number }> {
    const normalizedTarget = normalizePath(target);
    const { rootDir } = this.getConfig();
    const { dependencies } = await this.getSymbolGraph(source);
    const used = new Set<string>();
    for (const dependency of dependencies) {
      if (normalizePath(dependency.targetFilePath) !== normalizedTarget) continue;
      used.add(`${toWorkspaceRelativePath(normalizedTarget, rootDir)}${dependency.targetSymbolId.slice(dependency.targetSymbolId.lastIndexOf(':'))}`);
    }
    const usedSymbols = [...used].sort((a, b) => a.localeCompare(b));
    return { usedSymbols, usedSymbolCount: usedSymbols.length };
  }

  async getSymbolDependents(filePath: string, symbolName: string): Promise<SymbolDependency[]> {
    if (CSHARP_FILE.test(filePath)) return this.csharpDependents(normalizePath(filePath), symbolName);
    // A consumer behind a barrel targets the barrel's id, so each re-export alias is searched too;
    // a default export is also imported as `default`.
    const names = await this.exportNamesOf(filePath, symbolName);
    const aliases = (await Promise.all(names.map((name) => this.collectReexportAliases(filePath, name)))).flat();
    const referencing = await Promise.all(aliases.map((alias) => this.findReferencingFiles(alias.filePath)));
    const perAlias = await Promise.all(
      aliases.map((alias, i) =>
        // A file never references itself, yet its other symbols can call the target.
        this.collectSymbolDependents([alias.filePath, ...referencing[i].map((ref) => ref.path)], alias.filePath, alias.name)
      )
    );
    const dependents = new Map<string, SymbolDependency>();
    for (const dep of perAlias.flat()) {
      dependents.set(normalizePath(dep.sourceSymbolId), dep);
    }
    return [...dependents.values()];
  }

  /**
   * C#: the files that use the type, read at type level (members are matched by `Type.Member` only). More than
   * `MAX_DEPENDENT_FILES` referencing files is an error before any of them is analysed: an answer is never partial.
   */
  private async csharpDependents(target: string, symbolName: string): Promise<SymbolDependency[]> {
    const referencing = await this.findReferencingFiles(target);
    if (referencing.length > MAX_DEPENDENT_FILES) {
      const rootDir = this.getConfig().rootDir;
      const { message } = limitError('referencing files', referencing.length, MAX_DEPENDENT_FILES, target, rootDir);
      throw new SpiderError(`${message}. Use get_dependency_graph / find_referencing_files for file-level dependents.`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, { filePath: target });
    }
    return this.collectSymbolDependents([target, ...referencing.map((ref) => ref.path)], target, symbolName, newSymbolRequest());
  }

  /** Names importers reach `symbolName` by: itself, plus `default` when it is the module's default export. */
  private async exportNamesOf(filePath: string, symbolName: string): Promise<string[]> {
    if (symbolName === 'default') return [symbolName];
    const symbols = await this.listedSymbols(filePath);
    return symbols.some((s) => s.name === symbolName && s.isDefaultExport) ? [symbolName, 'default'] : [symbolName];
  }

  /**
   * Direct referencers of `filePath`, then the files that import one of its exports through re-export
   * barrels (named, renamed, `export *`, `export * as ns`, import-then-export, chained or cyclic), each with
   * the barrel it imports as `via`. A barrel consumer counts only if it binds a name the barrel takes from
   * the target, or the barrel's namespace (`import * as`).
   * Each call reads every referencer of the target once, to see whether one re-exports it.
   * shortcut: `require()`/`import()` of a barrel and re-exports of a target that is itself a barrel
   * (`export *` in the target) are not followed; parse them here if barrel users need them.
   */
  async findReferencingFilesThroughBarrels(filePath: string): Promise<ReferencingFile[]> {
    const target = normalizePath(filePath);
    const referencing = await this.findReferencingFiles(target);
    const reExportMemo: ReExportMemo = new Map();
    const modules = await Promise.all(referencing.map((ref) => this.moduleReExports(ref.path, reExportMemo)));
    // Most files are re-exported by no referencer: skip the symbol graph (and the AST worker) for them.
    const specifiers = modules.flatMap((m) => [...m.reExports, ...m.namespaces].map(({ specifier }) => ({ from: m.path, specifier })));
    const resolved = await Promise.all(specifiers.map(({ from, specifier }) => this.resolveModuleSpecifier(from, specifier)));
    if (!resolved.some((from) => !!from && normalizePath(from) === target)) return referencing;

    const symbols = await this.listedSymbols(target);
    // A component has no name for its default export: follow `default` as soon as a referencer passes it on.
    const passesDefault = modules.some((m) => m.reExports.some(({ names }) => names !== 'all' && [...names].some((n) => n.imported === 'default')));
    const exported = new Set([...symbols.filter((s) => s.isExported).map((s) => s.name), ...(passesDefault ? ['default'] : [])]);
    const chains = await Promise.all([...exported].map((name) => this.collectReexportAliases(target, name, reExportMemo, true)));
    const namespaces = await this.collectNamespaceAliases(modules, target, reExportMemo);
    const namesByBarrel = new Map<string, Set<string>>();
    for (const alias of [...chains.flat(), ...namespaces]) {
      if (alias.filePath === target) continue;
      const names = namesByBarrel.get(alias.filePath) ?? new Set<string>();
      namesByBarrel.set(alias.filePath, names.add(alias.name));
    }

    const consumers = await Promise.all(
      [...namesByBarrel].map(([barrel, names]) => this.barrelConsumers(barrel, names, namesByBarrel, reExportMemo))
    );
    const seen = new Set([target, ...referencing.map((ref) => normalizePath(ref.path))]);
    const result: ReferencingFile[] = [...referencing];
    for (const consumer of consumers.flat()) {
      const key = normalizePath(consumer.path);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(consumer);
    }
    return result;
  }

  /**
   * The files to link again when `files` changed: every file {@link findReferencingFilesThroughBarrels} finds for one of
   * them. Several files are searched together, so a barrel in front of them all and its consumers are read once, not once
   * per file. `export *` of a changed file then stands for any name: more files may come back, none is missed.
   * A file whose importers cannot be listed adds none and does not hide those of the others.
   */
  async findImportersOfFiles(files: readonly string[]): Promise<string[]> {
    const changed = [...new Set(files.map((file) => normalizePath(file)))];
    if (changed.length === 1) {
      const refs = await this.findReferencingFilesThroughBarrels(changed[0]).catch((): ReferencingFile[] => []);
      return refs.map((ref) => normalizePath(ref.path));
    }
    const found = new Set<string>();
    const taken = new Map<string, TakenNames>(changed.map((file) => [file, 'all']));
    await this.climbImporters(changed, { taken, found, reExportMemo: new Map(), resolvedMemo: new Map() });
    return [...found];
  }

  /** One level up from `frontier`; a file goes on to the next one each time it takes names it did not have. */
  private async climbImporters(frontier: readonly string[], walk: ImporterWalk): Promise<void> {
    const levels = await mapWithConcurrency(frontier, IMPORTER_SEARCHES, (file) => this.importersTaking(file, walk));
    const next = new Set<string>();
    for (const { path: importer, names } of levels.flat()) {
      walk.found.add(importer);
      if (addTaken(walk.taken, importer, names)) next.add(importer);
    }
    if (next.size > 0) await this.climbImporters([...next], walk);
  }

  /** The files that take one of the names of `filePath`, each with the names it exports them under. */
  private async importersTaking(filePath: string, walk: ImporterWalk): Promise<Array<{ path: string; names: TakenNames }>> {
    const names = walk.taken.get(filePath) ?? new Set<string>();
    const refs = await this.findReferencingFiles(filePath).catch((): Dependency[] => []);
    const importers = [...new Set(refs.map((ref) => normalizePath(ref.path)))];
    const taking = await mapWithConcurrency(importers, IMPORTER_SEARCHES, async (importer) => {
      const onward = await this.exportedOnward(importer, filePath, names, walk);
      const takes = names === 'all' || onward === 'all' || onward.size > 0
        || await this.importsNameFrom(importer, filePath, names, walk.reExportMemo);
      return takes ? [{ path: importer, names: onward }] : [];
    });
    return taking.flat();
  }

  /** The names `barrelPath` exports for `names` of `from`, its namespace included. */
  private async exportedOnward(barrelPath: string, from: string, names: TakenNames, walk: ImporterWalk): Promise<TakenNames> {
    let resolved = walk.resolvedMemo.get(barrelPath);
    if (!resolved) {
      resolved = this.reExportsBySource(barrelPath, walk.reExportMemo);
      walk.resolvedMemo.set(barrelPath, resolved);
    }
    const exports = (await resolved).get(from) ?? [];
    const starred = exports.includes('star');
    if (names === 'all') return starred ? 'all' : new Set(exports.flatMap((exported) => exported === 'star' ? [] : [exported.exported]));
    const byStar = starred
      ? await Promise.all([...names].map(async (name) => await this.starTakes({ filePath: from, name }, walk.reExportMemo) ? [name] : []))
      : [];
    const byName = exports.flatMap((exported) =>
      exported !== 'star' && (exported.imported === undefined || names.has(exported.imported)) ? [exported.exported] : []);
    return new Set([...byStar.flat(), ...byName]);
  }

  /** What a module re-exports, by the file it comes from: a barrel of N modules is looked up N times. */
  private async reExportsBySource(barrelPath: string, reExportMemo: ReExportMemo): Promise<Map<string, OnwardExport[]>> {
    const { reExports, namespaces } = await this.moduleReExports(barrelPath, reExportMemo);
    const declared: Array<{ specifier: string; exports: OnwardExport[]; namespace: boolean }> = [
      ...reExports.map(({ specifier, names }) => ({ specifier, exports: names === 'all' ? ['star' as const] : [...names], namespace: false })),
      ...namespaces.map(({ specifier, alias }) => ({ specifier, exports: [{ exported: alias }], namespace: true })),
    ];
    const sources = await mapWithConcurrency(declared, IMPORTER_SEARCHES, ({ specifier }) => this.resolveModuleSpecifier(barrelPath, specifier));
    const bySource = new Map<string, OnwardExport[]>();
    declared.forEach(({ specifier, exports, namespace }, i) => {
      const source = sources[i] ? normalizePath(sources[i]) : undefined;
      if (!source || (namespace && !namesModule(specifier, source))) return;
      bySource.set(source, [...bySource.get(source) ?? [], ...exports]);
    });
    return bySource;
  }

  /** Referencers of `barrel` that bind one of `names` from it, or re-export one of them onwards (a barrel of the chain). */
  private async barrelConsumers(
    barrel: string,
    names: Set<string>,
    barrels: Map<string, Set<string>>,
    reExportMemo: ReExportMemo
  ): Promise<ReferencingFile[]> {
    const refs = await this.findReferencingFiles(barrel);
    const matches = await Promise.all(
      refs.map(async (ref) =>
        (barrels.has(normalizePath(ref.path)) && (await this.reexportsNameFrom(ref.path, barrel, names, reExportMemo)))
        || this.importsNameFrom(ref.path, barrel, names, reExportMemo)
      )
    );
    return refs.filter((_, i) => matches[i]).map((ref) => ({ ...ref, via: barrel }));
  }

  /** Whether `fromPath` re-exports one of `names` from `barrel` itself, not from another barrel of the chain. */
  private async reexportsNameFrom(fromPath: string, barrel: string, names: Set<string>, reExportMemo: ReExportMemo): Promise<boolean> {
    const found = await Promise.all([...names].map((name) => this.reexportedAs(fromPath, { filePath: barrel, name }, reExportMemo)));
    return found.some((aliases) => aliases.length > 0);
  }

  /** Whether `fromPath` imports one of `names`, or the whole namespace, from `barrel`; an unreadable file does not. */
  private async importsNameFrom(
    fromPath: string,
    barrel: string,
    names: Set<string>,
    reExportMemo: ReExportMemo
  ): Promise<boolean> {
    let content: string;
    try {
      content = await this.fileReader.readFile(fromPath);
    } catch {
      return false;
    }
    // `from barrel import *` takes only the barrel's `__all__` (or public) names.
    const { starNames } = await this.moduleReExports(barrel, reExportMemo);
    const starTakesOne = [...names].some((name) => pythonStarExports(name, starNames));
    const candidates = readImportBindings(fromPath, content).filter((b) => {
      if (b.imported !== '*') return names.has(b.imported);
      return b.local !== '*' || path.extname(fromPath).toLowerCase() !== '.py' || starTakesOne;
    });
    const resolved = await Promise.all(candidates.map((b) => this.resolveModuleSpecifier(fromPath, b.specifier)));
    return resolved.some((from) => !!from && normalizePath(from) === barrel);
  }

  /**
   * The symbol itself plus every `(barrel, name)` that re-exports it, through any number of
   * barrels. A visited set stops barrel cycles; a barrel that cannot be read or resolved is skipped.
   */
  private async collectReexportAliases(
    filePath: string,
    symbolName: string,
    reExportMemo: ReExportMemo = new Map(),
    readPlainImporters = false
  ): Promise<ReExportTarget[]> {
    const root = { filePath: normalizePath(filePath), name: symbolName };
    const aliases = new Map<string, ReExportTarget>([[`${root.filePath}:${root.name}`, root]]);
    await this.expandReexportAliases([root], aliases, reExportMemo, readPlainImporters);
    return [...aliases.values()];
  }

  /** One breadth-first level: the frontier's re-exports run concurrently, then only unseen ones recurse. */
  private async expandReexportAliases(
    frontier: ReExportTarget[],
    aliases: Map<string, ReExportTarget>,
    reExportMemo: ReExportMemo,
    readPlainImporters: boolean
  ): Promise<void> {
    const found = (
      await Promise.all(frontier.map((current) => this.directReexports(current, reExportMemo, readPlainImporters)))
    ).flat();
    const next: ReExportTarget[] = [];
    for (const alias of found) {
      const key = `${alias.filePath}:${alias.name}`;
      if (aliases.has(key)) continue;
      aliases.set(key, alias);
      next.push(alias);
    }
    if (next.length > 0) await this.expandReexportAliases(next, aliases, reExportMemo, readPlainImporters);
  }

  /**
   * Re-exports of `current` in the files that reference it. Only `export ... from` referencers are read by
   * default; `readPlainImporters` also reads plain importers, which is what finds `import { x }; export { x }`
   * but costs one read per importer (paid once per scan by the dead-code walk, too much for per-symbol lookups).
   */
  private async directReexports(
    current: ReExportTarget,
    reExportMemo: ReExportMemo,
    readPlainImporters: boolean
  ): Promise<ReExportTarget[]> {
    const all = await this.findReferencingFiles(current.filePath);
    // A Python or Rust re-export is an import (`from .m import x`, `pub use m::x`): always read those importers.
    const referencing = readPlainImporters ? all : all.filter((ref) => ref.type === 'export' || isPythonOrRust(ref.path));
    const perImporter = await Promise.all(referencing.map((importer) => this.reexportedAs(importer.path, current, reExportMemo)));
    return perImporter.flat();
  }

  /** Re-exports of `filePath`, read and parsed once per memo; an unreadable file re-exports nothing. */
  private async moduleReExports(
    filePath: string,
    reExportMemo: ReExportMemo
  ): Promise<ModuleReExports & { path: string }> {
    const path = normalizePath(filePath);
    let parsed = reExportMemo.get(path);
    if (!parsed) {
      parsed = this.fileReader
        .readFile(path)
        .then((content) => readModuleReExports(path, content))
        .catch(() => ({ reExports: [], namespaces: [] }));
      reExportMemo.set(path, parsed);
    }
    return { ...(await parsed), path };
  }

  /** Names under which `barrelPath` re-exports `target`. */
  private async reexportedAs(
    barrelPath: string,
    target: ReExportTarget,
    reExportMemo: ReExportMemo
  ): Promise<ReExportTarget[]> {
    const { path: barrel, reExports } = await this.moduleReExports(barrelPath, reExportMemo);
    const resolved = await Promise.all(reExports.map(({ specifier }) => this.resolveModuleSpecifier(barrel, specifier)));
    const starTaken = await this.starTakes(target, reExportMemo);
    return reExports.flatMap(({ names }, i) => {
      const from = resolved[i];
      if (!from || normalizePath(from) !== target.filePath) return [];
      if (names === 'all') {
        return starTaken ? [{ filePath: barrel, name: target.name }] : [];
      }
      return names.filter(({ imported }) => imported === target.name).map(({ exported }) => ({ filePath: barrel, name: exported }));
    });
  }

  /** Whether a star re-export of `target`'s module takes `target.name`: never `default`; Python honours `__all__`. */
  private async starTakes(target: ReExportTarget, reExportMemo: ReExportMemo): Promise<boolean> {
    if (target.name === 'default') return false;
    if (path.extname(target.filePath).toLowerCase() !== '.py') return true;
    return pythonStarExports(target.name, (await this.moduleReExports(target.filePath, reExportMemo)).starNames);
  }

  async traceFunctionExecution(
    filePath: string,
    symbolName: string,
    maxDepth: number = 10
  ): Promise<{
    rootSymbol: { id: string; filePath: string; symbolName: string };
    callChain: TraceCallEntry[];
    visitedSymbols: string[];
    maxDepthReached: boolean;
  }> {
    const rootId = `${filePath}:${symbolName}`;
    const callChain: TraceCallEntry[] = [];
    const visitedSymbols = new Set<string>();
    const reads: DeclarationReads = new Map();
    // The walk and the edge resolution read the same modules' graphs: once per trace, a snapshot for its duration.
    // A failed read is not kept: the next lookup reads again, as when nothing was cached.
    const graphs = new Map<string, Promise<SymbolGraph>>();
    const graphOf = (file: string): Promise<SymbolGraph> => {
      const key = normalizePath(file);
      let graph = graphs.get(key);
      if (!graph) {
        graph = this.getSymbolGraph(file);
        graph.catch(() => graphs.delete(key));
        graphs.set(key, graph);
      }
      return graph;
    };
    let maxDepthReached = false;

    const trace = async (currentFilePath: string, currentSymbolName: string, depth: number): Promise<void> => {
      if (depth > maxDepth) {
        maxDepthReached = true;
        return;
      }

      const currentId = `${currentFilePath}:${currentSymbolName}`;
      if (visitedSymbols.has(currentId)) {
        return;
      }
      visitedSymbols.add(currentId);

      try {
        const { symbols, dependencies } = await graphOf(currentFilePath);
        const currentSymbol = symbols.find((s) => s.name === currentSymbolName);
        if (!currentSymbol) return;

        // Type-only references do not execute.
        const symbolDeps = dependencies.filter((d) => d.sourceSymbolId === currentSymbol.id && !d.isTypeOnly);
        const targets = await Promise.all(symbolDeps.map((dep) => this.resolveTraceTarget(currentFilePath, dep, reads, graphOf)));
        // Repeated uses add no new edge, even through another import of the same declaration.
        const seen = new Set<string>();
        for (const [i, dep] of symbolDeps.entries()) {
          const { resolvedFilePath, name } = targets[i];
          const calledSymbolId = resolvedFilePath ? `${resolvedFilePath}:${name}` : dep.targetSymbolId;
          const key = `${calledSymbolId}|${dep.relation ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);

          callChain.push({
            depth,
            callerSymbolId: currentId,
            calledSymbolId,
            calledFilePath: dep.targetFilePath,
            resolvedFilePath,
            ...(dep.line !== undefined && { line: dep.line }),
            ...(dep.relation && { relation: dep.relation }),
          });

          if (resolvedFilePath && !isInIgnoredDirectory(resolvedFilePath, this.getConfig().rootDir)) {
            // eslint-disable-next-line no-await-in-loop -- depth-first: the call chain order and the visited set depend on it
            await trace(resolvedFilePath, name, depth + 1); // NOSONAR S9382 depth-first order
          }
        }
      } catch (error) {
        const spiderError = SpiderError.fromError(error, currentFilePath);
        log.error('Trace execution failed:', currentId, spiderError.toUserMessage());
      }
    };

    await trace(filePath, symbolName, 1);

    return {
      rootSymbol: { id: rootId, filePath, symbolName },
      callChain,
      visitedSymbols: Array.from(visitedSymbols),
      maxDepthReached,
    };
  }

  /**
   * File and name a traced dependency reaches: getSymbolGraph already resolved absolute module paths (re-resolving
   * treats them as node_modules); a JS/TS module is then followed through barrels and a default export to the
   * declaration (`import Panel from` of `export default function Panel` is `Panel`), like the call graph.
   */
  private async resolveTraceTarget(
    fromFilePath: string,
    dep: SymbolDependency,
    reads: DeclarationReads,
    graphOf: (file: string) => Promise<SymbolGraph>,
  ): Promise<{ resolvedFilePath: string | null; name: string }> {
    const name = this.symbolDependencyHelper.extractSymbolName(dep.targetSymbolId);
    let modulePath: string | null;
    try {
      const resolved = path.isAbsolute(dep.targetFilePath) ? dep.targetFilePath : await this.resolver.resolve(fromFilePath, dep.targetFilePath);
      modulePath = resolved && normalizePath(resolved);
    } catch {
      return { resolvedFilePath: null, name };
    }
    // A same-file dependency (`<Row />`, `fibonacci()`) names a local declaration, imported by nobody.
    // modulePath is normalized above: normalizePath is idempotent, and a trace calls this once per edge (#575).
    const local = modulePath === normalizePath(fromFilePath);
    // A specifier the resolver refused keeps its text: an absolute one outside the workspace is not opened (CWE-22).
    if (modulePath && !local && !isPathWithinRootCanonical(modulePath, this.getConfig().rootDir)) return { resolvedFilePath: null, name };
    if (!modulePath || local || name === '*' || !JS_TS_MODULE.test(modulePath) || isInIgnoredDirectory(modulePath, this.getConfig().rootDir)) {
      return { resolvedFilePath: modulePath, name };
    }
    // The module's own exports (its cached symbol graph) answer most imports without reading it again; a symbol
    // that is also the default export may be exported by name or not, so findDeclaration tells.
    const { symbols } = await graphOf(modulePath);
    const exported = symbols.filter((s) => s.isExported);
    const own = name === 'default' ? exported.find((s) => s.isDefaultExport) : exported.find((s) => s.name === name && !s.isDefaultExport);
    if (own) return { resolvedFilePath: modulePath, name: own.name };
    const declared = await findDeclaration(modulePath, name, this.resolver, reads);
    // A barrel or default export led elsewhere; a module returned as is still has to export `name`.
    const followed = declared && declared !== DEFAULT_ONLY && (declared.filePath !== modulePath || declared.name !== name);
    if (followed) return { resolvedFilePath: declared.filePath, name: declared.name };
    // An ES module or barrel that exports other names but not this one (removed, renamed, default-only) is no
    // target; a module without ES exports (CommonJS) stays the target, as its exports cannot be read.
    const content = await reads.get(modulePath);
    const esModule = exported.length > 0 || (!!content && mayReExport(content));
    const unresolved = declared === DEFAULT_ONLY || (esModule && !exported.some((s) => s.name === name));
    return { resolvedFilePath: unresolved ? null : modulePath, name };
  }

  async resolveModuleSpecifier(fromFilePath: string, moduleSpecifier: string): Promise<string | null> {
    const memo = this.scanResolutions;
    if (!memo) return this.resolveModuleSpecifierNow(fromFilePath, moduleSpecifier);
    const key = `${fromFilePath}\0${moduleSpecifier}`;
    let resolved = memo.get(key);
    if (!resolved) {
      resolved = this.resolveModuleSpecifierNow(fromFilePath, moduleSpecifier);
      memo.set(key, resolved);
    }
    return resolved;
  }

  private async resolveModuleSpecifierNow(fromFilePath: string, moduleSpecifier: string): Promise<string | null> {
    try {
      // Python and Rust paths (`.impl`, `self::imp`, `crate::m`) resolve the way the index resolved them.
      if (isPythonOrRust(extractFilePath(fromFilePath))) {
        return await this.languageService.getAnalyzer(fromFilePath).resolvePath(fromFilePath, moduleSpecifier);
      }
      const resolved = await this.resolver.resolve(fromFilePath, moduleSpecifier);
      return resolved;
    } catch {
      return null;
    }
  }

  private expandUsedSymbolsViaInternalGraph(used: Set<string>, internalGraph: Map<string, Set<string>>): Set<string> {
    const expanded = new Set<string>(used);
    const queue: string[] = Array.from(expanded);

    while (queue.length > 0) {
      const current = queue.pop();
      if (current === undefined) continue;
      const deps = internalGraph.get(current);
      if (!deps) continue;
      for (const dep of deps) {
        if (expanded.has(dep)) continue;
        expanded.add(dep);
        queue.push(dep);
      }
    }

    return expanded;
  }

  private async collectUsedSymbolIds(referencingFiles: Dependency[], targetFilePath: string): Promise<Set<string>> {
    const perFile = await Promise.all(referencingFiles.map((ref) => this.edgesToFile(ref.path, targetFilePath)));
    const usedSymbolIds = new Set<string>();
    for (const dep of perFile.flat()) {
      const symbolName = this.symbolDependencyHelper.extractSymbolName(dep.targetSymbolId);
      usedSymbolIds.add(this.symbolDependencyHelper.buildUsedSymbolId(targetFilePath, symbolName));
    }
    return usedSymbolIds;
  }

  /** Edges of `graph` by target symbol name, in source order; built once per graph. */
  private edgesByTargetName(graph: SymbolGraph): Map<string, SymbolDependency[]> {
    let index = this.edgeIndexes.get(graph);
    if (!index) {
      index = new Map();
      for (const dep of graph.dependencies) {
        const name = this.symbolDependencyHelper.extractSymbolName(dep.targetSymbolId);
        const edges = index.get(name);
        if (edges) edges.push(dep);
        else index.set(name, [dep]);
      }
      this.edgeIndexes.set(graph, index);
    }
    return index;
  }

  /**
   * Symbol edges of `sourcePath` that resolve to `targetFilePath`: those to `symbolName` (read from an index, so
   * a walk over every symbol of a large file stays linear), or every edge when it is omitted.
   */
  private async edgesToFile(
    sourcePath: string,
    targetFilePath: string,
    symbolName?: string,
    keep: (dep: SymbolDependency) => boolean = () => true,
    request?: SymbolRequest
  ): Promise<SymbolDependency[]> {
    const graph = await this.getSymbolGraph(sourcePath, request).catch((error: unknown) => {
      // A refusal names the consumer that caused it, so a partial answer can say which file was not read.
      if (error instanceof SpiderError && error.code === SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED && !error.filePath) {
        throw new SpiderError(error.message, error.code, { filePath: sourcePath, cause: error });
      }
      throw error;
    });
    const edges = symbolName === undefined ? graph.dependencies : this.edgesByTargetName(graph).get(symbolName) ?? [];
    const candidates = edges.filter(keep);
    const target = normalizePath(targetFilePath);
    // getSymbolGraph resolved every target it could: a specifier left is resolved again (memoized in a scan).
    const matches = await Promise.all(
      candidates.map(async (dep) => {
        if (normalizePath(dep.targetFilePath) === target) return true;
        if (path.isAbsolute(dep.targetFilePath)) return false;
        const resolved = await this.resolveDependencyTarget(sourcePath, dep.targetFilePath);
        return resolved.some((candidate) => normalizePath(candidate) === target);
      })
    );
    return candidates.filter((_, i) => matches[i]);
  }

  private async collectSymbolDependents(
    sourcePaths: string[],
    targetFilePath: string,
    symbolName: string,
    request?: SymbolRequest
  ): Promise<SymbolDependency[]> {
    const normalizedTarget = normalizePath(targetFilePath);
    const targetSymbolId = this.symbolDependencyHelper.buildUsedSymbolId(normalizedTarget, symbolName);
    // A recursive call does not make the symbol its own dependent.
    const keep = (dep: SymbolDependency): boolean => normalizePath(dep.sourceSymbolId) !== targetSymbolId;
    const edgesOf = (sourcePath: string) => this.edgesToFile(sourcePath, normalizedTarget, symbolName, keep, request);
    // A scan with a request (C#) reads a bounded number of files at a time; the others read every source at once.
    const perSource = request ? await mapWithConcurrency(sourcePaths, DEPENDENTS_CONCURRENCY, edgesOf) : await Promise.all(sourcePaths.map(edgesOf));
    // Keyed by source symbol so each dependent is listed once (first edge in source order), whatever the edge source.
    const dependents = new Map<string, SymbolDependency>();
    for (const dep of perSource.flat()) {
      const sourceSymbolId = normalizePath(dep.sourceSymbolId);
      if (!dependents.has(sourceSymbolId)) dependents.set(sourceSymbolId, dep);
    }
    return [...dependents.values()];
  }

  /**
   * Verify if a source file actually uses any symbol from a target file.
   * This is used to filter out unused imports from the graph.
   * 
   * OPTIMIZATION: Uses cached symbol graph when available to minimize AST parsing.
   */
  async verifyDependencyUsage(sourceFile: string, targetFile: string): Promise<boolean> {
    try {
      // Normalize paths for comparison
      const normalizedSource = normalizePath(sourceFile);
      const normalizedTarget = normalizePath(targetFile);
      
      // Early exit: if target is in node_modules or ignored directory, assume used
      if (isInIgnoredDirectory(normalizedTarget, this.getConfig().rootDir)) {
        return true;
      }
      
      // GraphQL, C#, Go, and Java files don't support AST-based symbol analysis here, so skip verification
      // These languages may still use tree-sitter for file-level imports, but without AST-based symbol verification all imports are considered used
      if (this.isUsageUnverifiable(normalizedSource)) {
        log.debug(`Skipping symbol analysis for unsupported file type: ${normalizedSource}`);
        return true; // Without AST-based symbol verification, conservatively treat all imports as used
      }
      
      // A bare `import './x'` binds no symbol, so the AST never sees it: it is always used.
      if ((await this.sideEffectTargets(normalizedSource)).has(normalizedTarget)) {
        return true;
      }

      // 1. Get AST-based symbol dependencies for the source file (cached)
      const { dependencies } = await this.getSymbolGraph(normalizedSource);
      
      if (dependencies.length === 0) {
        return false; // No dependencies at all
      }

      // 2. Check if any dependency points to the target file
      // OPTIMIZATION: Pre-filter by checking if targetFilePath contains the target basename
      // to avoid expensive path resolution for obviously unrelated dependencies
      const targetBasename = normalizedTarget.split('/').pop() || '';
      const candidateDeps = dependencies.filter(dep => 
        dep.targetFilePath === normalizedTarget || 
        dep.targetFilePath.includes(targetBasename) ||
        !dep.targetFilePath.startsWith('/')
      );

      // Resolve each candidate to an absolute path; one used symbol makes the dependency "used".
      const matches = await Promise.all(
        candidateDeps.map((dep) => this.symbolDependencyHelper.doesDependencyTargetFile(dep, normalizedSource, normalizedTarget))
      );
      if (matches.some(Boolean)) {
        return true;
      }

      return false;
    } catch (error) {
        // If analysis fails, assume used to be safe (avoid hiding potentially useful links)
        const spiderError = SpiderError.fromError(error, sourceFile);
        log.warn('Usage verification failed, assuming used:', spiderError.message);
        return true;
    }
  }

  /**
   * BATCH OPTIMIZATION: Verify multiple target files from the same source in one pass.
   * This is more efficient than calling verifyDependencyUsage() multiple times
   * because it only fetches the source's symbol graph once.
   * 
   * @param sourceFile - The source file to check
   * @param targetFiles - Array of target files to verify
   * @returns Map of targetFile -> isUsed
   */
  async verifyDependencyUsageBatch(sourceFile: string, targetFiles: string[]): Promise<Map<string, boolean>> {
    try {
      const normalizedSource = normalizePath(sourceFile);
      
      // GraphQL, C#, Go, and Java files don't support AST symbol analysis - all imports are considered used
      if (this.isUsageUnverifiable(normalizedSource)) {
        log.debug(`Skipping symbol analysis for unsupported file type: ${normalizedSource}`);
        return this.markAllAsUsed(targetFiles);
      }
      
      // Get symbol graph once for all targets
      const { dependencies } = await this.getSymbolGraph(normalizedSource);
      const sideEffects = await this.sideEffectTargets(normalizedSource);
      
      if (dependencies.length === 0 && sideEffects.size === 0) {
        return this.markAllAsUnused(targetFiles);
      }

      // Build resolved target paths set
      const resolvedTargets = await this.buildResolvedTargetsSet(dependencies, normalizedSource);
      for (const target of sideEffects) {
        resolvedTargets.add(target);
      }

      // Check each target against the resolved set
      return this.checkTargetsAgainstResolved(targetFiles, resolvedTargets);
    } catch (error) {
      // On error, assume all used to be safe
      const spiderError = SpiderError.fromError(error, sourceFile);
      log.warn('Batch usage verification failed, assuming all used:', spiderError.message);
      return this.markAllAsUsed(targetFiles);
    }
  }

  /** Files a source imports with a bare `import './x'`, which carries no symbol for the AST to find. */
  private async sideEffectTargets(normalizedSource: string): Promise<Set<string>> {
    // C# emits no side-effect import: skipping it keeps the call from scanning the workspace and parsing the file.
    if (normalizedSource.toLowerCase().endsWith('.cs')) return new Set();
    return new Set(await this.resolvedImports(normalizedSource, (dep) => dep.type === 'side-effect'));
  }

  /** The workspace files a source imports (normalized); packages and unresolved specifiers are left out. */
  private async resolvedImports(source: string, keep: (dep: Dependency) => boolean = () => true): Promise<string[]> {
    const analyzer = this.languageService.getAnalyzer(source);
    const imports = await analyzer.parseImports(source);
    const resolved = await Promise.all(imports.filter((dep) => !isProjectLink(dep) && keep(dep)).map((dep) => resolveTargets(analyzer, source, dep.module)));
    return resolved.flat().flatMap(({ path: target }) => (target ? [normalizePath(target)] : []));
  }

  private markAllAsUsed(targetFiles: string[]): Map<string, boolean> {
    const results = new Map<string, boolean>();
    for (const target of targetFiles) {
      results.set(normalizePath(target), true);
    }
    return results;
  }

  private markAllAsUnused(targetFiles: string[]): Map<string, boolean> {
    const results = new Map<string, boolean>();
    for (const target of targetFiles) {
      results.set(normalizePath(target), false);
    }
    return results;
  }

  private async buildResolvedTargetsSet(
    dependencies: SymbolDependency[],
    normalizedSource: string
  ): Promise<Set<string>> {
    const resolved = await Promise.all(
      dependencies.map((dep) =>
        this.symbolDependencyHelper.resolveTargetPath(dep, normalizedSource).catch(() => null) // Ignore resolution errors
      )
    );
    return new Set(resolved.filter((target): target is string => !!target).map(normalizePath));
  }

  private checkTargetsAgainstResolved(
    targetFiles: string[],
    resolvedTargets: Set<string>
  ): Map<string, boolean> {
    const results = new Map<string, boolean>();
    for (const target of targetFiles) {
      const normalizedTarget = normalizePath(target);
      
      // Early exit: if target is in ignored directory, assume used
      if (isInIgnoredDirectory(normalizedTarget, this.getConfig().rootDir)) {
        results.set(normalizedTarget, true);
        continue;
      }

      results.set(normalizedTarget, resolvedTargets.has(normalizedTarget));
    }
    return results;
  }

  /**
   * Check if a file is NOT supported by the AST worker for symbol analysis.
   * The AST worker only handles TypeScript/JavaScript, Python, and Rust.
   * Other languages (C#, Go, Java, GraphQL...) use file-level parsers only —
   * symbol-level verification would always return empty dependencies, causing
   * all of their imports to be incorrectly marked as unused.
   */
  private isAstUnsupportedFile(filePath: string): boolean {
    return !SYMBOL_ANALYSIS_EXTENSIONS.has(path.extname(filePath).toLowerCase());
  }

  /**
   * Usage verdicts (unused import, unused export) need every use of a file. A Vue template's uses are part of the
   * SFC's symbol graph (#645); Svelte markup is not analyzed, so a binding used only there must never be reported
   * unused: Svelte files stay conservative.
   */
  private isUsageUnverifiable(filePath: string): boolean {
    // A `.cs` file has a symbol graph now, but no symbol usage proof: its answer stays "unverifiable" (#912).
    return this.isAstUnsupportedFile(filePath) || SVELTE_FILE.test(filePath) || CSHARP_FILE.test(filePath);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Workspace-wide dead code scan
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Scan all files under `scopePath` for unused exported symbols.
   *
   * @param scopePath - Absolute path to a directory (or file) to scope the
   *   scan.  Must be inside the workspace root (caller is responsible for
   *   validating this).
   * @param options.maxFiles - Optional cap on files analysed (default: every analysable file).
   * @param options.hasReverseIndex - Whether the reverse index is available.
   *   If false, throws INDEX_NOT_READY — we never fall back to O(n²) lookups.
   * @param options.signal - Aborts the scan between files.
   * @param options.onProgress - Called after each file with the files done and the total.
   * @returns Array of { filePath, unusedSymbols } entries (only files that
   *   have at least one unused export are included).
   */
  async scanDeadCode(
    scopePath: string,
    options: { maxFiles?: number; hasReverseIndex: boolean; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }
  ): Promise<{ entries: Array<{ filePath: string; unusedSymbols: UnusedSymbol[] }>; excluded: ExcludedExport[]; scannedFiles: number; skippedFiles: number; filesBeyondLimit: number }> {
    const { filesToScan, filesBeyondLimit } = await this.collectScanFiles(scopePath, options);
    const context: DeadCodeContext = { reExportMemo: new Map(), excluded: [] };
    this.scanResolutions = new Map();
    this.scanDependencyResolutions = new Map();

    try {
      const { results, skippedFiles } = await this.scanEachFile(filesToScan, 'scanDeadCode', options, async (filePath) => ({
        filePath,
        unusedSymbols: await this.findUnusedSymbols(filePath, context),
      }));
      return {
        entries: results.flatMap((entry) => (entry && entry.unusedSymbols.length > 0 ? [entry] : [])),
        excluded: context.excluded ?? [],
        scannedFiles: filesToScan.length,
        skippedFiles,
        filesBeyondLimit,
      };
    } finally {
      this.scanResolutions = undefined;
      this.scanDependencyResolutions = undefined;
    }
  }

  /**
   * Files under `scopePath` that no production file imports, directly or as a barrel's target (#711), from the
   * reverse index: only these candidates are read. A file only tests import is listed at `medium` (`test-only-use`).
   * Excluded, each with its reason (`unreferencedFile`): test files, entry points (manifest, path written elsewhere,
   * framework default export), declarations, tool configs, git-ignored output and Python package `__init__.py`.
   * Then the files only those dead files and tests import, to a fixed point (`cascadeFiles`, #726), and for every dead
   * file the tests that import nothing else (`tests`).
   */
  async scanUnreferencedFiles(
    scopePath: string,
    options: { maxFiles?: number; hasReverseIndex: boolean; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }
  ): Promise<{ files: UnreferencedFile[]; excluded: ExcludedFile[]; scannedFiles: number; skippedFiles: number; filesBeyondLimit: number }> {
    const { filesToScan, filesBeyondLimit } = await this.collectScanFiles(scopePath, options);
    const textFacts = this.workspaceTextFacts({ reExportMemo: new Map() });
    const isGitignored = createNestedGitignoreMatcher(this.getConfig().rootDir);
    const excluded: ExcludedFile[] = [];
    const importersOf = new Map<string, string[]>();
    const { results, skippedFiles } = await this.scanEachFile(filesToScan, 'scanUnreferencedFiles', options, async (filePath) => {
      const target = normalizePath(filePath);
      const importers = (await this.findReferencingFiles(target)).map((ref) => normalizePath(ref.path));
      importersOf.set(target, importers);
      const verdict = await this.unreferencedFile(target, importers, textFacts, isGitignored);
      if (!verdict || !('reason' in verdict)) return verdict;
      excluded.push(verdict);
      return undefined;
    });
    const direct = results.filter((file): file is UnreferencedFile => file !== undefined);
    const files = [...direct, ...(await this.cascadeFiles(direct, importersOf, textFacts, isGitignored, excluded))];
    await this.addDeletableTests(files, importersOf);
    return {
      files,
      excluded,
      scannedFiles: filesToScan.length,
      skippedFiles,
      filesBeyondLimit,
    };
  }

  /**
   * `analyse` on each file, a few at a time; a file whose analysis fails is skipped (undefined) so the batch continues.
   * With a signal, yields to the event loop before each file so a pending cancel message can abort the scan.
   * onProgress is called after each file, analysed or skipped.
   */
  private async scanEachFile<T>(
    files: string[],
    label: string,
    { signal, onProgress }: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void },
    analyse: (filePath: string) => Promise<T | undefined>,
  ): Promise<{ results: Array<T | undefined>; skippedFiles: number }> {
    let skippedFiles = 0;
    let done = 0;
    // A cancelled scan keeps the analyses it made: each is valid for its file's content.
    const results = await mapWithConcurrency(files, DEAD_CODE_SCAN_CONCURRENCY, async (filePath) => {
      if (signal) {
        await setImmediate();
        signal.throwIfAborted();
      }
      try {
        return await analyse(filePath);
      } catch (error) {
        log.warn(`${label}: skipping file due to error:`, filePath, SpiderError.fromError(error, filePath).message);
        skippedFiles++;
        return undefined;
      } finally {
        onProgress?.(++done, files.length);
      }
    }).finally(() => this.analysisCache?.save());
    return { results, skippedFiles };
  }

  /**
   * The files only dead files and tests import (#726): `cascade`, `via` their dead importers, at the lowest level of
   * theirs and their own. One that is excluded (an entry point, a config) lives and keeps what it imports alive, so
   * the cascade is computed again until none is. Only dead files with exports that do not run as a program start one.
   */
  private async cascadeFiles(
    direct: readonly UnreferencedFile[],
    importersOf: ReadonlyMap<string, readonly string[]>,
    textFacts: Promise<WorkspaceTextFacts>,
    isGitignored: IgnoreMatcher,
    excluded: ExcludedFile[],
  ): Promise<UnreferencedFile[]> {
    // Per run: the cascade asks again for every importer each round.
    const testVerdicts = new Map<string, boolean>();
    const isTest = (file: string): boolean => {
      let verdict = testVerdicts.get(file);
      if (verdict === undefined) {
        verdict = isTestFile(this.relativeToRoot(file));
        testVerdicts.set(file, verdict);
      }
      return verdict;
    };
    // An export-less file (main.ts) or one written to run as a program (`if __name__ == "__main__"`) is most often an
    // entry point no manifest declares: it is listed but keeps what it imports alive, or a whole application would follow it.
    // A file something may still load (a computed import reaches it, a deploy manifest names it) starts none either.
    // A C# or Java type is reached by convention (DI, reflection, extension methods) and a Go file shares its package:
    // name binding does not see those uses, so such a file is listed but never the start of a cascade.
    const certain = (file: UnreferencedFile): boolean => file.exports > 0 && !NAME_USE_FILE.test(file.filePath)
      && file.reasons.every((reason) => reason === 'no-importer' || reason === 'test-only-use');
    const dead = new Set<string>();
    await mapWithConcurrency(direct.filter(certain), DEAD_CODE_SCAN_CONCURRENCY, async ({ filePath }) => {
      if (!runsAsProgram(await this.fileReader.readFile(filePath))) dead.add(filePath);
    });
    const live = new Set<string>();
    const verdicts = new Map<string, UnreferencedFile | ExcludedFile | undefined>();
    let via = deadByCascade(importersOf, dead, live, isTest);
    for (;;) {
      const pending = [...via.keys()].filter((file) => !verdicts.has(file));
      // Only tests are left once the dead importers go: the same checks as a direct file.
      // eslint-disable-next-line no-await-in-loop -- each round needs the verdicts of the previous one's survivors
      await mapWithConcurrency(pending, DEAD_CODE_SCAN_CONCURRENCY, async (file) => { // NOSONAR: fixed point, rounds depend on each other
        verdicts.set(file, await this.unreferencedFile(file, (importersOf.get(file) ?? []).filter(isTest), textFacts, isGitignored));
      });
      const kept = [...via.keys()].filter((file) => { const verdict = verdicts.get(file); return !verdict || 'reason' in verdict; });
      if (kept.length === 0) break;
      for (const file of kept) live.add(file);
      via = deadByCascade(importersOf, dead, live, isTest);
    }
    for (const file of live) {
      const verdict = verdicts.get(file);
      if (verdict && 'reason' in verdict) excluded.push(verdict);
    }
    // Every file left is listed: its verdict is an UnreferencedFile.
    const listed = (file: string): UnreferencedFile => verdicts.get(file) as UnreferencedFile;
    // Its own `no-importer` only says the dead importers are gone: any other reason caps it at medium.
    const cap = new Map([...via.keys()].map((file): [string, DeadCodeConfidence] =>
      [file, listed(file).reasons.some((reason) => reason !== 'no-importer') ? 'medium' : 'high']));
    const confidence = cascadeConfidence(via, new Map(direct.map((file) => [file.filePath, file.confidence])), cap);
    const relative = (files: readonly string[]): string[] => files.map((file) => this.relativeToRoot(file)).sort((a, b) => a.localeCompare(b));
    return [...via].map(([file, deadImporters]) => {
      const verdict = listed(file);
      const importers = relative(importersOf.get(file) ?? []);
      return {
        ...verdict,
        confidence: confidence.get(file) ?? verdict.confidence,
        reasons: ['cascade', ...verdict.reasons.filter((reason) => reason !== 'no-importer')],
        evidence: { ...verdict.evidence, importers: importers.length, firstImporters: importers.slice(0, EVIDENCE_PATHS) },
        via: relative(deadImporters),
      };
    });
  }

  /** Sets `tests` on each dead file: its test importers whose resolved imports are all dead, to delete with it. */
  private async addDeletableTests(files: UnreferencedFile[], importersOf: ReadonlyMap<string, readonly string[]>): Promise<void> {
    const dead = new Set(files.map((file) => file.filePath));
    const testsOf = new Map(files.map((file) => [file, (importersOf.get(file.filePath) ?? []).filter((importer) => isTestFile(this.relativeToRoot(importer)))]));
    const tests = [...new Set([...testsOf.values()].flat())];
    const deletable = new Set<string>();
    await mapWithConcurrency(tests, DEAD_CODE_SCAN_CONCURRENCY, async (test) => {
      try {
        if ((await this.resolvedImports(test)).every((target) => dead.has(target))) deletable.add(test);
      } catch (error) {
        // Unreadable test: kept, never proposed for deletion.
        log.debug('Dead-code scan: cannot read the imports of', test, SpiderError.fromError(error, test).message);
      }
    });
    for (const [file, importers] of testsOf) {
      const own = importers.filter((test) => deletable.has(test)).map((test) => this.relativeToRoot(test)).sort((a, b) => a.localeCompare(b));
      if (own.length > 0) file.tests = own;
    }
  }

  /**
   * Why a tool loads the file by convention, its exports read without an import: a framework route or auto-imported
   * file (GET, load, default...), or a migration its tool runs (up/down).
   */
  private conventionReason(target: string, frameworksByPackage: ReadonlyMap<string, readonly number[]>): string | undefined {
    if (isFrameworkRoute(target, frameworksByPackage)) return FRAMEWORK_ROUTE;
    return isMigrationFile(this.relativeToRoot(target)) ? MIGRATION : undefined;
  }

  /** The file as an unreferenced file, as an excluded one, or undefined when a production file imports it. */
  private async unreferencedFile(
    target: string,
    importerPaths: readonly string[],
    textFacts: Promise<WorkspaceTextFacts>,
    isGitignored: IgnoreMatcher,
  ): Promise<UnreferencedFile | ExcludedFile | undefined> {
    const importers = importerPaths.map((importer) => this.relativeToRoot(importer));
    const testOnlyUse = importers.length > 0;
    if (testOnlyUse && !importers.every((importer) => isTestFile(importer))) return undefined;
    const relativePath = this.relativeToRoot(target);
    if (isTestFile(relativePath)) return { filePath: target, reason: 'convention:test-file' };
    // A package's build output or generated code: not source to delete.
    if (isGitignored(relativePath, false)) return { filePath: target, reason: 'gitignored' };
    // Ambient declarations: tsconfig loads them, no import does.
    if (TYPE_DECLARATION.test(target)) return { filePath: target, reason: 'convention:type-declaration' };
    // Tool configs (vite.config.ts, eslint.config.mjs): the tool loads them by name.
    if (CONFIG_FILE.test(target)) return { filePath: target, reason: 'convention:config-file' };
    const { entryPoints, packageDeepImport, namedPaths, frameworksByPackage } = await textFacts;
    const convention = this.conventionReason(target, frameworksByPackage);
    if (convention) return { filePath: target, reason: convention };
    if (path.posix.basename(target) === '__init__.py' && (await hasOtherPythonModule(path.posix.dirname(target)))) {
      return { filePath: target, reason: 'convention:package-init' };
    }
    const exportsOf = async () => (await this.listedSymbols(target)).filter((symbol) => symbol.isExported);
    const declaredNames = [...(entryPoints.get(target) ?? [])];
    // Any declared name makes the file an entry point: a script `pkg.cli:main`, `#[no_mangle]`, `__all__`; a deployment
    // command's handler only when the file exports it (`index.handler` names no `types/index.ts` without one, #757).
    const exported = declaredNames.some(([, reason]) => isDeployCommandReason(reason)) ? new Set((await exportsOf()).map((symbol) => symbol.name)) : undefined;
    const declared = declaredNames.find(([name, reason]) => !isDeployCommandReason(reason) || exported?.has(name))?.[1];
    if (declared) return { filePath: target, reason: declared };
    const writer = namedPaths.get(target);
    if (writer) return { filePath: target, reason: `named-in:${writer}` };
    const exports = await exportsOf();
    if (exports.some((symbol) => isFrameworkDefault(target, symbol))) return { filePath: target, reason: FRAMEWORK_DEFAULT_EXPORT };
    importers.sort((a, b) => a.localeCompare(b));
    return {
      filePath: target,
      exports: exports.length,
      ...(testOnlyUse ? { testImporters: importers } : {}),
      ...classifyUnused({
        importers,
        testOnlyUse,
        testFile: false,
        dynamicLoads: await this.dynamicLoadsReaching(target, [], textFacts),
        publishedDeepImport: inDeepImportedPackage(target, packageDeepImport),
        generated: isGeneratedFile(await this.fileReader.readFile(target)),
      }),
    };
  }

  /** The analysable files under `scopePath`, capped at `maxFiles`; the reverse index is required. */
  private async collectScanFiles(
    scopePath: string,
    options: { maxFiles?: number; hasReverseIndex: boolean }
  ): Promise<{ filesToScan: string[]; filesBeyondLimit: number }> {
    const collector = new SourceFileCollector({ excludeNodeModules: this.getConfig().excludeNodeModules ?? true });
    // Files the symbol analyser supports, as the export scan reads them.
    const analysableFiles = (await collector.collectAllSourceFiles(scopePath)).filter((f) => !this.isUsageUnverifiable(f) || NAME_USE_FILE.test(f));
    // Nothing to scan needs no index: an empty scope is reported as such (scannedFiles 0), not as an index not ready.
    if (!options.hasReverseIndex && analysableFiles.length > 0) {
      throw new SpiderError(
        'Dead code scan requires the reverse index. Wait for indexing to complete or call rebuild_index first.',
        SpiderErrorCode.INDEX_NOT_READY,
      );
    }
    const filesToScan = analysableFiles.slice(0, options.maxFiles ?? Number.POSITIVE_INFINITY);
    return { filesToScan, filesBeyondLimit: analysableFiles.length - filesToScan.length };
  }
}

/** Python runs a package's `__init__.py` whenever one of its modules or sub-packages is imported. */
async function hasOtherPythonModule(packageDir: string): Promise<boolean> {
  const entries = await fs.readdir(packageDir, { withFileTypes: true });
  return entries.some((entry) => entry.isDirectory() || (PYTHON_FILE.test(entry.name) && entry.name !== '__init__.py'));
}

/** A JSX function or class default export, or a `.vue` default (the SFC component itself: `export default {}`, `defineComponent()`). */
function isFrameworkDefault(filePath: string, symbol: SymbolInfo): boolean {
  if (!symbol.isDefaultExport) return false;
  return VUE_FILE.test(filePath) || (/\.[jt]sx$/i.test(filePath) && (symbol.category === 'function' || symbol.category === 'class'));
}

/** `pub(crate)`, `pub(super)`, `pub(in path)`: never part of a crate's public API. */
function restrictedRustItem(content: string, symbol: SymbolInfo): boolean {
  const line = content.split('\n')[symbol.line - 1] ?? '';
  return /\bpub\s*\(/.test(line);
}
