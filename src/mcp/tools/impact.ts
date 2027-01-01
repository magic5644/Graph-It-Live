import * as path from "node:path";
import type { AnalyzeFile } from "../../analyzer/architecture/ArchitectureGraphBuilder";
import { readReviewTrees, reviewArchitecture, type ReviewTrees } from "../../analyzer/architecture/architectureReview";
import { addedFileCycles, BranchWatchAnalyzer } from "../../analyzer/BranchWatchAnalyzer";
import type { IndexedImports } from "../../analyzer/architecture/reviewBaseImports";
import { ReviewCache } from "../../analyzer/cache/ReviewCache";
import { ReviewGateAnalyzer, type SymbolDependentsProvider } from "../../analyzer/ReviewGateAnalyzer";
import type { Spider } from "../../analyzer/Spider";
import type { SymbolDependency } from "../../analyzer/types";
import { csharpTypeDependents, readCsharpExtraction, routeCsharpSymbol, shownText } from "../../analyzer/callgraph/csharpSymbolTools";
import { toIndexedSymbolId } from "../../analyzer/callgraph/CallGraphRelations";
import { readCurrentFile } from "../../analyzer/utils/currentFile";
import { symbolNotFoundMessage } from "../../analyzer/utils/SymbolLookup";
import { normalizePath } from "../../shared/path";
import { getRelativePath } from "../shared/helpers";
import { validateFileExists } from "../../shared/pathSecurity";
import { ensureCallGraphReady } from "./callgraph";
import { assertSelectorLanguage, CSHARP_FILE, impactCsharpMember, transitiveTypeError } from "./csharpCallGraph";
import { withExtractor } from "./csharpExtractor";
import { checkImpactSymbol, memberImpact, unroutedMemberNote, unverifiedNote, type MemberImpact } from "./memberCallGraph";
import { workerState } from "../shared/state";
import type {
    AnalyzeBreakingChangesParams,
    AnalyzeBreakingChangesResult,
    BreakingChangeInfo,
    GetImpactAnalysisParams,
    GetImpactAnalysisResult,
    ImpactedItem,
    CsharpPaging,
    ReviewPrParams,
    ReviewPrResult,
} from "../types";

/**
 * Exposes every available warmed Spider symbol-analysis capability to review analysis.
 * `extensionPath` locates the WASM parsers: without it, import cycles of Python, Rust, Go, Java and C# files cannot be read.
 */
export function createSpiderDependentsProvider(
  spider: Pick<Spider, "getSymbolDependents" | "getSymbolGraph" | "findUnusedSymbols" | "findReferencingFiles" | "findReferencingFilesWithFallback">,
  rootDir?: string,
  extensionPath?: string,
): SymbolDependentsProvider {
  // Read at runtime, not in the parameter type: every caller passes a full Spider, and the review
  // gate rates a new required member of an exported signature as breaking.
  const { analyze, isReverseIndexEnabled } = spider as Partial<Pick<Spider, "analyze" | "isReverseIndexEnabled">>;
  const isIndexed = () => isReverseIndexEnabled?.call(spider) ?? false;
  return {
    getSymbolDependents: (filePath, symbolName) => spider.getSymbolDependents(filePath, symbolName),
    getSymbolGraph: (filePath) => spider.getSymbolGraph(filePath),
    // An export that tests use is not unused evidence for a review.
    findUnusedSymbols: async (filePath) =>
      (await spider.findUnusedSymbols(filePath)).filter((symbol) => !symbol.reasons.includes("test-only-use")),
    findReferencingFiles: (filePath) => spider.findReferencingFiles(filePath),
    findReferencingFilesWithFallback: (filePath) => spider.findReferencingFilesWithFallback(filePath),
    ...(rootDir && analyze && reviewTreeProvider(rootDir, (filePath) => analyze.call(spider, filePath), indexedImports(spider, rootDir), isIndexed, extensionPath)),
  };
}

/** What the index holds, for the head of a review: after a restore, analyze() parses every file again (#1032). */
export function indexedImports(spider: object, rootDir: string): IndexedImports | undefined {
  const { analyzeFromIndex, getUnresolvedImports, getUnresolvedImportersOf } = spider as Partial<Pick<Spider, "analyzeFromIndex" | "getUnresolvedImports" | "getUnresolvedImportersOf">>;
  return analyzeFromIndex && getUnresolvedImports && getUnresolvedImportersOf && {
    read: (filePath) => analyzeFromIndex.call(spider, filePath),
    unresolved: async (moves) => new Set([
      // An ambiguous name depends on indexed files only, which the index follows.
      ...(await getUnresolvedImports.call(spider) ?? []).flatMap(({ importer, ambiguous }) => (ambiguous ? [] : [importer])),
      ...moves.flatMap((file) => getUnresolvedImportersOf.call(spider, path.join(rootDir, file))),
    ]),
  };
}

