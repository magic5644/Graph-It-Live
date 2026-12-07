import { normalizePath, type Dependency, type ILanguageAnalyzer, type ImportResolution } from "../types";
import { toReportableSpecifier } from "./workspaceBoundary";

export interface ResolvedFileImports {
  /** In-root dependencies, deduplicated by normalized target path */
  dependencies: Dependency[];
  /** Specifiers whose target lies outside the workspace root (reportable, deduplicated) */
  outOfRootImports: string[];
  /** Specifiers that resolved to nothing (not outside the root), so creating their target can re-resolve them (deduplicated) */
  unresolvedImports: string[];
}

/**
 * Resolve the parsed imports of one file, keeping in-root targets and counting
 * those the workspace-root boundary drops, so a narrow root can be reported
 * instead of looking complete. Shared by main-thread and worker indexing.
 */
export async function resolveFileImports(
  analyzer: ILanguageAnalyzer,
  filePath: string,
  parsedImports: readonly Dependency[],
  isWithinWorkspace: (resolvedPath: string) => boolean,
): Promise<ResolvedFileImports> {
  const dependencies: Dependency[] = [];
  const seenResolvedPaths = new Map<string, Dependency>();
  const outOfRootImports = new Set<string>();
  const unresolvedImports = new Set<string>();

  const resolutions = await Promise.all(
    parsedImports.map((imp) => resolveTargets(analyzer, filePath, imp.module, isWithinWorkspace)),
  );
  // A use of the file's own types resolves to the file itself; only a multi-target analyzer drops it (TS self imports stay).
  const self = analyzer.resolvePaths ? normalizePath(filePath) : null;

  for (const [index, imp] of parsedImports.entries()) {
    const targets = resolutions[index];
    if (targets.length === 0) unresolvedImports.add(imp.module);

    for (const { path: resolvedPath, outsideRoot } of targets) {
      if (outsideRoot) {
        outOfRootImports.add(toReportableSpecifier(imp.module));
        continue;
      }
      if (!resolvedPath) {
        unresolvedImports.add(imp.module);
        continue;
      }

      const normalizedResolved = normalizePath(resolvedPath);
      if (normalizedResolved === self) continue;
      addDependency(normalizedResolved, imp, seenResolvedPaths, dependencies);
    }
  }

  // Same order as ReverseIndex.getFreshDependencies: a warm run then lists same-line targets like a cold one.
  dependencies.sort(byLineThenPath);
  return { dependencies, outOfRootImports: [...outOfRootImports], unresolvedImports: [...unresolvedImports] };
}

/** Dependencies by line, then target path: one name resolving to several files gives one stable order. */
export function byLineThenPath(left: Dependency, right: Dependency): number {
  return left.line - right.line || left.path.localeCompare(right.path);
}

/** One in-root target: a repeated target folds into its first dependency. */
function addDependency(
  normalizedResolved: string,
  imp: Dependency,
  seenResolvedPaths: Map<string, Dependency>,
  dependencies: Dependency[],
): void {
  const previous = seenResolvedPaths.get(normalizedResolved);
  if (previous) {
    mergeImport(previous, imp);
    return;
  }
  const dependency: Dependency = {
    path: normalizedResolved,
    type: imp.type,
    line: imp.line,
    module: imp.module,
    ...(imp.typeOnly ? { typeOnly: true } : {}),
  };
  seenResolvedPaths.set(normalizedResolved, dependency);
  dependencies.push(dependency);
}

/**
 * The files a specifier resolves to, each against the workspace boundary: `resolvePaths` when the analyzer has it (one
 * name, several files), else `resolveImport` or `resolvePath` as a single target. An empty array is unresolved. Every
 * file-edge call site goes through this helper, so no part of a `partial` type is dropped (#886).
 */
export async function resolveTargets(
  analyzer: ILanguageAnalyzer,
  fromFile: string,
  specifier: string,
  isWithinWorkspace?: (resolvedPath: string) => boolean,
): Promise<ImportResolution[]> {
  if (analyzer.resolvePaths) {
    return (await analyzer.resolvePaths(fromFile, specifier)).map((target) => applyBoundary(target, isWithinWorkspace));
  }
  if (analyzer.resolveImport) return [await analyzer.resolveImport(fromFile, specifier)];
  return [applyBoundary(await analyzer.resolvePath(fromFile, specifier), isWithinWorkspace)];
}

/** What loading the target costs: type-only (erased) < dynamic `import()` (lazy) < static (#740, #741). */
function importStrength(imp: Pick<Dependency, "type" | "typeOnly">): number {
  if (imp.typeOnly) return 0;
  return imp.type === "dynamic" ? 1 : 2;
}

/**
 * Folds a second import of one target into the first: the strongest kind wins, so a target stays
 * type-only or lazy only while every import of it is; the first line and specifier stay.
 */
export function mergeImport(previous: Pick<Dependency, "type" | "typeOnly">, next: Pick<Dependency, "type" | "typeOnly">): void {
  if (importStrength(next) <= importStrength(previous)) return;
  // A static import replaces a lazy one; a lazy one replaces an `import type`, never an `export type`:
  // re-export lookups read `export` (SpiderSymbolService.directReexports), so that one stays runtime.
  if (previous.type === "dynamic" || (next.type === "dynamic" && previous.type === "import")) previous.type = next.type;
  delete previous.typeOnly;
}

/** Boundary check for analyzers without resolveImport(), which apply none themselves. */
function applyBoundary(
  resolvedPath: string | null,
  isWithinWorkspace?: (resolvedPath: string) => boolean,
): ImportResolution {
  if (resolvedPath && isWithinWorkspace && !isWithinWorkspace(resolvedPath)) return { path: null, outsideRoot: true };
  return { path: resolvedPath, outsideRoot: false };
}
