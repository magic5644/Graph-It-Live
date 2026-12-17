import { LspCallHierarchyAnalyzer } from "../../analyzer/LspCallHierarchyAnalyzer";
import { readCsharpCallFlow } from "../../analyzer/callgraph/csharpSymbolTools";
import { csharpLogicGraph } from "./csharpCallGraph";
import { withExtractor } from "./csharpExtractor";
import { getLogger } from "../../shared/logger";
import type { IntraFileGraph } from "../../shared/types";
import { convertSpiderToLspFormat, getRelativePath, validateAnalysisInput } from "../shared/helpers";
import { workerState } from "../shared/state";
import type { AnalyzeFileLogicParams } from "../types";

const log = getLogger("McpWorker");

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
      ? csharpLogicGraph(analyzer, filePath, lspData, await withExtractor((extractor) => readCsharpCallFlow(filePath, workerState.getConfig().rootDir, extractor)))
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
    // The user never sees an absolute path: the target and any path the message repeats are shown workspace-relative.
    const shownPath = getRelativePath(filePath, workerState.getConfig().rootDir);
    const errorMessage = (error instanceof Error ? error.message : String(error)).replaceAll(filePath, shownPath);

    if (errorMessage.includes("ENOENT") || errorMessage.includes("no such file")) {
      throw new Error(`File not found: ${shownPath}`, { cause: error });
    }
    throw new Error(`Cannot analyze the logic of ${shownPath}: ${errorMessage}`, { cause: error });
  }
}