/**
 * Import cycles and architecture rules of one review, read from the same head and base trees:
 * each pair of refs is parsed once, whichever check asks first (#603).
 */
function reviewTreeProvider(rootDir: string, analyzeFile: AnalyzeFile, index: IndexedImports | undefined, isIndexed: () => boolean, extensionPath?: string):
  Pick<SymbolDependentsProvider, "findFileCycles" | "reviewArchitecture" | "whenHeadRead"> {
  const git = new BranchWatchAnalyzer(rootDir, undefined, extensionPath);
  const trees = new Map<string, { read: Promise<ReviewTrees>; headRead: Promise<void> }>();
  const read = (baseRef: string, headRef: string) => {
    const key = `${baseRef}\0${headRef}`;
    let pending = trees.get(key);
    if (!pending) {
      let onHeadRead = () => {};
      const headRead = new Promise<void>((resolve) => { onHeadRead = resolve; });
      const reading = readReviewTrees({
        workspaceRoot: rootDir,
        analyzeFile,
        index,
        withRefTree: (ref, readTree) => git.withRefTree(ref, readTree),
        mergeBase: (base, head) => git.mergeBase(base, head),
        renames: (from, to) => git.renames(from, to),
        // Without an index, a file too large to analyze reads as one without imports: the base parses every file and reports it.
        ...(isIndexed() && { changes: (from: string, to: string | undefined) => git.changes(from, to) }),
        onHeadRead,
        extensionPath,
      }, baseRef, headRef);
      // A head that cannot be read ends the wait too; the checks that read the trees report why.
      reading.catch(onHeadRead);
      pending = { read: reading, headRead };
      trees.set(key, pending);
    }
    return pending;
  };
  return {
    findFileCycles: async (changedFiles, baseRef, headRef) => {
      const { head, base, limitations } = await read(baseRef, headRef).read;
      return { cycles: addedFileCycles(head.imports ?? [], base.imports ?? [], changedFiles), limitations };
    },
    reviewArchitecture: async (changedFiles, baseRef, headRef) => reviewArchitecture(await read(baseRef, headRef).read, changedFiles, { base: baseRef, head: headRef }),
    whenHeadRead: (baseRef, headRef) => read(baseRef, headRef).headRead,
  };
}

/** Run a deterministic local Git-diff review using the warmed reverse symbol index. */
export async function executeReviewPr(params: ReviewPrParams): Promise<ReviewPrResult> {
  const config = workerState.getConfig();
  const spider = workerState.getSpider();
  const analyzer = new ReviewGateAnalyzer(
    config.rootDir, createSpiderDependentsProvider(spider, config.rootDir, config.extensionPath), undefined, config.extensionPath,
  );
  // Same cache as the CLI (#840), off when the process runs without the shared .graph-it/cache/.
  if (!workerState.indexCache) return analyzer.analyze(params);
  const cache = new ReviewCache(config.rootDir, { excludeNodeModules: config.excludeNodeModules });
  return (await cache.getOrCompute(params, () => analyzer.analyzeWithDelta(params), spider)).result;
}

/**
 * Analyze breaking changes between old and new file versions
 */
export async function executeAnalyzeBreakingChanges(
  params: AnalyzeBreakingChangesParams,
): Promise<AnalyzeBreakingChangesResult> {
  const { filePath, symbolName, oldContent } = params;

  // Only an omitted newContent falls back to the file on disk: "" means the file was emptied.
  let newContent = params.newContent;
  if (newContent === undefined) {
    // Bounded read (1 MiB, no link followed); its fixed messages name the workspace-relative path only.
    newContent = readCurrentFile(filePath, workerState.getConfig().rootDir);
  }

  const astWorkerHost = workerState.getAstWorkerHost();

  // The analyzer's message already names what is wrong (missing symbol, parse error).
  const results = await astWorkerHost.analyzeBreakingChanges(
    filePath,
    oldContent,
    newContent,
    symbolName,
  );

  // Aggregate all breaking changes
  const breakingChanges: BreakingChangeInfo[] = [];
  const nonBreakingChanges: string[] = [];
  const removedSymbols: string[] = [];

  for (const result of results) {
    for (const change of result.breakingChanges) {
      breakingChanges.push({
        type: change.type,
        symbolName: change.symbolName,
        description: change.description,
        severity: change.severity,
        oldValue: change.oldValue,
        newValue: change.newValue,
        line: change.line,
      });

      if (change.type === "member-removed") {
        removedSymbols.push(change.symbolName);
      }
    }
    nonBreakingChanges.push(...result.nonBreakingChanges);
  }

  // Count by severity
  const errorCount = breakingChanges.filter(
    (c) => c.severity === "error",
  ).length;
  const warningCount = breakingChanges.filter(
    (c) => c.severity === "warning",
  ).length;

  return {
    filePath,
    breakingChangeCount: breakingChanges.length,
    errorCount,
    warningCount,
    breakingChanges,
    nonBreakingChanges,
    removedSymbols,
  };
}

