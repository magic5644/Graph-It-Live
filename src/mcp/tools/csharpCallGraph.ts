/**
 * C# trace and impact of a member (#913): the call graph walk mapped to the tool results. Shared by the MCP tools and
 * the VS Code language model tools; takes an open call graph database and never reads `workerState`. NO vscode imports.
 */

import type { Database } from "sql.js";
import {
  pickCallGraphSymbol,
  shellQuote,
  shownText,
  walkCallGraph,
  type CallGraphWalk,
  type FileCallFlow,
} from "@/analyzer/callgraph/csharpSymbolTools";
import { shownRelation, shownSymbol, type CallGraphRelation } from "@/analyzer/callgraph/CallGraphRelations";
import type { CallGraphSymbol } from "@/analyzer/callgraph/CallGraphSymbolLookup";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { visibleText } from "@/analyzer/utils/skippedFiles";
import { isPathWithinRoot, toWorkspaceRelativePath } from "@/shared/pathSecurity";
import type { CallChainEntry, CsharpPaging, ImpactedItem, TraceFunctionExecutionResult, VerifyDependencyUsageResult } from "../types";
import type { LspCallHierarchyAnalyzer } from "@/analyzer/LspCallHierarchyAnalyzer";
import { MAX_CSHARP_ID_CHARS } from "@/analyzer/languages/csharpLimits";
import { normalizePath } from "@/shared/path";
import type { IntraFileGraph } from "@/shared/types";

export const CSHARP_FILE = /\.cs$/i;

/** What names one symbol of a `.cs` file. `symbolId` is the id of a previous result (1-based line). */
export interface CsharpSymbolRequest {
  filePath: string;
  symbolName: string;
  symbolId?: string;
  startLine?: number;
}

/** `symbolId` and `startLine` narrow C# symbols only: on another file they would be ignored, so they are an error. */
export function assertSelectorLanguage(request: CsharpSymbolRequest, rootDir: string): void {
  if (request.symbolId === undefined && request.startLine === undefined) return;
  if (CSHARP_FILE.test(request.filePath)) return;
  throw new Error(`symbolId and startLine are supported for C# files only; got ${visibleText(toWorkspaceRelativePath(request.filePath, rootDir))}`);
}

/** A path read from the call graph index: it must stay inside the workspace (the database is read from disk, not trusted). */
export function indexedRelativePath(absolutePath: string, rootDir: string): string {
  if (!isPathWithinRoot(absolutePath, rootDir)) {
    throw new Error("The call graph index references a path outside the workspace: run rebuild_index");
  }
  return visibleText(toWorkspaceRelativePath(absolutePath, rootDir));
}

/** The one call graph symbol a request names, or the error that says why none (ambiguous = exit 2, others exit 1). */
export function pickMember(db: Database, rootDir: string, request: CsharpSymbolRequest): CallGraphSymbol {
  const pick = pickCallGraphSymbol(db, rootDir, request);
  if (pick.ok) return pick.symbol;
  const code = pick.code === "ambiguous" ? SpiderErrorCode.AMBIGUOUS_REFERENCE : SpiderErrorCode.SYMBOL_UNRESOLVED;
  throw new SpiderError(pick.message, code);
}

/** includeTransitive on a C# type: its users are listed at type level only. */
export function transitiveTypeError(symbolName: string): string {
  return `Transitive impact of the C# type '${shownText(symbolName)}' is not available: its users are listed at type level. Run get_impact_analysis on one of its members, or set includeTransitive=false.`;
}

/** The command that reads the next page: `query_call_graph` walks the same BFS, so `--offset` lines up. */
export function nextPageCommand(
  request: CsharpSymbolRequest,
  rootDir: string,
  direction: "callers" | "callees",
  depth: number,
  offset: number,
): string {
  const parts = [
    "graph-it tool query_call_graph",
    `--filePath ${shellQuote(toWorkspaceRelativePath(request.filePath, rootDir))}`,
    `--symbolName ${shellQuote(request.symbolName)}`,
  ];
  if (request.symbolId !== undefined) parts.push(`--symbolId ${shellQuote(request.symbolId)}`);
  if (request.startLine !== undefined) parts.push(`--startLine ${request.startLine}`);
  parts.push(`--direction ${direction}`, `--depth ${depth}`, `--offset ${offset}`);
  return parts.join(" ");
}

function pagingOf(walk: CallGraphWalk, command: (offset: number) => string): CsharpPaging {
  return {
    dataSource: "call-graph",
    ...(walk.truncated && walk.nextOffset !== undefined
      ? { truncated: true as const, nextOffset: walk.nextOffset, nextPageCommand: command(walk.nextOffset) }
      : {}),
  };
}

const referenceOnly = (relation: CallGraphRelation): { relation?: "REFERENCES" } =>
  relation.relation === "REFERENCES" ? { relation: "REFERENCES" } : {};

