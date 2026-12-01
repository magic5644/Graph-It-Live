/**
 * graphitlive_find_decorators (#414): decorator applications from the call graph index.
 * The computation lives in the analyzer (findDecoratorsInDb), shared with the CLI and the VS Code LM tool.
 */
import { findDecoratorsInDb, type FindDecoratorsResult, type QueryStyle } from "@/analyzer/callgraph/decoratorQuery";
import { workerState } from "../shared/state";
import type { FindDecoratorsParams } from "../types";
import { ensureCallGraphReady } from "./callgraph";

/** Parameter names and next steps as an MCP client writes them. */
export const MCP_DECORATOR_STYLE: QueryStyle = {
  option: (name) => name,
  next: (args) => `graphitlive_find_decorators ${args}`,
  reindex: "rebuild_index",
};

export async function executeFindDecorators(params: FindDecoratorsParams, style: QueryStyle = MCP_DECORATOR_STYLE): Promise<FindDecoratorsResult> {
  await ensureCallGraphReady();
  const indexer = workerState.callGraphIndexer;
  if (!indexer) throw new Error("Call graph indexer not initialized");
  return findDecoratorsInDb(indexer.getDb(), workerState.config?.rootDir ?? "", params, style);
}