/**
 * Create an impacted item from a symbol dependency
 */
function createImpactedItem(
  dep: SymbolDependency,
  depth: number,
  rootDir: string,
): ImpactedItem {
  // The impacted item is the caller: dep.targetFilePath is the file being changed.
  const callerFilePath = parseSymbolId(dep.sourceSymbolId)?.filePath ?? dep.sourceSymbolId;
  return {
    symbolId: dep.sourceSymbolId,
    filePath: callerFilePath,
    relativePath: getRelativePath(callerFilePath, rootDir),
    ...(dep.line === undefined ? {} : { line: dep.line }),
    usageType: dep.isTypeOnly ? "type-only" : "runtime",
    ...(dep.relation && { relation: dep.relation }),
    depth,
  };
}

/**
 * Determine impact level based on metrics
 */
function determineImpactLevel(
  runtimeCount: number,
  totalCount: number,
): "high" | "medium" | "low" {
  if (runtimeCount >= 10 || totalCount >= 20) return "high";
  if (runtimeCount >= 3 || totalCount >= 5) return "medium";
  return "low";
}

/**
 * Calculate impact metrics from items
 */
function calculateImpactMetrics(items: ImpactedItem[]): {
  directCount: number;
  transitiveCount: number;
  runtimeCount: number;
  typeOnlyCount: number;
} {
  return {
    directCount: items.filter((i) => i.depth === 1).length,
    transitiveCount: items.filter((i) => i.depth > 1).length,
    runtimeCount: items.filter((i) => i.usageType === "runtime").length,
    typeOnlyCount: items.filter((i) => i.usageType === "type-only").length,
  };
}

/**
 * Parse symbolId into file path and symbol name
 */
function parseSymbolId(
  symbolId: string,
): { filePath: string; symbolName: string } | null {
  const parts = symbolId.split(":");
  if (parts.length < 2) return null;

  const symbolName = parts.at(-1);
  if (!symbolName) return null;

  return {
    filePath: parts.slice(0, -1).join(":"),
    symbolName,
  };
}

/**
 * Context for processing transitive dependents
 */
interface TransitiveContext {
  maxDepth: number;
  rootDir: string;
  visitedSymbols: Set<string>;
  affectedFilesSet: Set<string>;
  impactedItems: ImpactedItem[];
  queue: { symbolId: string; depth: number }[];
}

/**
 * Process a single transitive dependent and add to the queue
 */
function processTransitiveDependent(
  dep: SymbolDependency,
  depth: number,
  ctx: TransitiveContext,
): void {
  const sourceKey = normalizePath(dep.sourceSymbolId);
  if (ctx.visitedSymbols.has(sourceKey)) return;

  const item = createImpactedItem(dep, depth, ctx.rootDir);
  ctx.impactedItems.push(item);
  ctx.visitedSymbols.add(sourceKey);
  ctx.affectedFilesSet.add(item.filePath);

  if (depth < ctx.maxDepth) {
    ctx.queue.push({ symbolId: dep.sourceSymbolId, depth: depth + 1 });
  }
}

/**
 * Process transitive dependents
 */
async function processTransitiveDependents(
  directDependents: SymbolDependency[],
  maxDepth: number,
  rootDir: string,
  visitedSymbols: Set<string>,
  affectedFilesSet: Set<string>,
  impactedItems: ImpactedItem[],
): Promise<void> {
  const spider = workerState.getSpider();
  const queue = directDependents.map((d) => ({
    symbolId: d.sourceSymbolId,
    depth: 2,
  }));
  const ctx: TransitiveContext = {
    maxDepth,
    rootDir,
    visitedSymbols,
    affectedFilesSet,
    impactedItems,
    queue,
  };

  for (const current of ctx.queue) {
    if (current.depth > maxDepth) continue;

    const parsed = parseSymbolId(current.symbolId);
    if (!parsed) continue;

    try {
      // eslint-disable-next-line no-await-in-loop -- BFS: the queue grows while it is read, and symbol analysis is not safe under parallel calls
      const transitiveDeps = await spider.getSymbolDependents(
        parsed.filePath,
        parsed.symbolName,
      );

      for (const dep of transitiveDeps) {
        processTransitiveDependent(dep, current.depth, ctx);
      }
    } catch {
      // Skip symbols that fail to analyze
    }
  }
}