/** trace_function_execution of a C# symbol: the callees of the call graph, nearest hop first. */
export function traceCsharpMember(db: Database, rootDir: string, request: CsharpSymbolRequest, maxDepth: number): TraceFunctionExecutionResult {
  const root = pickMember(db, rootDir, request);
  const walk = walkCallGraph(db, root, "callees", maxDepth);
  const shownRoot = shownSymbol(root);
  const visited = new Set<string>([shownRoot.id]);
  const callChain: CallChainEntry[] = walk.relations.map((stored) => {
    const relation = shownRelation(stored);
    visited.add(relation.targetId);
    // Refuses a stored path outside the root before anything of it is shown.
    const resolvedRelativePath = indexedRelativePath(relation.targetFile, rootDir);
    return {
      depth: stored.depth ?? 1,
      callerSymbolId: relation.sourceId,
      calledSymbolId: relation.targetId,
      calledFilePath: visibleText(relation.targetFile),
      resolvedFilePath: visibleText(relation.targetFile),
      resolvedRelativePath,
      line: relation.sourceLine,
      ...referenceOnly(relation),
    };
  });
  return {
    rootSymbol: {
      id: shownRoot.id,
      filePath: root.filePath,
      relativePath: indexedRelativePath(root.filePath, rootDir),
      symbolName: shownText(root.name),
    },
    maxDepth,
    callCount: callChain.length,
    uniqueSymbolCount: visited.size,
    maxDepthReached: walk.depthReached,
    callChain,
    visitedSymbols: [...visited],
    ...pagingOf(walk, (offset) => nextPageCommand(request, rootDir, "callees", maxDepth, offset)),
  };
}

/** The callers of a C# member for get_impact_analysis: every relation is a runtime use (inheritance and references included). */
export function impactCsharpMember(
  db: Database,
  rootDir: string,
  request: CsharpSymbolRequest,
  depth: number,
): { target: { id: string; filePath: string; relativePath: string; symbolName: string }; items: ImpactedItem[]; paging: CsharpPaging } {
  const root = pickMember(db, rootDir, request);
  const walk = walkCallGraph(db, root, "callers", depth);
  const items: ImpactedItem[] = walk.relations.map((stored) => {
    const relation = shownRelation(stored);
    // Refuses a stored path outside the root before anything of it is shown.
    const relativePath = indexedRelativePath(relation.sourceFile, rootDir);
    return {
      symbolId: relation.sourceId,
      filePath: visibleText(relation.sourceFile),
      relativePath,
      line: relation.sourceLine,
      usageType: "runtime",
      ...referenceOnly(relation),
      depth: stored.depth ?? 1,
    };
  });
  return {
    target: {
      id: shownSymbol(root).id,
      filePath: root.filePath,
      relativePath: indexedRelativePath(root.filePath, rootDir),
      symbolName: shownText(root.name),
    },
    items,
    paging: pagingOf(walk, (offset) => nextPageCommand(request, rootDir, "callers", depth, offset)),
  };
}

/** Most used symbols a C# verify answer lists. */
const MAX_USED_SYMBOLS = 20;

/** A `using` alone is not a use: the symbols are the target's types the source's binder-proven uses reach. */
export async function verifyCsharpUsage(
  spider: { getSymbolUsesBetween(source: string, target: string): Promise<{ usedSymbols: string[]; usedSymbolCount: number }> },
  sourceFile: string,
  targetFile: string,
  rootDir: string,
): Promise<VerifyDependencyUsageResult> {
  if (!CSHARP_FILE.test(targetFile)) {
    throw new Error(`verify_dependency_usage on a C# file needs a C# target; got ${visibleText(toWorkspaceRelativePath(targetFile, rootDir))}.`);
  }
  const { usedSymbols, usedSymbolCount } = await spider.getSymbolUsesBetween(sourceFile, targetFile);
  const omitted = usedSymbols.length - MAX_USED_SYMBOLS;
  return {
    sourceFile,
    targetFile,
    isUsed: usedSymbolCount > 0,
    usedSymbolCount,
    ...(usedSymbolCount > 0 ? { usedSymbols: usedSymbols.slice(0, MAX_USED_SYMBOLS).map((symbol) => shownText(symbol, MAX_CSHARP_ID_CHARS)) } : {}),
    ...(omitted > 0 ? { usedSymbolsOmitted: omitted } : {}),
  };
}

type LspData = Parameters<LspCallHierarchyAnalyzer["buildIntraFileGraph"]>[1];

/**
 * The nodes of the symbol graph with the intra-file calls of the extraction. An overload label `Write:190` is the node
 * `Write`; a bare `Emit` is the one node named `X.Emit` (explicit interface implementation). A call whose name matches no
 * node, or several, is counted in `dropped`, never silently lost.
 */
export function csharpLogicGraph(
  analyzer: LspCallHierarchyAnalyzer,
  filePath: string,
  lspData: LspData,
  flow: FileCallFlow,
): { graph: IntraFileGraph; dropped: number } {
  const graph = analyzer.buildIntraFileGraph(filePath, { ...lspData, outgoingCalls: new Map() });
  const ids = new Set(graph.nodes.map((node) => node.id));
  const prefix = `${normalizePath(filePath)}:`;
  const idOf = (label: string): string | undefined => {
    const name = label.replace(/:\d+$/, "");
    if (ids.has(prefix + name)) return prefix + name;
    const qualified = [...ids].filter((id) => id.startsWith(prefix) && id.endsWith(`.${name}`));
    return qualified.length === 1 ? qualified[0] : undefined;
  };
  const edges: IntraFileGraph["edges"] = [];
  let dropped = 0;
  for (const edge of flow.edges) {
    const [source, target] = [idOf(edge.caller), idOf(edge.callee)];
    if (source === undefined || target === undefined) dropped++;
    else edges.push({ source, target, relation: "calls", direction: "outgoing", line: edge.line });
  }
  const cycleNodes = [...new Set(flow.cycleSymbols.map(idOf).filter((id): id is string => id !== undefined))];
  return { graph: { ...graph, edges, hasCycle: flow.hasCycle, cycleNodes: flow.hasCycle ? cycleNodes : undefined }, dropped };
}
