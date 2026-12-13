import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { workerState } from "../shared/state";

/**
 * Runs `use` with the worker's extractor, or with a private one disposed afterwards (~77 ms cold, no workspace index):
 * the single-file extraction behind C# routing and call flow never needs the call graph database.
 */
export async function withExtractor<T>(use: (extractor: GraphExtractor) => Promise<T>): Promise<T> {
  if (workerState.graphExtractor) return use(workerState.graphExtractor);
  const config = workerState.getConfig();
  if (!config.extensionPath) throw new Error("extensionPath required for call graph WASM parsers");
  const extractor = new GraphExtractor({ extensionPath: config.extensionPath, workspaceRoot: config.rootDir });
  try {
    return await use(extractor);
  } finally {
    extractor.dispose();
  }
}