/** Longest symbol name echoed in an impact answer; a longer one is a limit error, never a cut. */
const MAX_SHOWN_SYMBOL_CHARS = 256;

/**
 * Generate human-readable impact summary
 */
function generateImpactSummary(
  symbolName: string,
  totalCount: number,
  runtimeCount: number,
  typeOnlyCount: number,
  fileCount: number,
  level: "high" | "medium" | "low",
): string {
  if (totalCount === 0) {
    return `Symbol '${symbolName}' has no known dependents. Changes should be safe.`;
  }

  let levelEmoji: string;
  if (level === "high") {
    levelEmoji = "🔴";
  } else if (level === "medium") {
    levelEmoji = "🟡";
  } else {
    levelEmoji = "🟢";
  }

  let summary = `${levelEmoji} Impact Level: ${level.toUpperCase()}\n\n`;
  summary += `Modifying '${symbolName}' will affect:\n`;
  summary += `- ${totalCount} symbol(s) across ${fileCount} file(s)\n`;

  if (runtimeCount > 0) {
    summary += `- ${runtimeCount} runtime usage(s) - tests should be run\n`;
  }
  if (typeOnlyCount > 0) {
    summary += `- ${typeOnlyCount} type-only usage(s) - only type checking affected\n`;
  }

  if (level === "high") {
    summary += `\n⚠️ High impact: Consider running full test suite and reviewing all affected files.`;
  }

  return summary;
}

/** The result of an impact analysis from its items: counts, level and summary are the same for every language. */
function impactResult(
  target: GetImpactAnalysisResult["targetSymbol"],
  items: ImpactedItem[],
  paging: CsharpPaging = {},
): GetImpactAnalysisResult {
  const metrics = calculateImpactMetrics(items);
  const impactLevel = determineImpactLevel(metrics.runtimeCount, items.length);
  const affectedFiles = [...new Set(items.map((item) => item.filePath))];
  return {
    targetSymbol: target,
    impactLevel,
    totalImpactCount: items.length,
    directImpactCount: metrics.directCount,
    transitiveImpactCount: metrics.transitiveCount,
    runtimeImpactCount: metrics.runtimeCount,
    typeOnlyImpactCount: metrics.typeOnlyCount,
    impactedItems: items,
    affectedFiles,
    summary: generateImpactSummary(target.symbolName, items.length, metrics.runtimeCount, metrics.typeOnlyCount, affectedFiles.length, impactLevel),
    ...paging,
  };
}

/** A summary with what a result does not prove: the note replaces an empty one, which would read as safe. */
function annotatedSummary(summary: string, items: ImpactedItem[], note: string | undefined): string {
  let text = summary;
  if (note !== undefined) text = items.length === 0 ? note : `${summary}\n${note}`;
  if (items.some((item) => item.relation === "REFERENCES" && /\.[jt]sx$/i.test(item.filePath))) {
    text += "\nReact props-contract compatibility is not checked (contrat de props non analysé).";
  }
  if (items.some((item) => item.relation === "REFERENCES" && /\.vue$/i.test(item.filePath))) {
    text += "\nVue props/emits compatibility is not checked (contrat de props/emits non analysé).";
  }
  return text;
}

function memberResult({ target, items, paging, note }: MemberImpact): GetImpactAnalysisResult {
  const result = impactResult(target, items, paging);
  return { ...result, summary: annotatedSummary(result.summary, items, note) };
}

/** The call graph, opened only for a member: a function or class query never pays for the index. */
async function openCallGraphDb() {
  await ensureCallGraphReady();
  const indexer = workerState.callGraphIndexer;
  if (!indexer) throw new Error("Call graph indexer not initialized");
  return indexer.getDb();
}

/**
 * A C# symbol is a type (its users come from the symbol graph) or a member (its callers from the call graph), decided
 * from the single-file extraction of its file: the call graph index is opened for a member only.
 */
