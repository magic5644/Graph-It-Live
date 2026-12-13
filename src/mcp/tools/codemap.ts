import * as nodePath from "node:path";
import { LspCallHierarchyAnalyzer } from "../../analyzer/LspCallHierarchyAnalyzer";
import { createFileOwners } from "../../analyzer/architecture/dotnetFileOwners";
import { getDotnetGraph } from "../../analyzer/architecture/dotnetProjects";
import type { DotnetPackage, DotnetProjectInfo } from "../../shared/architecture-model";
import { normalizePath } from "../../shared/path";
import { detectLanguageFromExtension } from "../../shared/utils/languageDetection";
import { readCsharpCallFlow } from "../../analyzer/callgraph/csharpSymbolTools";
import { visibleText } from "../../analyzer/utils/skippedFiles";
import { withExtractor } from "./csharpExtractor";
import { convertSpiderToLspFormat, getRelativePath } from "../shared/helpers";
import { validateFileExists } from "../../shared/pathSecurity";
import { workerState } from "../shared/state";
import type { GenerateCodemapParams } from "../types";

// ============================================================================
// Result type
// ============================================================================

export interface GenerateCodemapResult {
  filePath: string;
  relativePath: string;
  language: string;
  /** Total line count */
  lineCount: number;

  /** Exported symbols (public API) */
  exports: CodemapSymbol[];
  /** Internal (non-exported) symbols */
  internals: CodemapSymbol[];

  /** Files this file imports */
  dependencies: CodemapDependency[];
  /** Files that import this file (reverse deps) */
  dependents: CodemapDependent[];

  /** Intra-file call flow edges (caller → callee) */
  callFlow: CodemapCallEdge[];
  /** Whether cycles were detected in the call flow */
  hasCycle: boolean;
  /** Symbol IDs involved in cycles */
  cycleSymbols: string[];

  analysisTimeMs: number;

  /** `.cs` file in a .NET workspace: the projects owning it (#896); `[]` plus `note` when none does. Absent otherwise. */
  projects?: CodemapProject[];
  /** Owning projects past the cap of {@link CODEMAP_PROJECTS_CAP}. */
  projectsTotal?: number;
  note?: string;
}

/** Owning projects listed per `.cs` file, and packages per project; the rest is behind explore_architecture level units. */
export const CODEMAP_PROJECTS_CAP = 5;
export const CODEMAP_PACKAGES_CAP = 20;

export interface CodemapProject {
  file: string;
  targetFrameworks: string[];
  outputType?: string;
  rootNamespace?: string;
  assemblyName?: string;
  centralVersions: boolean;
  packages: DotnetPackage[];
  /** Set when `packages` was cut: the count past the cut. */
  packagesTotal?: number;
  partial?: string[];
}

interface CodemapSymbol {
  name: string;
  kind: string;
  line: number;
  category: string;
}

interface CodemapDependency {
  module: string;
  resolvedPath: string | null;
  relativePath: string | null;
  type: string;
  line: number;
  /** Every import of the target is type-only: erased at runtime (#745) */
  typeOnly?: true;
}

interface CodemapDependent {
  path: string;
  relativePath: string;
  type: string;
  line: number;
  /** Every import of this file in the dependent is type-only (#745) */
  typeOnly?: true;
}

interface CodemapCallEdge {
  caller: string;
  callee: string;
  line: number;
}

// ============================================================================
// Execution
// ============================================================================

