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
} from "@/analyzer/callgraph/csharpSymbolTools";
import { shownRelation, shownSymbol, type CallGraphRelation } from "@/analyzer/callgraph/CallGraphRelations";
import type { CallGraphSymbol } from "@/analyzer/callgraph/CallGraphSymbolLookup";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { visibleText } from "@/analyzer/utils/skippedFiles";
import { isPathWithinRoot, toWorkspaceRelativePath } from "@/shared/pathSecurity";
import type { CallChainEntry, CsharpPaging, ImpactedItem, TraceFunctionExecutionResult } from "../types";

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
  throw new Error(`symbolId and startLine supported C# files only; got ${visibleText(toWorkspaceRelativePath(request.filePath, rootDir))}`);
}

/** A path read from the call graph index: it must stay inside the workspace (the database is read from disk, not trusted). */
export function indexedRelativePath(absolutePath: string, rootDir: string): string {
  if (!isPathWithinRoot(absolutePath, rootDir)) {
    throw new Error("The call graph index references path outside workspace: run rebuild_index");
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
    return {
      depth: stored.depth ?? 1,
      callerSymbolId: relation.sourceId,
      calledSymbolId: relation.targetId,
      calledFilePath: relation.targetFile,
      resolvedFilePath: relation.targetFile,
      resolvedRelativePath: indexedRelativePath(relation.targetFile, rootDir),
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
    return {
      symbolId: relation.sourceId,
      filePath: relation.sourceFile,
      relativePath: indexedRelativePath(relation.sourceFile, rootDir),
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
