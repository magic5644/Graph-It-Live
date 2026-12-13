import { LspCallHierarchyAnalyzer } from "../../analyzer/LspCallHierarchyAnalyzer";
import { readCsharpCallFlow } from "../../analyzer/callgraph/csharpSymbolTools";
import { withExtractor } from "./csharpExtractor";
import { normalizePath } from "../../shared/path";
import { getLogger } from "../../shared/logger";
import type { IntraFileGraph } from "../../shared/types";
import { convertSpiderToLspFormat, validateAnalysisInput } from "../shared/helpers";
import { workerState } from "../shared/state";
import type { AnalyzeFileLogicParams } from "../types";

const log = getLogger("McpWorker");

type LspData = Parameters<LspCallHierarchyAnalyzer["buildIntraFileGraph"]>[1];

/**
 * The nodes of the symbol graph with the intra-file calls of the extraction. An overload label `Write:190` is the node
 * `Write`; a bare `Emit` is the one node named `X.Emit` (explicit interface implementation). A call whose name matches no
 * node, or several, is counted in `dropped`, never silently lost.
 */
async function csharpGraph(analyzer: LspCallHierarchyAnalyzer, filePath: string, lspData: LspData): Promise<{ graph: IntraFileGraph; dropped: number }> {
  const { rootDir } = workerState.getConfig();
  const flow = await withExtractor((extractor) => readCsharpCallFlow(filePath, rootDir, extractor));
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

/**
 * Analyze intra-file call hierarchy using LSP data
 */
export async function executeAnalyzeFileLogic(
  params: AnalyzeFileLogicParams,
): Promise<{
  filePath: string;
  graph: IntraFileGraph;
  language: string;
  analysisTimeMs: number;
  isPartial?: boolean;
  warnings?: string[];
}> {
  const { filePath } = params;
  const spider = workerState.getSpider();
  // Note: includeExternal will be used in T066 when integrating LSP call hierarchy

  // Validate input parameters
  const { language } = await validateAnalysisInput(filePath);

  const startTime = Date.now();
  let isPartial = false;
  const warnings: string[] = [];

  try {
    // Get symbol graph data using Spider's AST-based analysis
    const symbolGraphData = await spider.getSymbolGraph(filePath);

    // Convert Spider's symbol format to LSP format for LspCallHierarchyAnalyzer
    const lspData = convertSpiderToLspFormat(symbolGraphData, filePath);

    // Use LspCallHierarchyAnalyzer to build the graph (T066)
    const analyzer = new LspCallHierarchyAnalyzer();
    const isCsharp = language === "csharp";
    // C#: the symbol graph has no edge inside a file, the single-file extraction does.
    const { graph, dropped } = isCsharp
      ? await csharpGraph(analyzer, filePath, lspData)
      : { graph: analyzer.buildIntraFileGraph(filePath, lspData), dropped: 0 };
    if (dropped > 0) {
      isPartial = true;
      warnings.push(`${dropped} call(s) not drawn: their name matches no single symbol of the file.`);
    }

    const analysisTimeMs = Date.now() - startTime;

    log.info(
      `Analyzed file logic for ${filePath} in ${analysisTimeMs}ms (${graph.nodes.length} symbols, ${graph.edges.length} edges)`,
    );

    // T065: Return with optional partial results flag
    const result: {
      filePath: string;
      graph: IntraFileGraph;
      language: string;
      analysisTimeMs: number;
      isPartial?: boolean;
      warnings?: string[];
    } = {
      filePath,
      graph,
      language,
      analysisTimeMs,
    };

    if (isPartial) {
      result.isPartial = true;
    }

    if (warnings.length > 0) {
      result.warnings = warnings;
    }

    return result;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (errorMessage.includes("ENOENT") || errorMessage.includes("no such file")) {
      throw new Error(`File not found: ${filePath}`, { cause: error });
    }
    throw new Error(`Cannot analyze the logic of ${filePath}: ${errorMessage}`, { cause: error });
  }
}