export async function executeGenerateCodemap(
  params: GenerateCodemapParams,
): Promise<GenerateCodemapResult> {
  const { filePath } = params;
  const spider = workerState.getSpider();
  const config = workerState.getConfig();
  const startTime = Date.now();

  await validateFileExists(filePath);

  const ext = nodePath.extname(filePath).toLowerCase();
  const language = detectLanguageFromExtension(ext);
  const relativePath = getRelativePath(filePath, config.rootDir);

  // --- 1. Line count (lightweight), from one bounded read ---
  const csharp = ext === ".cs" ? await withExtractor((extractor) => readCsharpCallFlow(filePath, config.rootDir, extractor)) : undefined;
  const lineCount = csharp?.lineCount ?? (await readBounded(filePath, relativePath)).split("\n").length;

  // --- 2. Symbol graph (functions, classes, exports) ---
  const { symbols, dependencies: symbolDeps } =
    await spider.getSymbolGraph(filePath);

  const exports: CodemapSymbol[] = symbols
    .filter((s) => s.isExported)
    .map(toCodemapSymbol);
  const internals: CodemapSymbol[] = symbols
    .filter((s) => !s.isExported)
    .map(toCodemapSymbol);

  // --- 3. File-level dependencies (imports) ---
  const deps = await spider.analyze(filePath);
  const dependencies: CodemapDependency[] = deps.map((d) => ({
    module: d.module,
    resolvedPath: d.path,
    relativePath: d.path ? getRelativePath(d.path, config.rootDir) : null,
    type: d.type,
    line: d.line,
    ...(d.typeOnly ? { typeOnly: true as const } : {}),
  }));

  // --- 4. Reverse dependencies (who imports this file) ---
  let dependents: CodemapDependent[] = [];
  try {
    const refs = await spider.findReferencingFiles(filePath);
    dependents = refs.map((r) => ({
      path: r.path,
      relativePath: getRelativePath(r.path, config.rootDir),
      type: r.type,
      line: r.line,
      ...(r.typeOnly ? { typeOnly: true as const } : {}),
    }));
  } catch {
    // Reverse index may not be ready yet — non-fatal
  }

  // --- 5. Intra-file call flow: a failure is an error, never an empty flow ---
  let callFlow: CodemapCallEdge[];
  let hasCycle: boolean;
  let cycleSymbols: string[];
  if (csharp) {
    ({ edges: callFlow, hasCycle, cycleSymbols } = csharp);
  } else {
    const lspData = convertSpiderToLspFormat(
      { symbols, dependencies: symbolDeps },
      filePath,
    );
    const graph = new LspCallHierarchyAnalyzer().buildIntraFileGraph(filePath, lspData);
    callFlow = graph.edges.map((e) => ({
      caller: stripFilePath(e.source),
      callee: stripFilePath(e.target),
      line: e.line,
    }));
    hasCycle = graph.hasCycle;
    cycleSymbols = (graph.cycleNodes ?? []).map(stripFilePath);
  }

  const analysisTimeMs = Date.now() - startTime;

  return {
    filePath,
    relativePath,
    language,
    lineCount,
    exports,
    internals,
    dependencies,
    dependents,
    callFlow,
    hasCycle,
    cycleSymbols,
    analysisTimeMs,
    ...(ext === ".cs" ? owningProjects(config.rootDir, relativePath) : {}),
  };
}

// ============================================================================
// Helpers
// ============================================================================

const MAX_CODEMAP_FILE_BYTES = 5 * 1024 * 1024;

/** The file text, after a `stat` check: a file over the limit is an error naming it workspace-relative, never read into memory. */
async function readBounded(filePath: string, relativePath: string): Promise<string> {
  const fs = await import("node:fs/promises");
  const { size } = await fs.stat(filePath);
  if (size > MAX_CODEMAP_FILE_BYTES) {
    throw new Error(`Codemap of ${visibleText(relativePath)} could not be read: too large (${size} > ${MAX_CODEMAP_FILE_BYTES} bytes)`);
  }
  return fs.readFile(filePath, "utf-8");
}

function toCodemapSymbol(s: {
  name: string;
  kind: string;
  line: number;
  category: string;
}): CodemapSymbol {
  return { name: s.name, kind: s.kind, line: s.line, category: s.category };
}

const toCodemapProject = ({ file, targetFrameworks, outputType, rootNamespace, assemblyName, centralVersions, packages, packagesTotal, partial }: DotnetProjectInfo): CodemapProject => ({
  file, targetFrameworks, outputType, rootNamespace, assemblyName, centralVersions,
  packages: packages.slice(0, CODEMAP_PACKAGES_CAP),
  ...(packages.length > CODEMAP_PACKAGES_CAP || packagesTotal !== undefined ? { packagesTotal: packagesTotal ?? packages.length } : {}),
  ...(partial === undefined ? {} : { partial }),
});

/** The projects owning a `.cs` file, from the shared project model (no new walk); nothing outside a .NET workspace. */
function owningProjects(rootDir: string, relativePath: string): Pick<GenerateCodemapResult, "projects" | "projectsTotal" | "note"> {
  const dotnet = getDotnetGraph(rootDir);
  if (dotnet.facts.size === 0) return {};
  const folders = new Set(createFileOwners(dotnet, [relativePath]).ownersOf(normalizePath(relativePath)));
  const owning = dotnet.projects.filter((project) => folders.has(project.folder)).flatMap((project) => dotnet.facts.get(project.file) ?? []);
  if (owning.length === 0) return { projects: [], note: folders.size === 0 ? "no .csproj owns this file" : "the .csproj owning this file could not be read: run explore_architecture level units for its project warnings" };
  return {
    projects: owning.slice(0, CODEMAP_PROJECTS_CAP).map(toCodemapProject),
    ...(owning.length > CODEMAP_PROJECTS_CAP ? { projectsTotal: owning.length } : {}),
  };
}

/** Strip the "filePath:" prefix from symbol IDs like "/a/b.ts:myFunc" → "myFunc" */
function stripFilePath(symbolId: string): string {
  const colonIndex = symbolId.lastIndexOf(":");
  return colonIndex >= 0 ? symbolId.slice(colonIndex + 1) : symbolId;
}
