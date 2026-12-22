/**
 * The C# answers of the symbol language model tools (#913): the same sources and mappers as the MCP tools (call graph
 * for a member, symbol graph for a type, a bounded single-file extraction for the call flow). NO writes to the persistent
 * index: the extractor is private to each call and disposed afterwards.
 */

import type { Database } from 'sql.js';
import { GraphExtractor } from '@/analyzer/callgraph/GraphExtractor';
import { toIndexedSymbolId } from '@/analyzer/callgraph/CallGraphRelations';
import {
  csharpTypeDependents,
  readCsharpCallFlow,
  readCsharpExtraction,
  routeCsharpSymbol,
  type FileCallFlow,
} from '@/analyzer/callgraph/csharpSymbolTools';
import type { Spider } from '@/analyzer/Spider';
import type { SymbolDependency } from '@/analyzer/types';
import {
  impactCsharpMember,
  pickMember,
  traceCsharpMember,
  transitiveTypeError,
  type CsharpSymbolRequest,
} from '@/mcp/tools/csharpCallGraph';
import { memberImpact, type MemberImpactAnswer } from '@/mcp/tools/memberCallGraph';
import type { CsharpPaging, ImpactedItem, TraceFunctionExecutionResult } from '@/mcp/types';
import type { CallGraphViewService } from './CallGraphViewService';

export const CALL_GRAPH_NOT_BUILT = 'The call graph index is not built: open Show Call Graph or wait for background indexing, then retry.';

/** What a C# tool needs from the extension: the workspace, the parser location, the symbol graph and the call graph. */
export interface CsharpToolContext {
  rootDir: string;
  extensionPath?: string;
  spider: Spider;
  callGraph: CallGraphViewService | null;
}

/** Runs `use` with an extractor of its own (about 77 ms cold), disposed afterwards: the persistent index is never written. */
async function withOwnExtractor<T>(context: CsharpToolContext, use: (extractor: GraphExtractor) => Promise<T>): Promise<T> {
  if (!context.extensionPath) throw new Error('Call flow could not be read: language unavailable');
  const extractor = new GraphExtractor({ extensionPath: context.extensionPath, workspaceRoot: context.rootDir });
  try {
    return await use(extractor);
  } finally {
    extractor.dispose();
  }
}

/** The call graph with pending edits applied, built on first use; an error while the service is absent. */
export async function csharpCallGraphDb(context: CsharpToolContext): Promise<Database> {
  if (!context.callGraph) throw new Error(CALL_GRAPH_NOT_BUILT);
  return (await context.callGraph.ensureFreshForQuery(context.rootDir)).getDb();
}

/** The impact of a method of a non-C# file (#975): same source as the MCP tool. */
export function lmMemberImpact(context: CsharpToolContext, filePath: string, symbolName: string, depth: number): Promise<MemberImpactAnswer> {
  return memberImpact({
    filePath,
    symbolName,
    rootDir: context.rootDir,
    depth,
    spider: context.spider,
    withExtractor: (use) => withOwnExtractor(context, use),
    openDb: () => csharpCallGraphDb(context),
  });
}

export function csharpCallFlow(context: CsharpToolContext, filePath: string): Promise<FileCallFlow & { lineCount: number }> {
  return withOwnExtractor(context, (extractor) => readCsharpCallFlow(filePath, context.rootDir, extractor));
}

export function csharpTrace(context: CsharpToolContext, request: CsharpSymbolRequest, maxDepth: number): Promise<TraceFunctionExecutionResult> {
  return csharpCallGraphDb(context).then((db) => traceCsharpMember(db, context.rootDir, request, maxDepth));
}

export type CsharpImpact =
  | { kind: 'type'; dependents: SymbolDependency[]; paging: CsharpPaging }
  | { kind: 'member'; target: { id: string; filePath: string; relativePath: string; symbolName: string }; items: ImpactedItem[]; paging: CsharpPaging };

/**
 * A type is answered by the symbol graph (its users, direct only), a member by the call graph (its callers), decided from
 * the single-file extraction of its file, like the MCP tool. `includeTransitive` on a type is refused.
 */
export async function csharpImpact(
  context: CsharpToolContext,
  request: CsharpSymbolRequest,
  depth: number,
  includeTransitive = false,
): Promise<CsharpImpact> {
  const { rootDir, spider } = context;
  const selector = {
    symbolName: request.symbolName,
    ...(request.symbolId === undefined ? {} : { symbolId: toIndexedSymbolId(request.symbolId, request.filePath, rootDir) }),
    ...(request.startLine === undefined ? {} : { startLine: request.startLine }),
  };
  const { extraction } = await withOwnExtractor(context, (extractor) => readCsharpExtraction(request.filePath, rootDir, extractor));
  if (routeCsharpSymbol(extraction.nodes, selector) === 'type') {
    if (includeTransitive) throw new Error(transitiveTypeError(request.symbolName));
    const { dependents } = await csharpTypeDependents(spider, request.filePath, rootDir, extraction.nodes, selector);
    return { kind: 'type', dependents, paging: { dataSource: 'symbol-graph' } };
  }
  const { target, items, paging } = impactCsharpMember(await csharpCallGraphDb(context), rootDir, request, depth);
  return { kind: 'member', target, items, paging };
}

/** The call graph symbol id of a member named by file and name (callers): not found and ambiguous are errors. */
export async function csharpMemberId(context: CsharpToolContext, request: CsharpSymbolRequest): Promise<{ db: Database; id: string }> {
  const db = await csharpCallGraphDb(context);
  return { db, id: pickMember(db, context.rootDir, request).id };
}