async function executeCsharpImpact(params: GetImpactAnalysisParams): Promise<GetImpactAnalysisResult> {
  const { filePath, symbolName, includeTransitive = false, maxDepth = 3 } = params;
  const { rootDir } = workerState.getConfig();
  const selector = {
    symbolName,
    ...(params.symbolId === undefined ? {} : { symbolId: toIndexedSymbolId(params.symbolId, filePath, rootDir) }),
    ...(params.startLine === undefined ? {} : { startLine: params.startLine }),
  };
  const nodes = (await withExtractor((extractor) => readCsharpExtraction(filePath, rootDir, extractor))).extraction.nodes;
  if (routeCsharpSymbol(nodes, selector) === "type") {
    if (includeTransitive) {
      throw new Error(transitiveTypeError(symbolName));
    }
    const { key, dependents } = await csharpTypeDependents(workerState.getSpider(), filePath, rootDir, nodes, selector);
    const items = dependents.map((dep) => createImpactedItem(dep, 1, rootDir));
    const target = { id: `${filePath}:${key}`, filePath, relativePath: getRelativePath(filePath, rootDir), symbolName: shownText(symbolName) };
    return impactResult(target, items, { dataSource: "symbol-graph" });
  }
  const { target, items, paging } = impactCsharpMember(await openCallGraphDb(), rootDir, { filePath, symbolName, symbolId: params.symbolId, startLine: params.startLine }, includeTransitive ? maxDepth : 1);
  return impactResult(target, items, paging);
}

/**
 * Get comprehensive impact analysis for a symbol modification
 */
export async function executeGetImpactAnalysis(
  params: GetImpactAnalysisParams,
): Promise<GetImpactAnalysisResult> {
  const {
    filePath,
    symbolName,
    includeTransitive = false,
    maxDepth = 3,
  } = params;
  const spider = workerState.getSpider();
  const config = workerState.getConfig();
  await validateFileExists(filePath);
  assertSelectorLanguage(params, config.rootDir);
  if (CSHARP_FILE.test(filePath)) return executeCsharpImpact(params);

  const member = await memberImpact({
    filePath,
    symbolName,
    rootDir: config.rootDir,
    depth: includeTransitive ? maxDepth : 1,
    spider,
    withExtractor,
    openDb: openCallGraphDb,
  });
  if (member.kind === "member") return memberResult(member);

  // An unknown symbol has no dependents too: tell it apart from a safe change.
  const symbolCheck = await checkImpactSymbol(spider, filePath, symbolName, member.failure);
  if (symbolCheck.status === "missing") {
    throw new Error(
      symbolNotFoundMessage(symbolName, getRelativePath(filePath, config.rootDir), symbolCheck.suggestions),
    );
  }

  const symbolId = `${filePath}:${symbolName}`;
  const impactedItems: ImpactedItem[] = [];
  // Seeded with the target so a mutual recursion never lists it as its own impact.
  const visitedSymbols = new Set<string>([normalizePath(symbolId)]);
  const affectedFilesSet = new Set<string>();

  // Get direct dependents
  const directDependents = await spider.getSymbolDependents(
    filePath,
    symbolName,
  );

  for (const dep of directDependents) {
    const sourceKey = normalizePath(dep.sourceSymbolId);
    if (visitedSymbols.has(sourceKey)) continue;
    const item = createImpactedItem(dep, 1, config.rootDir);
    impactedItems.push(item);
    visitedSymbols.add(sourceKey);
    affectedFilesSet.add(item.filePath);
  }

  // Get transitive dependents if requested
  if (includeTransitive && maxDepth > 1) {
    await processTransitiveDependents(
      directDependents,
      maxDepth,
      config.rootDir,
      visitedSymbols,
      affectedFilesSet,
      impactedItems,
    );
  }

  // Calculate metrics
  const metrics = calculateImpactMetrics(impactedItems);
  const impactLevel = determineImpactLevel(
    metrics.runtimeCount,
    impactedItems.length,
  );

  // Generate summary
  const shownName = shownText(symbolName, MAX_SHOWN_SYMBOL_CHARS);
  const summary = annotatedSummary(
    generateImpactSummary(
      shownName,
      impactedItems.length,
      metrics.runtimeCount,
      metrics.typeOnlyCount,
      affectedFilesSet.size,
      impactLevel,
    ),
    impactedItems,
    symbolCheck.status === "found" ? await unroutedMemberNote(spider, filePath, symbolName, member.failure) : unverifiedNote(symbolName, "callers"),
  );

  return {
    targetSymbol: {
      id: symbolId,
      filePath,
      relativePath: getRelativePath(filePath, config.rootDir),
      symbolName: shownName,
    },
    impactLevel,
    totalImpactCount: impactedItems.length,
    directImpactCount: metrics.directCount,
    transitiveImpactCount: metrics.transitiveCount,
    runtimeImpactCount: metrics.runtimeCount,
    typeOnlyImpactCount: metrics.typeOnlyCount,
    impactedItems,
    affectedFiles: Array.from(affectedFilesSet),
    summary,
  };
}
